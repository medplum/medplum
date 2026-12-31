// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { badRequest, ContentType, createReference, generateId, parseSearchRequest } from '@medplum/core';
import type { AccessPolicy, Binary, Bundle, Parameters, Patient, Project, SmartHealthLink } from '@medplum/fhirtypes';
import bcrypt from 'bcrypt';
import express from 'express';
import { base64url, CompactEncrypt, CompactSign, exportJWK, generateKeyPair } from 'jose';
import { deflateRawSync } from 'node:zlib';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { getConfig, loadTestConfig } from '../../config/loader';
import type { KeyLike } from '../../oauth/keys';
import { addTestClient, createTestProject } from '../../test.setup';
import { DEFAULT_ACCESS_POLICIES } from '../default-access-policies';
import type { Repository } from '../repo';
import { getProjectSystemRepo } from '../repo';
import { SMART_HEALTH_LINK_PASSCODE_ATTEMPT_LIMIT } from './smarthealthlinks';

const app = express();
let project: Project;
let accessToken: string;
let repo: Repository;

describe('SMART Health operations', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    ({ project, repo, accessToken } = await createTestProject({ withAccessToken: true, withRepo: true }));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Generate and verify SMART Health Card', async () => {
    const patient = await createPatient();

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-card`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ _type: 'Patient', includeQrCode: true });
    expect(generateResponse).toHaveStatus(200);

    const credential = getStringParameter(generateResponse.body, 'credential');
    expect(credential.split('.')).toHaveLength(3);
    expect(getStringParameter(generateResponse.body, 'shcUri')).toMatch(/^shc:\//);
    expect(getStringParameter(generateResponse.body, 'file')).toContain('verifiableCredential');
    expect(getStringParameter(generateResponse.body, 'qrCodeDataUrl')).toMatch(/^data:image\/png;base64,/);
    expect(getStringParameter(generateResponse.body, 'keyId')).toBeDefined();

    const verifyResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ credential });
    expect(verifyResponse).toHaveStatus(200);
    expect(getBooleanParameter(verifyResponse.body, 'valid')).toBe(true);

    const bundle = JSON.parse(getStringParameter(verifyResponse.body, 'fhirBundle')) as Bundle;
    expect(bundle.resourceType).toBe('Bundle');
    expect(bundle.entry?.some((entry) => entry.resource?.resourceType === 'Patient')).toBe(true);

    const verifyShcUriResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shcUri: getStringParameter(generateResponse.body, 'shcUri') });
    expect(verifyShcUriResponse).toHaveStatus(200);
    expect(getBooleanParameter(verifyShcUriResponse.body, 'valid')).toBe(true);

    const verifyFileResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ file: getStringParameter(generateResponse.body, 'file') });
    expect(verifyFileResponse).toHaveStatus(200);
    expect(getBooleanParameter(verifyFileResponse.body, 'valid')).toBe(true);
  });

  test('Detects invalid SMART Health Cards', async () => {
    const patient = await createPatient();
    const expiredResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-card`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ exp: Math.floor(Date.now() / 1000) - 60 });
    expect(expiredResponse).toHaveStatus(200);

    const expiredVerifyResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ credential: getStringParameter(expiredResponse.body, 'credential') });
    expect(expiredVerifyResponse).toHaveStatus(200);
    expect(getBooleanParameter(expiredVerifyResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(expiredVerifyResponse.body, 'error')).toContain('expired');

    const missingInputResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(missingInputResponse).toHaveStatus(400);
    expect(missingInputResponse.body).toMatchObject(badRequest('Expected credential, shcUri, or file'));

    const invalidQrResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shcUri: 'shc:/123' });
    expect(invalidQrResponse).toHaveStatus(400);
    expect(invalidQrResponse.body).toMatchObject(badRequest('Invalid SMART Health Card numeric encoding'));

    const invalidFileResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ file: JSON.stringify({ verifiableCredential: [] }) });
    expect(invalidFileResponse).toHaveStatus(400);
    expect(invalidFileResponse.body).toMatchObject(badRequest('Expected credential, shcUri, or file'));

    const missingPatientResponse = await request(app)
      .post('/fhir/R4/Patient/not-found/$generate-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(missingPatientResponse).toHaveStatus(404);
  });

  test('Verifies external SMART Health Card signatures without trusting issuer', async () => {
    const issuer = 'https://issuer.example.com/projects/abc';
    const { privateKey, publicKey } = await generateKeyPair('ES384', { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    publicJwk.alg = 'ES384';
    publicJwk.kid = 'external-key';
    publicJwk.use = 'sig';

    const credential = await createSmartHealthCardCredential({
      issuer,
      keyId: publicJwk.kid,
      privateKey,
      bundle: { resourceType: 'Bundle', type: 'collection' },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ keys: [publicJwk] }),
    } as Response);

    const verifyResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ credential });
    expect(verifyResponse).toHaveStatus(200);
    expect(getBooleanParameter(verifyResponse.body, 'valid')).toBe(true);
    expect(getBooleanParameter(verifyResponse.body, 'issuerTrusted')).toBe(false);
    expect(getBooleanParameter(verifyResponse.body, 'verified')).toBe(false);
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL('https://issuer.example.com/projects/abc/.well-known/jwks.json'),
      expect.objectContaining({
        redirect: 'error',
        signal: expect.any(AbortSignal),
      })
    );

    fetchSpy.mockRestore();
  });

  test('Only trusts SMART Health Cards issued by the same project', async () => {
    const patient = await createPatient();
    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-card`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(generateResponse).toHaveStatus(200);
    const credential = getStringParameter(generateResponse.body, 'credential');
    const issuer = getUriParameter(generateResponse.body, 'issuer');
    expect(issuer).toBe(`${getConfig().issuer}projects/${project.id}`);

    const jwksResponse = await request(app).get(new URL(issuer).pathname + '/.well-known/jwks.json');
    expect(jwksResponse).toHaveStatus(200);
    expect(jwksResponse.body.keys.map((key: { kid: string }) => key.kid)).toContain(
      getStringParameter(generateResponse.body, 'keyId')
    );

    const sameProjectResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ credential });
    expect(sameProjectResponse).toHaveStatus(200);
    expect(getBooleanParameter(sameProjectResponse.body, 'valid')).toBe(true);
    expect(getBooleanParameter(sameProjectResponse.body, 'issuerTrusted')).toBe(true);
    expect(getBooleanParameter(sameProjectResponse.body, 'verified')).toBe(true);
    expect(getUriParameter(sameProjectResponse.body, 'issuer')).toBe(issuer);

    const { accessToken: otherAccessToken } = await createTestProject({ withAccessToken: true });
    const otherProjectResponse = await request(app)
      .post('/fhir/R4/$verify-smart-health-card')
      .set('Authorization', 'Bearer ' + otherAccessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ credential });
    expect(otherProjectResponse).toHaveStatus(200);
    expect(getBooleanParameter(otherProjectResponse.body, 'valid')).toBe(true);
    expect(getBooleanParameter(otherProjectResponse.body, 'issuerTrusted')).toBe(false);
    expect(getBooleanParameter(otherProjectResponse.body, 'verified')).toBe(false);
    expect(getUriParameter(otherProjectResponse.body, 'issuer')).toBe(issuer);
  });

  test('Generate manifest and resolve SMART Health Link', async () => {
    const patient = await createPatient();

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '123456', label: 'Test Link' });
    expect(generateResponse).toHaveStatus(200);

    const shlink = getStringParameter(generateResponse.body, 'shlink');
    expect(shlink).toMatch(/^shlink:\//);

    const manifestUrl = new URL(getStringParameter(generateResponse.body, 'manifestUrl'));
    expect(manifestUrl.pathname).toMatch(/^\/shl\/[^/]+\/manifest$/);
    expect(getStringParameter(generateResponse.body, 'url')).toBe(manifestUrl.toString());
    const smartHealthLink = await readGeneratedSmartHealthLink(manifestUrl.pathname);
    expect(smartHealthLink).toMatchObject({
      resourceType: 'SmartHealthLink',
      status: 'active',
      mode: 'manifest',
      subject: { reference: `Patient/${patient.id}` },
      url: manifestUrl.toString(),
      label: 'Test Link',
      flag: 'P',
    });
    expect(smartHealthLink.file).toHaveLength(1);
    expect(smartHealthLink.file[0].attachment.url).toMatch(/^Binary\//);
    const manifestResponse = await request(app)
      .post(manifestUrl.pathname)
      .set('Content-Type', ContentType.JSON)
      .send({ recipient: 'Test Recipient', passcode: '123456' });
    expect(manifestResponse).toHaveStatus(200);
    expect(manifestResponse.body.files).toHaveLength(1);
    expect(manifestResponse.body.files[0].embedded).toBeDefined();

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink, recipient: 'Test Recipient', passcode: '123456' });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);

    const fhirResources = JSON.parse(getStringParameter(resolveResponse.body, 'fhirResources')) as Bundle[];
    expect(fhirResources[0]?.resourceType).toBe('Bundle');

    const viewerResolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: `https://viewer.example/#${shlink}`, recipient: 'Test Recipient', passcode: '123456' });
    expect(viewerResolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(viewerResolveResponse.body, 'valid')).toBe(true);
  });

  test('Revokes a SMART Health Link after too many incorrect passcodes', async () => {
    const patient = await createPatient();
    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '1234' });
    expect(generateResponse).toHaveStatus(200);
    const manifestPath = new URL(getStringParameter(generateResponse.body, 'manifestUrl')).pathname;
    const postManifest = (passcode: string): request.Test =>
      request(app).post(manifestPath).set('Content-Type', ContentType.JSON).send({ passcode });

    for (let remaining = SMART_HEALTH_LINK_PASSCODE_ATTEMPT_LIMIT - 1; remaining > 0; remaining--) {
      const wrongResponse = await postManifest('0000');
      expect(wrongResponse).toHaveStatus(401);
      expect(wrongResponse.body.remainingAttempts).toBe(remaining);
    }

    // A correct passcode does not use up an attempt
    expect(await postManifest('1234')).toHaveStatus(200);

    const lastResponse = await postManifest('0000');
    expect(lastResponse).toHaveStatus(401);
    expect(lastResponse.body.remainingAttempts).toBe(0);
    expect(await readGeneratedSmartHealthLink(manifestPath)).toMatchObject({ status: 'revoked' });

    const correctResponse = await postManifest('1234');
    expect(correctResponse).toHaveStatus(400);
    expect(correctResponse.body.error).toContain('revoked');
  });

  test('Rejects a correct passcode when the link is revoked during the check', async () => {
    const patient = await createPatient();
    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '1234' });
    expect(generateResponse).toHaveStatus(200);
    const manifestPath = new URL(getStringParameter(generateResponse.body, 'manifestUrl')).pathname;
    const smartHealthLink = await readGeneratedSmartHealthLink(manifestPath);

    // Stands in for concurrent incorrect guesses revoking the link while this one is checked
    const compareSpy = vi.spyOn(bcrypt, 'compare').mockImplementationOnce(async () => {
      await repo.updateResource<SmartHealthLink>({ ...smartHealthLink, status: 'revoked' });
      return true;
    });
    const response = await request(app)
      .post(manifestPath)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '1234' });
    compareSpy.mockRestore();
    expect(response).toHaveStatus(400);
    expect(response.body.error).toContain('revoked');
  });

  test('Rejects invalid SMART Health Links', async () => {
    const patient = await createPatient();
    const passcodeResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ _type: 'Patient', passcode: '123456', includeQrCode: true });
    expect(passcodeResponse).toHaveStatus(200);
    expect(getStringParameter(passcodeResponse.body, 'qrCodeDataUrl')).toMatch(/^data:image\/png;base64,/);

    const manifestUrl = new URL(getStringParameter(passcodeResponse.body, 'manifestUrl'));
    const missingPasscodeManifestResponse = await request(app)
      .post(manifestUrl.pathname)
      .set('Content-Type', ContentType.JSON)
      .send({ recipient: 'Test Recipient' });
    expect(missingPasscodeManifestResponse).toHaveStatus(401);
    expect(missingPasscodeManifestResponse.body.error).toContain('passcode');

    const wrongPasscodeResolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: getStringParameter(passcodeResponse.body, 'shlink'),
        recipient: 'Test Recipient',
        passcode: 'wrong',
      });
    expect(wrongPasscodeResolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(wrongPasscodeResolveResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(wrongPasscodeResolveResponse.body, 'error')).toContain('passcode');

    const missingManifestResponse = await request(app)
      .post('/shl/not-found/manifest')
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(missingManifestResponse).toHaveStatus(404);

    const expiredResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ exp: Math.floor(Date.now() / 1000) - 60 });
    expect(expiredResponse).toHaveStatus(200);

    const expiredResolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: getStringParameter(expiredResponse.body, 'shlink') });
    expect(expiredResolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(expiredResolveResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(expiredResolveResponse.body, 'error')).toContain('expired');

    const invalidUriResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: 'https://example.com/no-link' });
    expect(invalidUriResponse).toHaveStatus(200);
    expect(getBooleanParameter(invalidUriResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(invalidUriResponse.body, 'error')).toContain('Invalid SMART Health Link URI');

    const nonStringShlinkResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: 123 });
    expect(nonStringShlinkResponse).toHaveStatus(200);
    expect(getBooleanParameter(nonStringShlinkResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(nonStringShlinkResponse.body, 'error')).toContain('Expected shlink to be a string');

    const invalidPayloadResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: 'shlink:/e30' });
    expect(invalidPayloadResponse).toHaveStatus(200);
    expect(getBooleanParameter(invalidPayloadResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(invalidPayloadResponse.body, 'error')).toContain('Invalid SMART Health Link payload');

    const unknownGeneratedLinkResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://example.com/shl/not-found/manifest',
          key: '0000000000000000000000000000000000000000000',
          flag: 'U',
          v: 1,
        }),
      });
    expect(unknownGeneratedLinkResponse).toHaveStatus(200);
    expect(getBooleanParameter(unknownGeneratedLinkResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(unknownGeneratedLinkResponse.body, 'error')).toContain('recipient');

    const missingPatientResponse = await request(app)
      .post('/fhir/R4/Patient/not-found/$generate-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(missingPatientResponse).toHaveStatus(404);
  });

  test('Generate SMART Health Link requires SmartHealthLink create access', async () => {
    const patient = await createPatient();
    const { accessToken: readOnlyToken } = await addTestClient(project as WithId<Project>, {
      accessPolicy: { resource: [{ resourceType: 'Patient', readonly: true }] },
    });

    const response = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + readOnlyToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(response).toHaveStatus(403);
    expect(
      await repo.searchResources(parseSearchRequest(`SmartHealthLink?subject=Patient/${patient.id}`))
    ).toHaveLength(0);
  });

  test('Default Patient policy can generate and delete its own links only', async () => {
    const patient = await createPatient();
    const otherPatient = await createPatient();
    const accessPolicy = await (
      await getProjectSystemRepo(project as WithId<Project>)
    ).createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      meta: { project: project.id },
      ...DEFAULT_ACCESS_POLICIES.Patient(),
    });
    const { accessToken: patientToken } = await addTestClient(project as WithId<Project>, {
      membership: {
        access: [
          {
            policy: createReference(accessPolicy),
            parameter: [{ name: 'patient', valueReference: createReference(patient as WithId<Patient>) }],
          },
        ],
      },
    });

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + patientToken)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '123456' });
    expect(generateResponse).toHaveStatus(200);
    const id = (generateResponse.body as Parameters).parameter?.find((p) => p.name === 'id')?.valueId;

    const readResponse = await request(app)
      .get(`/fhir/R4/SmartHealthLink/${id}`)
      .set('Authorization', 'Bearer ' + patientToken);
    expect(readResponse).toHaveStatus(200);
    expect(readResponse.body.file).toHaveLength(1);
    expect(readResponse.body.passcodeHash).toBeUndefined();

    // Fields the operation sets are removed from a direct create
    const createResponse = await request(app)
      .post('/fhir/R4/SmartHealthLink')
      .set('Authorization', 'Bearer ' + patientToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...readResponse.body, id: undefined, meta: undefined });
    expect(createResponse).toHaveStatus(400);

    const otherResponse = await request(app)
      .post(`/fhir/R4/Patient/${otherPatient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + patientToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(otherResponse).toHaveStatus(403);

    const deleteResponse = await request(app)
      .delete(`/fhir/R4/SmartHealthLink/${id}`)
      .set('Authorization', 'Bearer ' + patientToken);
    expect(deleteResponse).toHaveStatus(200);
    const manifestResponse = await request(app).post(`/shl/${id}/manifest`).send({ passcode: '123456' });
    expect(manifestResponse).toHaveStatus(404);
  });

  test('Generate direct SMART Health Link and resolve payload', async () => {
    const patient = await createPatient();
    const exp = Math.floor(Date.now() / 1000) + 300;

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        mode: 'direct',
        exp,
        label: 'Test CMS Link',
        includeQrCode: true,
      });
    expect(generateResponse).toHaveStatus(200);

    const shlink = getStringParameter(generateResponse.body, 'shlink');
    expect(shlink).toMatch(/^shlink:\//);
    expect(getStringParameter(generateResponse.body, 'qrCodeDataUrl')).toMatch(/^data:image\/png;base64,/);

    const directUrl = new URL(getStringParameter(generateResponse.body, 'url'));
    expect(directUrl.pathname).toMatch(/^\/shl\/[^/]+\/payload$/);
    expect(generateResponse.body.parameter?.some((p: { name?: string }) => p.name === 'manifestUrl')).toBe(false);
    const smartHealthLink = await readGeneratedSmartHealthLink(directUrl.pathname);
    expect(smartHealthLink).toMatchObject({
      resourceType: 'SmartHealthLink',
      status: 'active',
      mode: 'direct',
      subject: { reference: `Patient/${patient.id}` },
      url: directUrl.toString(),
      label: 'Test CMS Link',
      flag: 'U',
    });
    expect(smartHealthLink.file).toHaveLength(1);
    expect(smartHealthLink.file[0].attachment.url).toMatch(/^Binary\//);

    const payload = decodeShlinkPayload(shlink);
    expect(payload.flag).toBe('U');
    expect(payload.exp).toBeDefined();
    expect(payload.label).toBe('Test CMS Link');
    expect(payload.url).not.toContain('/manifest');
    expect(payload.key).toBeDefined();
    expect(payload.v).toBe(1);

    const payloadResponse = await request(app).get(directUrl.pathname).query({ recipient: 'Test Recipient' });
    expect(payloadResponse).toHaveStatus(200);
    expect(payloadResponse.get('Content-Type')).toContain('application/jose');
    expect(payloadResponse.text.split('.')).toHaveLength(5);

    const missingRecipientResponse = await request(app).get(directUrl.pathname);
    expect(missingRecipientResponse).toHaveStatus(400);
    expect(missingRecipientResponse.body.error).toContain('recipient');

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink, recipient: 'Test Recipient' });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);
    expect(getStringParameter(resolveResponse.body, 'recipient')).toBe('Test Recipient');
    expect(getStringParameter(resolveResponse.body, 'sourceOrigin')).toBe(directUrl.origin);
    expect(getDateTimeParameter(resolveResponse.body, 'expiresAt')).toBe(new Date(exp * 1000).toISOString());

    const fhirResources = JSON.parse(getStringParameter(resolveResponse.body, 'fhirResources')) as Bundle[];
    expect(fhirResources[0]?.resourceType).toBe('Bundle');
    expect(fhirResources[0]?.type).toBe('collection');
    expect(fhirResources[0]?.entry?.every((entry) => entry.search === undefined)).toBe(true);
  });

  test('Resolves external direct SMART Health Link payloads', async () => {
    const key = base64url.encode(Buffer.alloc(32, 1));
    const exp = Math.floor(Date.now() / 1000) + 300;
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: await createPatient() }],
    };
    const encrypted = await encryptSmartHealthLinkTestFile(bundle, key);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => encrypted,
    } as Response);

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload?existing=true',
          key,
          flag: 'LU',
          exp,
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);

    const fetchCall = fetchSpy.mock.calls.at(-1);
    const fetchUrl = fetchCall?.[0] as URL;
    expect(fetchUrl.toString()).toBe(
      'https://issuer.example.com/smart-link/payload?existing=true&recipient=Test+Recipient'
    );
    expect(fetchCall?.[1]).toEqual(
      expect.objectContaining({
        redirect: 'follow',
        signal: expect.any(AbortSignal),
      })
    );
    expect(getStringParameter(resolveResponse.body, 'recipient')).toBe('Test Recipient');
    expect(getStringParameter(resolveResponse.body, 'sourceOrigin')).toBe('https://issuer.example.com');
    expect(getDateTimeParameter(resolveResponse.body, 'expiresAt')).toBe(new Date(exp * 1000).toISOString());

    const fhirResources = JSON.parse(getStringParameter(resolveResponse.body, 'fhirResources')) as Bundle[];
    expect(fhirResources).toHaveLength(1);
    expect(fhirResources[0]).toMatchObject({ resourceType: 'Bundle', type: 'collection' });

    fetchSpy.mockRestore();
  });

  test('Reports this server as the source of a generated SMART Health Link regardless of the stored url', async () => {
    const patient = await createPatient();
    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ mode: 'direct', exp: Math.floor(Date.now() / 1000) + 300 });
    expect(generateResponse).toHaveStatus(200);

    const directUrl = new URL(getStringParameter(generateResponse.body, 'url'));
    const smartHealthLink = await readGeneratedSmartHealthLink(directUrl.pathname);
    await updateGeneratedSmartHealthLink({
      ...smartHealthLink,
      url: 'https://issuer.example.com' + directUrl.pathname,
    });

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: getStringParameter(generateResponse.body, 'shlink'), recipient: 'Test Recipient' });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);
    expect(getStringParameter(resolveResponse.body, 'sourceOrigin')).toBe(directUrl.origin);
  });

  test('Does not serve a generated SMART Health Link under another origin', async () => {
    const patient = await createPatient();
    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ mode: 'direct', exp: Math.floor(Date.now() / 1000) + 300 });
    expect(generateResponse).toHaveStatus(200);

    const { pathname } = new URL(getStringParameter(generateResponse.body, 'url'));
    const spoofedUrl = 'https://issuer.example.com' + pathname;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 404 } as Response);

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          ...decodeShlinkPayload(getStringParameter(generateResponse.body, 'shlink')),
          url: spoofedUrl,
        }),
        recipient: 'Test Recipient',
      });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(resolveResponse.body, 'error')).toContain('HTTP 404');
    expect((fetchSpy.mock.calls.at(-1)?.[0] as URL).origin).toBe('https://issuer.example.com');

    fetchSpy.mockRestore();
  });

  test('Returns warnings for expired external SMART Health Link payloads', async () => {
    const key = base64url.encode(Buffer.alloc(32, 2));
    const encrypted = await encryptSmartHealthLinkTestFile({ resourceType: 'Bundle', type: 'collection' }, key);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => encrypted,
    } as Response);

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          exp: Math.floor(Date.now() / 1000) - 60,
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);
    expect(getStringParameter(resolveResponse.body, 'warning')).toContain('expired');

    fetchSpy.mockRestore();
  });

  test.each([ContentType.JSON, 'application/fhir+json;fhirVersion=4.0.1'])(
    'Accepts external SMART Health Link payloads with %s content type',
    async (contentType) => {
      const key = base64url.encode(Buffer.alloc(32, 4));
      const encrypted = await encryptSmartHealthLinkTestFile(
        { resourceType: 'Bundle', type: 'collection' },
        key,
        contentType as 'application/fhir+json'
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => encrypted,
      } as Response);

      const resolveResponse = await request(app)
        .post('/fhir/R4/$resolve-smart-health-link')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.JSON)
        .send({
          shlink: encodeShlinkPayload({
            url: 'https://issuer.example.com/smart-link/payload',
            key,
            flag: 'U',
            v: 1,
          }),
          recipient: 'Test Recipient',
        });
      expect(resolveResponse).toHaveStatus(200);
      expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(true);
      const fhirResources = JSON.parse(getStringParameter(resolveResponse.body, 'fhirResources')) as Bundle[];
      expect(fhirResources[0]).toMatchObject({ resourceType: 'Bundle', type: 'collection' });

      fetchSpy.mockRestore();
    }
  );

  test('Rejects invalid external SMART Health Link payload responses', async () => {
    const key = base64url.encode(Buffer.alloc(32, 3));
    const unsupportedContentType = await encryptSmartHealthLinkTestFile(
      { resourceType: 'Bundle', type: 'collection' },
      key,
      ContentType.TEXT as unknown as 'application/fhir+json'
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 410,
      text: async () => 'Gone',
    } as Response);
    const httpErrorResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(httpErrorResponse).toHaveStatus(200);
    expect(getBooleanParameter(httpErrorResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(httpErrorResponse.body, 'error')).toContain('HTTP 410');
    expect(getStringParameter(httpErrorResponse.body, 'error')).not.toContain('Gone');

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => unsupportedContentType,
    } as Response);
    const unsupportedContentTypeResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(unsupportedContentTypeResponse).toHaveStatus(200);
    expect(getBooleanParameter(unsupportedContentTypeResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(unsupportedContentTypeResponse.body, 'error')).toContain(
      'Unsupported SMART Health Link content type'
    );

    const notFhir = await encryptSmartHealthLinkTestFile(
      { foo: 'bar' } as unknown as Bundle,
      key,
      ContentType.JSON as unknown as 'application/fhir+json'
    );
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => notFhir,
    } as Response);
    const notFhirResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(notFhirResponse).toHaveStatus(200);
    expect(getBooleanParameter(notFhirResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(notFhirResponse.body, 'error')).toContain('not a FHIR resource');

    const invalidJson = await new CompactEncrypt(Buffer.from('not json'))
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', cty: ContentType.FHIR_JSON })
      .encrypt(base64url.decode(key));
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => invalidJson,
    } as Response);
    const invalidJsonResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(invalidJsonResponse).toHaveStatus(200);
    expect(getBooleanParameter(invalidJsonResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(invalidJsonResponse.body, 'error')).toBe('SMART Health Link payload is not valid JSON');

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '10485761' }),
      text: async () => 'Unexpected text read',
    } as unknown as Response);
    const tooLargeResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'U',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(tooLargeResponse).toHaveStatus(200);
    expect(getBooleanParameter(tooLargeResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(tooLargeResponse.body, 'error')).toContain('too large');

    const unsupportedFlagResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          flag: 'P',
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(unsupportedFlagResponse).toHaveStatus(200);
    expect(getBooleanParameter(unsupportedFlagResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(unsupportedFlagResponse.body, 'error')).toContain('Only direct SMART Health Links');

    const missingFlagResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        shlink: encodeShlinkPayload({
          url: 'https://issuer.example.com/smart-link/payload',
          key,
          v: 1,
        }),
        recipient: 'Test Recipient',
      });
    expect(missingFlagResponse).toHaveStatus(200);
    expect(getBooleanParameter(missingFlagResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(missingFlagResponse.body, 'error')).toContain('Only direct SMART Health Links');

    fetchSpy.mockRestore();
  });

  test('Rejects invalid direct SMART Health Links', async () => {
    const patient = await createPatient();

    const passcodeResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        mode: 'direct',
        exp: Math.floor(Date.now() / 1000) + 300,
        passcode: '123456',
      });
    expect(passcodeResponse).toHaveStatus(400);
    expect(JSON.stringify(passcodeResponse.body)).toContain('Passcode is not supported');

    const missingExpResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ mode: 'direct' });
    expect(missingExpResponse).toHaveStatus(400);
    expect(JSON.stringify(missingExpResponse.body)).toContain('Expected exp');

    const expiredResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ mode: 'direct', exp: Math.floor(Date.now() / 1000) - 60 });
    expect(expiredResponse).toHaveStatus(400);
    expect(JSON.stringify(expiredResponse.body)).toContain('Expected exp to be in the future');
  });

  test('Returns not found when direct SMART Health Link Binary is unavailable', async () => {
    const patient = await createPatient();

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        mode: 'direct',
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    expect(generateResponse).toHaveStatus(200);

    const directUrl = new URL(getStringParameter(generateResponse.body, 'url'));
    const smartHealthLink = await readGeneratedSmartHealthLink(directUrl.pathname);
    const binaryId = getBinaryId(smartHealthLink);
    const binary = await repo.readResource<Binary>('Binary', binaryId);
    await repo.updateResource<Binary>({ ...binary, contentType: ContentType.TEXT });

    const textPayloadResponse = await request(app).get(directUrl.pathname).query({ recipient: 'Test Recipient' });
    expect(textPayloadResponse).toHaveStatus(404);

    await repo.deleteResource('Binary', binaryId);

    const payloadResponse = await request(app).get(directUrl.pathname).query({ recipient: 'Test Recipient' });
    expect(payloadResponse).toHaveStatus(404);
    expect(payloadResponse.body.error).toContain('payload not found');

    const resolveResponse = await request(app)
      .post('/fhir/R4/$resolve-smart-health-link')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ shlink: getStringParameter(generateResponse.body, 'shlink'), recipient: 'Test Recipient' });
    expect(resolveResponse).toHaveStatus(200);
    expect(getBooleanParameter(resolveResponse.body, 'valid')).toBe(false);
    expect(getStringParameter(resolveResponse.body, 'error')).toContain('payload not found');
  });

  test('Does not dereference SMART Health Link Binary from another project', async () => {
    const patient = await createPatient();

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({
        mode: 'direct',
        exp: Math.floor(Date.now() / 1000) + 300,
      });
    expect(generateResponse).toHaveStatus(200);

    const directUrl = new URL(getStringParameter(generateResponse.body, 'url'));
    const smartHealthLink = await readGeneratedSmartHealthLink(directUrl.pathname);
    const otherProjectBinary = await createBinaryInAnotherProject();
    smartHealthLink.file[0].attachment.url = `Binary/${otherProjectBinary.id}`;
    await updateGeneratedSmartHealthLink(smartHealthLink);

    const payloadResponse = await request(app).get(directUrl.pathname).query({ recipient: 'Test Recipient' });
    expect(payloadResponse).toHaveStatus(404);
    expect(payloadResponse.body.error).toContain('payload not found');
  });

  test('Omits manifest files backed by Binary resources from another project', async () => {
    const patient = await createPatient();

    const generateResponse = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/$generate-smart-health-link`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '123456' });
    expect(generateResponse).toHaveStatus(200);

    const manifestUrl = new URL(getStringParameter(generateResponse.body, 'manifestUrl'));
    const smartHealthLink = await readGeneratedSmartHealthLink(manifestUrl.pathname);
    const otherProjectBinary = await createBinaryInAnotherProject();
    smartHealthLink.file[0].attachment.url = `Binary/${otherProjectBinary.id}`;
    await updateGeneratedSmartHealthLink(smartHealthLink);

    const manifestResponse = await request(app)
      .post(manifestUrl.pathname)
      .set('Content-Type', ContentType.JSON)
      .send({ passcode: '123456' });
    expect(manifestResponse).toHaveStatus(200);
    expect(manifestResponse.body.files).toStrictEqual([]);
  });
});

async function createPatient(): Promise<Patient> {
  const response = await request(app)
    .post('/fhir/R4/Patient')
    .set('Authorization', 'Bearer ' + accessToken)
    .set('Content-Type', ContentType.FHIR_JSON)
    .send({ resourceType: 'Patient', name: [{ given: ['Alice'], family: 'Smith' }] });
  expect(response).toHaveStatus(201);
  return response.body as Patient;
}

async function readGeneratedSmartHealthLink(pathname: string): Promise<SmartHealthLink> {
  const id = pathname.match(/^\/shl\/([^/]+)\//)?.[1];
  expect(id).toBeDefined();
  return repo.readResource<SmartHealthLink>('SmartHealthLink', id as string);
}

async function updateGeneratedSmartHealthLink(smartHealthLink: SmartHealthLink): Promise<void> {
  await repo.updateResource(smartHealthLink);
}

async function createBinaryInAnotherProject(): Promise<Binary> {
  return repo.getSystemRepo().createResource<Binary>({
    resourceType: 'Binary',
    meta: { project: generateId() },
    contentType: ContentType.JOSE,
  });
}

function getBinaryId(smartHealthLink: SmartHealthLink): string {
  const binaryReference = smartHealthLink.file[0].attachment.url;
  expect(binaryReference).toMatch(/^Binary\//);
  return (binaryReference as string).substring('Binary/'.length);
}

function getStringParameter(parameters: Parameters, name: string): string {
  const value = parameters.parameter?.find((p) => p.name === name)?.valueString;
  expect(value).toBeDefined();
  return value as string;
}

function getUriParameter(parameters: Parameters, name: string): string {
  const value = parameters.parameter?.find((p) => p.name === name)?.valueUri;
  expect(value).toBeDefined();
  return value as string;
}

function getDateTimeParameter(parameters: Parameters, name: string): string {
  const value = parameters.parameter?.find((p) => p.name === name)?.valueDateTime;
  expect(value).toBeDefined();
  return value as string;
}

function getBooleanParameter(parameters: Parameters, name: string): boolean {
  const value = parameters.parameter?.find((p) => p.name === name)?.valueBoolean;
  expect(value).toBeDefined();
  return value as boolean;
}

function encodeShlinkPayload(payload: object): string {
  return `shlink:/${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
}

function decodeShlinkPayload(shlink: string): any {
  return JSON.parse(Buffer.from(shlink.substring('shlink:/'.length), 'base64url').toString('utf8'));
}

async function encryptSmartHealthLinkTestFile(
  bundle: Bundle,
  key: string,
  contentType = ContentType.FHIR_JSON
): Promise<string> {
  return new CompactEncrypt(Buffer.from(JSON.stringify(bundle)))
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', cty: contentType })
    .encrypt(base64url.decode(key));
}

async function createSmartHealthCardCredential(options: {
  issuer: string;
  keyId: string;
  privateKey: KeyLike;
  bundle: Bundle;
}): Promise<string> {
  const payload = {
    iss: options.issuer,
    nbf: Math.floor(Date.now() / 1000),
    vc: {
      type: ['https://smarthealth.cards#health-card'],
      credentialSubject: {
        fhirVersion: '4.0.1',
        fhirBundle: options.bundle,
      },
    },
  };
  return new CompactSign(deflateRawSync(Buffer.from(JSON.stringify(payload))))
    .setProtectedHeader({ alg: 'ES384', kid: options.keyId, zip: 'DEF' })
    .sign(options.privateKey);
}

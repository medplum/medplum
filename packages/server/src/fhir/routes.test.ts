// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, encodeBase64, getReferenceString } from '@medplum/core';
import type {
  Bundle,
  CapabilityStatement,
  Meta,
  Organization,
  Parameters,
  Patient,
  Reference,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import type { Mock, MockInstance } from 'vitest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { registerNew } from '../auth/register';
import { getConfig, loadTestConfig } from '../config/loader';
import { DatabaseMode, getDatabasePool } from '../database';
import { generateAccessToken } from '../oauth/keys';
import { addTestClient, bundleContains, createTestProject, initTestAuth, withTestContext } from '../test.setup';
import { getSubscriptionQueue } from '../workers/subscription';

const app = express();
let accessToken: string;
let legacyJsonResponseAccessToken: string;
let searchOnReaderAccessToken: string;
let testPatient: WithId<Patient>;
let patientId: string;
let patientVersionId: string;
let shardId: string;

// Search tests spy on the shared reader/writer pools. Restore only those spies in try/finally
// rather than vi.restoreAllMocks() in afterEach, which can disturb unrelated mocks and leave
// pool.query in an inconsistent state for subsequent HTTP requests in this file.
function spyOnDatabasePools(shardId: string): {
  readerSpy: MockInstance;
  writerSpy: MockInstance;
  restore: () => void;
} {
  const readerSpy = vi.spyOn(getDatabasePool(DatabaseMode.READER, shardId), 'query');
  const writerSpy = vi.spyOn(getDatabasePool(DatabaseMode.WRITER, shardId), 'query');
  return {
    readerSpy,
    writerSpy,
    restore: () => {
      readerSpy.mockRestore();
      writerSpy.mockRestore();
    },
  };
}

describe('FHIR Routes', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    const res = await createTestProject({ withAccessToken: true, withRepo: true });
    accessToken = res.accessToken;
    shardId = res.repo.shardId;

    legacyJsonResponseAccessToken = await initTestAuth({
      project: { systemSetting: [{ name: 'legacyFhirJsonResponseFormat', valueBoolean: true }] },
    });
    searchOnReaderAccessToken = await initTestAuth({
      project: { systemSetting: [{ name: 'searchOnReader', valueBoolean: true }] },
    });

    for (const token of [accessToken, searchOnReaderAccessToken]) {
      const res = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + token)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Patient',
          name: [
            {
              given: ['Alice'],
              family: 'Smith',
            },
          ],
        });
      expect(res).toHaveStatus(201);
      if (token === accessToken) {
        testPatient = res.body as WithId<Patient>;
        patientId = testPatient.id;
        patientVersionId = (testPatient.meta as Meta).versionId as string;
      }
    }
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Get CapabilityStatement anonymously', async () => {
    const res = await request(app).get(`/fhir/R4/metadata`);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('CapabilityStatement');
  });

  test.each(['', '/api'])(
    'CapabilityStatement at %s/projects/{id} is project-scoped for its members',
    async (prefix) => {
      const { baseUrl } = getConfig();
      const { project, client, login } = await createTestProject({ withClient: true, withAccessToken: true });
      const other = await createTestProject({ withClient: true, withAccessToken: true });
      const issuer = `${getConfig().issuer}projects/${project.id}/`;
      const bearerTokens: string[] = [];
      for (const caller of [{ client, login }, other]) {
        const claims = {
          login_id: caller.login.id,
          sub: caller.client.id,
          username: caller.client.id,
          scope: 'openid',
          profile: getReferenceString(caller.client),
        };
        bearerTokens.push('Bearer ' + (await generateAccessToken(claims, { issuer })));
      }
      const [memberToken, otherProjectToken] = bearerTokens;
      const basicAuth = 'Basic ' + encodeBase64(`${client.id}:${client.secret}`);
      const projectPath = `${prefix}/projects/${project.id}`;
      for (const [path, authorization, expectedBaseUrl] of [
        [projectPath, basicAuth, `${baseUrl}projects/${project.id}/`],
        [projectPath, memberToken, `${baseUrl}projects/${project.id}/`],
        // Authenticates on this URL, but as a member of another project
        [projectPath, otherProjectToken, baseUrl],
        [projectPath, undefined, baseUrl],
        [projectPath, 'Bearer invalid', baseUrl],
        [`${prefix}/projects/${randomUUID()}`, basicAuth, baseUrl],
        [prefix, basicAuth, baseUrl],
      ] as const) {
        const req = request(app).get(`${path}/fhir/R4/metadata`);
        const res = await (authorization ? req.set('Authorization', authorization) : req);
        expect(res).toHaveStatus(200);
        const { url, implementation, rest } = res.body as CapabilityStatement;
        expect(url).toBe(`${expectedBaseUrl}fhir/R4/metadata`);
        expect(implementation?.url).toBe(`${expectedBaseUrl}fhir/R4/`);
        expect(rest?.[0].extension?.[0].extension).toStrictEqual([
          { url: 'hub.url', valueUrl: `${expectedBaseUrl}fhircast/STU3` },
        ]);
        expect(rest?.[0].security?.extension?.[0].extension).toStrictEqual([
          { url: 'authorize', valueUri: `${expectedBaseUrl}oauth2/authorize` },
          { url: 'token', valueUri: `${expectedBaseUrl}oauth2/token` },
          { url: 'introspect', valueUri: `${expectedBaseUrl}oauth2/introspect` },
        ]);
      }
    }
  );

  test('Get CapabilityStatement authenticated', async () => {
    const res = await request(app)
      .get(`/fhir/R4/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('CapabilityStatement');
  });

  test('Get TerminologyCapabilities anonymously', async () => {
    const res = await request(app).get(`/fhir/R4/metadata?mode=terminology`);
    expect(res).toHaveStatus(200);
    expect(res.body).toMatchObject({
      resourceType: 'TerminologyCapabilities',
      kind: 'instance',
      status: 'active',
      name: 'MedplumTerminologyCapabilities',
    });
    expect(res.body.codeSystem).toBeUndefined();
  });

  test('Get TerminologyCapabilities authenticated', async () => {
    const url = 'http://example.com/CodeSystem/' + randomUUID();
    const versionlessUrl = 'http://example.com/CodeSystem/' + randomUUID();
    const retiredUrl = 'http://example.com/CodeSystem/' + randomUUID();
    const codeSystems = [
      { url, version: '2.0.0', status: 'active' },
      { url, version: '1.0.0', status: 'active' },
      { url, status: 'active' },
      { url: versionlessUrl, status: 'active' },
      { url: retiredUrl, version: '1.0.0', status: 'retired' },
    ];
    for (const codeSystem of codeSystems) {
      const res = await request(app)
        .post(`/fhir/R4/CodeSystem`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'CodeSystem', content: 'not-present', ...codeSystem });
      expect(res).toHaveStatus(201);
    }

    const res = await request(app)
      .get(`/fhir/R4/metadata?mode=terminology`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    const codeSystem = res.body.codeSystem as { uri: string }[];
    expect(codeSystem).toContainEqual({ uri: url, version: [{ code: '1.0.0' }, { code: '2.0.0' }] });
    expect(codeSystem).toContainEqual({ uri: versionlessUrl });
    expect(codeSystem.find((cs) => cs.uri === retiredUrl)).toBeUndefined();

    const anonymousRes = await request(app).get(`/fhir/R4/metadata?mode=terminology`);
    expect(anonymousRes).toHaveStatus(200);
    expect(anonymousRes.body.codeSystem).toBeUndefined();
  });

  test('Get versions anonymously', async () => {
    const res = await request(app).get(`/fhir/R4/$versions`);
    expect(res).toHaveStatus(200);
    expect(res.body).toMatchObject({ versions: ['4.0'], default: '4.0' });
  });

  test('Get SMART-on-FHIR configuration', async () => {
    const res = await request(app).get(`/fhir/R4/.well-known/smart-configuration`);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toStrictEqual('application/json; charset=utf-8');

    // Required fields: https://build.fhir.org/ig/HL7/smart-app-launch/conformance.html#response
    expect(res.body.authorization_endpoint).toMatch(/\/oauth2\/authorize$/);
    expect(res.body.grant_types_supported).toEqual(
      expect.arrayContaining(['authorization_code', 'refresh_token', 'client_credentials'])
    );
    expect(res.body.token_endpoint).toMatch(/\/oauth2\/token$/);
    expect(res.body.capabilities).toContain('smart-imaging-access');
    expect(res.body.scopes_supported).toContain('system/*.cruds');
    expect(res.body.code_challenge_methods_supported).toEqual(expect.arrayContaining(['S256']));

    // Additional fields
    expect(res.body.introspection_endpoint).toMatch(/\/oauth2\/introspect$/);

    const res2 = await request(app).get(`/fhir/R4/.well-known/smart-styles.json`);
    expect(res2).toHaveStatus(200);
    expect(res2.headers['content-type']).toStrictEqual('application/json; charset=utf-8');
  });

  test('Invalid JSON', async () => {
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send('not-json');
    expect(res).toHaveStatus(400);
  });

  test.each<['standard' | 'legacy']>([['standard'], ['legacy']])(
    'Create resource success with %s FHIR JSON response format',
    async (jsonFormat) => {
      const patientToCreate: Patient = { resourceType: 'Patient', identifier: [] };
      const token = jsonFormat === 'standard' ? accessToken : legacyJsonResponseAccessToken;

      const res = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + token)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send(patientToCreate);
      expect(res).toHaveStatus(201);
      expect(res.body.resourceType).toStrictEqual('Patient');
      expect(res.headers.location).toContain('Patient');
      expect(res.headers.location).toContain(res.body.id);
      const patient = res.body;
      const res2 = await request(app)
        .get(`/fhir/R4/Patient/` + patient.id)
        .set('Authorization', 'Bearer ' + token);
      expect(res2).toHaveStatus(200);
      if (jsonFormat === 'standard') {
        expect(patient.identifier).toBeUndefined();
      } else {
        expect(patient.identifier).toStrictEqual([]);
      }
    }
  );

  test('Create resource invalid resource type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patientx`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patientx' });
    expect(res).toHaveStatus(400);
  });

  test('Create resource incorrect resource type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patientx' });
    expect(res).toHaveStatus(400);
  });

  test('Create resource invalid content type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');
    expect(res).toHaveStatus(400);
  });

  test('Read resource', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Read resource _pretty', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}?_pretty=true`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.text).toStrictEqual(JSON.stringify(res.body, undefined, 2));
  });

  test('Read resource invalid UUID', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/123`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read resource invalid resource type', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patientx/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
  });

  test('Read resource not found', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/8a54c7db-654b-4c3d-ba85-e0909f51c12c`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read resource minimal', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Prefer', 'return=minimal');
    expect(res).toHaveStatus(200);
    expect(res.text).toStrictEqual('');
  });

  test('Read resource history', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}/_history`)
      .query({ _count: 2, _offset: '0' })
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    const bundle = res.body as Bundle;
    expect(bundle.entry).toBeDefined();
    expect(bundle.entry).toHaveLength(1);
  });

  test('Read resource history invalid UUID', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/123/_history`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read resource history invalid resource type', async () => {
    const res = await request(app)
      .get(`/fhir/R4/xyz/${patientId}/_history`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
  });

  test('Read resource version', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}/_history/${patientVersionId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);

    // Expect "ETag" header to start with "W/" (weak validator)
    expect(res.headers.etag).toBeDefined();
    expect(res.headers.etag).toContain('W/');
  });

  test('Read resource version invalid UUID', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/123/_history/${patientVersionId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read resource version invalid version UUID', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}/_history/123`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read resource version invalid resource type', async () => {
    const res = await request(app)
      .get(`/fhir/R4/xyz/${patientId}/_history/${patientVersionId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
  });

  test('Read resource version not found', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patient/${patientId}/_history/${randomUUID()}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Update resource', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ ...patient, active: true });
    expect(res2).toHaveStatus(200);
  });

  test('Update resource not modified', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send(patient);
    expect(res2).toHaveStatus(200);
    expect(res2.body.meta.versionId).toStrictEqual(patient.meta.versionId);
  });

  test('Update resource not modified with empty strings', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
        managingOrganization: {
          reference: 'Organization/125',
        },
      });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        ...patient,
        managingOrganization: {
          reference: 'Organization/125',
          display: '',
        },
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.meta.versionId).toStrictEqual(patient.meta.versionId);
  });

  test('Update resource invalid', async () => {
    const res = await request(app)
      .put(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res).toHaveStatus(400);
  });

  test('Update resource wrong content-type', async () => {
    const res = await request(app)
      .put(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');
    expect(res).toHaveStatus(400);
  });

  test('Update resource missing ID', async () => {
    const res = await request(app)
      .put(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(400);
  });

  test('Update resource not found', async () => {
    const res = await request(app)
      .put(`/fhir/R4/Patient/${randomUUID()}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(400);
  });

  test('Update resource with precondition', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('If-Match', 'W/"' + patient.meta?.versionId + '"')
      .send({ ...patient, active: true });
    expect(res2).toHaveStatus(200);
  });

  test('Update resource with failed precondition', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('If-Match', 'W/"bad-id"')
      .send({ ...patient, active: true });
    expect(res2).toHaveStatus(412);
  });

  test('Delete resource', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .delete(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    const res3 = await request(app)
      .get(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(410);
  });

  test('Delete resource with failed precondition', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    const patient = res.body;
    const res2 = await request(app)
      .delete(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('If-Match', 'W/"bad-id"');
    expect(res2).toHaveStatus(412);
    const res3 = await request(app)
      .get(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
  });

  test('Delete resource invalid UUID', async () => {
    const res = await request(app)
      .delete(`/fhir/R4/Patient/123`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Delete resource invalid resource type', async () => {
    const res = await request(app)
      .delete(`/fhir/R4/xyz/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
  });

  test('Patch resource not found', async () => {
    const res = await request(app)
      .patch(`/fhir/R4/Patient/${randomUUID()}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON_PATCH)
      .send([
        {
          op: 'add',
          path: '/generalPractitioner',
          value: [{ reference: 'Practitioner/123' }],
        },
      ]);
    expect(res).toHaveStatus(404);
  });

  test('Patch resource wrong content type', async () => {
    const res = await request(app)
      .patch(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');
    expect(res).toHaveStatus(400);
  });

  test('Patch resource invalid resource type', async () => {
    const res = await request(app)
      .patch(`/fhir/R4/Foo/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Parameters' });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Unknown resource type');
  });

  test('Patch resource invalid result', async () => {
    const res = await request(app)
      .patch(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON_PATCH)
      .send([{ op: 'remove', path: '/resourceType' }]);
    expect(res).toHaveStatus(400);
  });

  test('Patch resource success', async () => {
    const res = await request(app)
      .patch(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON_PATCH)
      .send([
        {
          op: 'add',
          path: '/generalPractitioner',
          value: [{ reference: 'Practitioner/123' }],
        },
      ]);
    expect(res).toHaveStatus(200);
  });

  test('FHIRPath Patch resource success', async () => {
    expect(testPatient.name?.[0]?.given).toStrictEqual(['Alice']);
    const res = await request(app)
      .patch(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'operation',
            part: [
              { name: 'type', valueCode: 'add' },
              { name: 'path', valueString: `Patient.name.where(family = 'Smith')` },
              { name: 'name', valueString: 'given' },
              { name: 'value', valueString: 'Jan' },
            ],
          },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);

    const res2 = await request(app)
      .get(`/fhir/R4/Patient/${patientId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(res2).toHaveStatus(200);
    const updatedPatient = res2.body as Patient;
    expect(updatedPatient.name?.[0].given).toStrictEqual(['Alice', 'Jan']);
  });

  describe.each<['writer' | 'reader']>([['writer'], ['reader']])('On %s', (repoMode) => {
    test('Search', async () => {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const token = repoMode === 'writer' ? accessToken : searchOnReaderAccessToken;

        const res = await request(app)
          .get(`/fhir/R4/Patient`)
          .set('Authorization', 'Bearer ' + token);
        expect(res).toHaveStatus(200);

        if (repoMode === 'writer') {
          expect(writerSpy).toHaveBeenCalledTimes(1);
          expect(readerSpy).toHaveBeenCalledTimes(0);
        } else {
          expect(writerSpy).toHaveBeenCalledTimes(0);
          expect(readerSpy).toHaveBeenCalledTimes(1);
        }
      } finally {
        restore();
      }
    });

    test('Search by POST', async () => {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const token = repoMode === 'writer' ? accessToken : searchOnReaderAccessToken;

        const res = await request(app)
          .post(`/fhir/R4/Patient/_search`)
          .set('Authorization', 'Bearer ' + token)
          .type('form');
        expect(res).toHaveStatus(200);
        const result = res.body as Bundle;
        expect(result.type).toStrictEqual('searchset');
        expect(result.entry?.length).toBeGreaterThan(0);

        if (repoMode === 'writer') {
          expect(writerSpy).toHaveBeenCalledTimes(1);
          expect(readerSpy).toHaveBeenCalledTimes(0);
        } else {
          expect(writerSpy).toHaveBeenCalledTimes(0);
          expect(readerSpy).toHaveBeenCalledTimes(1);
        }
      } finally {
        restore();
      }
    });

    test('Search by POST with multiple includes', async () => {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const token = repoMode === 'writer' ? accessToken : searchOnReaderAccessToken;

        const res = await request(app)
          .post(`/fhir/R4/Patient/_search`)
          .set('Authorization', 'Bearer ' + token)
          .type('form')
          .send(`_include=Patient:general-practitioner&_include=Patient:organization`);
        expect(res).toHaveStatus(200);
        const result = res.body as Bundle;
        expect(result.type).toStrictEqual('searchset');
        expect(result.entry?.length).toBeGreaterThan(0);

        if (repoMode === 'writer') {
          expect(writerSpy).toHaveBeenCalledTimes(1);
          expect(readerSpy).toHaveBeenCalledTimes(0);
        } else {
          expect(writerSpy).toHaveBeenCalledTimes(0);
          expect(readerSpy).toHaveBeenCalledTimes(1);
        }
      } finally {
        restore();
      }
    });

    test('Search multiple resource types with _type', async () =>
      withTestContext(async () => {
        const { accessToken } = await createTestProject({
          withAccessToken: true,
          project:
            repoMode === 'reader' ? { systemSetting: [{ name: 'searchOnReader', valueBoolean: true }] } : undefined,
        });

        const res1 = await request(app)
          .post('/fhir/R4/Patient')
          .set('Authorization', 'Bearer ' + accessToken)
          .send({ resourceType: 'Patient' });
        expect(res1).toHaveStatus(201);

        const res2 = await request(app)
          .post('/fhir/R4/Observation')
          .set('Authorization', 'Bearer ' + accessToken)
          .send({
            resourceType: 'Observation',
            status: 'final',
            code: { text: 'test' },
            subject: { reference: `Patient/${res1.body.id}` },
          });
        expect(res2).toHaveStatus(201);

        const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
        try {
          const res3 = await request(app)
            .get('/fhir/R4?_type=Patient,Observation')
            .set('Authorization', 'Bearer ' + accessToken);
          expect(res3).toHaveStatus(200);

          const patient = res1.body;
          const obs = res2.body;
          const bundle = res3.body;

          expect(bundle.entry?.length).toBe(2);
          expect(bundleContains(bundle, patient)).toBeTruthy();
          expect(bundleContains(bundle, obs)).toBeTruthy();

          if (repoMode === 'writer') {
            expect(writerSpy).toHaveBeenCalledTimes(1);
            expect(readerSpy).toHaveBeenCalledTimes(0);
          } else {
            expect(writerSpy).toHaveBeenCalledTimes(0);
            expect(readerSpy).toHaveBeenCalledTimes(1);
          }

          // Also verify that trailing slash works
          const res4 = await request(app)
            .get('/fhir/R4/?_type=Patient,Observation')
            .set('Authorization', 'Bearer ' + accessToken);
          expect(res4).toHaveStatus(200);
          const bundle2 = res4.body;
          expect(bundle2.entry?.length).toBe(2);
          expect(bundleContains(bundle2, patient)).toBeTruthy();
          expect(bundleContains(bundle2, obs)).toBeTruthy();
        } finally {
          restore();
        }
      }));
  });

  test('chainedSearchOnReader only routes chained searches to reader', async () => {
    const token = await initTestAuth({
      project: { systemSetting: [{ name: 'chainedSearchOnReader', valueBoolean: true }] },
    });

    for (const [url, expectReader] of [
      ['/fhir/R4/Observation?subject:Patient.name=Alice', true],
      ['/fhir/R4/Patient?_has:Observation:subject:status=final', true],
      ['/fhir/R4/Patient?name=Alice', false],
    ] as const) {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const res = await request(app)
          .get(url)
          .set('Authorization', 'Bearer ' + token);
        expect(res).toHaveStatus(200);
        expect(readerSpy).toHaveBeenCalledTimes(expectReader ? 1 : 0);
        expect(writerSpy).toHaveBeenCalledTimes(expectReader ? 0 : 1);
      } finally {
        restore();
      }
    }
  });

  test('searchOnReaderResourceTypes only routes listed resource types to reader', async () => {
    const token = await initTestAuth({
      project: { systemSetting: [{ name: 'searchOnReaderResourceTypes', valueString: 'AuditEvent, Provenance' }] },
    });

    for (const [url, expectReader] of [
      ['/fhir/R4/AuditEvent?type=rest', true],
      ['/fhir/R4/Provenance?agent=Practitioner/123', true],
      ['/fhir/R4/Patient?name=Alice', false],
    ] as const) {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const res = await request(app)
          .get(url)
          .set('Authorization', 'Bearer ' + token);
        expect(res).toHaveStatus(200);
        expect(readerSpy).toHaveBeenCalledTimes(expectReader ? 1 : 0);
        expect(writerSpy).toHaveBeenCalledTimes(expectReader ? 0 : 1);
      } finally {
        restore();
      }
    }
  });

  test('readonlyBatchOnReader only routes read-only batches to reader', async () => {
    const token = await initTestAuth({
      project: { systemSetting: [{ name: 'readonlyBatchOnReader', valueBoolean: true }] },
    });

    const search = { request: { method: 'GET', url: 'Patient?name=Alice' } };
    const create = { request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient' } };
    const nested = {
      request: { method: 'POST', url: '/' },
      resource: { resourceType: 'Bundle', type: 'batch', entry: [search] },
    };
    for (const [type, entry, expectReader] of [
      ['batch', [search, search], true],
      ['batch', [search, create], false],
      ['transaction', [search, search], false],
      ['batch', [nested, search], false],
    ] as const) {
      const { readerSpy, writerSpy, restore } = spyOnDatabasePools(shardId);
      try {
        const res = await request(app)
          .post('/fhir/R4')
          .set('Authorization', 'Bearer ' + token)
          .set('Content-Type', ContentType.FHIR_JSON)
          .send({ resourceType: 'Bundle', type, entry });
        expect(res).toHaveStatus(200);
        expect(readerSpy.mock.calls.length > 0).toBe(expectReader);
        expect(writerSpy.mock.calls.length > 0).toBe(!expectReader);
      } finally {
        restore();
      }
    }
  });

  test('readonlyBatchOnReader does not break a nested read-only batch inside a transaction', async () => {
    const token = await initTestAuth({
      project: {
        features: ['transaction-bundles'],
        systemSetting: [{ name: 'readonlyBatchOnReader', valueBoolean: true }],
      },
    });

    const res = await request(app)
      .post('/fhir/R4')
      .set('Authorization', 'Bearer ' + token)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          { request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient' } },
          {
            request: { method: 'POST', url: '/' },
            resource: {
              resourceType: 'Bundle',
              type: 'batch',
              entry: [{ request: { method: 'GET', url: 'Patient?name=Alice' } }],
            },
          },
        ],
      });
    expect(res).toHaveStatus(200);
  });

  test('Search invalid resource', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Patientx`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
  });

  test('Search invalid search parameter', async () => {
    const res = await request(app)
      .get(`/fhir/R4/ServiceRequest?basedOn=ServiceRequest/123`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('Unknown search parameter: basedOn');
  });

  test('Validate create success', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/$validate`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(200);
  });

  test('Validate create failure', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/$validate`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Patient', badProperty: 'bad' });
    expect(res).toHaveStatus(400);
  });

  test('Validate unwraps the resource parameter of a Parameters body', async () => {
    const validate = (resource: Record<string, unknown>): request.Test =>
      request(app)
        .post(`/fhir/R4/Patient/$validate`)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ resourceType: 'Parameters', parameter: [{ name: 'resource', resource }] });

    expect(await validate({ resourceType: 'Patient' })).toHaveStatus(200);

    const res = await validate({ resourceType: 'Patient', name: 'x' });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].expression).toStrictEqual(['Patient.name']);
  });

  test('Validate rejects a Parameters body without a resource parameter', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/$validate`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Parameters', parameter: [] });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('Missing resource parameter');
  });

  test('Validate wrong content type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/$validate`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');
    expect(res).toHaveStatus(400);
  });

  test('Reindex resource access denied', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/${patientId}/$reindex`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res).toHaveStatus(403);
  });

  test('Resend subscriptions access denied', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/${patientId}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res).toHaveStatus(403);
  });

  test('Resend as project admin', async () => {
    const { profile, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const res = await request(app)
      .post(`/fhir/R4/${getReferenceString(profile)}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res).toHaveStatus(200);

    // Resend with verbose=true
    const res2 = await request(app)
      .post(`/fhir/R4/${getReferenceString(profile)}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ verbose: true });
    expect(res2).toHaveStatus(200);

    // Resend with subscription option
    const res3 = await request(app)
      .post(`/fhir/R4/${getReferenceString(profile)}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ subscription: 'Subscription/123' });
    expect(res3).toHaveStatus(200);

    // Resend a specific version
    const res4 = await request(app)
      .post(`/fhir/R4/${getReferenceString(profile)}/_history/${profile.meta?.versionId}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ interaction: 'create' });
    expect(res4).toHaveStatus(200);

    // Resend an unknown version
    const res5 = await request(app)
      .post(`/fhir/R4/${getReferenceString(profile)}/_history/${randomUUID()}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res5).toHaveStatus(404);
  });

  test('Resend specific version queues subscription job', async () => {
    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // No X-Medplum: extended header, like a normal API client
    const subRes = await request(app)
      .post(`/fhir/R4/Subscription`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: 'https://example.com/subscription' },
      });
    expect(subRes).toHaveStatus(201);

    const patientRes = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', name: [{ family: 'Smith' }] });
    expect(patientRes).toHaveStatus(201);
    const patient = patientRes.body as WithId<Patient>;

    const add = getSubscriptionQueue()?.add as Mock;
    add.mockClear();

    const res = await request(app)
      .post(`/fhir/R4/Patient/${patient.id}/_history/${patient.meta?.versionId}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ interaction: 'create', subscription: `Subscription/${subRes.body.id}` });
    expect(res).toHaveStatus(200);
    expect(add).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        subscriptionId: subRes.body.id,
        id: patient.id,
        versionId: patient.meta?.versionId,
        interaction: 'create',
      })
    );
  });

  test('Resend specific version access denied', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Patient/${patientId}/_history/${patientVersionId}/$resend`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res).toHaveStatus(403);
  });

  test('ProjectMembership with null access policy', async () =>
    withTestContext(async () => {
      const adminRegistration = await createTestProject({
        membership: { admin: true },
        withRepo: true,
        withAccessToken: true,
      });
      expect(adminRegistration).toBeDefined();

      const normalRegistration = await addTestClient(adminRegistration.project);
      expect(normalRegistration).toBeDefined();

      const membership = normalRegistration.membership;

      const res1 = await request(app)
        .get(`/fhir/R4/ProjectMembership/${membership.id}`)
        .set('Authorization', 'Bearer ' + adminRegistration.accessToken);
      expect(res1).toHaveStatus(200);

      const res2 = await request(app)
        .get(`/fhir/R4/ProjectMembership/${membership.id}`)
        .set('Authorization', 'Bearer ' + normalRegistration.accessToken);
      expect(res2).toHaveStatus(403);

      const res3 = await request(app)
        .put(`/fhir/R4/ProjectMembership/${membership.id}`)
        .set('Authorization', 'Bearer ' + normalRegistration.accessToken)
        .send({ ...membership, accessPolicy: undefined });
      expect(res3).toHaveStatus(403);
    }));

  test('Set accounts on create', async () => {
    const { project, accessToken } = await createTestProject({ withAccessToken: true });

    const res1 = await request(app)
      .post('/fhir/R4/Organization')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Organization' });
    expect(res1).toHaveStatus(201);

    const account = res1.body as Organization;

    const res2 = await request(app)
      .post('/fhir/R4/Questionnaire')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Questionnaire',
        meta: { accounts: [{ reference: getReferenceString(account) }] },
        title: 'Questionnaire A.1',
        status: 'active',
        item: [
          {
            linkId: '1',
            text: 'How would you rate your overall experience?',
            type: 'choice',
            answerOption: [
              {
                valueCoding: {
                  system: 'http://example.org/rating',
                  code: '5',
                  display: 'Excellent',
                },
              },
            ],
          },
        ],
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.meta?.accounts?.length).toBe(1);
    expect(res2.body.meta?.accounts?.[0].reference).toBe(getReferenceString(account));

    // There should be 2 compartments:
    // 1: the project
    // 2: the account organization
    const compartments = res2.body.meta?.compartment as Reference[];
    expect(compartments.length).toBe(2);
    expect(compartments.find((c) => c.reference === getReferenceString(project))).toBeDefined();
    expect(compartments.find((c) => c.reference === getReferenceString(account))).toBeDefined();
  });
});

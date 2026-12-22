// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType, createReference } from '@medplum/core';
import type { ClientApplication, Parameters } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { hashSecret } from '../../oauth/secrets';
import { createTestProject } from '../../test.setup';
import { getGlobalSystemRepo } from '../repo';

describe('ClientApplication $rotate-secret', () => {
  const app = express();

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  async function clientCredentials(client: ClientApplication, secret: string | undefined): Promise<number> {
    const res = await request(app)
      .post('/oauth2/token')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: client.id, client_secret: secret });
    return res.status;
  }

  test('Secret cannot be changed directly', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const res = await request(app)
      .put(`/fhir/R4/ClientApplication/${client.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({ ...client, secret: 'foo', secretHash: hashSecret('f'.repeat(32)) } satisfies ClientApplication);
    expect(res).toHaveStatus(200);
    const updated = res.body as ClientApplication;
    expect(updated.secret).toBeUndefined();
    expect(updated.secretHash).toStrictEqual(hashSecret(client.secret as string));
  });

  test('Secret is changed to new value', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({ resourceType: 'Parameters', parameter: [] } satisfies Parameters);
    expect(res).toHaveStatus(200);
    const updated = res.body as ClientApplication;
    expect(updated.secret).toBeDefined();
    expect(updated.secret).not.toStrictEqual(client.secret);
    expect(updated.secretHash).toStrictEqual(hashSecret(updated.secret as string));
    expect(updated.retiringSecretHash).toStrictEqual(hashSecret(client.secret as string));

    // The plaintext is not stored
    const stored = await getGlobalSystemRepo().readResource<ClientApplication>('ClientApplication', client.id);
    expect(stored.secret).toBeUndefined();

    // Both secrets work until the retiring secret expires
    expect(await clientCredentials(client, updated.secret)).toBe(200);
    expect(await clientCredentials(client, client.secret)).toBe(200);
    await getGlobalSystemRepo().updateResource({
      ...stored,
      retiringSecretExpires: new Date(Date.now() - 1000).toISOString(),
    });
    expect(await clientCredentials(client, client.secret)).toBe(400);
    expect(await clientCredentials(client, updated.secret)).toBe(200);
  });

  test('Rotating again while the retiring secret works requires force', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    async function rotate(parameter: Parameters['parameter']): Promise<request.Response> {
      return request(app)
        .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Parameters', parameter } satisfies Parameters);
    }

    expect(await rotate([])).toHaveStatus(200);
    expect(await rotate([])).toHaveStatus(400);
    expect(await clientCredentials(client, client.secret)).toBe(200);

    expect(await rotate([{ name: 'force', valueBoolean: true }])).toHaveStatus(200);
    expect(await clientCredentials(client, client.secret)).toBe(400);
  });

  test('Secret parameter must match existing', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: 'incorrect' }],
      } satisfies Parameters);
    expect(res).toHaveStatus(400);
    expect(res.body.issue?.[0]?.code).toStrictEqual('invalid');
  });

  test('Remove retired secret', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    const updated = res.body as ClientApplication;
    expect(updated.retiringSecretHash).toStrictEqual(hashSecret(client.secret as string));
    expect(updated.retiringSecretExpires).toBeUndefined();

    const res2 = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'retiringSecret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res2).toHaveStatus(200);
    const retired = res2.body as ClientApplication;
    expect(retired.secret).toBeUndefined();
    expect(retired.secretHash).toStrictEqual(updated.secretHash);
    expect(retired.retiringSecretHash).toBeUndefined();
    expect(await clientCredentials(client, client.secret)).toBe(400);
  });

  test('Access denied for non-admin user', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
    expect(res.body.issue?.[0]?.code).toStrictEqual('forbidden');
  });

  test('Access denied for admin of linking Project', async () => {
    const shared = await createTestProject({
      withAccessToken: true,
      withClient: true,
      project: { exportedResourceType: ['ClientApplication'] },
    });
    const { accessToken } = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
      project: { link: [{ project: createReference(shared.project) }] },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${shared.client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: shared.client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
    expect(res.body.issue?.[0]?.code).toStrictEqual('forbidden');

    const res2 = await request(app)
      .get(`/fhir/R4/ClientApplication/${shared.client.id}`)
      .set('Authorization', 'Bearer ' + shared.accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.secretHash).toStrictEqual(hashSecret(shared.client.secret as string));
    expect(res2.body.retiringSecretHash).toBeUndefined();
  });

  test('Not found for admin of unrelated Project', async () => {
    const other = await createTestProject({ withAccessToken: true, withClient: true });
    const { accessToken } = await createTestProject({ withAccessToken: true, membership: { admin: true } });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${other.client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: other.client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(404);
    expect(res.body.issue?.[0]?.code).toStrictEqual('not-found');

    const res2 = await request(app)
      .get(`/fhir/R4/ClientApplication/${other.client.id}`)
      .set('Authorization', 'Bearer ' + other.accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.secretHash).toStrictEqual(hashSecret(other.client.secret as string));
  });

  test('Access denied by read-only access policy', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
      accessPolicy: { resource: [{ resourceType: 'ClientApplication', readonly: true }] },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
    expect(res.body.issue?.[0]?.code).toStrictEqual('forbidden');
  });

  test('Hidden fields are removed from the result', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
      accessPolicy: { resource: [{ resourceType: 'ClientApplication', hiddenFields: ['jwksUri'] }] },
      client: { jwksUri: 'https://example.com/jwks.json' },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    expect(res.body.retiringSecretHash).toStrictEqual(hashSecret(client.secret as string));
    expect(res.body.jwksUri).toBeUndefined();
  });

  test('Retiring with a missing value does not rotate', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    // As sent by a caller that passes an undefined retiringSecret
    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Parameters', parameter: [{ name: 'retiringSecret' }] } satisfies Parameters);
    expect(res).toHaveStatus(400);
    expect(await clientCredentials(client, client.secret)).toBe(200);
  });

  test('Only one secret can be provided', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const res = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'secret', valueString: client.secret },
          { name: 'retiringSecret', valueString: client.secret },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(400);
    expect(res.body.issue?.[0]?.code).toStrictEqual('invalid');
  });

  test('Revoke retiring secret without its value', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    });

    const rotate = (parameter: Parameters['parameter']): request.Test =>
      request(app)
        .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('X-Medplum', 'extended')
        .send({ resourceType: 'Parameters', parameter } satisfies Parameters);

    const res = await rotate([]);
    expect(res).toHaveStatus(200);
    expect(await clientCredentials(client, client.secret)).toBe(200);

    const res2 = await rotate([{ name: 'revokeRetiring', valueBoolean: true }]);
    expect(res2).toHaveStatus(200);
    expect(res2.body.secret).toBeUndefined();
    expect(res2.body.retiringSecretHash).toBeUndefined();
    expect(res2.body.retiringSecretExpires).toBeUndefined();
    expect(await clientCredentials(client, client.secret)).toBe(400);
    expect(await clientCredentials(client, res.body.secret)).toBe(200);
  });

  test('Rotating without a secret is forbidden when the policy hides the secret', async () => {
    const { client, accessToken } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
      accessPolicy: { resource: [{ resourceType: 'ClientApplication', hiddenFields: ['secretHash'] }] },
    });

    for (const parameter of [[], [{ name: 'revokeRetiring', valueBoolean: true }]]) {
      const res = await request(app)
        .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Parameters', parameter } satisfies Parameters);
      expect(res).toHaveStatus(403);
    }
    expect(await clientCredentials(client, client.secret)).toBe(200);
  });
});

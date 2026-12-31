// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType, createReference } from '@medplum/core';
import type { ClientApplication, Parameters } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { createTestProject } from '../../test.setup';

describe('ClientApplication $rotate-secret', () => {
  const app = express();

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Secret can be changed directly', async () => {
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
      .send({ ...client, secret: 'foo' } satisfies ClientApplication);
    expect(res).toHaveStatus(200);
    const updated = res.body as ClientApplication;
    expect(updated.secret).toEqual('foo');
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
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'secret', valueString: client.secret }],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    const updated = res.body as ClientApplication;
    expect(updated.secret).toBeDefined();
    expect(updated.secret).not.toStrictEqual(client.secret);
    expect(updated.retiringSecret).toStrictEqual(client.secret);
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
    expect(updated.secret).toBeDefined();
    expect(updated.secret).not.toStrictEqual(client.secret);
    expect(updated.retiringSecret).toStrictEqual(client.secret);

    const res2 = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'retiringSecret', valueString: updated.retiringSecret }],
      } satisfies Parameters);
    expect(res2).toHaveStatus(200);
    const retired = res2.body as ClientApplication;
    expect(retired.secret).toStrictEqual(updated.secret);
    expect(retired.retiringSecret).toBeUndefined();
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
    expect(res2.body.secret).toStrictEqual(shared.client.secret);
    expect(res2.body.retiringSecret).toBeUndefined();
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
    expect(res2.body.secret).toStrictEqual(other.client.secret);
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
    expect(res.body.retiringSecret).toStrictEqual(client.secret);
    expect(res.body.jwksUri).toBeUndefined();
  });

  test('Secret must be provided', async () => {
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
        parameter: [],
      } satisfies Parameters);
    expect(res).toHaveStatus(400);
    expect(res.body.issue?.[0]?.code).toStrictEqual('invalid');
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
});

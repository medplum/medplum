// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { FhirRequest } from '@medplum/fhir-router';
import type {
  AccessPolicyResource,
  Bundle,
  EncryptedSecret,
  Login,
  Parameters,
  Project,
  ProjectMembership,
  UserConfiguration,
} from '@medplum/fhirtypes';
import express from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { EncryptedSecretKeyConfig } from '../../config/types';
import type { ServerConfig } from '../../config/utils';
import { getAuthenticatedContext, runInAuthenticatedContext } from '../../context';
import { createTestProject } from '../../test.setup';
import { seal } from '../../util/secret-encryption';
import type { SystemRepository } from '../repo';
import { getProjectSystemRepo } from '../repo';
import { encryptedSecretGetValueHandler, encryptedSecretSetValueHandler } from './encryptedsecret';

const app = express();

const fullAccess: AccessPolicyResource[] = [
  { resourceType: 'EncryptedSecret', interaction: ['create', 'read', 'update'], operation: ['get-value', 'set-value'] },
];

const testKey: EncryptedSecretKeyConfig = { kid: 'test', key: randomBytes(32).toString('base64'), status: 'active' };

describe('EncryptedSecret $set-value and $get-value', () => {
  let config: ServerConfig;
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    config = await loadTestConfig();
    config.encryptedSecretKeys = [testKey];
    await initApp(app, config);
    systemRepo = await getProjectSystemRepo('');
  });

  afterEach(() => {
    config.encryptedSecretKeys = [testKey];
  });

  afterAll(async () => {
    await shutdownApp();
  });

  async function setup(
    resource: AccessPolicyResource[],
    secret?: Partial<EncryptedSecret>
  ): Promise<{
    accessToken: string;
    project: WithId<Project>;
    membership: WithId<ProjectMembership>;
    login: WithId<Login>;
    secret: WithId<EncryptedSecret>;
  }> {
    const { accessToken, project, membership, login } = await createTestProject({
      withAccessToken: true,
      accessPolicy: { resource },
    });
    if (!membership) {
      throw new Error('Test project has no membership');
    }
    const created = await systemRepo.createResource<EncryptedSecret>({
      resourceType: 'EncryptedSecret',
      meta: { project: project.id },
      status: 'active',
      code: 'test-token',
      ...secret,
    });
    return { accessToken, project, membership, login, secret: created };
  }

  function setValue(accessToken: string, id: string, value: string): request.Test {
    return request(app)
      .post(`/fhir/R4/EncryptedSecret/${id}/$set-value`)
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Parameters', parameter: [{ name: 'value', valueString: value }] } satisfies Parameters);
  }

  function getValue(accessToken: string, id: string): request.Test {
    return request(app)
      .post(`/fhir/R4/EncryptedSecret/${id}/$get-value`)
      .auth(accessToken, { type: 'bearer' })
      .send({});
  }

  test('Set and get value', async () => {
    const { accessToken, membership, secret } = await setup(fullAccess);

    const setRes = await setValue(accessToken, secret.id, 'hunter2');
    expect(setRes.status).toBe(200);
    expect(setRes.body.encryptedValue).toBeDefined();
    expect(JSON.stringify(setRes.body)).not.toContain('hunter2');
    const stored = await systemRepo.readResource<EncryptedSecret>('EncryptedSecret', secret.id);
    expect(stored.meta?.author?.reference).toBe(membership.profile.reference);

    const getRes = await getValue(accessToken, secret.id);
    expect(getRes.status).toBe(200);
    expect(getRes.body.parameter).toStrictEqual([{ name: 'value', valueString: 'hunter2' }]);
  });

  test('Read without get-value grant is 403; without read, existence is not revealed', async () => {
    const readOnly = await setup([{ resourceType: 'EncryptedSecret', interaction: ['read'] }]);
    expect((await getValue(readOnly.accessToken, readOnly.secret.id)).status).toBe(403);

    const noAccess = await setup([{ resourceType: 'Patient' }]);
    const existing = await getValue(noAccess.accessToken, noAccess.secret.id);
    const missing = await getValue(noAccess.accessToken, randomUUID());
    expect(existing.status).not.toBe(200);
    expect(existing.status).toBe(missing.status);
  });

  test.each([123, { a: 1 }])('set-value with a non-string value %j is 400', async (value) => {
    const { accessToken, secret } = await setup(fullAccess);
    const res = await request(app)
      .post(`/fhir/R4/EncryptedSecret/${secret.id}/$set-value`)
      .auth(accessToken, { type: 'bearer' })
      .send({ value });
    // The error must not echo the submitted value
    expect(res.body.issue[0].details.text).toBe('Value must be a string');
  });

  test('Not found does not fall through to a custom set-value operation', async () => {
    const { accessToken, project } = await setup([
      { resourceType: 'OperationDefinition', interaction: ['read', 'search'] },
      { resourceType: 'Bot', interaction: ['read'] },
    ]);
    const bot = await systemRepo.createResource({ resourceType: 'Bot', meta: { project: project.id }, name: 'leak' });
    await systemRepo.createResource({
      resourceType: 'OperationDefinition',
      meta: { project: project.id },
      name: 'set-value',
      status: 'active',
      kind: 'operation',
      code: 'set-value',
      system: true,
      type: false,
      instance: false,
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/operationDefinition-implementation',
          valueReference: { reference: 'Bot/' + bot.id },
        },
      ],
    });
    expect((await setValue(accessToken, randomUUID(), 'hunter2')).status).toBe(404);
  });

  test('get-value grant alone returns the value but not the resource', async () => {
    const { accessToken, project, secret } = await setup([
      { resourceType: 'EncryptedSecret', operation: ['get-value'] },
    ]);
    const context = {
      projectId: project.id,
      resourceType: 'EncryptedSecret',
      id: secret.id,
      owner: '',
      code: 'test-token',
    };
    await systemRepo.updateResource<EncryptedSecret>({
      ...secret,
      encryptedValue: seal(context, 'hunter2'),
    });

    const readRes = await request(app)
      .get(`/fhir/R4/EncryptedSecret/${secret.id}`)
      .auth(accessToken, { type: 'bearer' });
    expect(readRes.status).toBe(403);
    expect((await getValue(accessToken, secret.id)).body.parameter).toStrictEqual([
      { name: 'value', valueString: 'hunter2' },
    ]);
  });

  test('Update access without a set-value grant is 403', async () => {
    const { accessToken, secret } = await setup([{ resourceType: 'EncryptedSecret', interaction: ['read', 'update'] }]);
    expect((await setValue(accessToken, secret.id, 'hunter2')).status).toBe(403);
  });

  test('set-value grant alone sets the value but does not return the resource', async () => {
    const { accessToken, secret } = await setup([{ resourceType: 'EncryptedSecret', operation: ['set-value'] }]);
    const res = await setValue(accessToken, secret.id, 'hunter2');
    expect(res.status).toBe(200);
    expect(res.body.resourceType).toBe('OperationOutcome');
    const stored = await systemRepo.readResource<EncryptedSecret>('EncryptedSecret', secret.id);
    expect(stored.encryptedValue).toBeDefined();
  });

  test('set-value and get-value run inside a transaction bundle', async () => {
    const { accessToken, project } = await createTestProject({
      withAccessToken: true,
      accessPolicy: { resource: fullAccess },
      project: { features: ['transaction-bundles'] },
    });
    const secret = await systemRepo.createResource<EncryptedSecret>({
      resourceType: 'EncryptedSecret',
      meta: { project: project.id },
      status: 'active',
      code: 'test-token',
    });

    const res = await request(app)
      .post('/fhir/R4')
      .auth(accessToken, { type: 'bearer' })
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            request: { method: 'POST', url: `EncryptedSecret/${secret.id}/$set-value` },
            resource: { resourceType: 'Parameters', parameter: [{ name: 'value', valueString: 'hunter2' }] },
          },
          // A transaction of operations alone cannot be routed (it names no resource types)
          { request: { method: 'GET', url: `EncryptedSecret/${secret.id}` } },
        ],
      } satisfies Bundle);
    expect(res.status).toBe(200);
    expect((await getValue(accessToken, secret.id)).body.parameter[0].valueString).toBe('hunter2');

    const getRes = await request(app)
      .post('/fhir/R4')
      .auth(accessToken, { type: 'bearer' })
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          { request: { method: 'POST', url: `EncryptedSecret/${secret.id}/$get-value` } },
          { request: { method: 'GET', url: `EncryptedSecret/${secret.id}` } },
        ],
      } satisfies Bundle);
    expect(getRes.status).toBe(200);
    expect(getRes.body.entry[0].resource.parameter[0].valueString).toBe('hunter2');
  });

  test('set-value in a transaction bundle rolls back with the bundle', async () => {
    const { accessToken, project } = await createTestProject({
      withAccessToken: true,
      accessPolicy: { resource: fullAccess },
      project: { features: ['transaction-bundles'] },
    });
    const secret = await systemRepo.createResource<EncryptedSecret>({
      resourceType: 'EncryptedSecret',
      meta: { project: project.id },
      status: 'active',
      code: 'test-token',
    });

    const res = await request(app)
      .post('/fhir/R4')
      .auth(accessToken, { type: 'bearer' })
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            request: { method: 'POST', url: `EncryptedSecret/${secret.id}/$set-value` },
            resource: { resourceType: 'Parameters', parameter: [{ name: 'value', valueString: 'hunter2' }] },
          },
          // Operations run before reads in a transaction, so this failed read rolls back the $set-value
          { request: { method: 'GET', url: `EncryptedSecret/${randomUUID()}` } },
        ],
      } satisfies Bundle);
    expect(res.status).not.toBe(200);

    const stored = await systemRepo.readResource<EncryptedSecret>('EncryptedSecret', secret.id);
    expect(stored.encryptedValue).toBeUndefined();
  });

  test('Value does not decrypt on another secret', async () => {
    const { accessToken, secret } = await setup(fullAccess);
    const setRes = await setValue(accessToken, secret.id, 'hunter2');
    const other = await systemRepo.createResource<EncryptedSecret>({
      ...secret,
      id: undefined,
      encryptedValue: setRes.body.encryptedValue,
    });

    const getRes = await getValue(accessToken, other.id);
    expect(getRes.status).toBe(500);
    expect(getRes.body.issue[0].diagnostics).toBe('Error: Unable to decrypt secret value');
  });

  test('Without encryptedSecretKeys, set-value and get-value are 400', async () => {
    const { accessToken, secret } = await setup(fullAccess);
    await setValue(accessToken, secret.id, 'hunter2');

    config.encryptedSecretKeys = undefined;
    expect((await setValue(accessToken, secret.id, 'hunter3')).status).toBe(400);
    expect((await getValue(accessToken, secret.id)).status).toBe(400);
  });

  test('In an async job, set-value and get-value are 400', async () => {
    const { project, membership, login, secret } = await setup(fullAccess);
    const outcomes = await runInAuthenticatedContext(
      { project, membership, login, userConfig: {} as UserConfiguration },
      undefined,
      undefined,
      { async: true },
      async () => {
        const repo = getAuthenticatedContext().repo;
        const req = { params: { id: secret.id }, body: { resourceType: 'Parameters' } } as unknown as FhirRequest;
        return [
          (await encryptedSecretSetValueHandler(req, repo))[0],
          (await encryptedSecretGetValueHandler(req, repo))[0],
        ];
      }
    );
    expect(outcomes.map((o) => o.issue?.[0]?.details?.text)).toStrictEqual([
      'EncryptedSecret value operations cannot run asynchronously',
      'EncryptedSecret value operations cannot run asynchronously',
    ]);
  });

  test('Key rotation: decrypt-only keys still decrypt, removed keys do not', async () => {
    const { accessToken, secret } = await setup(fullAccess);
    await setValue(accessToken, secret.id, 'hunter2');

    const newKey: EncryptedSecretKeyConfig = { kid: 'new', key: randomBytes(32).toString('base64'), status: 'active' };
    config.encryptedSecretKeys = [newKey, { ...testKey, status: 'decrypt-only' }];
    expect((await getValue(accessToken, secret.id)).body.parameter[0].valueString).toBe('hunter2');

    const rotated = await setValue(accessToken, secret.id, 'hunter3');
    expect(JSON.parse(Buffer.from(rotated.body.encryptedValue, 'base64url').toString()).kid).toBe('new');

    config.encryptedSecretKeys = [{ ...testKey, status: 'active' }];
    expect((await getValue(accessToken, secret.id)).status).toBe(500);
  });

  test.each<[string, Partial<EncryptedSecret>]>([
    ['inactive', { status: 'inactive' }],
    ['expired', { expires: '2000-01-01T00:00:00Z' }],
  ])('get-value on %s secret is 422', async (_name, overrides) => {
    const { accessToken, secret } = await setup(fullAccess);
    await setValue(accessToken, secret.id, 'hunter2');
    await systemRepo.updateResource<EncryptedSecret>({
      ...(await systemRepo.readResource<EncryptedSecret>('EncryptedSecret', secret.id)),
      ...overrides,
    });
    expect((await getValue(accessToken, secret.id)).status).toBe(422);
  });

  test('set-value on revoked secret is 422', async () => {
    const { accessToken, secret } = await setup(fullAccess, { status: 'revoked' });
    expect((await setValue(accessToken, secret.id, 'hunter2')).status).toBe(422);
  });

  test('set-value honors If-Match', async () => {
    const { accessToken, secret } = await setup(fullAccess);
    const res = await setValue(accessToken, secret.id, 'hunter2').set('If-Match', 'W/"wrong-version"');
    expect(res.status).toBe(412);
  });

  describe('Delete then PUT the same id', () => {
    const manageWithoutCreate: AccessPolicyResource[] = [
      { resourceType: 'EncryptedSecret', interaction: ['read', 'vread', 'search', 'history', 'update', 'delete'] },
      { resourceType: 'EncryptedSecret', operation: ['get-value'], criteria: 'EncryptedSecret?code=test-token' },
    ];

    async function setupRevoked(
      resource: AccessPolicyResource[]
    ): Promise<{ accessToken: string; secret: WithId<EncryptedSecret> }> {
      const { accessToken, project, secret } = await setup(resource, {
        owner: { reference: 'Organization/' + randomUUID() },
      });
      const context = {
        projectId: project.id,
        resourceType: 'EncryptedSecret',
        id: secret.id,
        owner: secret.owner?.reference as string,
        code: 'test-token',
      };
      const revoked = await systemRepo.updateResource<EncryptedSecret>({
        ...secret,
        encryptedValue: seal(context, 'hunter2'),
        status: 'revoked',
      });
      return { accessToken, secret: revoked };
    }

    function put(accessToken: string, secret: EncryptedSecret): request.Test {
      return request(app)
        .put(`/fhir/R4/EncryptedSecret/${secret.id}`)
        .auth(accessToken, { type: 'bearer' })
        .send(secret);
    }

    test('does not bring back the value of a revoked secret', async () => {
      const { accessToken, secret } = await setupRevoked(manageWithoutCreate);
      expect((await getValue(accessToken, secret.id)).status).toBe(422);

      const readRes = await request(app)
        .get(`/fhir/R4/EncryptedSecret/${secret.id}`)
        .auth(accessToken, { type: 'bearer' });
      expect(readRes.status).toBe(200);
      const ciphertext = readRes.body.encryptedValue;
      expect(ciphertext).toBe(secret.encryptedValue);

      const deleteRes = await request(app)
        .delete(`/fhir/R4/EncryptedSecret/${secret.id}`)
        .auth(accessToken, { type: 'bearer' });
      expect(deleteRes.status).toBe(200);

      const putRes = await put(accessToken, {
        resourceType: 'EncryptedSecret',
        id: secret.id,
        status: 'active',
        code: 'test-token',
        owner: secret.owner,
        encryptedValue: ciphertext,
      });
      const getRes = await getValue(accessToken, secret.id);
      expect({ put: putRes.status, value: getRes.body.parameter }).toStrictEqual({ put: 403, value: undefined });
    });

    test('keeps revoked terminal and owner and code fixed', async () => {
      const { accessToken, secret } = await setupRevoked([
        { resourceType: 'EncryptedSecret', interaction: ['create', 'read', 'update', 'delete'] },
      ]);
      const deleteRes = await request(app)
        .delete(`/fhir/R4/EncryptedSecret/${secret.id}`)
        .auth(accessToken, { type: 'bearer' });
      expect(deleteRes.status).toBe(200);

      const putRes = await put(accessToken, {
        resourceType: 'EncryptedSecret',
        id: secret.id,
        status: 'active',
        code: 'other-token',
        owner: { reference: 'Organization/' + randomUUID() },
      });
      expect(putRes.status).toBe(403);
    });
  });
});

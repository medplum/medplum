// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType } from '@medplum/core';
import type { Binary, Bot } from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import stream from 'node:stream';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { registerNew } from '../../auth/register';
import type * as AwsDeploy from '../../cloud/aws/deploy';
import { DEFAULT_LAMBDA_TIMEOUT } from '../../cloud/aws/deploy';
import { loadTestConfig } from '../../config/loader';
import * as storage from '../../storage/loader';
import type { BinaryStorage } from '../../storage/types';
import { createTestProject, getSuperAdminAccessToken, withTestContext } from '../../test.setup';
import * as streamUtils from '../../util/streams';
import { getProjectSystemRepo } from '../repo';

const deployMocks = vi.hoisted(() => ({
  getLambdaTimeoutForBot: vi.fn(),
  deployLambda: vi.fn(),
}));

vi.mock('../../cloud/aws/deploy', async (importOriginal) => {
  const actual = await importOriginal<typeof AwsDeploy>();
  return {
    ...actual,
    getLambdaTimeoutForBot: deployMocks.getLambdaTimeoutForBot,
    deployLambda: deployMocks.deployLambda,
  };
});

const MOCK_PRESIGNED_URL = 'https://example.com/presigned';

class MockBinaryStorage {
  getPresignedUrl(): string {
    return MOCK_PRESIGNED_URL;
  }

  writeBinary(): Promise<void> {
    return Promise.resolve();
  }

  readBinary(): Promise<stream.Readable> {
    return Promise.resolve(new stream.Readable());
  }
}

const app = express();
let accessToken: string;
let projectId: string;

describe('Deploy', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    const result = await createTestProject({ withAccessToken: true, membership: { admin: true } });
    accessToken = result.accessToken;
    projectId = result.project.id;
  });

  beforeEach(() => {
    deployMocks.getLambdaTimeoutForBot.mockResolvedValue(DEFAULT_LAMBDA_TIMEOUT);
    deployMocks.deployLambda.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('Deploy bot with executableCode attached', async () => {
    const code = `
    export async function handler() {
      console.log('input', input);
      return input;
    }
    `;

    const mockBinaryStorage = new MockBinaryStorage();
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(() => mockBinaryStorage as unknown as BinaryStorage);
    const binaryStorage = storage.getBinaryStorage();
    const readBinarySpy = vi.spyOn(binaryStorage, 'readBinary');

    const readStreamToStringSpy = vi
      .spyOn(streamUtils, 'readStreamToString')
      .mockImplementation(() => Promise.resolve(code));

    // Create Binary to serve as storage for code attachment
    const res1 = await request(app)
      .post(`/fhir/R4/Binary`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Binary',
        contentType: ContentType.JAVASCRIPT,
      } satisfies Binary);
    expect(res1).toHaveStatus(201);

    const binary = res1.body as Binary;

    // Step 2: Create a bot via admin endpoint (auto-creates ProjectMembership)
    const res2 = await request(app)
      .post(`/admin/projects/${projectId}/bot`)
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
      });
    expect(res2).toHaveStatus(201);

    const bot = res2.body as Bot;

    // Step 3: Update bot to attach executableCode
    const res2b = await request(app)
      .put(`/fhir/R4/Bot/${bot.id}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        ...bot,
        executableCode: { url: `Binary/${binary.id}` },
      });
    expect(res2b).toHaveStatus(200);

    // Step 4: Deploy the bot
    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);

    expect(readBinarySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Binary',
        contentType: ContentType.JAVASCRIPT,
      })
    );
    expect(readStreamToStringSpy).toHaveBeenCalledWith(expect.any(Object));
    expect(deployMocks.deployLambda).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        executableCode: expect.objectContaining({ url: expect.any(String) }),
      }),
      code
    );
  });

  test('Deploy bot with code parameter', async () => {
    const code = `
      export async function handler() {
        console.log('input', input);
        return input;
      }
      `;

    // Step 1: Create a bot via admin endpoint (auto-creates ProjectMembership)
    const res1 = await request(app)
      .post(`/admin/projects/${projectId}/bot`)
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
      });
    expect(res1).toHaveStatus(201);

    const bot = res1.body as Bot;

    // Step 2: Deploy the bot with code parameter
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        code,
      });
    expect(res2).toHaveStatus(200);
    expect(deployMocks.deployLambda).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        executableCode: expect.objectContaining({ url: expect.any(String) }),
      }),
      code
    );
  });

  test("Stores the code in the bot's project when a super admin deploys from another one", async () => {
    const superAdminToken = await getSuperAdminAccessToken();
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + superAdminToken)
      .send({ resourceType: 'Bot', meta: { project: projectId }, name: 'Test Bot', runtimeVersion: 'awslambda' });
    expect(res1).toHaveStatus(201);

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${res1.body.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + superAdminToken)
      .send({ code: 'exports.handler = async () => {};' });
    expect(res2).toHaveStatus(200);

    const systemRepo = await getProjectSystemRepo(projectId);
    const bot = await systemRepo.readResource<Bot>('Bot', res1.body.id);
    const binary = await systemRepo.readReference<Binary>({ reference: bot.executableCode?.url });
    expect(binary.meta?.project).toBe(projectId);
  });

  test('Deploy bot with missing code', async () => {
    // Step 1: Create a bot
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        code: `
        export async function handler() {
          console.log('input', input);
          return input;
        }
        `,
      });
    expect(res1).toHaveStatus(201);

    const bot = res1.body as Bot;

    // Step 2: Deploy the bot with missing code
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: '' });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0].details.text).toStrictEqual('Bot missing executable code');
  });

  test('Deploy bot without ProjectMembership returns warning', async () => {
    const code = `
      export async function handler() {
        console.log('input', input);
        return input;
      }
      `;

    // Step 1: Create a bot without a ProjectMembership
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        code,
      });
    expect(res1).toHaveStatus(201);

    const bot = res1.body as Bot;

    // Step 2: Deploy the bot — should succeed but include a warning about missing ProjectMembership
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code });
    expect(res2).toHaveStatus(200);
    expect(deployMocks.deployLambda).toHaveBeenCalled();

    // Verify the response includes both the OK status and the warning
    expect(res2.body.issue).toHaveLength(2);
    expect(res2.body.issue[0].severity).toBe('information');
    expect(res2.body.issue[0].details.text).toBe('All OK');
    expect(res2.body.issue[1].severity).toBe('warning');
    expect(res2.body.issue[1].code).toBe('business-rule');
    expect(res2.body.issue[1].details.text).toBe('Could not find ProjectMembership for Bot');
  });

  test('Deploy bot with runAsUser skips ProjectMembership check', async () => {
    const code = `
      export async function handler() {
        console.log('input', input);
        return input;
      }
      `;

    // Step 1: Create a bot with runAsUser enabled (no ProjectMembership needed)
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        runAsUser: true,
        code,
      });
    expect(res1).toHaveStatus(201);

    const bot = res1.body as Bot;

    // Step 2: Deploy the bot — should succeed without ProjectMembership since runAsUser is true
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        code,
      });
    expect(res2).toHaveStatus(200);
    expect(deployMocks.deployLambda).toHaveBeenCalled();

    // Verify no warning is returned since runAsUser bypasses the ProjectMembership check
    expect(res2.body.issue).toHaveLength(1);
    expect(res2.body.issue[0].severity).toBe('information');
    expect(res2.body.issue[0].details.text).toBe('All OK');
  });

  test('Bots not enabled', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Next, Alice creates a bot
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/bot')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toBe('Bot');
    expect(res2.body.id).toBeDefined();
    expect(res2.body.sourceCode).toBeDefined();

    // Try to deploy the bot
    // This should fail because bots are not enabled
    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${res2.body.id}/$deploy`)
      .set('Content-Type', ContentType.JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        code: `
        export async function handler() {
          console.log('input', input);
          return input;
        }
        `,
      });
    expect(res3).toHaveStatus(400);
    expect(res3.body.issue[0].details.text).toStrictEqual('Bots not enabled');
  });

  describe('Non-admin caller', () => {
    async function setupNonAdmin(botPolicy: { readonly?: boolean }): Promise<{ bot: WithId<Bot>; token: string }> {
      const { project, accessToken } = await createTestProject({
        withAccessToken: true,
        accessPolicy: { resource: [{ resourceType: 'Bot', ...botPolicy }, { resourceType: 'Binary' }] },
      });
      const systemRepo = await getProjectSystemRepo(project);
      const binary = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: project.id },
        contentType: ContentType.JAVASCRIPT,
      });
      const bot = await systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: project.id },
        name: 'Non-admin Bot',
        runtimeVersion: 'awslambda',
        runAsUser: true,
        timeout: DEFAULT_LAMBDA_TIMEOUT,
        executableCode: { contentType: ContentType.JAVASCRIPT, url: `Binary/${binary.id}` },
      });

      // Redeploying already-attached code performs no Bot write, so only the explicit check guards it
      vi.spyOn(storage, 'getBinaryStorage').mockImplementation(
        () => new MockBinaryStorage() as unknown as BinaryStorage
      );
      vi.spyOn(streamUtils, 'readStreamToString').mockResolvedValue('exports.handler = async function () {};');
      deployMocks.deployLambda.mockClear();
      return { bot, token: accessToken };
    }

    test('Non-admin caller is forbidden', async () => {
      // Without update permission on Bot -> 403 Forbidden
      const readonly = await setupNonAdmin({ readonly: true });
      const res1 = await request(app)
        .post(`/fhir/R4/Bot/${readonly.bot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + readonly.token)
        .send({});
      expect(res1).toHaveStatus(403);
      expect(deployMocks.deployLambda).not.toHaveBeenCalled();

      // Even with update permission on Bot, a non-admin is still 403 Forbidden
      const writable = await setupNonAdmin({});
      const res2 = await request(app)
        .post(`/fhir/R4/Bot/${writable.bot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + writable.token)
        .send({});
      expect(res2).toHaveStatus(403);
      expect(deployMocks.deployLambda).not.toHaveBeenCalled();
    });
  });
});

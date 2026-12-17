// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest, ContentType, createReference, getReferenceString, Operator, streamToBuffer } from '@medplum/core';
import type { AccessPolicy, Binary, Bot, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { ServerConfig } from '../../config/utils';
import { getBinaryStorage } from '../../storage/loader';
import { createTestProject } from '../../test.setup';
import type { Repository } from '../repo';
import { getGlobalSystemRepo, getProjectSystemRepo } from '../repo';

const app = express();

describe('Bot $init', () => {
  let config: ServerConfig;

  beforeAll(async () => {
    config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Require project admin', async () => {
    const { accessToken } = await createTestProject({ withAccessToken: true });
    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
      });
    expect(res2).toHaveStatus(403);
  });

  test('Missing both data and url', async () => {
    const { accessToken } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
    });
    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
        sourceCode: { title: 'missing data and url', contentType: ContentType.JAVASCRIPT },
      });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Invalid attachment: Missing data or url'));
  });

  test('Invalid base-64 data', async () => {
    const { accessToken } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
    });
    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
        sourceCode: { title: 'invalid base-64 data', contentType: ContentType.JAVASCRIPT, data: 'invalid-base64' },
      });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Invalid attachment: Invalid base64 data'));
  });

  test('Create new bot', async () => {
    const { project, accessToken } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
    });

    // Next, Alice creates a bot
    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toBe('Bot');
    expect(res2.body.id).toBeDefined();
    expect(res2.body.code).toBeUndefined();
    expect(res2.body.sourceCode).toBeDefined();
    expect(res2.body.executableCode).toBeUndefined();

    // Read the bot
    const res3 = await request(app)
      .get('/fhir/R4/Bot/' + res2.body.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.body.resourceType).toBe('Bot');
    expect(res3.body.id).toBe(res2.body.id);

    const systemRepo = getGlobalSystemRepo();
    const bot = await systemRepo.readResource<Bot>('Bot', res2.body.id);
    expect(bot.meta?.project).toBe(project.id);
    const binary = await systemRepo.readReference<Binary>({ reference: bot.sourceCode?.url });
    expect(binary.meta?.project).toBe(project.id);

    // Create bot with invalid name (should fail)
    const res4 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ foo: 'bar' });
    expect(res4).toHaveStatus(400);
  });

  test('Create bot with base-64 source code', async () => {
    const sourceCode = `
    export async function handler(medplum, event) {
      console.log(JSON.stringify(event));
      return event.input;
    }
    `;

    const executableCode = `
    exports.handler = async function (medplum, event) {
      console.log(JSON.stringify(event));
      return event.input;
    };
    `;

    const { project, accessToken, repo } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
      withRepo: true,
    });

    // Next, Alice creates a bot
    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
        sourceCode: {
          contentType: ContentType.TYPESCRIPT,
          title: 'index.ts',
          data: Buffer.from(sourceCode).toString('base64'),
        },
        executableCode: {
          contentType: ContentType.JAVASCRIPT,
          title: 'index.js',
          data: Buffer.from(executableCode).toString('base64'),
        },
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toBe('Bot');
    expect(res2.body.id).toBeDefined();
    expect(res2.body.code).toBeUndefined();
    expect(res2.body.sourceCode).toBeDefined();
    expect(res2.body.executableCode).toBeDefined();

    const sourceCodeCheck = await readBinaryContent(repo, extractBinaryId(res2.body.sourceCode.url));
    expect(sourceCodeCheck).toBe(sourceCode);

    const executableCodeCheck = await readBinaryContent(repo, extractBinaryId(res2.body.executableCode.url));
    expect(executableCodeCheck).toBe(executableCode);

    const systemRepo = getGlobalSystemRepo();
    const bot = await systemRepo.readResource<Bot>('Bot', res2.body.id);
    expect(bot.meta?.project).toBe(project.id);
    const sourceBinary = await systemRepo.readResource<Binary>('Binary', extractBinaryId(res2.body.sourceCode.url));
    expect(sourceBinary.meta?.project).toBe(project.id);
    const executableBinary = await systemRepo.readResource<Binary>(
      'Binary',
      extractBinaryId(res2.body.executableCode.url)
    );
    expect(executableBinary.meta?.project).toBe(project.id);
  });

  test('Applies Bot defaultAccessPolicies when no access policy is provided', async () => {
    const { project, accessToken } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
    });
    const systemRepo = await getProjectSystemRepo(project);
    const botPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      name: 'Default Bot Policy',
      resource: [{ resourceType: '*' }],
    });
    const customPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      name: 'Custom Bot Policy',
      resource: [{ resourceType: 'Patient' }],
    });
    await systemRepo.updateResource({
      ...project,
      defaultAccessPolicies: [{ profileType: 'Bot', accessPolicy: createReference(botPolicy) }],
    });

    const res1 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Default policy bot' });
    expect(res1).toHaveStatus(201);
    const membership1 = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: 'Bot/' + res1.body.id }],
    });
    expect(membership1?.accessPolicy?.reference).toBe(getReferenceString(botPolicy));

    const res2 = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Custom policy bot', accessPolicy: createReference(customPolicy) });
    expect(res2).toHaveStatus(201);
    const membership2 = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: 'Bot/' + res2.body.id }],
    });
    expect(membership2?.accessPolicy?.reference).toBe(getReferenceString(customPolicy));
  });

  test('Rejects a bot without an access policy when the project has no Bot default', async () => {
    const { project, accessToken } = await createTestProject({
      project: { defaultAccessPolicies: undefined },
      membership: { admin: true },
      withAccessToken: true,
    });
    const name = 'No policy bot ' + randomUUID();

    const res = await request(app)
      .post('/fhir/R4/Bot/$init')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('ProjectMembership must have an access policy');

    // The Bot is not created without its membership
    const systemRepo = await getProjectSystemRepo(project);
    await expect(
      systemRepo.searchOne<Bot>({
        resourceType: 'Bot',
        filters: [{ code: 'name', operator: Operator.EXACT, value: name }],
      })
    ).resolves.toBeUndefined();
  });
});

function extractBinaryId(url: string): string {
  return url.replace('http://localhost:8103/storage/', '').split('/')?.[0];
}

async function readBinaryContent(repo: Repository, binaryId: string): Promise<string> {
  const binary = await repo.readResource<Binary>('Binary', binaryId);
  const stream = await getBinaryStorage().readBinary(binary);
  const content = await streamToBuffer(stream);
  return content.toString();
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, sleep } from '@medplum/core';
import type { Bundle, ProjectMembership, UserConfiguration } from '@medplum/fhirtypes';
import type { Express } from 'express';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { inviteUser } from '../admin/invite';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import { getRateLimitRedis, getRedisRateLimiter } from '../redis';
import type { TestRedisConfig } from '../test.setup';
import { addTestUser, createTestProject, deleteRedisKeys } from '../test.setup';
import { FHIR_RATE_LIMIT_DURATION, FHIR_RATE_LIMIT_PROJECT_PREFIX, getActiveRateLimitKey } from './fhirquota';

describe('FHIR Rate Limits', () => {
  let app: Express;
  let config: ServerConfig;
  let rateLimitRedisConfig: TestRedisConfig;
  let accessToken: string;

  beforeAll(async () => {
    config = await loadTestConfig();
    rateLimitRedisConfig = config.rateLimitRedis as TestRedisConfig;
    expect(rateLimitRedisConfig).toBeDefined();
  });

  beforeEach(async () => {
    app = express();
    config.rateLimitsEnabled = true;
    config.defaultRateLimit = -1;
    rateLimitRedisConfig.keyPrefix = 'fhir-quota:';
  });

  afterEach(async () => {
    await deleteRedisKeys(getRateLimitRedis(), rateLimitRedisConfig.keyPrefix);
    expect(await shutdownApp()).toBeUndefined();
  });

  test('Blocks request that would exceed limit', async () => {
    config.defaultFhirQuota = 20;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    // Allow first request
    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);
    expect(res.get('ratelimit')).toStrictEqual('"fhirInteractions";r=0;t=60');

    // Block next request
    const res2 = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res2).toHaveStatus(429);
    expect(res2.get('ratelimit')).toStrictEqual('"fhirInteractions";r=0;t=60');
    expect(res2.body.extension).toContainEqual({
      url: 'https://medplum.com/fhir/StructureDefinition/rate-limit-reset',
      valueUnsignedInt: 60,
    });

    // Block subsequent request
    const res3 = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res3).toHaveStatus(429);
    expect(res3.get('ratelimit')).toStrictEqual('"fhirInteractions";r=0;t=60');
  });

  test('Blocks single too-expensive request', async () => {
    config.defaultFhirQuota = 1;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(429);
  });

  test('Allows requests when rate limits are disabled', async () => {
    config.rateLimitsEnabled = false;
    config.defaultFhirQuota = 1;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
    expect(res.get('ratelimit')).toBeUndefined();
  });

  test('Allows batch under limit', async () => {
    config.defaultFhirQuota = 1;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    const res = await request(app)
      .post('/fhir/R4/')
      .auth(accessToken, { type: 'bearer' })
      .send({
        resourceType: 'Bundle',
        type: 'batch',
        entry: [{ request: { method: 'GET', url: 'Patient' } }],
      });
    expect(res).toHaveStatus(200);
  });

  test('Blocks oversized transaction bundle', async () => {
    config.defaultFhirQuota = 1;
    await initApp(app, config);

    ({ accessToken } = await createTestProject({
      withAccessToken: true,
      project: { features: ['transaction-bundles'] },
    }));

    const res = await request(app)
      .post('/fhir/R4/')
      .auth(accessToken, { type: 'bearer' })
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{ request: { method: 'GET', url: 'Patient' } }, { request: { method: 'GET', url: 'Practitioner' } }],
      } satisfies Bundle);
    expect(res).toHaveStatus(429);
  });

  test('Reports multiple, in-progress rate limits', async () => {
    config.defaultFhirQuota = 500;
    config.defaultRateLimit = 100;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);
    expect(res.get('ratelimit')).toStrictEqual('"requests";r=99;t=60, "fhirInteractions";r=480;t=60');

    await sleep(1000);

    const res2 = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res2).toHaveStatus(200);
    expect(res2.get('ratelimit')).toStrictEqual('"requests";r=98;t=59, "fhirInteractions";r=460;t=59');
  });

  test('Successive blocks do not reset block timer', async () => {
    config.defaultFhirQuota = 1;
    config.defaultRateLimit = 100;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true }));

    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(429);
    expect(res.get('ratelimit')).toStrictEqual('"requests";r=99;t=60, "fhirInteractions";r=0;t=60');

    await sleep(2000);

    const res2 = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res2).toHaveStatus(429);
    expect(res2.get('ratelimit')).toStrictEqual('"requests";r=98;t=58, "fhirInteractions";r=0;t=58');
  });

  test('Respects Project setting override', async () => {
    config.defaultFhirQuota = 1;
    await initApp(app, config);

    ({ accessToken } = await createTestProject({
      withAccessToken: true,
      project: { systemSetting: [{ name: 'userFhirQuota', valueInteger: 1000 }] },
    }));

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
  });

  test('Respects ProjectMembership setting override', async () => {
    config.defaultFhirQuota = 1;
    await initApp(app, config);

    const { accessToken, repo, membership } = await createTestProject({
      membership: { admin: true },
      withAccessToken: true,
      withRepo: true,
      withClient: true,
      // Project fallback must not depend on the user's UserConfiguration override
      project: { systemSetting: [{ name: 'totalFhirQuota', valueInteger: 10_000 }] },
    });

    const userConfig = await repo.createResource<UserConfiguration>({
      resourceType: 'UserConfiguration',
      option: [{ id: 'fhirQuota', valueInteger: 1000 }],
    });
    await repo.updateResource<ProjectMembership>({
      ...membership,
      userConfiguration: createReference(userConfig),
    });

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);
  });

  test('Respects Project level limit', async () => {
    config.defaultFhirQuota = 100;
    await initApp(app, config);

    const { accessToken, project } = await createTestProject({
      withAccessToken: true,
      project: {
        systemSetting: [{ name: 'totalFhirQuota', valueInteger: 100 }],
      },
    });

    const email = `${randomUUID()}@example.com`;
    const password = randomUUID();
    await inviteUser({ project, resourceType: 'Practitioner', firstName: 'A.', lastName: 'Zee', email, password });

    const loginRes = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      scope: 'openid offline_access',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(loginRes).toHaveStatus(200);

    const tokenRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: loginRes.body.code,
      code_verifier: 'xyz',
    });
    expect(tokenRes).toHaveStatus(200);
    expect(tokenRes.body.access_token).toBeDefined();
    const otherToken = tokenRes.body.access_token;

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);

    const res2 = await request(app)
      .post('/fhir/R4/Patient')
      .auth(otherToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(429);
  });

  test('Tracks active consumer in sorted set after FHIR activity', async () => {
    config.defaultFhirQuota = 500;
    await initApp(app, config);
    const { accessToken, project, membership } = await createTestProject({ withAccessToken: true, withClient: true });

    // Make a FHIR request to trigger rate limit consumption
    const res = await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);

    // Check the active consumer sorted set for the current minute bucket
    const redis = getRateLimitRedis();
    const activeKey = getActiveRateLimitKey(project.id);
    const members = await redis.zrevrange(activeKey, 0, -1, 'WITHSCORES');

    // The membership should appear in the sorted set with a score > 0
    expect(members.length).toBeGreaterThanOrEqual(2); // [member, score] pairs
    expect(members).toContain(membership.id);
    const score = parseInt(members[members.indexOf(membership.id) + 1], 10);
    expect(score).toBeGreaterThan(0);
  });

  test('Tracks active consumer in next minute bucket for overlap', async () => {
    config.defaultFhirQuota = 500;
    await initApp(app, config);
    const { accessToken, project, membership } = await createTestProject({ withAccessToken: true, withClient: true });

    const res = await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);

    // Check that the next minute bucket also has the membership
    const redis = getRateLimitRedis();
    const nextBucket = Math.floor(Date.now() / 60_000) + 1;
    const nextKey = getActiveRateLimitKey(project.id, nextBucket);
    const members = await redis.zrevrange(nextKey, 0, -1, 'WITHSCORES');

    expect(members).toContain(membership.id);
  });

  test('Updates score when consumer makes additional requests', async () => {
    config.defaultFhirQuota = 500;
    await initApp(app, config);
    const { accessToken, project, membership } = await createTestProject({ withAccessToken: true, withClient: true });

    // First request
    await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();

    const redis = getRateLimitRedis();
    const activeKey = getActiveRateLimitKey(project.id);
    const firstMembers = await redis.zrevrange(activeKey, 0, -1, 'WITHSCORES');
    const firstScore = parseInt(firstMembers[firstMembers.indexOf(membership.id) + 1], 10);

    // Second request should increase the score
    await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();

    const secondMembers = await redis.zrevrange(activeKey, 0, -1, 'WITHSCORES');
    const secondScore = parseInt(secondMembers[secondMembers.indexOf(membership.id) + 1], 10);

    expect(secondScore).toBeGreaterThan(firstScore);
  });

  test('Active consumer set has TTL', async () => {
    config.defaultFhirQuota = 500;
    await initApp(app, config);
    const { accessToken, project } = await createTestProject({ withAccessToken: true });

    await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();

    const redis = getRateLimitRedis();
    const activeKey = getActiveRateLimitKey(project.id);
    const ttl = await redis.ttl(activeKey);

    // TTL should be set and <= 120 seconds
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  test('Tracks rate-limited user as active consumer', async () => {
    config.defaultFhirQuota = 20;
    await initApp(app, config);
    const { accessToken, project, membership } = await createTestProject({ withAccessToken: true, withClient: true });

    // Make a request that consumes the entire quota
    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);

    // Make another request that gets rate limited
    const res2 = await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();
    expect(res2).toHaveStatus(429);

    // The membership should still appear in the active set
    const redis = getRateLimitRedis();
    const activeKey = getActiveRateLimitKey(project.id);
    const members = await redis.zrevrange(activeKey, 0, -1);
    expect(members).toContain(membership.id);
  });

  test('Tracks own consumption of user rejected by Project level limit', async () => {
    config.defaultFhirQuota = 1000;
    await initApp(app, config);
    const { accessToken, project } = await createTestProject({
      withAccessToken: true,
      project: { systemSetting: [{ name: 'totalFhirQuota', valueInteger: 100 }] },
    });
    const other = await addTestUser(project);

    const res = await request(app)
      .post('/fhir/R4/Patient')
      .auth(accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res).toHaveStatus(201);

    const res2 = await request(app)
      .post('/fhir/R4/Patient')
      .auth(other.accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(429);

    // Scored by the user's own consumption, not the Project's
    const score = await getRateLimitRedis().zscore(getActiveRateLimitKey(project.id), other.membership.id);
    expect(score).toStrictEqual('100');
  });

  test('Does not charge Project for request rejected by user limit', async () => {
    config.defaultFhirQuota = 20;
    await initApp(app, config);
    const { accessToken, project } = await createTestProject({
      withAccessToken: true,
      project: { systemSetting: [{ name: 'totalFhirQuota', valueInteger: 1000 }] },
    });

    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);
    const res2 = await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();
    expect(res2).toHaveStatus(429);

    const projectLimiter = getRedisRateLimiter(
      getRateLimitRedis(),
      FHIR_RATE_LIMIT_PROJECT_PREFIX,
      1000,
      FHIR_RATE_LIMIT_DURATION
    );
    expect((await projectLimiter.get(project.id))?.consumedPoints).toStrictEqual(20);
  });

  test('Rejects over user limit when Project limit errors', async () => {
    config.defaultFhirQuota = 20;
    await initApp(app, config);
    const { accessToken } = await createTestProject({
      withAccessToken: true,
      project: { systemSetting: [{ name: 'totalFhirQuota', valueInteger: 1000 }] },
    });

    const res = await request(app).get('/fhir/R4/Patient?_count=20').auth(accessToken, { type: 'bearer' }).send();
    expect(res).toHaveStatus(200);

    const projectLimiter = getRedisRateLimiter(
      getRateLimitRedis(),
      FHIR_RATE_LIMIT_PROJECT_PREFIX,
      1000,
      FHIR_RATE_LIMIT_DURATION
    );
    const consumeSpy = vi.spyOn(projectLimiter, 'consume').mockRejectedValueOnce(new Error('Redis unavailable'));
    try {
      const res2 = await request(app).get('/fhir/R4/Patient').auth(accessToken, { type: 'bearer' }).send();
      expect(res2).toHaveStatus(429);
      expect(consumeSpy).toHaveBeenCalled();
    } finally {
      consumeSpy.mockRestore();
    }
  });
});

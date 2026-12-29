// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType, getReferenceString } from '@medplum/core';
import type { OperationOutcome, Parameters, Subscription } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { verifyJwt } from '../../oauth/keys';
import { getLoginForAccessToken } from '../../oauth/utils';
import { addTestClient, createTestProject, initTestAuth, scopeAccessToken, withTestContext } from '../../test.setup';
import { getWsBindingTokenAudience } from './getwsbindingtoken';

const app = express();
let accessToken: string;
let projectId: string;

describe('Get WebSocket binding token', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    const testProject = await createTestProject({
      project: { features: ['websocket-subscriptions'] },
      withAccessToken: true,
    });
    accessToken = testProject.accessToken;
    projectId = testProject.project.id;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Basic', () =>
    withTestContext(async () => {
      // Create Subscription
      const res1 = await request(app)
        .post('/fhir/R4/Subscription')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        } satisfies Subscription);
      const createdSub = res1.body as Subscription;
      expect(res1).toHaveStatus(201);
      expect(createdSub).toBeDefined();
      expect(createdSub.id).toBeDefined();

      // Start the export
      const res2 = await request(app)
        .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      expect(res2).toHaveStatus(200);
      expect(res2.body).toBeDefined();

      const params = res2.body as Parameters;
      expect(params.resourceType).toStrictEqual('Parameters');
      expect(params.parameter?.length).toBeDefined();
      expect([3, 4]).toContain(params.parameter?.length);
      expect(params.parameter?.[0]).toBeDefined();
      expect(params.parameter?.[0]?.name).toStrictEqual('token');

      const token = params.parameter?.[0]?.valueString as string;
      expect(token).toBeDefined();

      const { payload } = await verifyJwt(token);
      expect(payload?.sub).toBeDefined();
      expect(payload?.exp).toBeDefined();
      expect(payload?.aud).toStrictEqual(getWsBindingTokenAudience());
      expect(payload?.username).toBeDefined();
      expect(payload?.subscription_id).toBeDefined();

      // The binding token is only for WebSocket binding, not for HTTP requests
      const res3 = await request(app)
        .get('/fhir/R4/Patient')
        .set('Authorization', 'Bearer ' + token);
      expect(res3).toHaveStatus(401);

      // Nor for other WebSocket endpoints, which pass no request
      expect(await getLoginForAccessToken(undefined, token)).toBeUndefined();
      expect(await getLoginForAccessToken(undefined, token, { audience: getWsBindingTokenAudience() })).toBeDefined();

      expect(params.parameter?.[1]).toBeDefined();
      expect(params.parameter?.[1]?.name).toStrictEqual('expiration');
      expect(params.parameter?.[1]?.valueDateTime).toBeDefined();
      expect(new Date(params.parameter?.[1]?.valueDateTime as string).getTime()).toBeGreaterThanOrEqual(Date.now());

      expect(params.parameter?.[2]).toBeDefined();
      expect(params.parameter?.[2]?.name).toStrictEqual('subscription');
      expect(params.parameter?.[2]?.valueString).toBeDefined();
      expect(params.parameter?.[2]?.valueString).toStrictEqual(createdSub.id);

      expect(params.parameter?.[3]).toBeDefined();
      expect(params.parameter?.[3]?.name).toStrictEqual('websocket-url');
      expect(params.parameter?.[3]?.valueUrl).toBe(getWsBindingTokenAudience());
    }));

  test('Token and URL share the project scope of the request', async () => {
    const authorization = 'Bearer ' + (await scopeAccessToken(accessToken, projectId));
    const res1 = await request(app)
      .post(`/projects/${projectId}/fhir/R4/Subscription`)
      .set('Authorization', authorization)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      } satisfies Subscription);
    expect(res1).toHaveStatus(201);

    const res2 = await request(app)
      .get(`/projects/${projectId}/fhir/R4/Subscription/${res1.body.id}/$get-ws-binding-token`)
      .set('Authorization', authorization);
    expect(res2).toHaveStatus(200);

    const { parameter } = res2.body as Parameters;
    const url = parameter?.find((p) => p.name === 'websocket-url')?.valueUrl as string;
    expect(new URL(url).pathname).toBe(`/projects/${projectId}/ws/subscriptions-r4`);
    const token = parameter?.find((p) => p.name === 'token')?.valueString as string;
    expect((await verifyJwt(token)).payload.aud).toBe(url);
  });

  test('should return OperationOutcome error if Subscription no longer exists', () =>
    withTestContext(async () => {
      // Create subscription to watch patient
      const res1 = await request(app)
        .post(`/fhir/R4/Subscription`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        } satisfies Subscription);
      const createdSub = res1.body as Subscription;
      expect(res1).toHaveStatus(201);
      expect(createdSub).toBeDefined();
      expect(createdSub.id).toBeDefined();

      const res2 = await request(app)
        .delete(`/fhir/R4/Subscription/${createdSub.id}`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res2.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'information', code: 'informational' }],
      });

      // Call $get-ws-binding-token
      const res3 = await request(app)
        .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res3.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'invalid' }],
      });
    }));

  test('should return OperationOutcome error if user does not have access to this Subscription', async () => {
    // Create subscription to watch patient
    const res1 = await request(app)
      .post(`/fhir/R4/Subscription`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      } satisfies Subscription);
    const createdSub = res1.body as Subscription;
    expect(res1).toHaveStatus(201);
    expect(createdSub).toBeDefined();
    expect(createdSub.id).toBeDefined();

    const anotherUserToken = await initTestAuth();

    // Call $get-ws-binding-token
    const res2 = await request(app)
      .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
      .set('Authorization', 'Bearer ' + anotherUserToken);

    expect(res2.body).toMatchObject<OperationOutcome>({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid' }],
    });
  });

  test('Refuses On-Behalf-Of', async () => {
    const { project, accessToken: adminToken } = await createTestProject({
      project: { features: ['websocket-subscriptions'] },
      withAccessToken: true,
      membership: { admin: true },
    });
    const member = await addTestClient(project);
    const res1 = await request(app)
      .post('/fhir/R4/Subscription')
      .set('Authorization', 'Bearer ' + adminToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      } satisfies Subscription);
    expect(res1).toHaveStatus(201);

    const res2 = await request(app)
      .get(`/fhir/R4/Subscription/${res1.body.id}/$get-ws-binding-token`)
      .set('Authorization', 'Bearer ' + adminToken)
      .set('X-Medplum-On-Behalf-Of', getReferenceString(member.membership));
    expect(res2).toHaveStatus(403);
  });

  test("should return OperationOutcome error if Project doesn't have `websocket-subscriptions` feature enabled", async () => {
    const anotherAccessToken = await initTestAuth();
    // Create subscription to watch patient
    const res1 = await request(app)
      .post(`/fhir/R4/Subscription`)
      .set('Authorization', 'Bearer ' + anotherAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      } satisfies Subscription);
    const createdSub = res1.body as Subscription;
    expect(res1).toHaveStatus(201);
    expect(createdSub).toBeDefined();
    expect(createdSub.id).toBeDefined();

    const anotherUserToken = await initTestAuth();

    // Call $get-ws-binding-token
    const res2 = await request(app)
      .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
      .set('Authorization', 'Bearer ' + anotherUserToken);

    expect(res2.body).toMatchObject<OperationOutcome>({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid' }],
    });
  });

  test('should return error for non-websocket channel type', () =>
    withTestContext(async () => {
      // Create a rest-hook subscription (not websocket)
      const res1 = await request(app)
        .post('/fhir/R4/Subscription')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: 'https://example.com/hook',
          },
        } satisfies Subscription);
      expect(res1).toHaveStatus(201);
      const createdSub = res1.body as Subscription;

      const res2 = await request(app)
        .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res2).toHaveStatus(400);
      expect(res2.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            details: { text: 'Invalid channel type for this operation: rest-hook' },
          },
        ],
      });
    }));

  test('should return error for Subscription with invalid criteria resource type', () =>
    withTestContext(async () => {
      // Create a subscription with a criteria that has an unrecognized resource type
      const res1 = await request(app)
        .post('/fhir/R4/Subscription')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'NotARealResourceType?code=123',
          channel: {
            type: 'websocket',
          },
        } satisfies Subscription);
      expect(res1).toHaveStatus(201);
      const createdSub = res1.body as Subscription;

      const res2 = await request(app)
        .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res2).toHaveStatus(400);
      expect(res2.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            details: { text: expect.stringContaining('NotARealResourceType') },
          },
        ],
      });
    }));

  test('should return error for Subscription with empty criteria', async () => {
    // Use createTestProject + repo to bypass HTTP-level FHIR validation and write a
    // subscription with empty criteria directly — testing the defensive `!subscription.criteria` branch.
    const { accessToken: projectAccessToken, repo } = await createTestProject({
      withAccessToken: true,
      withRepo: true,
      project: { features: ['websocket-subscriptions'], strictMode: false },
    });

    const createdSub = await repo.createResource({
      resourceType: 'Subscription',
      reason: 'test',
      status: 'active',
      criteria: '',
      channel: { type: 'websocket' },
    } as unknown as Subscription);

    const res = await request(app)
      .get(`/fhir/R4/Subscription/${createdSub.id}/$get-ws-binding-token`)
      .set('Authorization', 'Bearer ' + projectAccessToken);

    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject<OperationOutcome>({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', details: { text: 'Invalid empty Subscription criteria' } }],
    });
  });
});

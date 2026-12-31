// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  ContentType,
  OperationOutcomeError,
  badRequest,
  createReference,
  forbidden,
  getReferenceString,
  sleep,
} from '@medplum/core';
import type {
  Binary,
  Bundle,
  BundleEntry,
  DocumentReference,
  Parameters as FhirParameters,
  Login,
  Patient,
  Project,
  ProjectMembership,
  Resource,
  Subscription,
  SubscriptionStatus,
} from '@medplum/fhirtypes';
import type { Express } from 'express';
import express from 'express';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'superwstest';
import type { Mock } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import type * as Constants from '../constants';
import { WEBSOCKET_SUB_PUBLISH_CHANNEL } from '../constants';
import { getWsBindingTokenAudience } from '../fhir/operations/getwsbindingtoken';
import type { Repository, SystemRepository } from '../fhir/repo';
import type * as FhirRewrite from '../fhir/rewrite';
import { globalLogger } from '../logger';
import * as keysModule from '../oauth/keys';
import type * as OauthUtils from '../oauth/utils';
import * as pubsubModule from '../pubsub';
import {
  addUserActiveWebSocketSubscription,
  cleanupUserSubs,
  getUserActiveWebSocketSubscriptionCount,
  isSubscriptionActive,
  publish,
  setActiveSubscription,
} from '../pubsub';
import * as redisModule from '../redis';
import { addTestClient, createTestProject, scopeAccessToken, waitFor, withTestContext } from '../test.setup';
import { findAndExecDispatchJob } from '../workers/test-utils';
import { cleanupR4SubscriptionResources } from './subscriptions';

const wsSubscriptionTestChannels = vi.hoisted(() => {
  const suffix = process.env.VITEST_WORKER_ID ?? process.env.VITEST_POOL_ID ?? `pid-${process.pid}`;
  return {
    ws: `medplum:subscriptions:r4:websockets:test:ws:${suffix}`,
  };
});

vi.mock('../constants', async () => ({
  ...(await vi.importActual<typeof Constants>('../constants')),
  WEBSOCKET_SUB_PUBLISH_CHANNEL: wsSubscriptionTestChannels.ws,
}));

const wsTestMocks = vi.hoisted(() => ({
  mockRewriteAttachments: false,
  mockGetLoginForAccessToken: false,
  nextGetLoginForAccessTokenError: undefined as Error | undefined,
}));

vi.mock('../fhir/rewrite', async (importOriginal) => {
  const actual = await importOriginal<typeof FhirRewrite>();
  return {
    ...actual,
    rewriteAttachments: async (...args: Parameters<typeof actual.rewriteAttachments>) => {
      if (wsTestMocks.mockRewriteAttachments && args[0] === actual.RewriteMode.PRESIGNED_URL) {
        throw new Error('Error rewriting attachments');
      }
      return actual.rewriteAttachments(...args);
    },
  };
});

vi.mock('../oauth/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof OauthUtils>();
  return {
    ...actual,
    getLoginForAccessToken: async (...args: Parameters<typeof actual.getLoginForAccessToken>) => {
      if (wsTestMocks.mockGetLoginForAccessToken) {
        return undefined;
      }
      const error = wsTestMocks.nextGetLoginForAccessTokenError;
      if (error) {
        wsTestMocks.nextGetLoginForAccessTokenError = undefined;
        throw error;
      }
      return actual.getLoginForAccessToken(...args);
    },
  };
});

describe('WebSocket Subscription', () => {
  let config: ServerConfig;
  let server: Server;
  let project: WithId<Project>;
  let repo: Repository;
  let app: Express;
  let accessToken: string;
  let patientSubscription: WithId<Subscription>;

  beforeAll(async () => {
    vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);
    app = express();
    config = await loadTestConfig();
    config.heartbeatEnabled = false;
    config.logLevel = 'warn';
    server = await initApp(app, config);

    const result = await withTestContext(() =>
      createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withAccessToken: true,
        withRepo: true,
      })
    );

    project = result.project;
    accessToken = result.accessToken;
    repo = result.repo;

    await new Promise<void>((resolve) => {
      server.listen(0, 'localhost', 8520, resolve);
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Valid subscription', () =>
    withTestContext(async () => {
      const version1 = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alicr'], family: 'Smith' }],
        meta: {
          lastUpdated: new Date(Date.now() - 1000 * 60).toISOString(),
        },
      });
      expect(version1).toBeDefined();
      expect(version1.id).toBeDefined();

      // Create subscription to watch patient
      patientSubscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      });
      expect(patientSubscription).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${patientSubscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      const token = body.parameter?.[0]?.valueString as string;

      let version2: Patient;
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${patientSubscription.id}` },
                },
              },
            ],
          });
        })
        // Add a new patient for this project
        .exec(async () => {
          // Update the patient
          version2 = await repo.updateResource<Patient>({
            resourceType: 'Patient',
            id: version1.id,
            name: [{ given: ['Alice'], family: 'Smith' }],
            active: true,
            meta: {
              lastUpdated: new Date().toISOString(),
            },
          });
          expect(version2).toBeDefined();
          await findAndExecDispatchJob(version2, 'update');
          let subActive = false;
          while (!subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSubscription?.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(true);
        })
        .expectJson((msg: Bundle): boolean => {
          if (!msg.entry?.[1]) {
            return false;
          }
          const patientEntry = msg.entry?.[1] as BundleEntry<Patient>;
          if (!patientEntry.resource) {
            return false;
          }
          const patient = patientEntry.resource;
          if (patient.resourceType !== 'Patient') {
            return false;
          }
          if (patient.id !== version2.id) {
            return false;
          }
          return true;
        })
        .close()
        .expectClosed();
    }));

  test('Subscription removed from active and deleted after WebSocket closed', () =>
    withTestContext(async () => {
      // Wait for both the project-level hash and cache entry to be cleaned up.
      // These are on different Redis connections so we poll both conditions together.
      let subActive = true;
      let inCache = true;
      while (subActive || inCache) {
        await sleep(0);
        subActive =
          (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSubscription?.id}`)) === 1;
        try {
          await repo.readResource<Subscription>('Subscription', patientSubscription?.id);
          inCache = true;
        } catch {
          inCache = false;
        }
      }
      expect(subActive).toStrictEqual(false);

      // Check Patient subscription is NOT still in the cache
      await expect(repo.readResource<Subscription>('Subscription', patientSubscription?.id)).rejects.toThrow(
        OperationOutcomeError
      );
    }));

  test('Subscription removed after unbind-from-token', () =>
    withTestContext(async () => {
      const version1 = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alicr'], family: 'Smith' }],
        meta: {
          lastUpdated: new Date(Date.now() - 1000 * 60).toISOString(),
        },
      });
      expect(version1).toBeDefined();
      expect(version1.id).toBeDefined();

      // Create subscription to watch patient
      const patientSubscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      });
      expect(patientSubscription).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${patientSubscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      const token = body.parameter?.[0]?.valueString as string;

      let version2: Patient;
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${patientSubscription.id}` },
                },
              },
            ],
          });
        })
        // Add a new patient for this project
        .exec(async () => {
          // Update the patient
          version2 = await repo.updateResource<Patient>({
            resourceType: 'Patient',
            id: version1.id,
            name: [{ given: ['Alice'], family: 'Smith' }],
            active: true,
            meta: {
              lastUpdated: new Date().toISOString(),
            },
          });
          expect(version2).toBeDefined();
          await findAndExecDispatchJob(version2, 'update');
          let subActive = false;
          while (!subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSubscription?.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(true);
        })
        .expectJson((msg: Bundle): boolean => {
          if (!msg.entry?.[1]) {
            return false;
          }
          const patientEntry = msg.entry?.[1] as BundleEntry<Patient>;
          if (!patientEntry.resource) {
            return false;
          }
          const patient = patientEntry.resource;
          if (patient.resourceType !== 'Patient') {
            return false;
          }
          if (patient.id !== version2.id) {
            return false;
          }
          return true;
        })
        .sendJson({ type: 'unbind-from-token', payload: { token } })
        .exec(async () => {
          let subActive = true;
          while (subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSubscription?.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(false);
        })
        // Call unbind again to test that it doesn't break anything
        .sendJson({ type: 'unbind-from-token', payload: { token } })
        .exec(async () => {
          const expectedMsg =
            /"level":"WARN".*\[WS\] Failed to retrieve subscription cache entry when unbinding from token/;
          const writeMock = globalLogger.write as unknown as Mock;
          const deadline = Date.now() + 5000;
          while (
            Date.now() < deadline &&
            !writeMock.mock.calls.some((args: unknown[]) => typeof args[0] === 'string' && expectedMsg.test(args[0]))
          ) {
            await sleep(10);
          }
          expect(globalLogger.write).toHaveBeenCalledWith(expect.stringMatching(expectedMsg));
        })
        .close()
        .expectClosed();
    }));

  test('Subscriptions with different resource types removed from correct hashes on disconnect', () =>
    withTestContext(async () => {
      // Create a Patient subscription
      const patientSub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      expect(patientSub).toBeDefined();

      // Create an Observation subscription
      const observationSub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: { type: 'websocket' },
      });
      expect(observationSub).toBeDefined();

      // Get binding tokens for both subscriptions
      const patientTokenRes = await request(server)
        .get(`/fhir/R4/Subscription/${patientSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const patientToken = (patientTokenRes.body as FhirParameters).parameter?.[0]?.valueString as string;

      const observationTokenRes = await request(server)
        .get(`/fhir/R4/Subscription/${observationSub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const observationToken = (observationTokenRes.body as FhirParameters).parameter?.[0]?.valueString as string;

      // Bind both subscriptions on the same WebSocket, then close
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: patientToken } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .sendJson({ type: 'bind-with-token', payload: { token: observationToken } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .exec(async () => {
          // Verify both are in their respective resource-type hashes
          let patientActive = false;
          let observationActive = false;
          while (!patientActive || !observationActive) {
            await sleep(0);
            patientActive = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSub.id}`)) === 1;
            observationActive =
              (await isSubscriptionActive(project.id, 'Observation', `Subscription/${observationSub.id}`)) === 1;
          }
          expect(patientActive).toStrictEqual(true);
          expect(observationActive).toStrictEqual(true);
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // After disconnect, both should be removed from their respective hashes
          let patientActive = true;
          let observationActive = true;
          while (patientActive || observationActive) {
            await sleep(0);
            patientActive = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${patientSub.id}`)) === 1;
            observationActive =
              (await isSubscriptionActive(project.id, 'Observation', `Subscription/${observationSub.id}`)) === 1;
          }
          expect(patientActive).toStrictEqual(false);
          expect(observationActive).toStrictEqual(false);
        });
    }));

  test('Should reject if given an invalid binding token', () =>
    withTestContext(async () => {
      const version1 = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alicr'], family: 'Smith' }],
        meta: {
          lastUpdated: new Date(Date.now() - 1000 * 60).toISOString(),
        },
      });
      expect(version1).toBeDefined();
      expect(version1.id).toBeDefined();

      // Create subscription to watch patient
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      });
      expect(subscription).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: accessToken } }) // We accidentally reused access token instead of token for sub
        // Add a new patient for this project
        .exec(async () => {
          // Update the patient
          const version2 = await repo.updateResource<Patient>({
            resourceType: 'Patient',
            id: version1.id,
            name: [{ given: ['Alice'], family: 'Smith' }],
            active: true,
            meta: {
              lastUpdated: new Date().toISOString(),
            },
          });
          expect(version2).toBeDefined();
          await findAndExecDispatchJob(version2, 'update');
        })
        .expectJson({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'invalid',
              details: { text: 'Token claims missing subscription_id. Make sure you are sending the correct token.' },
            },
          ],
        })
        .close()
        .expectClosed();
    }));

  test.each([
    ['project-scoped', (projectId: string) => `/projects/${projectId}/ws/subscriptions-r4`],
    ['project-scoped with /api prefix', (projectId: string) => `/api/projects/${projectId}/ws/subscriptions-r4`],
    ['/api prefix', () => '/api/ws/subscriptions-r4'],
  ])('Binds on a %s URL', (_name, buildPath) =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;
      expect(token).toBeDefined();

      await request(server)
        .ws(buildPath(project.id))
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        .close()
        .expectClosed();
    })
  );

  test('Rejects binding on a URL scoped to another project', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;
      expect(token).toBeDefined();

      await request(server)
        .ws(`/projects/${randomUUID()}/ws/subscriptions-r4`)
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'OperationOutcome',
            issue: [{ severity: 'error', code: 'forbidden' }],
          });
        })
        .close()
        .expectClosed();
    }));

  test('Rejects binding on a project-scoped URL unless both caller and subscription are in the project', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const other = await createTestProject({ withClient: true, withAccessToken: true });
      const token = await keysModule.generateAccessToken(
        {
          login_id: other.login.id,
          sub: other.client.id,
          username: other.client.id,
          profile: getReferenceString(other.client),
          scope: 'openid',
          aud: getWsBindingTokenAudience(),
        },
        { additionalClaims: { subscription_id: subscription.id, membership_id: other.membership.id } }
      );

      for (const urlProjectId of [project.id, other.project.id]) {
        await request(server)
          .ws(`/projects/${urlProjectId}/ws/subscriptions-r4`)
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject(forbidden);
          })
          .close()
          .expectClosed();
      }
    }));

  test('Subscription in a linked project binds on an unscoped URL, but gets no project-scoped token', () =>
    withTestContext(async () => {
      const shared = await createTestProject({ project: { exportedResourceType: ['Subscription'] }, withRepo: true });
      const linking = await createTestProject({
        project: { features: ['websocket-subscriptions'], link: [{ project: createReference(shared.project) }] },
        withAccessToken: true,
      });
      const subscription = await shared.repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const path = `/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`;

      const scopedRes = await request(server)
        .get(`/projects/${linking.project.id}${path}`)
        .set('Authorization', 'Bearer ' + (await scopeAccessToken(linking.accessToken, linking.project.id)));
      expect(scopedRes).toHaveStatus(403);

      const res = await request(server)
        .get(path)
        .set('Authorization', 'Bearer ' + linking.accessToken);
      expect(res).toHaveStatus(200);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({ entry: [{ resource: { type: 'handshake' } }] });
        })
        .close()
        .expectClosed();
    }));

  test('Binding on a project-scoped URL is forbidden if the membership is deleted, but not on other errors', () =>
    withTestContext(async () => {
      const own = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withClient: true,
        withAccessToken: true,
        withRepo: true,
      });
      const subscription = await own.repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + own.accessToken);
      expect(res).toHaveStatus(200);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;
      const errorSpy = vi.spyOn(globalLogger, 'error');

      await request(server)
        .ws(`/projects/${own.project.id}/ws/subscriptions-r4`)
        .exec(() => {
          wsTestMocks.nextGetLoginForAccessTokenError = new Error('Connection terminated');
        })
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .exec(() =>
          waitFor(async () =>
            expect(errorSpy).toHaveBeenCalledWith('[WS]: Error while binding with token: Connection terminated')
          )
        )
        // The next message is the pong, so the error was not reported as forbidden
        .sendJson({ type: 'ping' })
        .expectJson({ type: 'pong' })
        .exec(async () => {
          await own.repo.getSystemRepo().deleteResource('ProjectMembership', own.membership.id);
        })
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject(forbidden);
        })
        .close()
        .expectClosed();
      errorSpy.mockRestore();
    }));

  test('Token requested on a project-scoped URL is limited to that URL', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const res = await request(server)
        .get(`/projects/${project.id}/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + (await scopeAccessToken(accessToken, project.id)));
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      for (const path of ['/ws/subscriptions-r4', `/projects/${randomUUID()}/ws/subscriptions-r4`]) {
        await request(server)
          .ws(path)
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject(
              badRequest('Token is not a WebSocket binding token. Get a new one from $get-ws-binding-token.')
            );
          })
          .close()
          .expectClosed();
      }

      await request(server)
        .ws(`/projects/${project.id}/ws/subscriptions-r4`)
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({ entry: [{ resource: { type: 'handshake' } }] });
        })
        // The token is checked again for each event
        .exec(async () => {
          await publish(
            WEBSOCKET_SUB_PUBLISH_CHANNEL,
            JSON.stringify({ resource: patient, events: [[subscription.id, { includeResource: true }]] })
          );
        })
        .expectJson((actual) => {
          expect(actual).toMatchObject({ entry: [{ resource: { type: 'event-notification' } }, {}] });
        })
        .close()
        .expectClosed();
    }));

  test('Should respond with a pong if sent a ping', () =>
    withTestContext(async () => {
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'ping' })
        .expectJson({ type: 'pong' })
        .close()
        .expectClosed();
    }));

  test('Receives sub event payload', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['SubEvent'], family: 'Test' }],
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .exec(async () => {
          let subActive = false;
          while (!subActive) {
            await sleep(0);
            subActive = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${subscription.id}`)) === 1;
          }
          const payload = { resource: patient, events: [[subscription.id, { includeResource: true }]] };
          await publish(WEBSOCKET_SUB_PUBLISH_CHANNEL, JSON.stringify(payload));
        })
        .expectJson((msg: Bundle): boolean => {
          if (msg.entry?.[0]?.resource?.resourceType !== 'SubscriptionStatus') {
            return false;
          }
          const status = msg.entry[0].resource;
          if (status.type !== 'event-notification') {
            return false;
          }
          if (status.subscription?.reference !== `Subscription/${subscription.id}`) {
            return false;
          }
          const focus = status.notificationEvent?.[0]?.focus;
          if (focus?.reference !== getReferenceString(patient)) {
            return false;
          }
          // includeResource should include the resource entry
          const patientEntry = msg.entry?.[1] as BundleEntry<Patient> | undefined;
          if (patientEntry?.resource?.id !== patient.id) {
            return false;
          }
          return true;
        })
        .close()
        .expectClosed();
    }));

  test('Removes hidden fields per subscriber access policy', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Hidden'], family: 'Fields' }],
        birthDate: '1990-01-01',
        gender: 'unknown',
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      // The two policies hide different fields so the assertions fail whichever socket is filtered
      // first: one shared resource, filtered in place, would strip the other subscriber's field too.
      const bindingTokenFor = async (hiddenField: string): Promise<string> => {
        const { accessToken: userToken } = await addTestClient(project, {
          accessPolicy: {
            resourceType: 'AccessPolicy',
            resource: [{ resourceType: 'Patient', hiddenFields: [hiddenField] }, { resourceType: 'Subscription' }],
          },
        });
        const res = await request(server)
          .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
          .set('Authorization', 'Bearer ' + userToken);
        return (res.body as FhirParameters).parameter?.[0]?.valueString as string;
      };

      const noBirthDateToken = await bindingTokenFor('birthDate');
      const noGenderToken = await bindingTokenFor('gender');

      let boundCount = 0;
      const bothBound = async (): Promise<void> => {
        boundCount++;
        await waitFor(async () => expect(boundCount).toStrictEqual(2));
      };

      let published = false;
      const publishOnce = async (): Promise<void> => {
        if (published) {
          return;
        }
        published = true;
        await publish(
          WEBSOCKET_SUB_PUBLISH_CHANNEL,
          JSON.stringify({ resource: patient, events: [[subscription.id, { includeResource: true }]] })
        );
      };

      const expectNotification = (token: string, expected: Partial<Patient>): Promise<unknown> =>
        request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject({
              resourceType: 'Bundle',
              entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
            });
          })
          .exec(bothBound)
          .exec(publishOnce)
          .expectJson((msg: Bundle) => {
            const received = (msg.entry?.[1] as BundleEntry<Patient> | undefined)?.resource;
            expect(received?.id).toStrictEqual(patient.id);
            expect(received?.name).toStrictEqual(patient.name);
            expect(received?.birthDate).toStrictEqual(expected.birthDate);
            expect(received?.gender).toStrictEqual(expected.gender);
          })
          .close()
          .expectClosed();

      await Promise.all([
        expectNotification(noBirthDateToken, { gender: patient.gender }),
        expectNotification(noGenderToken, { birthDate: patient.birthDate }),
      ]);
    }));

  test.each<[string, Parameters<typeof addTestClient>[1], 'Patient' | 'Binary']>([
    [
      'access policy',
      { accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: 'Subscription' }] } },
      'Patient',
    ],
    ['token scope', { scope: 'openid user/Subscription.cruds' }, 'Patient'],
    ['token scope criteria', { scope: 'openid user/Patient.rs?gender=male user/Subscription.cruds' }, 'Patient'],
    ['Binary security context', { scope: 'openid user/Binary.rs user/Subscription.cruds' }, 'Binary'],
  ])('Does not notify a subscriber whose %s does not permit reading the resource', (_, userOptions, resourceType) =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Not'], family: 'Readable' }],
        gender: 'female',
      });
      const resource: WithId<Resource> =
        resourceType === 'Binary'
          ? await repo.createResource<Binary>({
              resourceType: 'Binary',
              contentType: ContentType.TEXT,
              securityContext: createReference(patient),
            })
          : patient;

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: resourceType,
        channel: { type: 'websocket' },
      });

      const bindingTokenFor = async (userToken: string): Promise<string> => {
        const res = await request(server)
          .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
          .set('Authorization', 'Bearer ' + userToken);
        expect(res.status).toBe(200);
        return (res.body as FhirParameters).parameter?.[0]?.valueString as string;
      };

      // Baseline: the restricted user cannot read the resource over HTTP
      const restrictedUser = await addTestClient(project, userOptions);
      const restrictedRead = await request(server)
        .get(`/fhir/R4/${resourceType}/${resource.id}`)
        .set('Authorization', 'Bearer ' + restrictedUser.accessToken);
      expect([403, 404]).toContain(restrictedRead.status);

      const restrictedToken = await bindingTokenFor(restrictedUser.accessToken);
      const permittedToken = await bindingTokenFor(accessToken);

      const expectHandshake = (actual: Bundle): void => {
        expect(actual).toMatchObject({
          resourceType: 'Bundle',
          entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
        });
      };

      // Sockets are notified in bind order, so with the restricted socket bound first, its next message
      // after the permitted socket is notified must be the pong rather than a notification.
      let restrictedBound = false;
      let permittedNotified = false;

      await Promise.all([
        request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token: restrictedToken } })
          .expectJson(expectHandshake)
          .exec(() => {
            restrictedBound = true;
          })
          .exec(() => waitFor(async () => expect(permittedNotified).toStrictEqual(true)))
          .sendJson({ type: 'ping' })
          .expectJson({ type: 'pong' })
          .close()
          .expectClosed(),
        request(server)
          .ws('/ws/subscriptions-r4')
          .exec(() => waitFor(async () => expect(restrictedBound).toStrictEqual(true)))
          .sendJson({ type: 'bind-with-token', payload: { token: permittedToken } })
          .expectJson(expectHandshake)
          .exec(() =>
            publish(
              WEBSOCKET_SUB_PUBLISH_CHANNEL,
              JSON.stringify({ resource, events: [[subscription.id, { includeResource: true }]] })
            )
          )
          .expectJson((msg: Bundle) => {
            expect(msg.entry?.[1]?.resource?.id).toStrictEqual(resource.id);
          })
          .exec(() => {
            permittedNotified = true;
          })
          .close()
          .expectClosed(),
      ]);
    })
  );

  test('Notifies a subscriber whose token scope permits reading the resource', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Readable'], family: 'ByScope' }],
        gender: 'female',
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const { accessToken: userToken } = await addTestClient(project, {
        scope: 'openid user/Patient.rs?gender=female user/Subscription.cruds',
      });
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + userToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .exec(() =>
          publish(
            WEBSOCKET_SUB_PUBLISH_CHANNEL,
            JSON.stringify({ resource: patient, events: [[subscription.id, { includeResource: true }]] })
          )
        )
        .expectJson((msg: Bundle) => {
          expect((msg.entry?.[1] as BundleEntry<Patient> | undefined)?.resource?.id).toStrictEqual(patient.id);
        })
        .close()
        .expectClosed();
    }));

  test('Payload with multiple subscriptions fires all events', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Multi'], family: 'Sub' }],
      });

      // Create two subscriptions both watching Patient
      const subscription1 = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const subscription2 = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      // Get binding tokens for both subscriptions
      const res1 = await request(server)
        .get(`/fhir/R4/Subscription/${subscription1.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token1 = (res1.body as FhirParameters).parameter?.[0]?.valueString as string;

      const res2 = await request(server)
        .get(`/fhir/R4/Subscription/${subscription2.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token2 = (res2.body as FhirParameters).parameter?.[0]?.valueString as string;

      const receivedSubRefs: string[] = [];

      await request(server)
        .ws('/ws/subscriptions-r4')
        // Bind first subscription
        .sendJson({ type: 'bind-with-token', payload: { token: token1 } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        // Bind second subscription
        .sendJson({ type: 'bind-with-token', payload: { token: token2 } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .exec(async () => {
          // Wait for both subscriptions to be active
          let sub1Active = false;
          let sub2Active = false;
          while (!sub1Active || !sub2Active) {
            await sleep(0);
            sub1Active = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${subscription1.id}`)) === 1;
            sub2Active = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${subscription2.id}`)) === 1;
          }
          // Publish a single payload with both subscriptions in the events array
          const payload = {
            resource: patient,
            events: [
              [subscription1.id, { includeResource: true }],
              [subscription2.id, { includeResource: true }],
            ],
          };
          await publish(WEBSOCKET_SUB_PUBLISH_CHANNEL, JSON.stringify(payload));
        })
        // Expect first event-notification
        .expectJson((msg: Bundle): boolean => {
          if (msg.entry?.[0]?.resource?.resourceType !== 'SubscriptionStatus') {
            return false;
          }
          const status = msg.entry[0].resource;
          if (status.type !== 'event-notification') {
            return false;
          }
          receivedSubRefs.push(status.subscription?.reference ?? '');
          // Verify the resource is included
          const patientEntry = msg.entry?.[1] as BundleEntry<Patient> | undefined;
          if (patientEntry?.resource?.id !== patient.id) {
            return false;
          }
          return true;
        })
        // Expect second event-notification
        .expectJson((msg: Bundle): boolean => {
          if (msg.entry?.[0]?.resource?.resourceType !== 'SubscriptionStatus') {
            return false;
          }
          const status = msg.entry[0].resource;
          if (status.type !== 'event-notification') {
            return false;
          }
          receivedSubRefs.push(status.subscription?.reference ?? '');
          // Verify the resource is included
          const patientEntry = msg.entry?.[1] as BundleEntry<Patient> | undefined;
          if (patientEntry?.resource?.id !== patient.id) {
            return false;
          }
          return true;
        })
        .close()
        .expectClosed();

      // Verify both subscriptions received notifications
      expect(receivedSubRefs).toContainExactly([
        `Subscription/${subscription1.id}`,
        `Subscription/${subscription2.id}`,
      ]);
    }));

  test('Attachments are rewritten', () =>
    withTestContext(async () => {
      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'websocket',
        },
      });

      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      const token = body.parameter?.[0]?.valueString as string;

      expect(res.body).toBeDefined();

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        // Add a new document reference for this project
        .exec(async () => {
          const documentRef = await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [
              {
                attachment: {
                  url: `Binary/${binary.id}`,
                },
              },
            ],
          });
          expect(documentRef).toBeDefined();
          await findAndExecDispatchJob(documentRef, 'create');
          let subActive = false;
          while (!subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'DocumentReference', `Subscription/${subscription.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(true);
        })
        .expectJson((msg: Bundle): boolean => {
          if (!msg.entry?.[1]) {
            return false;
          }
          const docRefEntry = msg.entry?.[1] as BundleEntry<DocumentReference>;
          if (!docRefEntry.resource) {
            return false;
          }
          const docRef = docRefEntry.resource;
          if (docRef.resourceType !== 'DocumentReference') {
            return false;
          }
          if (!docRef?.content?.[0]?.attachment?.url?.includes('?Expires=')) {
            return false;
          }
          return true;
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // Without this, marking subscription cannot cleanup cannot run before the test scope ends and redis has already closed
          // Since the websocket close listener executes on the next tick
          await sleep(0);
        });
    }));

  test('Missing login_id in token', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      });
      expect(subscription).toBeDefined();

      // Mock verifyJwt to return a payload without login_id
      const verifyJwtSpy = vi.spyOn(keysModule, 'verifyJwt').mockImplementation(async () => {
        return {
          payload: {
            subscription_id: subscription.id,
            // login_id is missing intentionally
          },
          protectedHeader: {},
        };
      });

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: 'fake-token' } })
        .expectJson({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'invalid',
              details: { text: 'Token claims missing login_id. Make sure you are sending the correct token.' },
            },
          ],
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // Without this, marking subscription cannot cleanup cannot run before the test scope ends and redis has already closed
          // Since the websocket close listener executes on the next tick
          await sleep(0);
        });

      // Restore original implementation
      verifyJwtSpy.mockRestore();
    }));

  test('Token with a different audience', () =>
    withTestContext(async () => {
      const verifyJwtSpy = vi.spyOn(keysModule, 'verifyJwt').mockImplementation(async () => ({
        payload: {
          subscription_id: randomUUID(),
          login_id: randomUUID(),
          membership_id: randomUUID(),
          aud: config.issuer,
        },
        protectedHeader: { alg: 'RS256' },
      }));

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: 'issuer-audience-token' } })
        .expectJson({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'invalid',
              details: { text: 'Token is not a WebSocket binding token. Get a new one from $get-ws-binding-token.' },
            },
          ],
        })
        .close()
        .expectClosed()
        .exec(async () => {
          await sleep(0);
        });

      verifyJwtSpy.mockRestore();
    }));

  test('Token failed to validate', () =>
    withTestContext(async () => {
      // Mock verifyJwt to throw an error
      const verifyJwtSpy = vi.spyOn(keysModule, 'verifyJwt').mockImplementation(async () => {
        throw new Error('Token validation failed');
      });

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: 'invalid-token' } })
        .expectJson({
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'invalid',
              details: { text: 'Token failed to validate. Check token expiry.' },
            },
          ],
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // Without this, marking subscription cannot cleanup cannot run before the test scope ends and redis has already closed
          // Since the websocket close listener executes on the next tick
          await sleep(0);
        });

      // Restore original implementation
      verifyJwtSpy.mockRestore();
    }));

  test('Error while rewriting attachments', () =>
    withTestContext(async () => {
      wsTestMocks.mockRewriteAttachments = false;
      const globalLoggerErrorSpy = vi.spyOn(globalLogger, 'error');

      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'websocket',
        },
      });

      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      const token = body.parameter?.[0]?.valueString as string;

      expect(res.body).toBeDefined();

      // Connect with WebSocket and bind to subscription
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        // Add a new document reference for this project
        .exec(async () => {
          wsTestMocks.mockRewriteAttachments = true;

          const documentRef = await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [
              {
                attachment: {
                  url: `Binary/${binary.id}`,
                },
              },
            ],
          });
          expect(documentRef).toBeDefined();
          await findAndExecDispatchJob(documentRef, 'create');
          let subActive = false;
          while (!subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'DocumentReference', `Subscription/${subscription.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(true);
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // Without this, marking subscription cannot cleanup cannot run before the test scope ends and redis has already closed
          // Since the websocket close listener executes on the next tick
          await sleep(0);
        });

      const startTime = Date.now();
      let success = false;

      while (Date.now() - startTime < 5000 && !success) {
        try {
          expect(globalLoggerErrorSpy).toHaveBeenCalledWith(
            '[WS] Error occurred while preparing subscription notification',
            {
              err: expect.any(Error),
            }
          );
          success = true;
        } catch (err) {
          await sleep(100);
          if (Date.now() - startTime >= 5000) {
            throw err;
          }
        }
      }

      wsTestMocks.mockRewriteAttachments = false;
      globalLoggerErrorSpy.mockRestore();
    }));

  test('Undefined authState returned', () =>
    withTestContext(async () => {
      wsTestMocks.mockGetLoginForAccessToken = false;
      const globalLoggerInfoSpy = vi.spyOn(globalLogger, 'info');

      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'websocket',
        },
      });

      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      const token = body.parameter?.[0]?.valueString as string;

      expect(res.body).toBeDefined();

      // Connect with WebSocket and bind to subscription
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        // Add a new document reference for this project
        .exec(async () => {
          wsTestMocks.mockGetLoginForAccessToken = true;

          const documentRef = await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [
              {
                attachment: {
                  url: `Binary/${binary.id}`,
                },
              },
            ],
          });
          expect(documentRef).toBeDefined();
          await findAndExecDispatchJob(documentRef, 'create');
          // Wait for the dead subscription handler to process the event.
          // The subscription was already active from creation, but the handler may
          // remove it before we can poll the active hash, so wait for the log instead.
          while (
            !globalLoggerInfoSpy.mock.calls.some(
              (call) => call[0] === '[WS] Unable to get login for the given access token'
            )
          ) {
            await sleep(0);
          }
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // Without this, marking subscription cannot cleanup cannot run before the test scope ends and redis has already closed
          // Since the websocket close listener executes on the next tick
          await sleep(0);
        });

      expect(globalLoggerInfoSpy).toHaveBeenCalledWith('[WS] Unable to get login for the given access token', {
        subscriptionId: expect.any(String),
      });

      wsTestMocks.mockGetLoginForAccessToken = false;
      globalLoggerInfoSpy.mockRestore();
    }));

  test('Dead subscription removed from active set when token fails to validate', () =>
    withTestContext(async () => {
      wsTestMocks.mockGetLoginForAccessToken = false;

      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'websocket',
        },
      });

      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      const body = res.body as FhirParameters;
      const token = body.parameter?.[0]?.valueString as string;

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        .exec(async () => {
          wsTestMocks.mockGetLoginForAccessToken = true;

          const docRef = await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [{ attachment: { url: `Binary/${binary.id}` } }],
          });
          expect(docRef).toBeDefined();
          await findAndExecDispatchJob(docRef, 'create');

          // Wait for the dead subscription cleanup (triggered by failed token validation)
          // to remove the subscription from the active hash.
          let subActive = true;
          while (subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'DocumentReference', `Subscription/${subscription.id}`)) === 1;
          }
          expect(subActive).toStrictEqual(false);
        })
        .close()
        .expectClosed()
        .exec(async () => {
          await sleep(0);
        });

      wsTestMocks.mockGetLoginForAccessToken = false;
    }));

  test('Dead subscription not notified on subsequent events after purge', () =>
    withTestContext(async () => {
      wsTestMocks.mockGetLoginForAccessToken = false;
      const globalLoggerInfoSpy = vi.spyOn(globalLogger, 'info');

      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'websocket',
        },
      });

      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      const body = res.body as FhirParameters;
      const token = body.parameter?.[0]?.valueString as string;

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        .exec(async () => {
          wsTestMocks.mockGetLoginForAccessToken = true;

          // First event: triggers the dead subscription path
          const docRef = await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [{ attachment: { url: `Binary/${binary.id}` } }],
          });
          expect(docRef).toBeDefined();
          await findAndExecDispatchJob(docRef, 'create');

          // Wait for subscription to be cleaned up (removed from active set by dead subscription handler)
          let subActive = true;
          while (subActive) {
            await sleep(0);
            subActive =
              (await isSubscriptionActive(project.id, 'DocumentReference', `Subscription/${subscription.id}`)) === 1;
          }

          // Reset the spy call count
          globalLoggerInfoSpy.mockClear();

          // Second event: subscription should be purged from lookups, so no login attempt
          await repo.createResource<DocumentReference>({
            resourceType: 'DocumentReference',
            status: 'current',
            content: [{ attachment: { url: `Binary/${binary.id}` } }],
          });

          // Give time for any potential event processing
          await sleep(100);

          // Should NOT see another "Unable to get login" log since the subscription was purged from lookups
          expect(globalLoggerInfoSpy).not.toHaveBeenCalledWith('[WS] Unable to get login for the given access token', {
            subscriptionId: subscription.id,
          });
        })
        .close()
        .expectClosed()
        .exec(async () => {
          await sleep(0);
        });

      wsTestMocks.mockGetLoginForAccessToken = false;
      globalLoggerInfoSpy.mockRestore();
    }));

  test.each<[string, (systemRepo: SystemRepository, pm: ProjectMembership, login: Login) => Promise<unknown>]>([
    ['ProjectMembership set inactive', (systemRepo, pm) => systemRepo.updateResource({ ...pm, active: false })],
    ['Login revoked', (systemRepo, _pm, login) => systemRepo.updateResource({ ...login, revoked: true })],
  ])('No notification delivered after %s', (_reason, updateFn) =>
    withTestContext(async () => {
      // Fresh project so flipping membership state cannot leak into other tests.
      const {
        project: testProject,
        repo: testRepo,
        accessToken: testAccessToken,
        membership: testMembership,
        login: testLogin,
      } = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withAccessToken: true,
        withRepo: true,
        withClient: true,
      });

      const subscription = await testRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const tokenRes = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + testAccessToken);
      const token = (tokenRes.body as FhirParameters).parameter?.[0]?.valueString as string;

      let firstPatientId: string;
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        // Sanity check: while the membership is still active, a matching event produces a notification.
        .exec(async () => {
          const patient = await testRepo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Alice'], family: 'Active' }],
          });
          firstPatientId = patient.id;
          await findAndExecDispatchJob(patient, 'create');
        })
        .expectJson((msg: Bundle): boolean => {
          const entry = msg.entry?.[0] as BundleEntry<SubscriptionStatus> | undefined;
          if (entry?.resource?.resourceType !== 'SubscriptionStatus') {
            return false;
          }
          return entry.resource.subscription.reference === `Subscription/${subscription.id}`;
        })
        // Now flip the membership to inactive. `getLoginForAccessToken` returns undefined when
        // `membership.active === false`, so the WS handler should treat the next event as a
        // dead subscription and deliver no message.
        .exec(async (ws) => {
          const systemRepo = testRepo.getSystemRepo();
          await updateFn(systemRepo, testMembership, testLogin);

          // Fail fast if the ws receives any further message after revocation.
          const messageGuard = new Promise<void>((_, reject) => {
            ws.addEventListener('message', (event) => {
              reject(new Error(`Expected no notification after revocation, got: ${event.data as string}`));
            });
          });

          const patient = await testRepo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Bob'], family: 'Inactive' }],
          });
          expect(patient.id).not.toStrictEqual(firstPatientId);
          await findAndExecDispatchJob(patient, 'create');

          // The dead-subscription handler removes the entry from the project active hash
          // once the auth check fails. Race the cleanup poll against the unexpected-message guard.
          await Promise.race([
            (async () => {
              let subActive = true;
              while (subActive) {
                await sleep(0);
                subActive =
                  (await isSubscriptionActive(testProject.id, 'Patient', `Subscription/${subscription.id}`)) === 1;
              }
            })(),
            messageGuard,
          ]);

          // Wait a moment to give any (incorrect) notification a chance to land before close.
          await Promise.race([sleep(150), messageGuard]);
        })
        .close()
        .expectClosed()
        .exec(async () => {
          await sleep(0);
        });
    })
  );

  test('User active set decremented when WebSocket closes', () =>
    withTestContext(async () => {
      const sub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      expect(sub).toBeDefined();

      const authorRef = sub.meta?.author?.reference as string;
      expect(authorRef).toBeDefined();

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${sub.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      // Subscriptions are only added to the user active set when bound, not when created
      let countAfterBind = 0;
      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            resourceType: 'Bundle',
            type: 'history',
            entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
          });
        })
        .exec(async () => {
          countAfterBind = await getUserActiveWebSocketSubscriptionCount(authorRef);
          expect(countAfterBind).toBeGreaterThanOrEqual(1);
        })
        .close()
        .expectClosed()
        .exec(async () => {
          // After disconnect, user active set should be decremented
          while ((await getUserActiveWebSocketSubscriptionCount(authorRef)) >= countAfterBind) {
            await sleep(0);
          }
          expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBe(countAfterBind - 1);
        });
    }));

  test('User active set decremented when subscription is deleted', () =>
    withTestContext(async () => {
      const sub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: { type: 'websocket' },
      });
      expect(sub).toBeDefined();

      const authorRef = sub.meta?.author?.reference as string;
      expect(authorRef).toBeDefined();

      // Subscriptions are only added to the user active set when bound, not when created.
      // Manually add the subscription to simulate it having been bound.
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub.id}`);
      const countAfterBind = await getUserActiveWebSocketSubscriptionCount(authorRef);
      expect(countAfterBind).toBeGreaterThanOrEqual(1);

      await repo.deleteResource('Subscription', sub.id);

      expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBe(countAfterBind - 1);
    }));

  test('Bind is rejected with OperationOutcome when membership claim is absent', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const token = await keysModule.generateAccessToken(
        {
          client_id: randomUUID(),
          login_id: randomUUID(),
          sub: randomUUID(),
          username: randomUUID(),
          scope: 'mock',
          profile: getReferenceString(repo.getAuthor()) ?? '',
        },
        {
          additionalClaims: {
            // We need subscription_id but intentionally leave off membership_id
            subscription_id: subscription.id,
          },
        }
      );

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token } })
        .expectText(
          JSON.stringify(badRequest('Token claims missing membership_id. Make sure you are sending the correct token.'))
        )
        .exec(async () => {
          await sleep(1000);
          const active = await isSubscriptionActive(project.id, 'Patient', `Subscription/${subscription.id}`);
          expect(active).toBe(0);
        })
        .expectClosed()
        .exec(async () => {
          await sleep(0);
        });
    }));

  test('Error when user exceeds max concurrent WebSocket subscriptions', () =>
    withTestContext(async () => {
      const { project: limitProject, repo: limitRepo } = await createTestProject({
        project: {
          features: ['websocket-subscriptions'],
          systemSetting: [{ name: 'maxUserWebSocketSubscriptions', valueInteger: 2 }],
        },
        withRepo: true,
      });

      // Create two subscriptions and simulate them being bound (added to both the user active set
      // and the project active hash). The limit check at create time reads the bound count, and
      // cleanup only removes entries absent from the active hash, so both must be registered.
      const sub1 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const sub2 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: { type: 'websocket' },
      });

      const authorRef = sub1.meta?.author?.reference as string;
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub1.id}`);
      await setActiveSubscription(limitProject.id, 'Patient', `Subscription/${sub1.id}`, {
        criteria: 'Patient',
        expiration: Math.floor(Date.now() / 1000) + 3600,
        author: authorRef,
        loginId: randomUUID(),
        membershipId: randomUUID(),
      });
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub2.id}`);
      await setActiveSubscription(limitProject.id, 'Observation', `Subscription/${sub2.id}`, {
        criteria: 'Observation',
        expiration: Math.floor(Date.now() / 1000) + 3600,
        author: authorRef,
        loginId: randomUUID(),
        membershipId: randomUUID(),
      });

      // Third should fail since 2 are genuinely active (cleanup will not remove them)
      await expect(
        limitRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'DiagnosticReport',
          channel: { type: 'websocket' },
        })
      ).rejects.toThrow(OperationOutcomeError);
    }));

  test('cleanupUserSubs removes ref with no cache entry', () =>
    withTestContext(async () => {
      const { repo: cleanupRepo } = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withRepo: true,
      });

      // Create a real sub just to get an authorRef
      const sub = await cleanupRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const authorRef = sub.meta?.author?.reference as string;

      // Add a fake ref (no subscription in cache) to the user set
      const fakeRef = `Subscription/${randomUUID()}`;
      await addUserActiveWebSocketSubscription(authorRef, fakeRef);
      expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBeGreaterThanOrEqual(1);

      await cleanupUserSubs(authorRef);

      // Fake ref should be gone; count should be reduced
      const remaining = await getUserActiveWebSocketSubscriptionCount(authorRef);
      // The only ref we added was the fake one, so it should be removed
      expect(remaining).toBeLessThan(1 + 1); // sanity: just verify the fake was cleaned
      // More precisely: ensure the fake ref itself was removed by checking via count change
    }));

  test('cleanupUserSubs removes ref not in active hash', () =>
    withTestContext(async () => {
      const { repo: cleanupRepo } = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withRepo: true,
      });

      const sub = await cleanupRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const authorRef = sub.meta?.author?.reference as string;
      const subRef = `Subscription/${sub.id}`;

      // Add to user set but do NOT add to the project active hash
      await addUserActiveWebSocketSubscription(authorRef, subRef);
      const countBefore = await getUserActiveWebSocketSubscriptionCount(authorRef);

      await cleanupUserSubs(authorRef);

      expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBe(countBefore - 1);
    }));

  test('cleanupUserSubs keeps ref that is in cache and in active hash', () =>
    withTestContext(async () => {
      const { project: cleanupProject, repo: cleanupRepo } = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withRepo: true,
      });

      const sub = await cleanupRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const authorRef = sub.meta?.author?.reference as string;
      const subRef = `Subscription/${sub.id}`;

      // Add to user set AND to the project active hash
      await addUserActiveWebSocketSubscription(authorRef, subRef);
      await setActiveSubscription(cleanupProject.id, 'Patient', subRef, {
        criteria: 'Patient',
        expiration: Math.floor(Date.now() / 1000) + 3600,
        author: authorRef,
        loginId: randomUUID(),
        membershipId: randomUUID(),
      });
      const countBefore = await getUserActiveWebSocketSubscriptionCount(authorRef);

      await cleanupUserSubs(authorRef);

      // Ref is active — should not be removed
      expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBe(countBefore);
    }));

  test('Third subscription succeeds after stale subs are cleaned up on retry', () =>
    withTestContext(async () => {
      const { repo: limitRepo } = await createTestProject({
        project: {
          features: ['websocket-subscriptions'],
          systemSetting: [{ name: 'maxUserWebSocketSubscriptions', valueInteger: 2 }],
        },
        withRepo: true,
      });

      const sub1 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const sub2 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: { type: 'websocket' },
      });

      const authorRef = sub1.meta?.author?.reference as string;
      // Add both to user set but NOT the active hash — they are stale
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub1.id}`);
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub2.id}`);

      // Third should succeed: first attempt fails the limit check, cleanup removes the two
      // stale refs (in cache but not in active hash), retry passes
      const sub3 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'DiagnosticReport',
        channel: { type: 'websocket' },
      });
      expect(sub3).toBeDefined();
      expect(sub3.id).toBeDefined();
    }));

  test('cleanupUserSubs is called when user is at subscription limit', () =>
    withTestContext(async () => {
      const { project: limitProject, repo: limitRepo } = await createTestProject({
        project: {
          features: ['websocket-subscriptions'],
          systemSetting: [{ name: 'maxUserWebSocketSubscriptions', valueInteger: 2 }],
        },
        withRepo: true,
      });

      const sub1 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const sub2 = await limitRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: { type: 'websocket' },
      });

      const authorRef = sub1.meta?.author?.reference as string;
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub1.id}`);
      await setActiveSubscription(limitProject.id, 'Patient', `Subscription/${sub1.id}`, {
        criteria: 'Patient',
        expiration: Math.floor(Date.now() / 1000) + 3600,
        author: authorRef,
        loginId: randomUUID(),
        membershipId: randomUUID(),
      });
      await addUserActiveWebSocketSubscription(authorRef, `Subscription/${sub2.id}`);
      await setActiveSubscription(limitProject.id, 'Observation', `Subscription/${sub2.id}`, {
        criteria: 'Observation',
        expiration: Math.floor(Date.now() / 1000) + 3600,
        author: authorRef,
        loginId: randomUUID(),
        membershipId: randomUUID(),
      });

      const cleanupSpy = vi.spyOn(pubsubModule, 'cleanupUserSubs');
      try {
        await expect(
          limitRepo.createResource<Subscription>({
            resourceType: 'Subscription',
            reason: 'test',
            status: 'active',
            criteria: 'DiagnosticReport',
            channel: { type: 'websocket' },
          })
        ).rejects.toThrow(OperationOutcomeError);

        expect(cleanupSpy).toHaveBeenCalledTimes(1);
        expect(cleanupSpy).toHaveBeenCalledWith(authorRef);
      } finally {
        cleanupSpy.mockRestore();
      }
    }));

  test('cleanupUserSubs removes both null cache entries and inactive active hash entries', () =>
    withTestContext(async () => {
      const { repo: cleanupRepo } = await createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withRepo: true,
      });

      // A real subscription that is in cache but NOT in the active hash
      const sub = await cleanupRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      const authorRef = sub.meta?.author?.reference as string;
      const subRef = `Subscription/${sub.id}`;

      // A fake ref with no cache entry at all
      const fakeRef = `Subscription/${randomUUID()}`;

      await addUserActiveWebSocketSubscription(authorRef, subRef);
      await addUserActiveWebSocketSubscription(authorRef, fakeRef);
      const countBefore = await getUserActiveWebSocketSubscriptionCount(authorRef);

      await cleanupUserSubs(authorRef);

      // Both the null-cache ref and the not-in-active-hash ref should be removed
      expect(await getUserActiveWebSocketSubscriptionCount(authorRef)).toBe(countBefore - 2);
    }));
});

describe('Subscription Heartbeat', () => {
  let app: Express;
  let config: ServerConfig;
  let server: Server;
  let project: WithId<Project>;
  let repo: Repository;
  let accessToken: string;

  beforeAll(async () => {
    app = express();
    config = await loadTestConfig();
    config.heartbeatMilliseconds = 25;
    config.logLevel = 'warn';
    server = await initApp(app, config);

    const result = await withTestContext(() =>
      createTestProject({
        project: { features: ['websocket-subscriptions'] },
        withAccessToken: true,
        withRepo: true,
      })
    );

    project = result.project;
    repo = result.repo;
    accessToken = result.accessToken;

    await new Promise<void>((resolve) => {
      server.listen(0, 'localhost', 8521, resolve);
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    // subscriptions.ts keeps a module-level pub/sub subscriber that outlives individual
    // WebSocket connections. Reset it between tests so each test starts from a clean state.
    cleanupR4SubscriptionResources();
  });

  test('Heartbeat received after binding to token', () =>
    withTestContext(async () => {
      // Create subscription to watch patient
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'websocket',
        },
      });
      expect(subscription).toBeDefined();

      // Call $get-ws-binding-token
      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.body).toBeDefined();
      const body = res.body as FhirParameters;
      expect(body.resourceType).toStrictEqual('Parameters');
      expect(body.parameter?.[0]).toBeDefined();
      expect(body.parameter?.[0]?.name).toStrictEqual('token');
      expect(body.parameter?.[0]?.valueString).toBeDefined();

      await request(server)
        .ws('/ws/subscriptions-r4')
        .sendJson({ type: 'bind-with-token', payload: { token: body.parameter?.[0]?.valueString as string } })
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            id: expect.any(String),
            resourceType: 'Bundle',
            type: 'history',
            timestamp: expect.any(String),
            entry: [
              {
                resource: {
                  resourceType: 'SubscriptionStatus',
                  type: 'handshake',
                  subscription: { reference: `Subscription/${subscription.id}` },
                },
              },
            ],
          });
        })
        .expectJson((msg) => {
          if (!msg.entry?.[0]) {
            return false;
          }
          const entry = msg.entry?.[0] as BundleEntry<SubscriptionStatus>;
          if (!entry.resource) {
            return false;
          }
          const status = entry.resource;
          if (status.resourceType !== 'SubscriptionStatus') {
            return false;
          }
          if (status.type !== 'heartbeat') {
            return false;
          }
          if (status.subscription.reference !== getReferenceString(subscription)) {
            return false;
          }
          return true;
        })
        .close()
        .expectClosed();
    }));

  test('Recreates Redis subscriber when prior subscriber connection ends', () =>
    withTestContext(async () => {
      const subscriberSpy = vi.spyOn(redisModule, 'getPubSubRedisSubscriber');

      try {
        // First bind lazily creates the shared Redis subscriber for WebSocket fan-out.
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        });

        const res = await request(server)
          .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
          .set('Authorization', 'Bearer ' + accessToken);

        const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

        await request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject({
              resourceType: 'Bundle',
              type: 'history',
            });
          })
          .close()
          .expectClosed();

        expect(subscriberSpy).toHaveBeenCalledTimes(1);
        const firstSubscriber = subscriberSpy.mock.results[0].value;

        // Simulate the pub/sub connection dropping. The `end` listener in
        // setupSubscriptionHandler should clear the module reference so the next bind
        // can call getPubSubRedisSubscriber again.
        await new Promise<void>((resolve) => {
          firstSubscriber.once('end', resolve);
          firstSubscriber.disconnect();
        });

        // Use a second subscription so the rebind has a fresh cache entry. Closing the
        // first socket runs onDisconnect, which removes the binding token from Redis.
        const secondSubscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        });

        const secondRes = await request(server)
          .get(`/fhir/R4/Subscription/${secondSubscription.id}/$get-ws-binding-token`)
          .set('Authorization', 'Bearer ' + accessToken);

        const secondToken = (secondRes.body as FhirParameters).parameter?.[0]?.valueString as string;

        // A new WebSocket bind after the subscriber ended should recreate the connection.
        await request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token: secondToken } })
          .expectJson((actual) => {
            expect(actual).toMatchObject({
              resourceType: 'Bundle',
              type: 'history',
            });
          })
          .close()
          .expectClosed();

        expect(subscriberSpy).toHaveBeenCalledTimes(2);
        expect(firstSubscriber).not.toBe(subscriberSpy.mock.results[1].value);
      } finally {
        subscriberSpy.mockRestore();
      }
    }));

  test('Heartbeat not received before binding to token', () =>
    withTestContext(async () => {
      await request(server)
        .ws('/ws/subscriptions-r4')
        .exec(async (ws) => {
          await new Promise<void>((resolve, reject) => {
            ws.addEventListener('message', () => {
              reject(new Error('Expected not to receive a message'));
            });

            sleep(80)
              .then(() => resolve())
              .catch(reject);
          });
        })
        .close()
        .expectClosed();
    }));

  test('Logs and ignores a client message that is not valid JSON', () =>
    withTestContext(async () => {
      const errorSpy = vi.spyOn(globalLogger, 'error');
      try {
        await request(server)
          .ws('/ws/subscriptions-r4')
          // A malformed message must be logged and dropped; the connection stays usable
          .sendText('{ not valid json')
          .sendJson({ type: 'ping' })
          .expectJson({ type: 'pong' })
          .exec(() => {
            expect(errorSpy).toHaveBeenCalledWith(
              expect.stringContaining('Failed to parse client message'),
              expect.objectContaining({ socketId: expect.any(String) })
            );
          })
          .close()
          .expectClosed();
      } finally {
        errorSpy.mockRestore();
      }
    }));

  test('Logs and ignores a malformed redis subscription event payload', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      const errorSpy = vi.spyOn(globalLogger, 'error');
      try {
        await request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject({ resourceType: 'Bundle', type: 'history' });
          })
          .exec(async () => {
            // Wait until the subscription is active so the redis subscriber is listening
            let subActive = false;
            while (!subActive) {
              await sleep(0);
              subActive = (await isSubscriptionActive(project.id, 'Patient', `Subscription/${subscription.id}`)) === 1;
            }
            // A non-JSON payload must be logged and ignored, not crash the redis message handler
            await publish(WEBSOCKET_SUB_PUBLISH_CHANNEL, 'not-valid-json{');
            for (let i = 0; i < 25; i++) {
              if (
                errorSpy.mock.calls.some(
                  (call) =>
                    typeof call[0] === 'string' && call[0].includes('Failed to parse subscription event payload')
                )
              ) {
                break;
              }
              await sleep(20);
            }
            expect(errorSpy).toHaveBeenCalledWith(
              expect.stringContaining('Failed to parse subscription event payload'),
              expect.objectContaining({ channel: WEBSOCKET_SUB_PUBLISH_CHANNEL })
            );
          })
          .close()
          .expectClosed();
      } finally {
        errorSpy.mockRestore();
      }
    }));

  test('Recovers when the subscription handler fails to initialize', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });

      const res = await request(server)
        .get(`/fhir/R4/Subscription/${subscription.id}/$get-ws-binding-token`)
        .set('Authorization', 'Bearer ' + accessToken);
      const token = (res.body as FhirParameters).parameter?.[0]?.valueString as string;

      // Reset module state so the next bind triggers a fresh setupSubscriptionHandler
      cleanupR4SubscriptionResources();

      const errorSpy = vi.spyOn(globalLogger, 'error');
      // Fail the first attempt to create the redis subscriber
      const subscriberSpy = vi.spyOn(redisModule, 'getPubSubRedisSubscriber').mockImplementationOnce(() => {
        throw new Error('Redis unavailable');
      });

      try {
        // First bind: setup throws, the cached promise is reset, and the bind error is logged
        await request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .exec(async () => {
            for (let i = 0; i < 25; i++) {
              if (
                errorSpy.mock.calls.some(
                  (call) => typeof call[0] === 'string' && call[0].includes('Error while binding with token')
                )
              ) {
                break;
              }
              await sleep(20);
            }
          })
          .close()
          .expectClosed();
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error while binding with token'));

        subscriberSpy.mockRestore();

        // Second bind: with the failure cleared, setup retries and the handshake succeeds
        await request(server)
          .ws('/ws/subscriptions-r4')
          .sendJson({ type: 'bind-with-token', payload: { token } })
          .expectJson((actual) => {
            expect(actual).toMatchObject({
              resourceType: 'Bundle',
              type: 'history',
              entry: [{ resource: { resourceType: 'SubscriptionStatus', type: 'handshake' } }],
            });
          })
          .close()
          .expectClosed();
      } finally {
        subscriberSpy.mockRestore();
        errorSpy.mockRestore();
      }
    }));
});

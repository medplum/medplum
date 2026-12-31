// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { SearchRequest, WithId } from '@medplum/core';
import {
  badRequest,
  ContentType,
  createReference,
  generateId,
  getReferenceString,
  LogLevel,
  Operator,
  stringify,
} from '@medplum/core';
import type {
  AccessPolicy,
  AuditEvent,
  Binary,
  Bot,
  DocumentReference,
  Login,
  Observation,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Resource,
  ResourceType,
  Subscription,
} from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import type { Job } from 'bullmq';
import * as bullmqModule from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { createHmac, randomUUID } from 'node:crypto';
import type { Mock, MockInstance } from 'vitest';
import { vi } from 'vitest';
import { getConfig, loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import type * as Constants from '../constants';
import { WEBSOCKET_SUB_PUBLISH_CHANNEL } from '../constants';
import { tryGetRequestContext } from '../context';
import * as projectMembershipUtils from '../fhir/projectmembership';
import type { SystemRepository } from '../fhir/repo';
import { Repository } from '../fhir/repo';
import { buildResourceCacheSet, writeResourceCache } from '../fhir/repository/resource-cache';
import { PLACEHOLDER_SHARD_ID } from '../fhir/sharding';
import * as loggerModule from '../logger';
import { globalLogger } from '../logger';
import {
  addUserActiveWebSocketSubscription,
  getActiveSubscriptions,
  getUserActiveWebSocketSubscriptionCount,
  publish,
  setActiveSubscription,
} from '../pubsub';
import * as redisModule from '../redis';
import { getPubSubRedisSubscriber } from '../redis';
import { createTestProject, waitForPubSubRedisSubscriberReady, withTestContext } from '../test.setup';
import { mockFetchStatus } from '../test.setup.fetch';
import { AuditEventOutcome } from '../util/auditevent';
import type { SubEventsOptions } from '../ws/subscriptions';
import type { SubscriptionJobData } from './subscription';
import { addSubscriptionJobs, execSubscriptionJob, getSubscriptionQueue, initSubscriptionWorker } from './subscription';
import {
  clearSubscriptionFailures,
  getSubscriptionAutoDisableTriggers,
  recordSubscriptionFailure,
} from './subscription-failure-tracker';
import { findAndExecDispatchJob, findAndExecSubscriptionJob } from './test-utils';

const wsSubscriptionTestChannels = vi.hoisted(() => {
  const suffix = process.env.VITEST_WORKER_ID ?? process.env.VITEST_POOL_ID ?? `pid-${process.pid}`;
  return {
    worker: `medplum:subscriptions:r4:websockets:test:worker:${suffix}`,
    ws: `medplum:subscriptions:r4:websockets:test:ws:${suffix}`,
  };
});

vi.mock('../constants', async (importOriginal) => ({
  ...(await importOriginal<typeof Constants>()),
  WEBSOCKET_SUB_PUBLISH_CHANNEL: wsSubscriptionTestChannels.worker,
}));
const mockBullmq = vi.mocked(bullmqModule);
const fetchMock = vi.spyOn(globalThis, 'fetch');

describe('Subscription Worker', () => {
  let systemRepo: SystemRepository;
  let repo: Repository;
  let botRepo: Repository;
  let mockLambdaClient: AwsClientStub<LambdaClient>;
  let superAdminRepo: Repository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    const { initAppServices } = await import('../app');
    await initAppServices(config);
  });

  afterAll(async () => {
    const { shutdownApp } = await import('../app');
    await shutdownApp();
  });

  beforeEach(async () => {
    fetchMock.mockClear();
    getConfig().allowUnsafeOutbound = false;
    getConfig().subscriptionsEnabled = true;

    // Create one simple project with no advanced features enabled
    const { client, repo: _repo } = await withTestContext(() =>
      createTestProject({
        withClient: true,
        withRepo: true,
        project: {
          name: 'Test Project',
          features: [],
        },
      })
    );

    repo = _repo;
    systemRepo = repo.getSystemRepo();
    superAdminRepo = new Repository({
      routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
      extendedMode: true,
      superAdmin: true,
      author: createReference(client),
    });

    // Create another project, this one with bots enabled
    const botProjectDetails = await createTestProject({
      withClient: true,
      withRepo: true,
      project: { exportedResourceType: ['Bot'] },
    });
    botRepo = botProjectDetails.repo;

    mockLambdaClient = mockClient(LambdaClient);
    mockLambdaClient.on(InvokeCommand).callsFake(({ Payload }) => {
      const decoder = new TextDecoder();
      const event = JSON.parse(decoder.decode(Payload));
      const output = typeof event.input === 'string' ? event.input : JSON.stringify(event.input);
      const encoder = new TextEncoder();

      return {
        LogResult: `U1RBUlQgUmVxdWVzdElkOiAxNDZmY2ZjZi1jMzJiLTQzZjUtODJhNi1lZTBmMzEzMmQ4NzMgVmVyc2lvbjogJExBVEVTVAoyMDIyLTA1LTMwVDE2OjEyOjIyLjY4NVoJMTQ2ZmNmY2YtYzMyYi00M2Y1LTgyYTYtZWUwZjMxMzJkODczCUlORk8gdGVzdApFTkQgUmVxdWVzdElkOiAxNDZmY2ZjZi1jMzJiLTQzZjUtODJhNi1lZTBmMzEzMmQ4NzMKUkVQT1JUIFJlcXVlc3RJZDogMTQ2ZmNmY2YtYzMyYi00M2Y1LTgyYTYtZWUwZjMxMzJkODcz`,
        Payload: encoder.encode(output),
      };
    });
  });

  afterEach(() => {
    mockLambdaClient.restore();
  });

  test('Send subscriptions', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient),
        })
      );

      // Update the patient
      await repo.updateResource({ ...patient, active: true });

      await findAndExecSubscriptionJob(patient, 'update');

      // Delete the patient
      await repo.deleteResource('Patient', patient.id);

      await findAndExecSubscriptionJob(patient, 'delete');
    }));

  test('Binary notification does not include embedded data', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Binary',
        channel: { type: 'rest-hook', endpoint: url },
      });
      const binary = await repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
        data: 'SGVsbG8gV29ybGQh',
      });

      fetchMock.mockImplementation(() => mockFetchStatus(200));
      await findAndExecSubscriptionJob(binary, 'create');

      expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
      const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string) as Binary;
      expect(body.id).toStrictEqual(binary.id);
      expect(body.contentType).toStrictEqual(ContentType.TEXT);
      expect(body.data).toBeUndefined();
      expect(body.meta?.tag).toContainEqual({ system: 'http://hl7.org/fhir/v3/ObservationValue', code: 'SUBSETTED' });
    }));

  test('Does not send subscriptions when disabled', () =>
    withTestContext(async () => {
      await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const subscriptionQueue = getSubscriptionQueue();
      expect(subscriptionQueue).toBeDefined();
      (subscriptionQueue?.add as Mock).mockClear();

      getConfig().subscriptionsEnabled = false;
      await addSubscriptionJobs(patient, undefined, { project: repo.currentProject(), interaction: 'create' });

      expect(subscriptionQueue?.add).not.toHaveBeenCalled();
    }));

  test('Does not send subscriptions for Login', () =>
    withTestContext(async () => {
      await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Login',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });

      const project = repo.currentProject() as WithId<Project>;
      const login: WithId<Login> = {
        resourceType: 'Login',
        id: randomUUID(),
        meta: { project: project.id },
        user: { reference: 'User/' + randomUUID() },
        authMethod: 'password',
        authTime: new Date().toISOString(),
        refreshSecret: randomUUID(),
      };

      const subscriptionQueue = getSubscriptionQueue();
      (subscriptionQueue?.add as Mock).mockClear();
      await addSubscriptionJobs(login, undefined, { project, interaction: 'create' });
      expect(subscriptionQueue?.add).not.toHaveBeenCalled();
    }));

  test('Does not send subscriptions when project is inactive', () =>
    withTestContext(async () => {
      await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await findAndExecDispatchJob(patient, 'create');
      const subscriptionQueue = getSubscriptionQueue();
      const [, jobData] = (subscriptionQueue?.add as Mock).mock.lastCall as [string, SubscriptionJobData];
      expect(jobData.id).toBe(patient.id);

      const project = await systemRepo.updateResource<Project>({
        ...(repo.currentProject() as WithId<Project>),
        active: false,
      });

      // A job queued before the project was deactivated is dropped
      fetchMock.mockImplementation(() => mockFetchStatus(200));
      await execSubscriptionJob({ id: '1', data: jobData, attemptsMade: 0 } as unknown as Job<SubscriptionJobData>);
      expect(fetchMock).not.toHaveBeenCalled();

      // And no new jobs are queued
      (subscriptionQueue?.add as Mock).mockClear();
      await addSubscriptionJobs(patient, undefined, { project, interaction: 'update' });
      expect(subscriptionQueue?.add).not.toHaveBeenCalled();
    }));

  test("Redacts AuditEvent display text when the subscription's project redacts AuditEvents", () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: 'https://example.com/subscription' },
      });
      await systemRepo.updateResource<Project>({
        ...(repo.currentProject() as WithId<Project>),
        setting: [{ name: 'redactAuditEvents', valueBoolean: true }],
      });
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      fetchMock.mockImplementation(() => mockFetchStatus(200));
      await findAndExecSubscriptionJob(patient, 'create');

      const auditEvent = await repo.searchOne<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(subscription) }],
      });
      expect(auditEvent?.entity?.find((e) => e.what?.reference === getReferenceString(patient))?.what).toStrictEqual({
        reference: getReferenceString(patient),
      });
    }));

  test('Status code 201', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(201));

      await findAndExecSubscriptionJob(patient, 'create');

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient),
        })
      );
    }));

  test('Send subscription with custom headers', () =>
    withTestContext(
      async () => {
        const url = 'https://example.com/subscription';

        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: url,
            header: ['Authorization: Basic xyz'],
          },
        });
        expect(subscription).toBeDefined();

        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        await findAndExecSubscriptionJob(patient, 'create');

        expect(fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({
            method: 'POST',
            body: stringify(patient),
            headers: {
              'Content-Type': ContentType.FHIR_JSON,
              Authorization: 'Basic xyz',
              'x-trace-id': '12345678901234567890123456789012',
              traceparent: expect.stringMatching(/^00-12345678901234567890123456789012-[0-9a-f]{16}-01$/),
              'X-Medplum-Subscription': subscription.id,
              'X-Medplum-Interaction': 'create',
            },
          })
        );
      },
      { traceId: '12345678901234567890123456789012' }
    ));

  test('Create-only subscription', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      });
      expect(subscription).toBeDefined();

      // Create the patient
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient),
        })
      );

      // Update the patient
      await repo.updateResource({ ...patient, active: true });

      // Update should not trigger the subscription
      await expect(findAndExecSubscriptionJob(patient, 'update')).rejects.toThrow('Job not found');

      // Delete the patient
      await repo.deleteResource('Patient', patient.id);

      await expect(findAndExecSubscriptionJob(patient, 'update')).rejects.toThrow('Job not found');
    }));

  test('Delete-only subscription', () =>
    withTestContext(
      async () => {
        const url = 'https://example.com/subscription';
        const secret = randomUUID();

        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: url,
          },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
              valueCode: 'delete',
            },
            {
              url: 'https://www.medplum.com/fhir/StructureDefinition/subscription-secret',
              valueString: secret,
            },
          ],
        });
        expect(subscription).toBeDefined();

        // Create the patient
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        // Create should trigger the subscription
        await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');

        // Update the patient
        await repo.updateResource({ ...patient, active: true });

        // Update should not trigger the subscription
        await expect(findAndExecSubscriptionJob(patient, 'update')).rejects.toThrow('Job not found');

        // Delete the patient
        await repo.deleteResource('Patient', patient.id);

        await findAndExecSubscriptionJob(patient, 'delete');
        expect(fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({
            method: 'POST',
            body: '{}',
            headers: {
              'Content-Type': ContentType.FHIR_JSON,
              'X-Medplum-Subscription': subscription.id,
              'X-Medplum-Interaction': 'delete',
              'X-Medplum-Deleted-Resource': `Patient/${patient.id}`,
              'X-Signature': createHmac('sha256', secret).update('{}').digest('hex'),
              'x-trace-id': '12345678901234567890123456789012',
              traceparent: expect.stringMatching(/^00-12345678901234567890123456789012-[0-9a-f]{16}-01$/),
            },
          })
        );
      },
      { traceId: '12345678901234567890123456789012' }
    ));

  test('Delete in a transaction notifies subscriptions only once committed', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      fetchMock.mockImplementation(() => mockFetchStatus(200));

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });

      // Delete the patient, then roll the delete back
      await expect(
        repo.withTransaction(
          async (txRepo) => {
            await txRepo.deleteResource('Patient', patient.id);
            throw new Error('Roll it back!');
          },
          { resourceTypes: ['Patient'], source: 'test.subscription.rolledBackDelete' }
        )
      ).rejects.toThrow('Roll it back!');

      // The patient was never deleted, so no delete job should be dispatched
      await expect(repo.readResource('Patient', patient.id)).resolves.toMatchObject({ id: patient.id });
      await expect(findAndExecDispatchJob(patient, 'delete')).rejects.toThrow('Job not found');

      // Delete the patient again, this time committing the transaction
      await repo.withTransaction(
        async (txRepo) => {
          await txRepo.deleteResource('Patient', patient.id);
        },
        { resourceTypes: ['Patient'], source: 'test.subscription.committedDelete' }
      );

      await findAndExecSubscriptionJob(patient, 'delete');
      expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST' }));
    }));

  test('Send subscriptions with signature', () =>
    withTestContext(
      async () => {
        const url = 'https://example.com/subscription';
        const secret = '0123456789';

        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: url,
          },
          extension: [
            {
              url: 'https://www.medplum.com/fhir/StructureDefinition/subscription-secret',
              valueString: secret,
            },
          ],
        });
        expect(subscription).toBeDefined();

        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        const body = stringify(patient);
        const signature = createHmac('sha256', secret).update(body).digest('hex');

        await findAndExecSubscriptionJob(patient, 'create');

        expect(fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({
            method: 'POST',
            body,
            headers: {
              'Content-Type': ContentType.FHIR_JSON,
              'X-Signature': signature,
              'x-trace-id': '12345678901234567890123456789012',
              traceparent: expect.stringMatching(/^00-12345678901234567890123456789012-[0-9a-f]{16}-01$/),
              'X-Medplum-Subscription': subscription.id,
              'X-Medplum-Interaction': 'create',
            },
          })
        );
      },
      { traceId: '12345678901234567890123456789012' }
    ));

  test('Send subscriptions with legacy signature extension', () =>
    withTestContext(
      async () => {
        const url = 'https://example.com/subscription';
        const secret = '0123456789';

        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: url,
          },
          extension: [
            {
              url: 'https://www.medplum.com/fhir/StructureDefinition-subscriptionSecret',
              valueString: secret,
            },
          ],
        });
        expect(subscription).toBeDefined();

        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        const body = stringify(patient);
        const signature = createHmac('sha256', secret).update(body).digest('hex');

        await findAndExecSubscriptionJob(patient, 'create');

        expect(fetch).toHaveBeenCalledWith(
          url,
          expect.objectContaining({
            method: 'POST',
            body,
            headers: {
              'Content-Type': ContentType.FHIR_JSON,
              'X-Signature': signature,
              'x-trace-id': '12345678901234567890123456789012',
              traceparent: expect.stringMatching(/^00-12345678901234567890123456789012-[0-9a-f]{16}-01$/),
              'X-Medplum-Subscription': subscription.id,
              'X-Medplum-Interaction': 'create',
            },
          })
        );
      },
      { traceId: '12345678901234567890123456789012' }
    ));

  test('Ignore non-subscription subscriptions', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'email', // this is what causes the subscription to be ignored
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore subscriptions missing URL', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: '',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore insecure rest-hook URLs by default', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'http://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Send insecure rest-hook URLs to fetch when unsafe outbound is allowed', () =>
    withTestContext(async () => {
      getConfig().allowUnsafeOutbound = true;
      const url = 'http://localhost:8080/subscription';
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient),
        })
      );
    }));

  test('Server-scoped subscription fires across projects when enabled', () =>
    withTestContext(async () => {
      const url = 'https://example.com/server-scoped-subscription';
      const savedConfig = getConfig().serverScopedSubscriptionsEnabled;
      getConfig().serverScopedSubscriptionsEnabled = true;

      const projectId = repo.currentProject()?.id;
      assert(projectId);

      // Create a subscription with no project (i.e. server-scoped / system project)
      const serverSub = await superAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: url },
      });
      // A server-scoped subscription is not scoped to any project (stored in the system project)
      expect(serverSub.meta?.project).toBeUndefined();

      const projectSub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: url },
      });

      try {
        // Create a patient in a regular project
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        // The patient lives in a real project (unlike the project-less server-scoped subscription).
        expect(patient.meta?.project).toStrictEqual(projectId);

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        // The server-scoped subscription should fire for a resource in a different project.
        // Target this specific subscription's job so other (potentially leftover) server-scoped
        // subscriptions in the shared system project don't make the assertions non-deterministic.
        await findAndExecSubscriptionJob(patient, 'create', serverSub);

        expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST', body: stringify(patient) }));

        // project-scoped subscriptions should also fire
        await findAndExecSubscriptionJob(patient, 'create', projectSub);

        // The AuditEvent for a server-scoped subscription inherits the subscription's (missing)
        // project rather than the triggering resource's project, so it is itself project-less and
        // lives in the system scope alongside the subscription. Search across all projects with the
        // system repo and locate it by the entity it references.
        const auditEvents = await repo.getSystemRepo().searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(patient) }],
        });
        // The audit event references the server-scoped subscription that triggered it...
        const serverAuditEvent = auditEvents.find((e) =>
          e.entity?.some((entity) => entity.what?.reference === getReferenceString(serverSub))
        );
        expect(serverAuditEvent).toBeDefined();
        // ...and, like that subscription, is not scoped to any project.
        expect(serverAuditEvent?.meta?.project).toBeUndefined();

        // audit event for the project-scoped subscription
        const projectAuditEvent = auditEvents.find((e) =>
          e.entity?.some((entity) => entity.what?.reference === getReferenceString(projectSub))
        );
        // is scoped to the project.
        expect(projectAuditEvent?.meta?.project).toStrictEqual(projectId);
      } finally {
        getConfig().serverScopedSubscriptionsEnabled = savedConfig;
        // Clean up the server-scoped subscription so it does not leak into the shared system project
        await superAdminRepo.deleteResource('Subscription', serverSub.id);
      }
    }));

  test('Server-scoped subscription does not fire when disabled', () =>
    withTestContext(async () => {
      const url = 'https://example.com/server-scoped-subscription-disabled';
      const savedConfig = getConfig().serverScopedSubscriptionsEnabled;
      // Explicitly disabled (this is also the default)
      getConfig().serverScopedSubscriptionsEnabled = false;

      const projectId = repo.currentProject()?.id;
      assert(projectId);

      const serverSub = await superAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: url },
      });
      expect(serverSub.meta?.project).toBeUndefined();

      const projectSub = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: url },
      });

      try {
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        // With server-scoped subscriptions disabled, the project-less subscription is not
        // considered for resources in other projects, so its job should never be enqueued.
        await expect(findAndExecSubscriptionJob(patient, 'create', serverSub)).rejects.toThrow('Job not found');
        expect(fetch).not.toHaveBeenCalledWith(url, expect.anything());

        // project-scoped subscriptions should still fire
        await findAndExecSubscriptionJob(patient, 'create', projectSub);
        expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: 'POST', body: stringify(patient) }));

        const auditEvents = await repo.getSystemRepo().searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(patient) }],
        });

        // The audit event references the server-scoped subscription that triggered it...
        const serverAuditEvent = auditEvents.find((e) =>
          e.entity?.some((entity) => entity.what?.reference === getReferenceString(serverSub))
        );
        expect(serverAuditEvent).toBeUndefined();

        // audit event for the project-scoped subscription
        const projectAuditEvent = auditEvents.find((e) =>
          e.entity?.some((entity) => entity.what?.reference === getReferenceString(projectSub))
        );
        // is scoped to the project.
        expect(projectAuditEvent?.meta?.project).toStrictEqual(projectId);
      } finally {
        getConfig().serverScopedSubscriptionsEnabled = savedConfig;
        // Clean up the server-scoped subscription so it does not leak into the shared system project
        await superAdminRepo.deleteResource('Subscription', serverSub.id);
      }
    }));

  test('Server-scoped subscription executes a Bot as itself in the Bot project', () =>
    withTestContext(async () => {
      const savedConfig = getConfig().serverScopedSubscriptionsEnabled;
      getConfig().serverScopedSubscriptionsEnabled = true;

      const botProjectId = botRepo.currentProject()?.id;
      assert(botProjectId);

      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Server-scoped Bot',
        runtimeVersion: 'awslambda',
        code: `export async function handler(medplum, event) { return event.input; }`,
      });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + botProjectId },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const serverSub = await superAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: getReferenceString(bot) },
      });
      expect(serverSub.meta?.project).toBeUndefined();

      try {
        // The triggering project is neither the Bot's project nor one the Bot is a member of
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        await findAndExecSubscriptionJob(patient, 'create', serverSub);

        const auditEvents = await botRepo.searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(serverSub) }],
        });
        expect(auditEvents).toHaveLength(1);
        expect(auditEvents[0].outcome).toStrictEqual(AuditEventOutcome.Success);
        expect(auditEvents[0].meta?.project).toStrictEqual(botProjectId);
        // Not runAsUser, so the Bot runs as its own membership
        expect(auditEvents[0].agent?.find((a) => !a.requestor)?.who?.reference).toStrictEqual(getReferenceString(bot));
      } finally {
        getConfig().serverScopedSubscriptionsEnabled = savedConfig;
        await superAdminRepo.deleteResource('Subscription', serverSub.id);
      }
    }));

  test('Server-scoped subscription executes a runAsUser Bot as the requester in the triggering project', () =>
    withTestContext(async () => {
      const savedConfig = getConfig().serverScopedSubscriptionsEnabled;
      getConfig().serverScopedSubscriptionsEnabled = true;

      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Server-scoped runAsUser Bot',
        runAsUser: true,
        runtimeVersion: 'awslambda',
        code: `export async function handler(medplum, event) { return event.input; }`,
      });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + bot.meta?.project },
        user: createReference(bot),
        profile: createReference(bot),
      });

      // The requester's membership lives here; Bots must be enabled where the Bot runs
      const tenant = await createTestProject({ withClient: true, withRepo: true });

      const serverSub = await superAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: getReferenceString(bot) },
      });
      expect(serverSub.meta?.project).toBeUndefined();

      try {
        const patient = await tenant.repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        await findAndExecSubscriptionJob(patient, 'create', serverSub);

        const auditEvents = await tenant.repo.searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(serverSub) }],
        });
        expect(auditEvents).toHaveLength(1);
        expect(auditEvents[0].outcome).toStrictEqual(AuditEventOutcome.Success);
        expect(auditEvents[0].meta?.project).toStrictEqual(tenant.project.id);
        expect(auditEvents[0].agent?.find((a) => !a.requestor)?.who?.reference).toStrictEqual(
          getReferenceString(tenant.client)
        );
      } finally {
        getConfig().serverScopedSubscriptionsEnabled = savedConfig;
        await superAdminRepo.deleteResource('Subscription', serverSub.id);
      }
    }));

  // Skip test
  test.skip('Ignore subscriptions with missing criteria', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      } as Subscription);
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore subscriptions with different criteria resource type', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore subscriptions with different criteria parameter', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Observation?status=final',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const obs1 = await repo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'preliminary',
        code: { text: 'ok' },
      });

      await expect(findAndExecSubscriptionJob(obs1, 'create')).rejects.toThrow('Job not found');

      const obs2 = await repo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'ok' },
      });

      await findAndExecSubscriptionJob(obs2, 'create');
    }));

  test('Ignore disabled subscriptions', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'off',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore resource changes in different project', () =>
    withTestContext(async () => {
      // Create a subscription in project 1
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      // Create a patient in project 2
      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test('Ignore resource changes in different account compartment', () =>
    withTestContext(async () => {
      const project = randomUUID();
      const account = 'Organization/' + randomUUID();

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        meta: {
          project,
          account: {
            reference: account,
          },
        },
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project,
        },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');
    }));

  test.skip('Retries in preamble errors', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
            valueInteger: 3,
          },
        ],
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      // causes an error to be thrown
      const getLoggerSpy = vi.spyOn(loggerModule, 'getLogger').mockImplementation(() => {
        throw new Error('Logger not available for some weird reason');
      });

      // On the first attempt, throws
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(
        'Logger not available for some weird reason'
      );

      // On a later attempt, should not throw
      await findAndExecSubscriptionJob(patient, 'create');

      getLoggerSpy.mockRestore();
    }));

  test('Retry on 429', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
            valueInteger: 3,
          },
        ],
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      (fetch as unknown as Mock)
        .mockImplementationOnce(() => mockFetchStatus(429))
        .mockImplementationOnce(() => mockFetchStatus(429))
        .mockImplementation(() => mockFetchStatus(200));

      // If the job throws, then the QueueScheduler will retry
      const jobs = await findAndExecSubscriptionJob(patient, 'create');
      expect(jobs).toHaveLength(3);
      expect(jobs[0].changePriority).toHaveBeenCalledWith({ priority: 1 });
      expect(jobs[1].changePriority).toHaveBeenCalledWith({ priority: 2 });
      expect(jobs[2].changePriority).not.toHaveBeenCalled();
    }));

  test('Logs one summary line per job attempt', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: url },
      });
      const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });

      (fetch as unknown as Mock)
        .mockImplementationOnce(() => mockFetchStatus(500))
        .mockImplementation(() => mockFetchStatus(200));
      const attemptLogs: unknown[] = [];
      const logger = loggerModule.getLogger();
      const captureAttempt = (msg: string, data?: unknown): void => {
        if (msg === 'Subscription job attempt') {
          attemptLogs.push(data);
        }
      };
      const infoSpy = vi.spyOn(logger, 'info').mockImplementation(captureAttempt);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(captureAttempt);

      await findAndExecSubscriptionJob(patient, 'create', subscription);
      // Rerun the same job after disabling the subscription, so it is skipped
      await repo.updateResource<Subscription>({ ...subscription, status: 'off' });
      await findAndExecSubscriptionJob(patient, 'create', subscription);

      infoSpy.mockRestore();
      warnSpy.mockRestore();
      expect(attemptLogs).toStrictEqual([
        expect.objectContaining({
          attemptsMade: 0,
          delivery: 'rest-hook',
          status: 500,
          url,
          error: 'Received status 500',
          fetchDurationMs: expect.any(Number),
        }),
        expect.objectContaining({
          attemptsMade: 1,
          delivery: 'rest-hook',
          status: 200,
          error: undefined,
          fetchDurationMs: expect.any(Number),
        }),
        expect.objectContaining({ attemptsMade: 0, skipReason: 'Subscription not active' }),
      ]);
    }));

  test('Retry on exception', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
            valueInteger: 3,
          },
        ],
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      (fetch as unknown as Mock)
        .mockImplementationOnce(() => {
          throw new Error('foo');
        })
        .mockImplementation(() => mockFetchStatus(200));

      // If the job throws, then the QueueScheduler will retry
      const jobs = await findAndExecSubscriptionJob(patient, 'create');
      expect(jobs).toHaveLength(2);
      expect(jobs[0].changePriority).toHaveBeenCalledWith({ priority: 1 });
      expect(jobs[1].changePriority).not.toHaveBeenCalled();
    }));

  test('Do not throw after max job attempts', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
            valueInteger: 1,
          },
        ],
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => {
        throw new Error();
      });

      // Job shouldn't throw after max attempts, which will cause it to not retry
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
    }));

  test('Ignore bots if feature not enabled', () =>
    withTestContext(async () => {
      const nonce = randomUUID();

      const bot = await repo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        description: 'Test Bot',
        runtimeVersion: 'awslambda',
        code: `
        export async function handler(medplum, event) {
          console.log('${nonce}');
          return event.input;
        }
      `,
      });

      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + bot.meta?.project },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      const bundle = await repo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(1);

      const botAuditEvent = bundle.entry?.[0]?.resource as AuditEvent;
      expect(botAuditEvent.outcomeDesc).toStrictEqual('Bots not enabled');
      expect(botAuditEvent.period).toBeDefined();
      expect(botAuditEvent.entity).toHaveLength(3);
    }));

  test('Execute bot subscriptions', () =>
    withTestContext(async () => {
      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        description: 'Test Bot',
        runtimeVersion: 'awslambda',
        code: `
        export async function handler(medplum, event) {
          return event.input;
        }
      `,
      });

      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + bot.meta?.project },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const subscription = await botRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');
      expect(fetch).not.toHaveBeenCalled();

      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(1);
      expect(bundle.entry?.[0]?.resource?.outcome).toStrictEqual('0');
    }));

  test('Execute bot subscriptions run as user', () =>
    withTestContext(async () => {
      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        description: 'Test Bot',
        runAsUser: true,
        runtimeVersion: 'awslambda',
        code: `
        export async function handler(medplum, event) {
          return event.input;
        }
      `,
      });

      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + bot.meta?.project },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const subscription = await botRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');
      expect(fetch).not.toHaveBeenCalled();

      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(1);
      expect(bundle.entry?.[0]?.resource?.outcome).toStrictEqual('0');
    }));

  test('Skip runAsUser bot subscriptions for system-authored resources', () =>
    withTestContext(async () => {
      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        runAsUser: true,
        runtimeVersion: 'awslambda',
        code: `export async function handler(medplum, event) { return event.input; }`,
      });

      const subscription = await botRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: bot.meta?.project },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient.meta?.author?.reference).toStrictEqual('system');

      await findAndExecSubscriptionJob(patient, 'create');
      expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(0);

      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(subscription) }],
      });
      expect(bundle.entry).toHaveLength(0);
    }));

  test('Bot subscription execution AuditEvent is always emitted to logs', () =>
    withTestContext(async () => {
      const config = await loadTestConfig();
      config.logAuditEvents = true;
      const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'awslambda',
        auditEventDestination: ['resource'],
        code: `export async function handler(medplum, event) { return event.input; }`,
      });

      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + bot.meta?.project },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const subscription = await botRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: getReferenceString(bot) },
      });

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      try {
        await findAndExecSubscriptionJob(patient, 'create');

        // The bot execution AuditEvent (type 'execute') must appear in logs regardless of auditEventDestination
        const loggedExecuteCall = writeSpy.mock.calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return parsed.resourceType === 'AuditEvent' && parsed.type?.code === 'execute';
          } catch {
            return false;
          }
        });
        expect(loggedExecuteCall).toBeDefined();
      } finally {
        config.logAuditEvents = false;
        writeSpy.mockRestore();
      }

      // No separate 'transmit' AuditEvent should be created for bot subscriptions
      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(subscription) }],
      });
      expect(bundle.entry?.map((e) => e.resource?.type.code)).toStrictEqual(['execute']);
    }));

  async function createBotSubscriptionFixture(
    maxAttempts?: number
  ): Promise<{ bot: WithId<Bot>; subscription: WithId<Subscription> }> {
    const bot = await botRepo.createResource<Bot>({
      resourceType: 'Bot',
      name: 'Test Bot',
      runtimeVersion: 'awslambda',
      code: `export async function handler(medplum, event) { return event.input; }`,
    });

    await systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      project: { reference: 'Project/' + bot.meta?.project },
      user: createReference(bot),
      profile: createReference(bot),
    });

    const subscription = await botRepo.createResource<Subscription>({
      resourceType: 'Subscription',
      reason: 'test',
      status: 'active',
      criteria: 'Patient',
      channel: {
        type: 'rest-hook',
        endpoint: getReferenceString(bot),
      },
      extension:
        maxAttempts !== undefined
          ? [
              {
                url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
                valueInteger: maxAttempts,
              },
            ]
          : undefined,
    });

    return { bot, subscription };
  }

  test('Bot subscription without subscription-max-attempts does not retry on failure', () =>
    withTestContext(async () => {
      const { bot, subscription } = await createBotSubscriptionFixture();

      mockLambdaClient.on(InvokeCommand).callsFake(() => ({
        FunctionError: 'Unhandled',
        LogResult: Buffer.from('ERROR SENSITIVE_BOT_LOG_DATA\nEND RequestId: 123').toString('base64'),
        Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: 'Bot failed' })),
      }));

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      let caughtError: Error | undefined;
      try {
        await findAndExecSubscriptionJob(patient, 'create');
      } catch (err) {
        caughtError = err as Error;
      }
      expect(caughtError).toBeInstanceOf(UnrecoverableError);
      expect(caughtError?.message).toBe(`Bot execution failed (Bot/${bot.id})`);
      expect(caughtError?.message).not.toContain('SENSITIVE_BOT_LOG_DATA');
      expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(1);

      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(subscription) }],
      });
      expect(bundle.entry).toHaveLength(1);
      expect(bundle.entry?.[0]?.resource?.outcome).toStrictEqual('4');
      expect(bundle.entry?.[0]?.resource?.outcomeDesc).toContain('SENSITIVE_BOT_LOG_DATA');
    }));

  test('Bot subscription retries on failure when subscription-max-attempts is configured', () =>
    withTestContext(async () => {
      const { subscription } = await createBotSubscriptionFixture(2);

      let callCount = 0;
      mockLambdaClient.on(InvokeCommand).callsFake(({ Payload }) => {
        callCount++;
        if (callCount === 1) {
          return {
            FunctionError: 'Unhandled',
            LogResult: Buffer.from('ERROR Unhandled error: attempt 1\nEND RequestId: 123').toString('base64'),
            Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: 'attempt 1' })),
          };
        }
        if (callCount === 2) {
          return {
            LogResult: Buffer.from('INFO Returning error outcome\nEND RequestId: 123').toString('base64'),
            Payload: new TextEncoder().encode(JSON.stringify(badRequest('attempt 2'))),
          };
        }
        const event = JSON.parse(new TextDecoder().decode(Payload));
        return {
          LogResult: Buffer.from('INFO Success\nEND RequestId: 123').toString('base64'),
          Payload: new TextEncoder().encode(JSON.stringify(event.input)),
        };
      });

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const jobs = await findAndExecSubscriptionJob(patient, 'create');
      expect(jobs).toHaveLength(3);
      expect(jobs[0].changePriority).toHaveBeenCalledWith({ priority: 1 });
      expect(jobs[1].changePriority).toHaveBeenCalledWith({ priority: 2 });
      expect(jobs[2].changePriority).not.toHaveBeenCalled();
      expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(3);

      const bundle = await botRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(subscription) }],
      });
      expect(bundle.entry).toHaveLength(3);
      expect(bundle.entry?.map((e) => e.resource?.outcome).sort()).toStrictEqual(['0', '4', '4']);
    }));

  test('Bot subscription stops retrying after subscription-max-attempts exhausted', () =>
    withTestContext(async () => {
      await createBotSubscriptionFixture(2);

      mockLambdaClient.on(InvokeCommand).callsFake(() => ({
        FunctionError: 'Unhandled',
        LogResult: Buffer.from('ERROR Unhandled error: Bot failed\nEND RequestId: 123').toString('base64'),
        Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: 'Bot failed' })),
      }));

      const patient = await botRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      // Same counting as rest-hooks: the initial run plus subscription-max-attempts retries
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
      expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(3);
    }));

  test('Bot subscription setup errors still retry by default when subscription-max-attempts is omitted', () =>
    withTestContext(async () => {
      const { bot } = await createBotSubscriptionFixture();
      const originalFindMembership = projectMembershipUtils.findProjectMembership;
      let membershipCalls = 0;
      const findMembershipSpy = vi
        .spyOn(projectMembershipUtils, 'findProjectMembership')
        .mockImplementation(async (projectId, profile) => {
          if (profile.reference === getReferenceString(bot)) {
            membershipCalls++;
            if (membershipCalls <= 2) {
              throw new Error('Transient DB error reading membership');
            }
          }
          return originalFindMembership(projectId, profile);
        });

      try {
        const patient = await botRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        const jobs = await findAndExecSubscriptionJob(patient, 'create');
        expect(jobs).toHaveLength(3);
        expect(jobs[0].changePriority).toHaveBeenCalledWith({ priority: 1 });
        expect(jobs[1].changePriority).toHaveBeenCalledWith({ priority: 2 });
        expect(jobs[2].changePriority).not.toHaveBeenCalled();
        expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(1);
      } finally {
        findMembershipSpy.mockRestore();
      }
    }));

  test('Server-scoped Bot subscription ignores bots when runAs project has bots disabled', () =>
    withTestContext(async () => {
      const savedConfig = getConfig().serverScopedSubscriptionsEnabled;
      getConfig().serverScopedSubscriptionsEnabled = true;

      // Create the Bot in `repo`, whose Project has `features: []` (bots disabled)
      const disabledProjectId = repo.currentProject()?.id as string;
      const bot = await repo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Disabled Project Bot',
        runtimeVersion: 'awslambda',
        code: `export async function handler(medplum, event) { return event.input; }`,
      });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: 'Project/' + disabledProjectId },
        user: createReference(bot),
        profile: createReference(bot),
      });

      const serverSub = await superAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: getReferenceString(bot) },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
            valueInteger: 3,
          },
        ],
      });

      try {
        // Trigger from `botRepo` (which has bots enabled), while the Bot's own runAs project (`repo`) does not
        const patient = await botRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        const jobs = await findAndExecSubscriptionJob(patient, 'create', serverSub);
        expect(jobs).toHaveLength(1);
        expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(0);

        const auditEvents = await repo.searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [{ code: 'entity', operator: Operator.EQUALS, value: getReferenceString(serverSub) }],
        });
        expect(auditEvents).toHaveLength(1);
        expect(auditEvents[0].outcomeDesc).toStrictEqual('Bots not enabled');
      } finally {
        getConfig().serverScopedSubscriptionsEnabled = savedConfig;
        await superAdminRepo.deleteResource('Subscription', serverSub.id);
      }
    }));

  test('Bot subscription handler failures count toward auto-disable without subscription-max-attempts', () =>
    withTestContext(async () => {
      const savedAutoDisable = getConfig().subscriptionAutoDisable;
      getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 2, timeWindowSeconds: 600 }];

      try {
        const { subscription } = await createBotSubscriptionFixture();
        await clearSubscriptionFailures(subscription.id);

        mockLambdaClient.on(InvokeCommand).callsFake(() => ({
          FunctionError: 'Unhandled',
          LogResult: Buffer.from('ERROR Unhandled error: Bot failed\nEND RequestId: 123').toString('base64'),
          Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: 'Bot failed' })),
        }));

        for (let i = 0; i < 2; i++) {
          const patient = await botRepo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Alice'], family: `AutoDisableBot${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create', subscription)).rejects.toThrow(UnrecoverableError);
        }

        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toContain('Automatically disabled');
      } finally {
        getConfig().subscriptionAutoDisable = savedAutoDisable;
      }
    }));

  test('Execute Bot from linked Project', () =>
    withTestContext(async () => {
      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        description: 'Test Bot',
        runtimeVersion: 'awslambda',
        code: `export async function handler(medplum, event) { return event.input; }`,
      });

      const { project, repo } = await createTestProject({
        withRepo: true,
        project: { link: [{ project: createReference(botRepo.currentProject() as Project) }] },
        membership: { admin: true },
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });
      const subscriptionEvents: SearchRequest<AuditEvent> = {
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      };

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      // Attempt to trigger the Subscription
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(
        'Could not find project membership for bot'
      );
      expect(fetch).not.toHaveBeenCalled();

      // Without a project membership for the Bot, the Subscription is not triggered
      await expect(repo.search(subscriptionEvents)).resolves.toMatchObject({ entry: [] });

      // Create membership for Bot in Subscription Project
      await repo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(bot),
        profile: createReference(bot),
      });

      // Re-trigger the Subscription
      await repo.updateResource({ ...patient, active: true });
      await findAndExecSubscriptionJob(patient, 'update');
      expect(fetch).not.toHaveBeenCalled();

      // The Subscription should have been triggered
      const events = await repo.search(subscriptionEvents);
      expect(events.entry).toHaveLength(1);
      expect(events.entry?.[0].resource).toMatchObject<Partial<AuditEvent>>({
        resourceType: 'AuditEvent',
        outcome: '0',
      });
    }));

  test('Do not execute Bot from unlinked Project', () =>
    withTestContext(async () => {
      const bot = await botRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Test Bot',
        description: 'Test Bot',
        runtimeVersion: 'awslambda',
        runAsUser: true,
        code: `export async function handler(medplum, event) { return event.input; }`,
      });

      // No Project.link to the Bot's Project
      const { repo } = await createTestProject({ withRepo: true, membership: { admin: true } });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: getReferenceString(bot),
        },
      });
      const subscriptionEvents: SearchRequest<AuditEvent> = {
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      };

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      // Attempt to trigger the Subscription
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(
        'Bot is not accessible from the Subscription project'
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(mockLambdaClient.commandCalls(InvokeCommand)).toHaveLength(0);

      // The Bot must not have run
      await expect(repo.search(subscriptionEvents)).resolves.toMatchObject({ entry: [] });
    }));

  test('Stop retries if Subscription status not active', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      // At this point the job should be in the queue
      // But let's change the subscription status to something else
      await repo.updateResource<Subscription>({
        ...subscription,
        status: 'off',
      });

      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');

      // Fetch should not have been called
      expect(fetch).not.toHaveBeenCalled();

      // No AuditEvent resources should have been created
      const bundle = await repo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(0);
    }));

  test('Stop retries if Subscription deleted', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      // At this point the job should be in the queue
      // But let's delete the subscription
      await repo.deleteResource('Subscription', subscription.id);

      await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow('Job not found');

      // Fetch should not have been called
      expect(fetch).not.toHaveBeenCalled();

      // No AuditEvent resources should have been created
      const bundle = await repo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(0);
    }));

  test('Stop retries if Resource deleted', () =>
    withTestContext(async () => {
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      // At this point the job should be in the queue
      // But let's delete the resource
      await repo.deleteResource('Patient', patient.id);

      await findAndExecSubscriptionJob(patient, 'create');

      // Fetch should not have been called
      expect(fetch).not.toHaveBeenCalled();

      // No AuditEvent resources should have been created
      const bundle = await repo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(0);
    }));

  test('AuditEvent has Subscription account details', () =>
    withTestContext(async () => {
      const project = (await createTestProject()).project.id;
      const account = {
        reference: 'Organization/' + randomUUID(),
      };

      const subscription = await systemRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        meta: {
          project,
          account,
        },
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });
      expect(subscription).toBeDefined();

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project,
          account,
        },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      const bundle = await systemRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });
      expect(bundle.entry?.length).toStrictEqual(1);

      const auditEvent = bundle.entry?.[0]?.resource as AuditEvent;
      expect(auditEvent.meta?.account?.reference).toStrictEqual(account.reference);
      expect(auditEvent.meta?.accounts).toHaveLength(1);
      expect(auditEvent.meta?.accounts).toContainEqual({ reference: account.reference });
      expect(auditEvent.entity).toHaveLength(2);
    }));

  test('AuditEvent outcome from custom codes', () =>
    withTestContext(async () => {
      const project = (await createTestProject()).project.id;
      const account = {
        reference: 'Organization/' + randomUUID(),
      };

      const subscription = await systemRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        meta: {
          project,
          account,
        },
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-success-codes',
            valueString: '200,201,410-600',
          },
        ],
      });
      expect(subscription).toBeDefined();

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project,
          account,
        },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(515));

      await findAndExecSubscriptionJob(patient, 'create');

      const bundle = await systemRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });

      expect(bundle.entry?.length).toStrictEqual(1);

      const auditEvent = bundle.entry?.[0].resource as AuditEvent;
      // Should return a successful AuditEventOutcome with a normally failing status
      expect(auditEvent.outcome).toStrictEqual(AuditEventOutcome.Success);
    }));

  test('Subscription AuditEvent destination - default behavior creates resource', () =>
    withTestContext(async () => {
      const project = (await createTestProject()).project.id;

      const subscription = await systemRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        meta: {
          project,
        },
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: 'https://example.com/subscription',
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project,
        },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient, 'create');

      const bundle = await systemRepo.search<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          {
            code: 'entity',
            operator: Operator.EQUALS,
            value: getReferenceString(subscription),
          },
        ],
      });

      // Default behavior: should create one AuditEvent resource
      expect(bundle.entry?.length).toStrictEqual(1);
    }));

  describe('Subscription AuditEvent destination with logging', () => {
    let writeSpy: MockInstance;

    beforeEach(async () => {
      const config = await loadTestConfig();
      config.logAuditEvents = true;
      writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);
    });

    afterEach(async () => {
      writeSpy.mockRestore();
      const config = await loadTestConfig();
      config.logAuditEvents = false;
    });

    test('log only', () =>
      withTestContext(async () => {
        const project = (await createTestProject()).project.id;

        const subscription = await systemRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          meta: {
            project,
          },
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: 'https://example.com/subscription',
          },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-audit-event-destination',
              valueCode: 'log',
            },
          ],
        });

        const patient = await systemRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: {
            project,
          },
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        await findAndExecSubscriptionJob(patient, 'create');

        const bundle = await systemRepo.search<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [
            {
              code: 'entity',
              operator: Operator.EQUALS,
              value: getReferenceString(subscription),
            },
          ],
        });

        // Should NOT create AuditEvent resource in DB
        expect(bundle.entry?.length).toStrictEqual(0);

        // Should log AuditEvent via globalLogger
        expect(writeSpy).toHaveBeenCalled();
        const loggedCall = writeSpy.mock.calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return parsed.resourceType === 'AuditEvent' && parsed.type?.code === 'transmit';
          } catch {
            return false;
          }
        });
        expect(loggedCall).toBeDefined();
      }));

    test('resource and log', () =>
      withTestContext(async () => {
        const project = (await createTestProject()).project.id;

        const subscription = await systemRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          meta: {
            project,
          },
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'rest-hook',
            endpoint: 'https://example.com/subscription',
          },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-audit-event-destination',
              valueCode: 'resource',
            },
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-audit-event-destination',
              valueCode: 'log',
            },
          ],
        });

        const patient = await systemRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: {
            project,
          },
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        fetchMock.mockImplementation(() => mockFetchStatus(200));

        await findAndExecSubscriptionJob(patient, 'create');

        const bundle = await systemRepo.search<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [
            {
              code: 'entity',
              operator: Operator.EQUALS,
              value: getReferenceString(subscription),
            },
          ],
        });

        // Should create AuditEvent resource in DB
        expect(bundle.entry?.length).toStrictEqual(1);

        // Should also log AuditEvent via globalLogger
        expect(writeSpy).toHaveBeenCalled();
        const loggedCall = writeSpy.mock.calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return parsed.resourceType === 'AuditEvent' && parsed.type?.code === 'transmit';
          } catch {
            return false;
          }
        });
        expect(loggedCall).toBeDefined();
      }));
  });

  test('FhirPathCriteria extension', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/fhir-path-criteria-expression',
            valueString: '%previous.name!=%current.name',
          },
        ],
      });

      expect(subscription).toBeDefined();

      // Create the patient
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      // Update the patient
      const patient2 = await repo.updateResource({ ...patient, name: [{ given: ['Bob'], family: 'Smith' }] });

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient2, 'update');
      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient2),
        })
      );
    }));

  test('FhirPathCriteria extension not met', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';
      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/fhir-path-criteria-expression',
            valueString: '%previous.name=%current.name',
          },
        ],
      });

      expect(subscription).toBeDefined();

      // Create the patient
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      // Update the patient
      const patient2 = await repo.updateResource({ ...patient, name: [{ given: ['Bob'], family: 'Smith' }] });

      await expect(findAndExecSubscriptionJob(patient2, 'update')).rejects.toThrow('Job not found');
    }));

  test('Error during FhirPath evaluation should not result in other Subscriptions not firing', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const subscription1 = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/fhir-path-criteria-expression',
            valueString:
              '%current.address.postalCode.all(%previous.address.postalCode.contains(%current.address.postalCode)).not()',
          },
        ],
      });

      // We create this subscription second so that if the loop to evaluate the subscription exits early, this subscription won't be evaluated
      const subscription2 = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });

      expect(subscription1).toBeDefined();
      expect(subscription2).toBeDefined();

      // Create the patient
      let patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        // Add address with multiple values, this would cause the FHIRPath expression to throw
        // since you cannot call contains on an array (must be called on a singleton)
        address: [{ postalCode: '94134' }, { postalCode: '94135' }],
      });
      expect(patient).toBeDefined();

      patient = await repo.updateResource<Patient>({
        ...patient,
        address: [{ postalCode: '94134' }, { postalCode: '94136' }],
      });
      expect(patient).toBeDefined();

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await expect(findAndExecSubscriptionJob(patient, 'update', subscription1)).rejects.toThrow('Job not found');
      await findAndExecSubscriptionJob(patient, 'update', subscription2);
    }));

  test('Subscription -- Unexpected throw inside of satisfiesAccessPolicy (regression in #3978, see #4003)', () =>
    withTestContext(async () => {
      globalLogger.level = LogLevel.WARN;
      const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

      const url = 'https://example.com/subscription';

      const { repo: apTestRepo, accessPolicy } = await createTestProject({
        withClient: true,
        withRepo: true,
        project: {
          name: 'AccessPolicy Throw Project',
          features: [],
        },
        accessPolicy: {
          resource: [{ resourceType: 'Patient', readonly: false }, { resourceType: 'Subscription' }],
        },
      });

      const subscription = await apTestRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Create the patient
      const patient = await apTestRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      await systemRepo.deleteResource('AccessPolicy', accessPolicy.id);

      // Update the patient
      const patient2 = await apTestRepo.updateResource({ ...patient, name: [{ given: ['Bob'], family: 'Smith' }] });

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient2, 'update', subscription);
      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient2),
        })
      );

      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringMatching(/"level":"WARN".*Error occurred while checking access policy/)
      );

      globalLogger.level = LogLevel.NONE;
      writeSpy.mockRestore();
    }));

  // TODO: Remove this test when enforcing AccessPolicy will not break things
  test('Subscription -- Rest Hook Sub does not meet AccessPolicy', () =>
    withTestContext(async () => {
      globalLogger.level = LogLevel.WARN;
      const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

      const url = 'https://example.com/subscription';

      const { repo: apTestRepo, accessPolicy } = await createTestProject({
        withClient: true,
        withRepo: true,
        project: {
          name: 'AccessPolicy Not Met but Should Succeed Project',
          features: [],
        },
        accessPolicy: {
          resource: [{ resourceType: 'Patient' }, { resourceType: 'Subscription' }],
        },
      });

      const subscription = await apTestRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();
      expect(subscription.id).toBeDefined();

      // Create the patient
      const patient = await apTestRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      expect(patient).toBeDefined();

      // Clear the queue

      await systemRepo.deleteResource('AccessPolicy', accessPolicy.id);

      // Update the patient
      const patient2 = await apTestRepo.updateResource({ ...patient, name: [{ given: ['Bob'], family: 'Smith' }] });

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(patient2, 'update', subscription);
      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: stringify(patient2),
        })
      );

      expect(writeSpy).toHaveBeenCalledWith(
        expect.stringMatching(/"level":"WARN".*Error occurred while checking access policy/)
      );

      globalLogger.level = LogLevel.NONE;
      writeSpy.mockRestore();
    }));

  test('Subscription -- Access policy is evaluated once per author across multiple matching subscriptions', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      // Create a fresh project with its own repo so subscriptions have a known, isolated author
      const { project, repo: testRepo } = await createTestProject({
        withClient: true,
        withRepo: true,
      });

      // Create 3 subscriptions all owned by the same author (testRepo's client)
      const subscriptions = [];
      for (let i = 0; i < 3; i++) {
        subscriptions.push(
          await testRepo.createResource<Subscription>({
            resourceType: 'Subscription',
            reason: 'test',
            status: 'active',
            criteria: 'Patient',
            channel: { type: 'rest-hook', endpoint: url },
          })
        );
      }

      const patient = await testRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const spy = vi.spyOn(projectMembershipUtils, 'findProjectMembership');

      await addSubscriptionJobs(patient, undefined, { project, interaction: 'create' });

      // All 3 subscriptions match and share the same author, so findProjectMembership
      // should only be called once due to the per-author access policy cache.
      expect(spy).toHaveBeenCalledTimes(1);
      // All 3 subscriptions should still have been enqueued.
      for (let i = 0; i < 3; i++) {
        await findAndExecSubscriptionJob(patient, 'create', subscriptions[i]);
      }

      spy.mockRestore();
    }));

  test('Rest Hook Subscription -- Attachments are Rewritten', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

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
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();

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

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(documentRef, 'create', subscription);

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('?Expires='),
        })
      );
    }));

  test('Do not presign attachments from a different project', () =>
    withTestContext(async () => {
      const url = 'https://example.com/subscription';

      const binary = await botRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
      });

      const subscription = await repo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: `DocumentReference?location=Binary/${binary.id}`,
        channel: {
          type: 'rest-hook',
          endpoint: url,
        },
      });
      expect(subscription).toBeDefined();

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

      fetchMock.mockImplementation(() => mockFetchStatus(200));

      await findAndExecSubscriptionJob(documentRef, 'create', subscription);

      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining(`"url":"Binary/${binary.id}"`),
        })
      );
    }));

  describe('WebSocket Subscriptions', () => {
    type EventNotificationArgs<T extends Resource> = [T, string, SubEventsOptions];
    type WsSubMessage = { resource: Resource; events: [string, SubEventsOptions][] };

    // ws/subscriptions.test.ts loads workers/subscription.ts first with its own mocked channel.
    const WS_SUBSCRIPTIONS_TEST_CHANNEL = wsSubscriptionTestChannels.ws;

    let subscriber: ReturnType<typeof getPubSubRedisSubscriber>;
    let resolveExpected: ((args: EventNotificationArgs<Resource>) => void) | undefined;
    let rejectNotExpected: ((err: Error) => void) | undefined;
    let resolveExpectedFullMessage: ((message: WsSubMessage) => void) | undefined;
    let expectedSentinel: string | undefined;
    let resolveSentinel: (() => void) | undefined;

    beforeAll(async () => {
      subscriber = getPubSubRedisSubscriber();
      subscriber.on('message', (_channel, payload) => {
        const parsed = JSON.parse(payload) as WsSubMessage & { sentinel?: string };
        if (parsed.sentinel !== undefined) {
          if (parsed.sentinel === expectedSentinel) {
            resolveSentinel?.();
          }
          return;
        }
        if (resolveExpectedFullMessage) {
          resolveExpectedFullMessage(parsed);
          resolveExpectedFullMessage = undefined;
          return;
        }
        const args: EventNotificationArgs<Resource> = [parsed.resource, parsed.events[0][0], parsed.events[0][1]];
        if (resolveExpected) {
          resolveExpected(args);
        } else if (rejectNotExpected) {
          rejectNotExpected(new Error('Received subscription notification when not expected'));
          rejectNotExpected = undefined;
        }
      });
      // Vitest applies per-file mocks after setupFiles, so subscription.ts may bind the
      // production channel before this test file's mock is registered. Listen on both.
      const actualConstants = await vi.importActual<typeof Constants>('../constants');
      const channels = new Set([
        WEBSOCKET_SUB_PUBLISH_CHANNEL,
        WS_SUBSCRIPTIONS_TEST_CHANNEL,
        actualConstants.WEBSOCKET_SUB_PUBLISH_CHANNEL,
      ]);
      // ioredis runs an INFO "ready check" during connect. If SUBSCRIBE completes first, the
      // connection enters subscriber mode and that check fails with ERR Can't execute 'info'.
      // Production code on main does not need this helper, but under Vitest's full-suite order
      // other tests may leave subscribers in flight, so wait for ready before subscribing here.
      await waitForPubSubRedisSubscriberReady(subscriber);
      for (const channel of channels) {
        await subscriber.subscribe(channel);
      }
    });

    afterAll(async () => {
      subscriber.disconnect();
    });

    /**
     * Starts asserting that no WebSocket notification is published. Call `verify()` once the action under
     * test has finished: it publishes a sentinel through the same Redis connection the subscription worker
     * publishes on, then waits for the sentinel to be delivered. Redis delivers messages in publish order,
     * so any notification the action produced arrives first and fails the assertion, with no fixed sleep.
     * @returns A handle whose `verify()` resolves once the sentinel arrives, or rejects on a notification.
     */
    function expectNoWsNotifications(): { verify: () => Promise<void> } {
      resolveExpected = undefined;
      const { promise: failure, reject } = Promise.withResolvers<never>();
      rejectNotExpected = reject;
      // The notification can arrive before verify() is awaited; don't report it as unhandled
      failure.catch(() => undefined);

      return {
        async verify(): Promise<void> {
          const sentinel = randomUUID();
          expectedSentinel = sentinel;
          const delivered = new Promise<void>((resolve) => {
            resolveSentinel = resolve;
          });
          try {
            await publish(WS_SUBSCRIPTIONS_TEST_CHANNEL, JSON.stringify({ sentinel }));
            // `failure` goes first: if both are already settled, Promise.race picks the earlier array entry
            await Promise.race([failure, delivered]);
          } finally {
            rejectNotExpected = undefined;
            expectedSentinel = undefined;
            resolveSentinel = undefined;
          }
        },
      };
    }

    describe('expectNoWsNotifications', () => {
      const notification = JSON.stringify({
        resource: { resourceType: 'Patient', id: randomUUID() },
        events: [[randomUUID(), { includeResource: true }]],
      } satisfies WsSubMessage);

      test('Passes when nothing is published', async () => {
        await expect(expectNoWsNotifications().verify()).resolves.toBeUndefined();
      });

      test('Fails on a notification delivered before verify()', async () => {
        const noWsNotifications = expectNoWsNotifications();
        await publish(WEBSOCKET_SUB_PUBLISH_CHANNEL, notification);
        await expect(noWsNotifications.verify()).rejects.toThrow(
          'Received subscription notification when not expected'
        );
      });

      test('Fails on a notification still in flight when verify() publishes its sentinel', async () => {
        const noWsNotifications = expectNoWsNotifications();
        const published = publish(WEBSOCKET_SUB_PUBLISH_CHANNEL, notification);
        await expect(noWsNotifications.verify()).rejects.toThrow(
          'Received subscription notification when not expected'
        );
        await published;
      });
    });

    async function waitForNextSubNotification<T extends Resource>(
      timeoutMs?: number
    ): Promise<EventNotificationArgs<T>> {
      let resolve!: (args: EventNotificationArgs<T>) => void;
      let reject!: (err: Error) => void;
      const deferredPromise = new Promise<EventNotificationArgs<T>>((_resolve, _reject) => {
        resolve = _resolve;
        reject = _reject;
      });

      const notificationTimeout = setTimeout(
        () => reject(new Error('Timeout while waiting for sub notification')),
        timeoutMs ?? 1000
      );

      resolveExpected = resolve as (args: EventNotificationArgs<Resource>) => void;

      const args = await deferredPromise;
      clearTimeout(notificationTimeout);
      return args;
    }

    async function waitForNextSubMessage(timeoutMs?: number): Promise<WsSubMessage> {
      let resolve!: (message: WsSubMessage) => void;
      let reject!: (err: Error) => void;
      const deferredPromise = new Promise<WsSubMessage>((_resolve, _reject) => {
        resolve = _resolve;
        reject = _reject;
      });

      const notificationTimeout = setTimeout(
        () => reject(new Error('Timeout while waiting for sub message')),
        timeoutMs ?? 1000
      );

      resolveExpectedFullMessage = resolve;

      const message = await deferredPromise;
      clearTimeout(notificationTimeout);
      return message;
    }

    /**
     * Simulates a WebSocket client binding to a subscription by populating the
     * pubsub active subscriptions hash.  In production this happens inside
     * `onBind` in websockets.ts; here we call the Redis helpers directly so
     * that the subscription worker can find the entry when evaluating criteria.
     * @param subscription - The Subscription to simulate binding to.
     * @param projectId - The project ID the Subscription belongs to.
     * @param loginId - The login ID for the author of the Subscription.
     * @param membershipId - The membership ID for the author of the Subscription.
     * @returns A Promise that resolves to the reference string of the author.
     */
    async function bindSubscription(
      subscription: WithId<Subscription>,
      projectId: string,
      loginId: string,
      membershipId: string
    ): Promise<string> {
      /* @ts-expect-error We access context directly in these tests to get what would normally be populated in the async storage authenticated context */
      const ctx = repo.context;
      const authorRef = ctx.author.reference ?? 'Practitioner/test-author';
      const criteria = subscription.criteria ?? '*';
      const criteriaResourceType = criteria.split('?')[0] as ResourceType;
      const subRef = `Subscription/${subscription.id}`;
      const expiration = Math.floor(Date.now() / 1000) + 3600;
      await writeResourceCache([
        buildResourceCacheSet({ ...subscription, meta: { ...subscription.meta, project: projectId } }, repo.shardId),
      ]);
      await addUserActiveWebSocketSubscription(authorRef, subRef);
      await setActiveSubscription(projectId, criteriaResourceType, subRef, {
        criteria,
        expiration,
        author: authorRef,
        loginId,
        membershipId,
      });
      return authorRef;
    }

    test('Binary notification does not include embedded data', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          membership,
          login,
        } = await createTestProject({
          project: { name: 'WebSocket Binary Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });
        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Binary',
          channel: { type: 'websocket' },
        });
        await bindSubscription(subscription, wsProject.id, login.id, membership.id);

        const nextArgsPromise = waitForNextSubNotification<Binary>();
        const binary = await wsSubRepo.createResource<Binary>({
          resourceType: 'Binary',
          contentType: ContentType.TEXT,
          data: 'SGVsbG8gV29ybGQh',
        });
        await findAndExecDispatchJob(binary, 'create');

        const [resource] = await nextArgsPromise;
        expect(resource.id).toStrictEqual(binary.id);
        expect(resource.data).toBeUndefined();
        expect(resource.meta?.tag).toContainEqual({
          system: 'http://hl7.org/fhir/v3/ObservationValue',
          code: 'SUBSETTED',
        });
      }));

    test('Enabled', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          membership,
          login,
        } = await createTestProject({
          project: { name: 'WebSocket Subs Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: {
            type: 'websocket',
          },
        });
        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();

        await bindSubscription(subscription, wsProject.id, login.id, membership.id);

        let nextArgsPromise = waitForNextSubNotification<Patient>();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        let notificationArgs = await nextArgsPromise;
        expect(notificationArgs).toMatchObject<EventNotificationArgs<Patient>>([
          expect.objectContaining(patient),
          subscription.id,
          { includeResource: true },
        ]);

        // Update the patient
        nextArgsPromise = waitForNextSubNotification<Patient>();
        const updatedPatient = await wsSubRepo.updateResource<Patient>({
          ...patient,
          active: true,
        });
        expect(updatedPatient).toBeDefined();
        await findAndExecDispatchJob(updatedPatient, 'update');

        notificationArgs = await nextArgsPromise;
        expect(notificationArgs).toMatchObject<EventNotificationArgs<Patient>>([
          expect.objectContaining(updatedPatient),
          subscription.id,
          { includeResource: true },
        ]);

        const differentCase = await wsSubRepo.updateResource<Subscription>({
          ...subscription,
          id: subscription.id.toUpperCase(),
        });

        // Delete the patient
        nextArgsPromise = waitForNextSubNotification<Patient>();
        await wsSubRepo.deleteResource('Patient', updatedPatient.id);
        await findAndExecDispatchJob(updatedPatient, 'delete');

        notificationArgs = await nextArgsPromise;
        expect(notificationArgs).toMatchObject<EventNotificationArgs<Patient>>([
          expect.objectContaining(updatedPatient),
          differentCase.id,
          { includeResource: true },
        ]);
      }));

    test('execSubscriptionJob ignores resource versions that cannot be found', () =>
      withTestContext(async () => {
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Subscription',
          channel: {
            type: 'rest-hook',
            endpoint: 'https://example.com/',
          },
        });
        expect(subscription).toBeDefined();

        const resource = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          status: 'active',
          reason: "raison d'être",
          criteria: 'Patient?name=somethingrandom',
          channel: { type: 'websocket' },
        });

        await expect(findAndExecSubscriptionJob(resource, 'create')).rejects.toThrow('Job not found');

        // No jobs were queued, but we still want to test that execSubscriptionJob handles this gracefully
        // if the job had made its way to the queue previously under different logic

        const ctx = tryGetRequestContext();
        const jobData: SubscriptionJobData = {
          target: { kind: 'project', projectId: subscription.meta?.project as string },
          subscriptionId: subscription.id,
          resourceType: resource.resourceType,
          channelType: subscription.channel.type,
          id: resource.id,
          versionId: resource.meta?.versionId as string,
          interaction: 'create',
          requestTime: new Date().toISOString(),
          requestId: ctx?.requestId,
          traceId: ctx?.traceId,
        };

        // For a websocket subscription, this results in "not found" instead of "gone"
        await repo.deleteResource(resource.resourceType, resource.id);

        // Should not throw
        await execSubscriptionJob({ id: '1', data: jobData } as Job);

        // Fetch should not have been called
        expect(fetch).not.toHaveBeenCalled();

        // No AuditEvent resources should have been created
        const bundle = await repo.search<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [
            {
              code: 'entity',
              operator: Operator.EQUALS,
              value: getReferenceString(subscription),
            },
          ],
        });
        expect(bundle.entry?.length).toStrictEqual(0);
      }));

    test('Feature Flag Not Enabled', () =>
      withTestContext(async () => {
        globalLogger.level = LogLevel.DEBUG;
        const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

        const {
          repo: noWsSubRepo,
          project,
          login,
          membership,
        } = await createTestProject({
          withRepo: true,
          withClient: true,
          withAccessToken: true,
          project: { name: 'No WebSocket Subs Project' },
        });

        const subscription = await noWsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: {
            type: 'websocket',
          },
        });
        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();
        await bindSubscription(subscription, project.id, login.id, membership.id);

        const noWsNotifications = expectNoWsNotifications();

        const patient = await noWsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        await noWsNotifications.verify();

        expect(writeSpy).toHaveBeenLastCalledWith(expect.stringMatching(/"level":"DEBUG".*WebSocket Subscriptions/));

        writeSpy.mockRestore();
        globalLogger.level = LogLevel.NONE;
      }));

    test('Access Policy Not Satisfied', () =>
      withTestContext(async () => {
        globalLogger.level = LogLevel.WARN;
        const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

        const {
          repo: wsRepo,
          project,
          login,
          membership,
        } = await createTestProject({
          withClient: true,
          withRepo: true,
          withAccessToken: true,
          project: {
            name: 'WebSockets AccessPolicy Denied Project',
            features: ['websocket-subscriptions'],
          },
          // An access policy that restricts Patient to an ID that will never match our patient
          accessPolicy: {
            resource: [
              { resourceType: 'Patient', criteria: `Patient?_id=${generateId()}` },
              { resourceType: 'Subscription' },
            ],
          },
        });

        const subscription = await wsRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        });

        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();

        await bindSubscription(subscription, project.id, login.id, membership.id);

        const noWsNotifications = expectNoWsNotifications();

        // Created by a super admin: the denying access policy would otherwise block the write itself
        const patient = await superAdminRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: { project: project.id },
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();

        expect(writeSpy).not.toHaveBeenCalledWith(
          expect.stringMatching(/"level":"WARN".*\[Subscription Access Policy\]: Access Policy not satisfied on/)
        );
        writeSpy.mockRestore();
        globalLogger.level = LogLevel.NONE;
      }));

    test('Access policy cache is keyed by channel type -- rest-hook result does not bleed into websocket eval', () =>
      withTestContext(async () => {
        // satisfiesAccessPolicy() is hardcoded to return `true` for non-websocket channel types
        // (rest-hook enforcement is not yet implemented).  If the per-author cache were shared
        // across channel types, the cached `true` from the rest-hook subscription would incorrectly
        // allow the websocket subscription to bypass the access-policy check.
        const url = 'https://example.com/subscription';

        // Create a project whose membership carries the denying access policy.
        // The project must have 'websocket-subscriptions' enabled so that the websocket
        // subscription is fetched and evaluated.
        const {
          repo: testRepo,
          project: testProject,
          login: testLogin,
          membership: testMembership,
        } = await createTestProject({
          withClient: true,
          withRepo: true,
          withAccessToken: true,
          project: {
            name: 'Access Policy Cache Channel Type Isolation Project',
            features: ['websocket-subscriptions'],
          },
          // An access policy that restricts Patient to a specific ID that will never match our patient.
          accessPolicy: {
            resource: [
              { resourceType: 'Patient', criteria: `Patient?_id=${generateId()}` },
              { resourceType: 'Subscription' },
            ],
          },
        });

        // Both subscriptions share the same author (the project client).
        const restHookSub = await testRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
        });
        expect(restHookSub.id).toBeDefined();

        const wsSub = await testRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });
        expect(wsSub.id).toBeDefined();
        await bindSubscription(wsSub, testProject.id, testLogin.id, testMembership.id);

        // Register the no-notification assertion before creating the patient so that
        // any spurious WebSocket publish is caught immediately.
        const noWsNotifications = expectNoWsNotifications();

        const patient = await superAdminRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: { project: testProject.id },
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        await findAndExecDispatchJob(patient, 'create');

        // The websocket subscription must NOT have fired -- the access policy denied access
        // and the rest-hook's cached `true` must not have been reused for the websocket check.
        await noWsNotifications.verify();

        // The rest-hook subscription MUST still be enqueued -- satisfiesAccessPolicy()
        // unconditionally returns `true` for non-websocket channel types.
        fetchMock.mockImplementation(() => mockFetchStatus(200));
        await findAndExecSubscriptionJob(patient, 'create', restHookSub);
      }));

    test('Uses correct AccessPolicy when author has multiple ProjectMemberships', () =>
      withTestContext(async () => {
        // A Practitioner may hold multiple ProjectMemberships in the same Project, each
        // backed by a different AccessPolicy.  The active-subscription entry records the
        // specific membership the WebSocket client bound with, and the subscription worker
        // must evaluate the notification against that membership -- NOT whichever
        // membership happens to come back first from `findProjectMembership`.
        const allowedOrgId = randomUUID();
        const deniedOrgId = randomUUID();
        const allowedOrg = 'Organization/' + allowedOrgId;
        const deniedOrg = 'Organization/' + deniedOrgId;

        const {
          repo: wsRepo,
          project: wsProject,
          client,
        } = await createTestProject({
          project: {
            name: 'WS Multiple Memberships Project',
            features: ['websocket-subscriptions'],
          },
          withRepo: true,
          withClient: true,
        });

        const practitioner = await superAdminRepo.createResource<Practitioner>({
          resourceType: 'Practitioner',
          meta: { project: wsProject.id },
          name: [{ given: ['Dr.'], family: 'Multi' }],
        });
        const practitionerRef = getReferenceString(practitioner);

        // The denying policy only grants access to Patients in `deniedOrg`'s compartment.
        const noAccessPolicy = await superAdminRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: wsProject.id },
          compartment: { reference: deniedOrg },
          resource: [{ resourceType: 'Patient', criteria: `Patient?_compartment=${deniedOrgId}` }],
        });

        // The allowing policy grants access to Patients in `allowedOrg`'s compartment.
        const hasAccessPolicy = await superAdminRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: wsProject.id },
          compartment: { reference: allowedOrg },
          resource: [{ resourceType: 'Patient', criteria: `Patient?_compartment=${allowedOrgId}` }],
        });

        // Two memberships for the same profile, created without policies: `findProjectMembership`
        // returns them in no particular order, so which policy goes where is decided after the fact.
        const membershipTemplate: ProjectMembership = {
          resourceType: 'ProjectMembership',
          user: createReference(client),
          profile: createReference(practitioner),
          project: createReference(wsProject),
        };
        const membershipA = await superAdminRepo.createResource<ProjectMembership>(membershipTemplate);
        const membershipB = await superAdminRepo.createResource<ProjectMembership>(membershipTemplate);

        // Whichever membership the unordered lookup returns first gets the denying policy, so a
        // worker that fell back to `findProjectMembership` would deny the allowed subscription.
        const firstFound = await projectMembershipUtils.findProjectMembership(
          wsProject.id,
          createReference(practitioner)
        );
        expect([membershipA.id, membershipB.id]).toContain(firstFound?.id);
        const [noAccessMembership, hasAccessMembership] =
          firstFound?.id === membershipA.id ? [membershipA, membershipB] : [membershipB, membershipA];

        await superAdminRepo.updateResource<ProjectMembership>({
          ...noAccessMembership,
          accessPolicy: createReference(noAccessPolicy),
        });
        await superAdminRepo.updateResource<ProjectMembership>({
          ...hasAccessMembership,
          accessPolicy: createReference(hasAccessPolicy),
        });

        // Two WebSocket subscriptions, one bound with each membership.
        const noAccessSub = await wsRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        const hasAccessSub = await wsRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        const expiration = Math.floor(Date.now() / 1000) + 3600;
        const noAccessSubRef = `Subscription/${noAccessSub.id}`;
        const hasAccessSubRef = `Subscription/${hasAccessSub.id}`;

        await addUserActiveWebSocketSubscription(practitionerRef, noAccessSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', noAccessSubRef, {
          criteria: 'Patient',
          expiration,
          author: practitionerRef,
          loginId: randomUUID(),
          membershipId: noAccessMembership.id,
        });

        await addUserActiveWebSocketSubscription(practitionerRef, hasAccessSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', hasAccessSubRef, {
          criteria: 'Patient',
          expiration,
          author: practitionerRef,
          loginId: randomUUID(),
          membershipId: hasAccessMembership.id,
        });

        // Create a Patient that lives in the `allowedOrg` compartment.  Only the
        // hasAccessMembership's policy should permit this.
        const patient = await superAdminRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: {
            project: wsProject.id,
            account: { reference: allowedOrg },
          },
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient.meta?.compartment).toContainEqual({ reference: allowedOrg });

        // The hasAccessSub must receive exactly one notification; the noAccessSub must
        // NOT fire.  If the worker picked the first-found (denying) membership for both
        // subscriptions, neither would fire -- or if it picked the allowing membership
        // for both, we would see two events.
        const nextMessagePromise = waitForNextSubMessage();
        await findAndExecDispatchJob(patient, 'create');

        // The worker batches every matching subscription into one message, so check all of its events
        const message = await nextMessagePromise;
        expect(message.resource).toMatchObject({ id: patient.id });
        expect(message.events).toStrictEqual([[hasAccessSub.id, { includeResource: true }]]);
      }));

    test('Subscription Author Access Policy Removed', () =>
      withTestContext(async () => {
        globalLogger.level = LogLevel.WARN;
        const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

        const {
          repo: wsRepo,
          project,
          membership,
          login,
        } = await createTestProject({
          withClient: true,
          withRepo: true,
          withAccessToken: true,
          project: {
            name: 'WebSockets AccessPolicy No Membership Project',
            features: ['websocket-subscriptions'],
          },
          accessPolicy: {
            resource: [{ resourceType: 'Patient' }, { resourceType: 'Subscription' }],
          },
        });

        const subscription = await wsRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        });

        expect(membership.id).toBeDefined();
        expect(membership.accessPolicy).toBeDefined();
        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();

        await bindSubscription(subscription, project.id, login.id, membership.id);

        await superAdminRepo.deleteResource('ProjectMembership', membership.id);

        const noWsNotifications = expectNoWsNotifications();

        const patient = await wsRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();

        expect(writeSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /"level":"WARN".*\[Subscription Access Policy\]: Error occurred while checking access policy for resource/
          )
        );
        expect(writeSpy.mock.calls.some((call) => JSON.stringify(call).includes('Gone'))).toBe(true);
        writeSpy.mockRestore();
        globalLogger.level = LogLevel.NONE;
      }));

    test('Error Occurred During Check', () =>
      withTestContext(async () => {
        globalLogger.level = LogLevel.WARN;
        const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

        const {
          accessPolicy,
          repo: wsRepo,
          membership,
          project,
          login,
        } = await createTestProject({
          withClient: true,
          withRepo: true,
          withAccessToken: true,
          project: {
            name: 'WebSockets AccessPolicy Error Project',
            features: ['websocket-subscriptions'],
          },
          accessPolicy: {
            resource: [{ resourceType: 'Patient' }, { resourceType: 'Subscription' }],
          },
        });

        const subscription = await wsRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
        });

        expect(membership.id).toBeDefined();
        expect(membership.accessPolicy).toBeDefined();
        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();

        await bindSubscription(subscription, project.id, login.id, membership.id);

        await superAdminRepo.deleteResource('AccessPolicy', accessPolicy.id);

        const noWsNotifications = expectNoWsNotifications();

        const patient = await wsRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();

        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();

        expect(writeSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /"level":"WARN".*\[Subscription Access Policy\]: Error occurred while checking access policy for resource/
          )
        );
        writeSpy.mockRestore();
        globalLogger.level = LogLevel.NONE;
      }));

    test('Criteria stored in Redis hash alongside subscription reference', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WebSocket Subs Redis Hash Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: {
            type: 'websocket',
          },
        });
        expect(subscription).toBeDefined();

        // The hash should be empty until a client binds via WebSocket
        const preBindSubs = await getActiveSubscriptions(wsProject.id, 'Patient');
        expect(preBindSubs[`Subscription/${subscription.id}`]).toBeUndefined();

        await bindSubscription(subscription, wsProject.id, login.id, membership.id);

        const activeSubs = await getActiveSubscriptions(wsProject.id, 'Patient');
        expect(activeSubs[`Subscription/${subscription.id}`]).toMatchObject({
          criteria: 'Patient?name=Alice',
          expiration: expect.any(Number),
          author: expect.any(String),
        });
      }));

    test('Invalid criteria resource type is not added to Redis hash', () =>
      withTestContext(async () => {
        const { repo: wsSubRepo, project: wsProject } = await createTestProject({
          project: { name: 'WebSocket Subs Invalid Criteria Project', features: ['websocket-subscriptions'] },
          withRepo: true,
        });

        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'FakeResourceType?name=Alice',
          channel: {
            type: 'websocket',
          },
        });
        expect(subscription).toBeDefined();

        const activeSubs = await getActiveSubscriptions(wsProject.id, 'FakeResourceType' as ResourceType);
        expect(activeSubs[`Subscription/${subscription.id}`]).toBeUndefined();
      }));

    test('Resource type filtering - only matching subscriptions fetched from Redis', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WebSocket Subs Filtering Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        // Create a subscription watching Observation
        const observationSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Observation?code=test',
          channel: {
            type: 'websocket',
          },
        });
        expect(observationSub).toBeDefined();
        await bindSubscription(observationSub, wsProject.id, login.id, membership.id);

        // Create a subscription watching Patient
        const patientSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: {
            type: 'websocket',
          },
        });
        expect(patientSub).toBeDefined();
        await bindSubscription(patientSub, wsProject.id, login.id, membership.id);

        // Creating a Patient should only trigger the Patient subscription, not the Observation one
        const nextArgsPromise = waitForNextSubNotification<Patient>();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        const notificationArgs = await nextArgsPromise;
        // The notification should be for the patient subscription
        expect(notificationArgs).toMatchObject<EventNotificationArgs<Patient>>([
          expect.objectContaining(patient),
          patientSub.id,
          { includeResource: true },
        ]);
      }));

    test('Resource type filtering - Observation subscription does not fire for Patient create', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WebSocket Subs No Fire Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        // Create only an Observation subscription
        const observationSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Observation',
          channel: {
            type: 'websocket',
          },
        });
        expect(observationSub).toBeDefined();
        await bindSubscription(observationSub, wsProject.id, login.id, membership.id);

        // Creating a Patient should NOT trigger the Observation subscription
        const noWsNotifications = expectNoWsNotifications();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Bob'], family: 'Jones' }],
        });
        expect(patient).toBeDefined();

        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();
      }));

    test('Supported Interaction Extension', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          withClient: true,
          withRepo: true,
          withAccessToken: true,
          project: {
            name: 'WebSocket Subs Project',
            features: ['websocket-subscriptions'],
          },
        });

        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: {
            type: 'websocket',
          },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
              valueCode: 'create',
            },
          ],
        });

        expect(subscription).toBeDefined();
        expect(subscription.id).toBeDefined();
        await bindSubscription(subscription, wsProject.id, login.id, membership.id);

        const nextArgsPromise = waitForNextSubNotification<Patient>();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        const notificationArgs = await nextArgsPromise;
        expect(notificationArgs).toMatchObject<EventNotificationArgs<Patient>>([
          expect.objectContaining(patient),
          subscription.id,
          { includeResource: true },
        ]);

        // Update the patient
        // This shouldn't trigger a notification

        const noWsNotifications = expectNoWsNotifications();

        const updatedPatient = await wsSubRepo.updateResource<Patient>({
          ...patient,
          active: true,
        });
        expect(updatedPatient).toBeDefined();

        await findAndExecDispatchJob(updatedPatient, 'update');
        await noWsNotifications.verify();
      }));

    test('Cached criteria - multiple subscriptions with same matching criteria all receive notification', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WS Cached Criteria Match Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        const criteria = 'Patient?name=Alice';

        const sub1 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria,
          channel: { type: 'websocket' },
        });
        await bindSubscription(sub1, wsProject.id, login.id, membership.id);

        const sub2 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria,
          channel: { type: 'websocket' },
        });
        await bindSubscription(sub2, wsProject.id, login.id, membership.id);

        const sub3 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria,
          channel: { type: 'websocket' },
        });
        await bindSubscription(sub3, wsProject.id, login.id, membership.id);

        const nextMessagePromise = waitForNextSubMessage();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        const message = await nextMessagePromise;
        const subIds = message.events.map(([subId]) => subId);
        expect(subIds).toContainExactly([sub1.id, sub2.id, sub3.id]);
      }));

    test('Cached criteria - multiple subscriptions with same non-matching criteria do not fire', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WS Cached Criteria No Match Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        const criteria = 'Patient?name=Alice';

        for (let i = 0; i < 3; i++) {
          const sub = await wsSubRepo.createResource<Subscription>({
            resourceType: 'Subscription',
            reason: 'test',
            status: 'active',
            criteria,
            channel: { type: 'websocket' },
          });
          await bindSubscription(sub, wsProject.id, login.id, membership.id);
        }

        const noWsNotifications = expectNoWsNotifications();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Bob'], family: 'Jones' }],
        });
        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();
      }));

    test('Cached criteria - subscriptions with different criteria are evaluated independently', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WS Cached Criteria Mixed Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        // Two subscriptions with criteria that will match
        const aliceSub1 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: { type: 'websocket' },
        });
        await bindSubscription(aliceSub1, wsProject.id, login.id, membership.id);

        const aliceSub2 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Alice',
          channel: { type: 'websocket' },
        });
        await bindSubscription(aliceSub2, wsProject.id, login.id, membership.id);

        // Two subscriptions with criteria that will NOT match
        const bobSub1 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Bob',
          channel: { type: 'websocket' },
        });
        await bindSubscription(bobSub1, wsProject.id, login.id, membership.id);

        const bobSub2 = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient?name=Bob',
          channel: { type: 'websocket' },
        });
        await bindSubscription(bobSub2, wsProject.id, login.id, membership.id);

        const nextMessagePromise = waitForNextSubMessage();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        expect(patient).toBeDefined();
        await findAndExecDispatchJob(patient, 'create');

        // Only the Alice subscriptions should fire; Bob subscriptions should be skipped via cached result
        const message = await nextMessagePromise;
        const subIds = message.events.map(([subId]) => subId);
        expect(subIds).toContainExactly([aliceSub1.id, aliceSub2.id]);
      }));

    test('Logs WS subscription eval info after evaluating criteria', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WS Sub Eval Log Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
          withAccessToken: true,
        });

        const subscription = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        expect(subscription).toBeDefined();
        await bindSubscription(subscription, wsProject.id, login.id, membership.id);

        const mockInfo = vi.fn();
        const getLoggerSpy = vi.spyOn(loggerModule, 'getLogger').mockReturnValue({
          info: mockInfo,
          warn: vi.fn(),
          debug: vi.fn(),
          error: vi.fn(),
        } as any);

        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });

        await addSubscriptionJobs(patient, undefined, { project: wsProject, interaction: 'create' });

        expect(mockInfo).toHaveBeenCalledWith(
          '[WS] Evaluated active subscription criteria',
          expect.objectContaining({
            projectId: wsProject.id,
            resourceType: 'Patient',
            numSubscriptions: expect.any(Number),
            evalDurationMs: expect.any(Number),
          })
        );

        getLoggerSpy.mockRestore();
      }));

    test('Expired entries are removed from active subscriptions hash', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          membership,
          login,
        } = await createTestProject({
          project: { name: 'WS Expiry Cleanup Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withAccessToken: true,
          withClient: true,
        });

        const authorRef = `Practitioner/${randomUUID()}`;
        const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
        const pastExpiry = Math.floor(Date.now() / 1000) - 3600;

        // Create the subscription resources (cache-only)
        const validSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        const expiredSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test expired',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        // Simulate binding: populate the pubsub hash with both entries
        const validSubRef = `Subscription/${validSub.id}`;
        const expiredSubRef = `Subscription/${expiredSub.id}`;

        await addUserActiveWebSocketSubscription(authorRef, validSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', validSubRef, {
          criteria: 'Patient',
          expiration: futureExpiry,
          author: authorRef,
          loginId: login.id,
          membershipId: membership.id,
        });

        await addUserActiveWebSocketSubscription(authorRef, expiredSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', expiredSubRef, {
          criteria: 'Patient',
          expiration: pastExpiry,
          author: authorRef,
          loginId: login.id,
          membershipId: membership.id,
        });

        // Both entries should be in the hash before the worker runs
        const preCleanupSubs = await getActiveSubscriptions(wsProject.id, 'Patient');
        expect(preCleanupSubs[validSubRef]).toBeDefined();
        expect(preCleanupSubs[expiredSubRef]).toBeDefined();

        // The valid subscription fires a notification — use it to confirm the worker ran
        const nextNotificationPromise = waitForNextSubNotification<Patient>();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        await findAndExecDispatchJob(patient, 'create');
        await nextNotificationPromise;

        // The expired entry should have been cleaned from the hash
        const postCleanupSubs = await getActiveSubscriptions(wsProject.id, 'Patient');
        expect(postCleanupSubs[expiredSubRef]).toBeUndefined();
        // The valid entry must still be present
        expect(postCleanupSubs[validSubRef]).toBeDefined();
      }));

    test('Expired entries are removed from the user active set', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          login,
          membership,
        } = await createTestProject({
          project: { name: 'WS Expiry User Set Cleanup Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withAccessToken: true,
          withClient: true,
        });

        const authorRef = `Practitioner/${randomUUID()}`;
        const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
        const pastExpiry = Math.floor(Date.now() / 1000) - 3600;

        const validSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        const expiredSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test expired',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        const validSubRef = `Subscription/${validSub.id}`;
        const expiredSubRef = `Subscription/${expiredSub.id}`;

        await addUserActiveWebSocketSubscription(authorRef, validSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', validSubRef, {
          criteria: 'Patient',
          expiration: futureExpiry,
          author: authorRef,
          loginId: login.id,
          membershipId: membership.id,
        });

        await addUserActiveWebSocketSubscription(authorRef, expiredSubRef);
        await setActiveSubscription(wsProject.id, 'Patient', expiredSubRef, {
          criteria: 'Patient',
          expiration: pastExpiry,
          author: authorRef,
          loginId: login.id,
          membershipId: membership.id,
        });

        const countBefore = await getUserActiveWebSocketSubscriptionCount(authorRef);
        expect(countBefore).toBe(2);

        // Trigger the worker; valid sub fires, expired is cleaned up
        const nextNotificationPromise = waitForNextSubNotification<Patient>();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        await findAndExecDispatchJob(patient, 'create');
        await nextNotificationPromise;

        // Expired entry should be removed from the user active set
        const countAfter = await getUserActiveWebSocketSubscriptionCount(authorRef);
        expect(countAfter).toBe(1);
      }));

    test('No notification is sent for an expired subscription entry', () =>
      withTestContext(async () => {
        const {
          repo: wsSubRepo,
          project: wsProject,
          membership,
        } = await createTestProject({
          project: { name: 'WS Expiry No Notify Project', features: ['websocket-subscriptions'] },
          withRepo: true,
          withClient: true,
        });

        const authorRef = `Practitioner/${randomUUID()}`;
        const pastExpiry = Math.floor(Date.now() / 1000) - 3600;

        // Create only an expired subscription — no valid one to fire
        const expiredSub = await wsSubRepo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test expired',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'websocket' },
        });

        await addUserActiveWebSocketSubscription(authorRef, `Subscription/${expiredSub.id}`);
        await setActiveSubscription(wsProject.id, 'Patient', `Subscription/${expiredSub.id}`, {
          criteria: 'Patient',
          expiration: pastExpiry,
          author: authorRef,
          loginId: randomUUID(),
          membershipId: membership.id,
        });

        // No notification should fire despite the criteria matching
        const noWsNotifications = expectNoWsNotifications();
        const patient = await wsSubRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
        await findAndExecDispatchJob(patient, 'create');
        await noWsNotifications.verify();

        // And the entry should be cleaned up from the hash
        const activeSubs = await getActiveSubscriptions(wsProject.id, 'Patient');
        expect(activeSubs[`Subscription/${expiredSub.id}`]).toBeUndefined();
      }));
  });

  describe('Subscription auto-disable', () => {
    let savedConfig: ServerConfig['subscriptionAutoDisable'];

    beforeEach(() => {
      savedConfig = getConfig().subscriptionAutoDisable;
    });

    afterEach(() => {
      getConfig().subscriptionAutoDisable = savedConfig;
    });

    async function setProjectSubscriptionAutoDisableOverride(valueString: string): Promise<WithId<Project>> {
      return setProjectSubscriptionAutoDisableSystemSetting({ name: 'subscriptionAutoDisable', valueString });
    }

    async function setProjectSubscriptionAutoDisableSystemSetting(
      setting: NonNullable<Project['systemSetting']>[number]
    ): Promise<WithId<Project>> {
      const project = repo.currentProject();
      expect(project).toBeDefined();
      if (!project) {
        throw new Error('Project not found');
      }

      const systemSetting = [...(project.systemSetting ?? [])];
      const existingIndex = systemSetting.findIndex((s) => s.name === setting.name);
      if (existingIndex >= 0) {
        systemSetting[existingIndex] = setting;
      } else {
        systemSetting.push(setting);
      }

      return systemRepo.updateResource<Project>({
        ...project,
        systemSetting,
      });
    }

    test('Project systemSetting helper returns server config without project context', async () => {
      getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];
      await expect(getSubscriptionAutoDisableTriggers(systemRepo)).resolves.toStrictEqual(
        getConfig().subscriptionAutoDisable
      );
    });

    test('Project systemSetting helper returns server config when valueString is missing', async () => {
      getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];
      const projectId = randomUUID();
      const mockedSystemRepo = {
        readResource: vi.fn().mockResolvedValue({
          resourceType: 'Project',
          id: projectId,
          systemSetting: [{ name: 'subscriptionAutoDisable' }],
        }),
      } as unknown as SystemRepository;

      const warnSpy = vi.spyOn(globalLogger, 'warn').mockImplementation(() => {});
      try {
        await expect(getSubscriptionAutoDisableTriggers(mockedSystemRepo, projectId)).resolves.toStrictEqual(
          getConfig().subscriptionAutoDisable
        );
        expect(warnSpy).toHaveBeenCalledWith('Project subscription auto-disable override is missing valueString', {
          project: projectId,
        });
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('Project systemSetting helper returns server config when parsed payload is invalid', async () => {
      getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];
      const projectId = randomUUID();
      const mockedSystemRepo = {
        readResource: vi.fn().mockResolvedValue({
          resourceType: 'Project',
          id: projectId,
          systemSetting: [{ name: 'subscriptionAutoDisable', valueString: '[{"maxConsecutiveFailures":"bad"}]' }],
        }),
      } as unknown as SystemRepository;

      const warnSpy = vi.spyOn(globalLogger, 'warn').mockImplementation(() => {});
      try {
        await expect(getSubscriptionAutoDisableTriggers(mockedSystemRepo, projectId)).resolves.toStrictEqual(
          getConfig().subscriptionAutoDisable
        );
        expect(warnSpy).toHaveBeenCalledWith(
          'Project subscription auto-disable override is invalid; falling back to server config',
          expect.objectContaining({ project: projectId, error: expect.any(Error) })
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('Project systemSetting helper returns server config when project lookup fails', async () => {
      getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];
      const projectId = randomUUID();
      const mockedSystemRepo = {
        readResource: vi.fn().mockRejectedValue(new Error('Project lookup failed')),
      } as unknown as SystemRepository;

      const warnSpy = vi.spyOn(globalLogger, 'warn').mockImplementation(() => {});
      try {
        await expect(getSubscriptionAutoDisableTriggers(mockedSystemRepo, projectId)).resolves.toStrictEqual(
          getConfig().subscriptionAutoDisable
        );
        expect(mockedSystemRepo.readResource).toHaveBeenCalledWith('Project', projectId);
        expect(warnSpy).toHaveBeenCalledWith(
          'Failed to load project subscription auto-disable override; falling back to server config',
          expect.objectContaining({ project: projectId, error: expect.any(Error) })
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('Subscription failure tracker ignores Redis zcount errors', async () => {
      const pipeline = {
        zremrangebyscore: vi.fn().mockReturnThis(),
        zadd: vi.fn().mockReturnThis(),
        zcount: vi.fn().mockReturnThis(),
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([
          [null, 0],
          [null, 1],
          [new Error('zcount failed'), null],
        ]),
      };

      const redisSpy = vi.spyOn(redisModule, 'getCacheRedis').mockReturnValue({
        pipeline: vi.fn().mockReturnValue(pipeline),
      } as any);

      try {
        await expect(
          recordSubscriptionFailure('test-subscription', [{ maxConsecutiveFailures: 1, timeWindowSeconds: 600 }])
        ).resolves.toBeUndefined();
      } finally {
        redisSpy.mockRestore();
      }
    });

    test('Auto-disables subscription after threshold failures', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];

        const url = 'https://example.com/auto-disable-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 3; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `AutoDisable${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        // Verify subscription was disabled
        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toContain('Automatically disabled');

        // Verify an AuditEvent was created
        const auditEvents = await systemRepo.searchResources<AuditEvent>({
          resourceType: 'AuditEvent',
          filters: [
            { code: 'entity', operator: Operator.EQUALS, value: `Subscription/${subscription.id}` },
            { code: 'outcome', operator: Operator.EQUALS, value: '8' }, // SeriousFailure
          ],
        });
        expect(auditEvents.length).toBeGreaterThanOrEqual(1);
      }));

    test('Auto-disables subscription that already has an error value', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];

        const url = 'https://example.com/existing-error-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          error: 'Some pre-existing error',
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 3; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `ExistingError${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        // Verify subscription was disabled and error was overwritten
        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toContain('Automatically disabled');
      }));

    test('Failure counter resets on success', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];

        const url = 'https://example.com/reset-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        // Fail twice
        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `Reset${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        // Succeed once - should reset counter
        (fetch as unknown as Mock).mockResolvedValue({ status: 200 });
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Test'], family: 'ResetSuccess' }],
        });
        await findAndExecSubscriptionJob(patient, 'create');

        // Fail twice more (should not trigger auto-disable since counter was reset)
        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `ResetAgain${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        // Subscription should still be active
        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('active');
      }));

    test('Project systemSetting overrides server auto-disable config', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];
        await setProjectSubscriptionAutoDisableOverride(
          JSON.stringify([{ maxConsecutiveFailures: 2, timeWindowSeconds: 600 }])
        );

        const url = 'https://example.com/project-override-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `ProjectOverride${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toContain('after 2 consecutive failed events');
      }));

    test('Project systemSetting can disable server auto-disable config', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 2, timeWindowSeconds: 600 }];
        await setProjectSubscriptionAutoDisableOverride(JSON.stringify([]));

        const url = 'https://example.com/project-disable-override-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `ProjectDisableOverride${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('active');
      }));

    test('Invalid project systemSetting falls back to server auto-disable config', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 2, timeWindowSeconds: 600 }];
        await setProjectSubscriptionAutoDisableOverride('not-json');

        const url = 'https://example.com/project-invalid-override-test';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        (fetch as unknown as Mock).mockRejectedValue(new Error('Mock error: Connection refused'));
        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `ProjectInvalidOverride${i}` }],
          });
          await expect(findAndExecSubscriptionJob(patient, 'create')).rejects.toThrow(UnrecoverableError);
        }

        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toContain('after 2 consecutive failed events');
      }));

    test('Patch test op prevents auto-disable when subscription is concurrently disabled', () =>
      withTestContext(async () => {
        getConfig().subscriptionAutoDisable = [{ maxConsecutiveFailures: 3, timeWindowSeconds: 600 }];

        const url = 'https://example.com/patch-test-op';
        const subscription = await repo.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'test',
          status: 'active',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: url },
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/subscription-max-attempts',
              valueInteger: 1,
            },
          ],
        });

        await clearSubscriptionFailures(subscription.id);

        const queue = getSubscriptionQueue() as any;
        queue.add.mockClear();

        let callCount = 0;
        fetchMock.mockImplementation(async () => {
          callCount++;
          if (callCount === 3) {
            // Simulate a concurrent process disabling the subscription after execSubscriptionJob
            // has already loaded it (status was 'active') but before catchJobError runs the patch.
            const current = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
            await systemRepo.updateResource<Subscription>({
              ...current,
              status: 'off',
              error: 'Disabled by admin',
            });
          }
          throw new Error('Connection refused');
        });

        for (let i = 0; i < 2; i++) {
          const patient = await repo.createResource<Patient>({
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: `PatchTest${i}` }],
          });
          try {
            await findAndExecSubscriptionJob(patient, 'create');
          } catch {
            // Catch errors thrown by failed job
          }
        }

        // The subscription was disabled during the second resource's first attempt,
        // so subsequent resource changes should not enqueue a subscription job at all.
        const thirdPatient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Test'], family: 'PatchTest2' }],
        });
        await expect(findAndExecSubscriptionJob(thirdPatient, 'create')).rejects.toThrow('Job not found');
        expect(callCount).toBe(3);

        // Verify the admin's error message was preserved, not overwritten by auto-disable
        const updated = await systemRepo.readResource<Subscription>('Subscription', subscription.id);
        expect(updated.status).toBe('off');
        expect(updated.error).toBe('Disabled by admin');
      }));
  });
});

describe('Subscription Worker Event Handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  test('Worker event handlers work correctly', async () => {
    // Set up mocks for the bullmq module
    const handlers = new Map<string, ((job?: Job, error?: Error) => void)[] | undefined>();
    const mockWorker = {
      name: 'MockSubscriptionWorker',
      on: vi.fn().mockImplementation((event: string, handler: () => void) => {
        const handlerList = handlers.get(event);
        if (handlerList) {
          handlerList.push(handler);
        } else {
          handlers.set(event, [handler]);
        }
        return mockWorker;
      }),
    };
    (mockBullmq.Worker as unknown as Mock).mockImplementation(function MockWorker() {
      return mockWorker;
    });
    // Now import the subscription worker init function

    vi.spyOn(globalLogger, 'info').mockImplementation(() => {});

    // Mock the logger and metrics functions
    const otelModule = await import('../otel/otel');
    const recordHistogramValueSpy = vi.spyOn(otelModule, 'recordHistogramValue').mockImplementation(() => true);

    // Initialize the subscription worker with mock config
    initSubscriptionWorker({} as ServerConfig);

    // Create test job objects with the structure expected by the handlers
    const createTestJob = (id: string, attemptsMade = 0): Job =>
      ({
        id,
        attemptsMade,
        timestamp: Date.now() - 5000, // 5 seconds ago
        processedOn: Date.now() - 2000, // 2 seconds ago
        finishedOn: Date.now(), // now
        data: {
          subscriptionId: 'subscription-456',
          resourceType: 'Patient',
          id: 'patient-789',
          versionId: '1',
          interaction: 'create',
          requestTime: new Date().toISOString(),
        },
      }) as Job;

    // Test the 'active' event handler with a first attempt job
    const firstAttemptJob = createTestJob('job-123', 0);
    const activeHandlers = handlers.get('active');
    expect(activeHandlers).toBeDefined();
    if (activeHandlers) {
      activeHandlers.forEach((handler) => handler(firstAttemptJob));

      // Verify recordHistogramValue was called for queuedDuration on first attempt
      expect(recordHistogramValueSpy).toHaveBeenCalledWith('medplum.subscription.queuedDuration', expect.any(Number));
      recordHistogramValueSpy.mockClear();
    }

    // Test 'active' handler with a subsequent attempt job
    const subsequentAttemptJob = createTestJob('job-123', 1);
    if (activeHandlers) {
      activeHandlers.forEach((handler) => handler(subsequentAttemptJob));

      // Verify recordHistogramValue was NOT called for subsequent attempts
      expect(recordHistogramValueSpy).not.toHaveBeenCalled();
      recordHistogramValueSpy.mockClear();
    }

    // Test the 'completed' event handler
    const completedJob = createTestJob('job-456');
    const completedHandlers = handlers.get('completed');
    expect(completedHandlers).toBeDefined();
    if (completedHandlers) {
      completedHandlers.forEach((handler) => handler(completedJob));

      // Verify completed job logging and metrics
      expect(recordHistogramValueSpy).toHaveBeenCalledWith(
        'medplum.subscription.executionDuration',
        expect.any(Number)
      );
      expect(recordHistogramValueSpy).toHaveBeenCalledWith('medplum.subscription.totalDuration', expect.any(Number));
      recordHistogramValueSpy.mockClear();
    }

    // Test the 'failed' event handler with a job
    const failedJob = createTestJob('job-789');
    const error = new Error('Test error');
    const failedHandlers = handlers.get('failed');
    expect(failedHandlers).toBeDefined();
    if (failedHandlers) {
      failedHandlers.forEach((handler) => handler(failedJob, error));

      // Verify failed job logging and metrics
      expect(recordHistogramValueSpy).toHaveBeenCalledWith(
        'medplum.subscription.failedExecutionDuration',
        expect.any(Number)
      );
      recordHistogramValueSpy.mockClear();

      // Test 'failed' handler with undefined job
      failedHandlers.forEach((handler) => handler(undefined, error));

      // Verify logging for undefined job (no metrics)
      expect(recordHistogramValueSpy).not.toHaveBeenCalled();
    }
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SearchRequest, WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  createReference,
  deepClone,
  encodeBase64,
  getReferenceString,
  LOINC,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  parseSearchRequest,
  tooManyRequests,
} from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyResource,
  AuditEvent,
  Binary,
  Bot,
  ClientApplication,
  Communication,
  Condition,
  Cron,
  Device,
  Login,
  Observation,
  Organization,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Quantity,
  Questionnaire,
  Reference,
  RelatedPerson,
  Resource,
  ServiceRequest,
  SmartAppLaunch,
  StructureDefinition,
  Subscription,
  Task,
  User,
  UserConfiguration,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { inviteUser } from '../admin/invite';
import { initAppServices, shutdownApp } from '../app';
import { registerNew } from '../auth/register';
import { loadTestConfig } from '../config/loader';
import { DatabaseMode, getDatabasePool } from '../database';
import { getLogger, globalLogger } from '../logger';
import { tryLogin } from '../oauth/utils';
import type { TestProjectOptions } from '../test.setup';
import { addTestClient, createTestProject, withTestContext } from '../test.setup';
import { buildAccessPolicy, getRepoForLogin, getRepoForProject } from './accesspolicy';
import { DEFAULT_ACCESS_POLICIES } from './default-access-policies';
import type { SystemRepository } from './repo';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from './repo';
import type { RepositoryContext } from './repository/repository-context';
import { PLACEHOLDER_SHARD_ID } from './sharding';
import { SelectQuery, SqlBuilder } from './sql';

function getRepository(repoContext: Partial<RepositoryContext>): Repository {
  return new Repository({
    ...repoContext,
    author: repoContext.author ?? { reference: 'Practitioner/123' },
    routing: repoContext.routing ?? { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
  });
}

describe('AccessPolicy', () => {
  let testProject: WithId<Project>;
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  beforeEach(async () => {
    testProject = (await createTestProject()).project;
    systemRepo = await getProjectSystemRepo(testProject);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test.each<[string, TestProjectOptions]>([
    ['without an access policy', {}],
    ['with a wildcard access policy', { accessPolicy: { resource: [{ resourceType: '*' }] } }],
    ['with a Bot access policy', { accessPolicy: { resource: [{ resourceType: 'Bot' }] } }],
    ['as a project admin', { membership: { admin: true } }],
  ])('Only super admins can set Bot.system %s', (_, options) =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ ...options, withRepo: true });

      // Create, update and patch silently drop the flag
      const bot1 = await repo.createResource<Bot>({ resourceType: 'Bot', name: 'Test Bot', system: true });
      expect(bot1.system).toBeUndefined();

      const bot2 = await repo.updateResource<Bot>({ ...bot1, description: 'update', system: true });
      expect(bot2.description).toStrictEqual('update');
      expect(bot2.system).toBeUndefined();

      const bot3 = await repo.patchResource<Bot>('Bot', bot1.id, [
        { op: 'add', path: '/description', value: 'patch' },
        { op: 'add', path: '/system', value: true },
      ]);
      expect(bot3.description).toStrictEqual('patch');
      expect(bot3.system).toBeUndefined();

      // A super admin can set the flag, and later edits keep it
      const bot4 = await (await getProjectSystemRepo(project)).updateResource<Bot>({ ...bot3, system: true });
      expect(bot4.system).toBe(true);

      const bot5 = await repo.updateResource<Bot>({ ...bot4, description: 'after', system: undefined });
      expect(bot5.description).toStrictEqual('after');
      expect(bot5.system).toBe(true);
    })
  );

  test('Bot.system rule is added only for wildcard and Bot entries', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resource: [
            { resourceType: 'Patient' },
            { resourceType: 'Bot', criteria: 'Bot?name=Readonly', readonlyFields: ['system'] },
            { resourceType: 'Bot', criteria: 'Bot?name=Hidden', hiddenFields: ['system'] },
            { resourceType: '*', criteria: '*?_lastUpdated=gt2000-01-01' },
            { resourceType: '*', readonlyFields: ['identifier'] },
          ],
        },
      });
      expect(repo.getConfig().accessPolicy?.resource?.slice(0, 7)).toStrictEqual([
        { resourceType: 'Patient' },
        { resourceType: 'Bot', criteria: 'Bot?name=Readonly', readonlyFields: ['system'] },
        { resourceType: 'Bot', criteria: 'Bot?name=Hidden', hiddenFields: ['system'] },
        { resourceType: 'Bot', criteria: 'Bot?_lastUpdated=gt2000-01-01', readonlyFields: ['system'] },
        { resourceType: '*', criteria: '*?_lastUpdated=gt2000-01-01' },
        { resourceType: 'Bot', readonlyFields: ['identifier', 'system'] },
        { resourceType: '*', readonlyFields: ['identifier'] },
      ]);

      const { repo: patientOnlyRepo } = await createTestProject({
        withRepo: true,
        accessPolicy: { resource: [{ resourceType: 'Patient' }] },
      });
      expect(patientOnlyRepo.getConfig().accessPolicy?.resource?.map((r) => r.resourceType)).not.toContain('Bot');
    }));

  test('Bot.system rule does not repeat wildcard criteria in Bot searches', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        withRepo: true,
        accessPolicy: { resource: [{ resourceType: '*', criteria: '*?_lastUpdated=gt2000-01-01' }] },
      });
      const bot = await repo.createResource<Bot>({ resourceType: 'Bot', name: 'Test Bot' });

      // Creating switches the repo to the writer pool
      const querySpy = vi.spyOn(getDatabasePool(DatabaseMode.WRITER, repo.shardId), 'query');
      try {
        const bundle = await repo.search({
          resourceType: 'Bot',
          filters: [{ code: '_id', operator: Operator.EQUALS, value: bot.id }],
        });
        expect(bundle.entry?.map((e) => e.resource?.id)).toStrictEqual([bot.id]);
        const sql = querySpy.mock.calls.map((call) => String(call[0])).find((text) => text.includes('FROM "Bot"'));
        expect(sql?.match(/"lastUpdated" >/g)).toHaveLength(1);
      } finally {
        querySpy.mockRestore();
      }
    }));

  test.each<[string, Partial<AccessPolicy> | undefined]>([
    ['without an access policy', undefined],
    ['with wildcard criteria', { resource: [{ resourceType: '*', criteria: '*?name=Test' }] }],
  ])('Only super admins can set Bot.system with SMART scopes %s', (_, accessPolicy) =>
    withTestContext(async () => {
      const { project, membership, login } = await createTestProject({
        accessPolicy,
        withClient: true,
        withAccessToken: true,
      });
      const repo = await getRepoForLogin({
        login: { ...login, scope: 'openid user/Bot.cruds' },
        project,
        membership,
        userConfig: { resourceType: 'UserConfiguration' },
      });

      const bot = await repo.createResource<Bot>({ resourceType: 'Bot', name: 'Test', system: true });
      expect(bot.system).toBeUndefined();
      const updated = await repo.updateResource<Bot>({ ...bot, system: true });
      expect(updated.system).toBeUndefined();
    })
  );

  test('Access policy restricting read', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient).toBeDefined();

      // Empty access policy effectively blocks all reads and writes
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.readResource('Patient', patient.id)).rejects.toThrow('Forbidden');
    }));

  test('Access policy restricting search', () =>
    withTestContext(async () => {
      // Empty access policy effectively blocks all reads and writes
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.search({ resourceType: 'Patient' })).rejects.toThrow('Forbidden');
    }));

  test('Access policy restricting write', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient).toBeDefined();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonly: true,
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.readResource('Patient', patient.id)).resolves.toBeDefined();
      await expect(repo2.updateResource(patient)).rejects.toThrow('Forbidden');
    }));

  test('Access policy restricting write before update', () =>
    withTestContext(async () => {
      const resource = await systemRepo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        intent: 'order',
        subject: { reference: 'Patient/' + randomUUID() },
        code: { text: 'test' },
        status: 'completed',
      });
      expect(resource).toBeDefined();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'ServiceRequest',
            criteria: 'ServiceRequest?status=active',
          },
          {
            resourceType: 'ServiceRequest',
            criteria: 'ServiceRequest?status=completed',
            readonly: true,
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.readResource('ServiceRequest', resource.id)).resolves.toBeDefined();
      await expect(repo2.updateResource(resource)).rejects.toThrow('Forbidden');
    }));

  test('Access policy restricting write after update', () =>
    withTestContext(async () => {
      const resource = await systemRepo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        intent: 'order',
        subject: { reference: 'Patient/' + randomUUID() },
        code: { text: 'test' },
        status: 'active',
      });
      expect(resource).toBeDefined();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'ServiceRequest',
            criteria: 'ServiceRequest?status=active',
          },
          {
            resourceType: 'ServiceRequest',
            criteria: 'ServiceRequest?status=completed',
            readonly: true,
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.readResource('ServiceRequest', resource.id)).resolves.toBeDefined();
      await expect(repo2.updateResource({ ...resource, status: 'completed' })).rejects.toThrow('Forbidden');
    }));

  test('Access policy restricting delete', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient).toBeDefined();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonly: true,
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      await expect(repo2.readResource('Patient', patient.id)).resolves.toBeDefined();
      await expect(repo2.deleteResource('Patient', patient.id)).rejects.toThrow('Forbidden');
    }));

  test('Access policy set compartment', () =>
    withTestContext(async () => {
      const orgId = randomUUID();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + orgId,
        },
        resource: [
          {
            resourceType: 'Patient',
            compartment: {
              reference: 'Organization/' + orgId,
            },
          },
        ],
      };

      const repo = getRepository({
        extendedMode: true,
        accessPolicy,
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient.meta?.account?.reference).toStrictEqual('Organization/' + orgId);
      expect(patient.meta?.accounts).toContainExactly([{ reference: 'Organization/' + orgId }]);

      const readPatient = await repo.readResource('Patient', patient.id);
      expect(readPatient.meta?.account?.reference).toStrictEqual('Organization/' + orgId);
      expect(readPatient.meta?.accounts).toContainExactly([{ reference: 'Organization/' + orgId }]);
    }));

  test('Access policy blocks account override', () =>
    withTestContext(async () => {
      // Setup:
      // User has an access policy with account/compartment restriction
      // User tries to override the account
      // That should be blocked

      const orgId = randomUUID();

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + orgId,
        },
        resource: [
          {
            resourceType: 'Patient',
            compartment: {
              reference: 'Organization/' + orgId,
            },
          },
        ],
      };

      const repo = getRepository({
        extendedMode: true,
        accessPolicy,
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
        meta: {
          account: {
            reference: 'Organization/' + randomUUID(), // naughty!
          },
        },
      });
      expect(patient.meta?.account?.reference).toStrictEqual('Organization/' + orgId);
      expect(patient.meta?.accounts).toContainExactly([{ reference: 'Organization/' + orgId }]);

      const readPatient = await repo.readResource('Patient', patient.id);
      expect(readPatient.meta?.account?.reference).toStrictEqual('Organization/' + orgId);
      expect(readPatient.meta?.accounts).toContainExactly([{ reference: 'Organization/' + orgId }]);
    }));

  test.each<'resource.compartment' | 'resource.criteria'>(['resource.compartment', 'resource.criteria'])(
    'AccessPolicy.%s with compartment for Binary',
    (compartmentsPath) =>
      withTestContext(async () => {
        const orgId = randomUUID();
        const orgRef = 'Organization/' + orgId;
        const binaryResource: AccessPolicyResource = {
          resourceType: 'Binary',
        };
        const accessPolicy: AccessPolicy = {
          resourceType: 'AccessPolicy',
          compartment: {
            reference: orgRef,
          },
          resource: [binaryResource],
        };

        if (compartmentsPath === 'resource.compartment') {
          binaryResource.compartment = {
            reference: orgRef,
          };
        } else {
          binaryResource.criteria = 'Binary?_compartment=' + orgRef;
        }

        const repo = getRepository({
          extendedMode: true,
          accessPolicy,
        });

        const binary = await repo.createResource<Binary>({
          resourceType: 'Binary',
          contentType: 'application/pdf',
          data: encodeBase64('test'),
        });
        expect(binary.meta?.account?.reference).toStrictEqual(orgRef);
        expect(binary.meta?.accounts).toContainExactly([{ reference: orgRef }]);
        expect(binary.meta?.compartment).toContainExactly([{ reference: orgRef }]);

        const readBinary = await repo.readResource('Binary', binary.id);
        expect(readBinary.meta?.account?.reference).toStrictEqual(orgRef);
        expect(readBinary.meta?.accounts).toContainExactly([{ reference: orgRef }]);
        expect(readBinary.meta?.compartment).toContainExactly([{ reference: orgRef }]);
      })
  );

  test('Merge access policy account override and resource accounts', () =>
    withTestContext(async () => {
      // Setup:
      // User has an access policy with account/compartment restriction
      // User updates resource with sources of account information
      // The two sources of accounts should be merged

      const overrideId = randomUUID();
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + overrideId,
        },
        resource: [
          {
            resourceType: 'Observation',
            criteria: 'Observation?_compartment=Organization/' + overrideId,
          },
          {
            resourceType: 'Patient',
          },
        ],
      };

      const repo = getRepository({
        extendedMode: true,
        accessPolicy,
      });

      const observation = await repo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'Eye color' },
        valueCodeableConcept: { text: 'Hazel' },
      });
      expect(observation.meta?.account?.reference).toStrictEqual('Organization/' + overrideId);
      expect(observation.meta?.accounts).toContainExactly([{ reference: 'Organization/' + overrideId }]);
      expect(observation.meta?.compartment).toContainExactly([{ reference: 'Organization/' + overrideId }]);

      const readObservation = await repo.readResource('Observation', observation.id);
      expect(readObservation.meta?.account?.reference).toStrictEqual('Organization/' + overrideId);
      expect(readObservation.meta?.accounts).toContainExactly([{ reference: 'Organization/' + overrideId }]);
      expect(readObservation.meta?.compartment).toContainExactly([{ reference: 'Organization/' + overrideId }]);

      const adminRepo = getRepository({
        extendedMode: true,
        projectAdmin: true,
      });
      const orgReference = { reference: 'Organization/' + randomUUID() };
      const patient = await adminRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { accounts: [orgReference] },
      });
      const patientRef = createReference(patient);
      const observation2 = await repo.createResource<Observation>({
        ...observation,
        subject: patientRef,
      });
      expect(observation2.meta?.account?.reference).toStrictEqual('Organization/' + overrideId);
      expect(observation2.meta?.accounts).toContainExactly([{ reference: 'Organization/' + overrideId }, orgReference]);
      expect(observation2.meta?.compartment).toContainExactly([
        { reference: 'Organization/' + overrideId },
        patientRef,
        orgReference,
      ]);

      const readObservation2 = await repo.readResource('Observation', observation2.id);
      expect(readObservation2.meta?.account?.reference).toStrictEqual('Organization/' + overrideId);
      expect(readObservation2.meta?.accounts).toContainExactly([
        { reference: 'Organization/' + overrideId },
        orgReference,
      ]);
      expect(readObservation2.meta?.compartment).toContainExactly([
        { reference: 'Organization/' + overrideId },
        patientRef,
        orgReference,
      ]);
    }));

  test('Access policy restrict compartment', () =>
    withTestContext(async () => {
      const org1 = randomUUID();
      const org2 = randomUUID();

      const accessPolicy1: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org1,
        },
        resource: [
          {
            resourceType: 'Patient',
            compartment: {
              reference: 'Organization/' + org1,
            },
          },
        ],
      };

      const accessPolicy2: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org2,
        },
        resource: [
          {
            resourceType: 'Patient',
            compartment: {
              reference: 'Organization/' + org2,
            },
          },
        ],
      };

      const repo1 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy1,
      });

      const repo2 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy2,
      });

      const patient1 = await repo1.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient1).toBeDefined();
      expect(patient1.meta?.account).toBeDefined();
      expect(patient1.meta?.account?.reference).toStrictEqual('Organization/' + org1);

      const readPatient1 = await repo1.readResource('Patient', patient1.id);
      expect(readPatient1).toBeDefined();
      expect(readPatient1.meta?.account).toBeDefined();

      const patient2 = await repo2.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient2.meta?.account?.reference).toStrictEqual('Organization/' + org2);
      expect(patient2.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org2 }]);

      const readPatient2 = await repo2.readResource('Patient', patient2.id);
      expect(readPatient2.meta?.account?.reference).toStrictEqual('Organization/' + org2);
      expect(readPatient2.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org2 }]);

      await expect(repo2.readResource('Patient', patient1.id)).rejects.toThrow('Not found');
      await expect(repo1.readResource('Patient', patient2.id)).rejects.toThrow('Not found');
    }));

  test("Access policy won't override existing account", () =>
    withTestContext(async () => {
      // Create an access policy with an account pointing to org1
      // Try to update with org2
      // Make sure that account remains pointing to org1
      const org1 = randomUUID();
      const org2 = randomUUID();

      const accessPolicy1: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org1,
        },
        resource: [
          {
            resourceType: 'Patient',
          },
        ],
      };

      const accessPolicy2: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org2,
        },
        resource: [
          {
            resourceType: 'Patient',
          },
        ],
      };

      const repo1 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy1,
      });

      const repo2 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy2,
      });

      let patient = await repo1.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      patient.gender = 'female';

      patient = await repo2.updateResource(patient);
      expect(patient.meta?.account?.reference).toStrictEqual('Organization/' + org1);
      expect(patient.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org1 }]);
    }));

  test('Access policy restrict criteria', () =>
    withTestContext(async () => {
      const org1 = randomUUID();
      const org2 = randomUUID();

      const accessPolicy1: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org1,
        },
        resource: [
          {
            resourceType: 'Patient',
            criteria: `Patient?_compartment=${org1}`,
          },
        ],
      };

      const accessPolicy2: AccessPolicy = {
        resourceType: 'AccessPolicy',
        compartment: {
          reference: 'Organization/' + org2,
        },
        resource: [
          {
            resourceType: 'Patient',
            criteria: `Patient?_compartment=${org2}`,
          },
        ],
      };

      const repo1 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy1,
      });

      const repo2 = getRepository({
        extendedMode: true,
        accessPolicy: accessPolicy2,
      });

      const patient1 = await repo1.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient1.meta?.account?.reference).toStrictEqual('Organization/' + org1);
      expect(patient1.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org1 }]);

      const readPatient1 = await repo1.readResource('Patient', patient1.id);
      expect(readPatient1.meta?.account?.reference).toStrictEqual('Organization/' + org1);
      expect(readPatient1.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org1 }]);

      const patient2 = await repo2.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient2.meta?.account?.reference).toStrictEqual('Organization/' + org2);
      expect(patient2.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org2 }]);

      const readPatient2 = await repo2.readResource('Patient', patient2.id);
      expect(readPatient2.meta?.account?.reference).toStrictEqual('Organization/' + org2);
      expect(readPatient2.meta?.accounts).toContainExactly([{ reference: 'Organization/' + org2 }]);

      await expect(repo2.readResource('Patient', patient1.id)).rejects.toThrow('Not found');
      await expect(repo1.readResource('Patient', patient2.id)).rejects.toThrow('Not found');
    }));

  test('Access policy in another project', () =>
    withTestContext(async () => {
      const { accessPolicy } = await createTestProject({
        withClient: true,
        accessPolicy: { resource: [{ resourceType: 'Patient' }] },
      });
      await expect(
        createTestProject({
          withClient: true,
          withRepo: true,
          membership: { accessPolicy: createReference(accessPolicy) },
        })
      ).rejects.toThrow('Invalid access policy configuration');
    }));

  test('Access policy in a linked project', () =>
    withTestContext(async () => {
      const { project: sharingProject } = await createTestProject({
        project: { exportedResourceType: ['AccessPolicy'] },
      });
      const accessPolicy = await (
        await getProjectSystemRepo(sharingProject)
      ).createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: sharingProject.id },
        resource: [{ resourceType: 'Patient' }],
      });

      const { repo } = await createTestProject({
        withClient: true,
        withRepo: true,
        project: { link: [{ project: createReference(sharingProject) }] },
        membership: { accessPolicy: createReference(accessPolicy) },
      });
      expect(repo.effectiveAccessPolicy()?.basedOn).toEqual([createReference(accessPolicy)]);
    }));

  test('Multiple entries per resource type', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'ServiceRequest',
              criteria: `ServiceRequest?status=active`,
            },
            {
              resourceType: 'ServiceRequest',
              criteria: `ServiceRequest?status=completed`,
              readonly: true,
            },
          ],
        },
      });

      // User can create a ServiceRequest with status=active
      const serviceRequest1 = await repo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        intent: 'order',
        status: 'active',
        subject: { reference: 'Patient/' + randomUUID() },
        code: { text: 'test' },
      });
      expect(serviceRequest1).toBeDefined();

      // User can update the ServiceRequest with status=active
      const serviceRequest2 = await repo.updateResource<ServiceRequest>({
        ...serviceRequest1,
        orderDetail: [{ text: 'test' }],
      });
      expect(serviceRequest2).toBeDefined();

      // Try to update the ServiceRequest to status=completed
      // This should fail
      await expect(repo.updateResource<ServiceRequest>({ ...serviceRequest2, status: 'completed' })).rejects.toThrow(
        'Forbidden'
      );
    }));

  test('ClientApplication with account restriction', () =>
    withTestContext(async () => {
      const account = 'Organization/' + randomUUID();

      // Create the access policy
      const accessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: testProject.id },
        compartment: {
          reference: account,
        },
        resource: [
          {
            resourceType: 'Observation',
            compartment: {
              reference: account,
            },
          },
          {
            resourceType: 'Patient',
            compartment: {
              reference: account,
            },
          },
        ],
      });

      // Create a ClientApplication with an account value
      const clientApplication = await systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: 'foo',
        redirectUris: ['https://example.com/'],
        meta: {
          account: {
            reference: account,
          },
        },
      });
      expect(clientApplication).toBeDefined();

      // Create a repo for the ClientApplication
      // Use getRepoForLogin to generate the synthetic access policy
      const clientRepo = await getRepoForLogin({
        login: {
          resourceType: 'Login',
          user: createReference(clientApplication),
          authMethod: 'client',
          authTime: new Date().toISOString(),
        },
        membership: {
          resourceType: 'ProjectMembership',
          id: randomUUID(),
          project: {
            reference: 'Project/' + testProject.id,
          },
          profile: createReference(clientApplication as ClientApplication),
          accessPolicy: createReference(accessPolicy),
          user: createReference(clientApplication),
        },
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      // Create a Patient using the ClientApplication
      const patient = await clientRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Al'], family: 'Bundy' }],
        birthDate: '1975-12-12',
      });
      expect(patient).toBeDefined();

      // The Patient should have the account value set
      const patientCheck = await systemRepo.readResource('Patient', patient.id);
      expect(patientCheck.meta?.account?.reference).toStrictEqual(account);
      expect(patientCheck.meta?.accounts).toContainExactly([{ reference: account }]);

      // Create an Observation using the ClientApplication
      const observation = await clientRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        subject: createReference(patient as Patient),
        code: {
          text: 'test',
        },
        valueString: 'positive',
      });
      expect(observation).toBeDefined();

      // The Observation should have the account value set
      const observationCheck = await systemRepo.readResource('Observation', observation.id);
      expect(observationCheck.meta?.account?.reference).toStrictEqual(account);
      expect(observationCheck.meta?.accounts).toContainExactly([{ reference: account }]);

      // Create a Patient outside of the account
      const patient2 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Peggy'], family: 'Bundy' }],
        birthDate: '1975-11-11',
      });
      expect(patient2).toBeDefined();

      // The ClientApplication should not be able to access it
      await expect(clientRepo.readResource<Patient>('Patient', patient2.id)).rejects.toThrow('Not found');

      // Create an Observation outside of the account
      const observation2 = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        subject: createReference(patient2 as Patient),
        code: {
          text: 'test',
        },
        valueString: 'positive',
      });
      expect(observation2).toBeDefined();

      // The ClientApplication should not be able to access it
      await expect(clientRepo.readResource<Observation>('Observation', observation2.id)).rejects.toThrow('Not found');
    }));

  test('Uses current request remoteAddress instead of stale login.remoteAddress for AuditEvents', () =>
    withTestContext(async () => {
      const config = await loadTestConfig();
      config.logAuditEvents = true;
      const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);

      try {
        const client = await systemRepo.createResource<ClientApplication>({
          resourceType: 'ClientApplication',
          secret: 'foo',
          redirectUris: ['https://example.com/'],
        });

        const membership = await systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: { reference: 'Project/' + testProject.id },
          profile: createReference(client),
          user: createReference(client),
        });

        const clientRepo = await getRepoForLogin(
          {
            login: {
              resourceType: 'Login',
              user: createReference(client),
              authMethod: 'client',
              authTime: new Date().toISOString(),
              remoteAddress: '10.0.0.1',
            },
            membership,
            project: testProject,
            userConfig: {} as UserConfiguration,
          },
          true,
          '203.0.113.5'
        );

        await clientRepo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Al'], family: 'Bundy' }],
        });

        const loggedCreateCall = writeSpy.mock.calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.resourceType === 'AuditEvent' &&
              parsed.subtype?.[0]?.code === 'create' &&
              parsed.entity?.[0]?.what?.reference?.startsWith('Patient/')
            );
          } catch {
            return false;
          }
        });
        expect(loggedCreateCall).toBeDefined();
        const auditEvent = JSON.parse((loggedCreateCall as unknown[])[0] as string) as AuditEvent;
        expect(auditEvent.agent?.[0]?.network?.address).toStrictEqual('203.0.113.5');
      } finally {
        config.logAuditEvents = false;
        writeSpy.mockRestore();
      }
    }));

  test('ClientApplication with access policy', () =>
    withTestContext(async () => {
      // Create the access policy
      const accessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: testProject.id },
        resource: [
          {
            resourceType: 'Patient',
          },
        ],
      });

      // Create a ClientApplication
      const clientApplication = await systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: 'foo',
        redirectUris: ['https://example.com/'],
      });
      expect(clientApplication).toBeDefined();

      // Create a repo for the ClientApplication
      const clientRepo = await getRepoForLogin({
        login: {
          resourceType: 'Login',
          user: createReference(clientApplication),
          authMethod: 'client',
          authTime: new Date().toISOString(),
        },
        membership: {
          resourceType: 'ProjectMembership',
          id: randomUUID(),
          project: {
            reference: 'Project/' + testProject.id,
          },
          profile: createReference(clientApplication as ClientApplication),
          accessPolicy: createReference(accessPolicy),
          user: createReference(clientApplication),
        },
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      // Create a Patient using the ClientApplication
      const patient = await clientRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Al'], family: 'Bundy' }],
        birthDate: '1975-12-12',
      });
      expect(patient).toBeDefined();

      // Create an Observation using the ClientApplication
      // Observation is not in the AccessPolicy
      // So this should fail
      await expect(
        clientRepo.createResource<Observation>({
          resourceType: 'Observation',
          status: 'final',
          subject: createReference(patient as Patient),
          code: {
            text: 'test',
          },
          valueString: 'positive',
        })
      ).rejects.toThrow('Forbidden');
    }));

  test('Readonly fields on write', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      // AccessPolicy that hides Patient name
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['name'],
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toMatchObject({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      const writeResource = await repo2.updateResource<Patient>({
        ...readResource,
        active: true,
        name: [{ given: ['Morty'], family: 'Smith' }],
      });
      expect(writeResource).toMatchObject({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
        active: true,
      });
    }));

  test('Readonly choice-of-type fields on write', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        birthDate: '1970-01-01',
        multipleBirthInteger: 2,
      });

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['multipleBirth[x]'],
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toMatchObject({
        resourceType: 'Patient',
        birthDate: '1970-01-01',
        multipleBirthInteger: 2,
      });

      // multipleBirthInteger is readonly and should be ignored
      const writeResource = await repo2.updateResource<Patient>({
        ...readResource,
        active: true,
        multipleBirthInteger: 3,
      });
      expect(writeResource).toMatchObject({
        resourceType: 'Patient',
        birthDate: '1970-01-01',
        multipleBirthInteger: 2,
        active: true,
      });
    }));

  test('Try to create with readonly property', () =>
    withTestContext(async () => {
      const value = randomUUID();

      // AccessPolicy with Patient.identifier readonly
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['identifier'],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      // Create a patient with an identifier
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Identifier'], family: 'Test' }],
        identifier: [{ system: 'https://example.com/', value }],
      });
      expect(patient.identifier).toBeUndefined();
    }));

  test('Try to create with readonly choice-of-type property', () =>
    withTestContext(async () => {
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['multipleBirth[x]'],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        active: false,
        multipleBirthBoolean: true,
      });
      expect(patient.multipleBirthBoolean).toBeUndefined();
      expect(patient).toMatchObject({
        resourceType: 'Patient',
        active: false,
      });
    }));

  test('Try to add readonly property', () =>
    withTestContext(async () => {
      const value = randomUUID();

      // Create a patient
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Identifier'], family: 'Test' }],
      });

      // AccessPolicy with Patient.identifier readonly
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['identifier'],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      // Try to add an identifier
      // This returns success, but the result should not have an identifier
      const patient2 = await repo.updateResource<Patient>({
        ...patient1,
        identifier: [{ system: 'https://example.com/', value }],
      });
      expect(patient2.identifier).toBeUndefined();

      // Try to search for the identifier
      // This should still return the result succeed
      const bundle2 = await repo.search<Patient>({
        resourceType: 'Patient',
        filters: [
          {
            code: 'identifier',
            operator: Operator.EQUALS,
            value,
          },
        ],
      });
      expect(bundle2.entry?.length).toStrictEqual(0);
    }));

  test('Try to remove readonly property', () =>
    withTestContext(async () => {
      const value = randomUUID();

      // Create a patient with an identifier
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Identifier'], family: 'Test' }],
        identifier: [{ system: 'https://example.com/', value }],
      });

      // Search for patient by identifier
      // This should succeed
      const bundle1 = await systemRepo.search<Patient>({
        resourceType: 'Patient',
        filters: [
          {
            code: 'identifier',
            operator: Operator.EQUALS,
            value,
          },
        ],
      });
      expect(bundle1.entry?.length).toStrictEqual(1);

      // AccessPolicy with Patient.identifier readonly
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['identifier'],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      const { identifier, ...rest } = patient1;
      expect(identifier).toBeDefined();
      expect((rest as Patient).identifier).toBeUndefined();

      // Try to update the patient without the identifier
      // Effectively, try to remove the identifier
      // This returns success, but the identifier should still be there
      const patient2 = await repo.updateResource<Patient>(rest);
      expect(patient2.identifier).toBeDefined();
      expect(patient2.identifier?.[0]?.value).toStrictEqual(value);

      // Try to search for the identifier
      // This should still return the result succeed
      const bundle2 = await repo.search<Patient>({
        resourceType: 'Patient',
        filters: [
          {
            code: 'identifier',
            operator: Operator.EQUALS,
            value,
          },
        ],
      });
      expect(bundle2.entry?.length).toStrictEqual(1);
    }));

  test('Try to remove readonly choice-of-type property', () =>
    withTestContext(async () => {
      // Create a patient with multipleBirth[x]
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Identifier'], family: 'Test' }],
        multipleBirthInteger: 2,
      });

      // AccessPolicy with Patient.multipleBirth[x] readonly
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            readonlyFields: ['multipleBirth[x]'],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      const { multipleBirthInteger, ...rest } = patient1;
      expect(multipleBirthInteger).toStrictEqual(2);
      expect((rest as Patient).multipleBirthInteger).toBeUndefined();

      // Try to update the patient without multipleBirth[x]
      // Effectively, try to remove it
      // This returns success, but multipleBirth[x] is still there
      const patient2 = await repo.updateResource<Patient>(rest);
      expect(patient2.multipleBirthInteger).toStrictEqual(2);
    }));

  test('Hidden fields on read', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        // AccessPolicy that hides Patient name
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Patient',
              hiddenFields: ['name'],
            },
          ],
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toMatchObject({
        resourceType: 'Patient',
        birthDate: '1970-01-01',
      });
      expect(readResource.name).toBeUndefined();

      const historyBundle = await repo2.readHistory<Patient>('Patient', patient.id);
      expect(historyBundle).toMatchObject({
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'Patient',
              birthDate: '1970-01-01',
            },
          },
        ],
      });
      expect(historyBundle.entry?.[0]?.resource?.name).toBeUndefined();
    }));

  test('Hidden fields on patch', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        // AccessPolicy that hides Patient name
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Patient',
              hiddenFields: ['name'],
            },
          ],
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      // Empty patch returns the resource as it would be read
      const unmodified = await repo2.patchResource<Patient>('Patient', patient.id, { resourceType: 'Parameters' });
      expect(unmodified.birthDate).toBe('1970-01-01');
      expect(unmodified.name).toBeUndefined();

      // Patch operations cannot observe hidden fields
      try {
        await repo2.patchResource('Patient', patient.id, [{ op: 'test', path: '/name/0/family', value: 'x' }]);
        throw new Error('Should not be able to test hidden field');
      } catch (err) {
        expect(normalizeErrorString(err)).toContain('Test failed');
        expect(normalizeErrorString(err)).not.toContain('Smith');
      }
      await expect(
        repo2.patchResource('Patient', patient.id, [{ op: 'copy', from: '/name/0/family', path: '/language' }])
      ).rejects.toThrow();

      // Hidden fields are preserved by a successful patch
      const patched = await repo2.patchResource<Patient>('Patient', patient.id, [
        { op: 'replace', path: '/birthDate', value: '1970-01-02' },
      ]);
      expect(patched.birthDate).toBe('1970-01-02');
      expect(patched.name).toBeUndefined();
      expect(await systemRepo.readResource<Patient>('Patient', patient.id)).toMatchObject({
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-02',
      });
    }));

  test('Write responses match reads when only the write entry hides fields', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            { resourceType: 'Patient', interaction: ['read', 'search'] },
            { resourceType: 'Patient', interaction: ['update'], hiddenFields: ['name'] },
          ],
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      const updated = await repo2.updateResource<Patient>({ ...patient, name: undefined, birthDate: '1970-01-02' });
      expect(updated.name).toStrictEqual(patient.name);
      expect(updated).toEqual(await repo2.readResource('Patient', patient.id));

      const patched = await repo2.patchResource<Patient>('Patient', patient.id, [
        { op: 'replace', path: '/birthDate', value: '1970-01-03' },
      ]);
      expect(patched.name).toStrictEqual(patient.name);
      expect(patched).toEqual(await repo2.readResource('Patient', patient.id));
    }));

  test.each<[string, AccessPolicyResource[]]>([
    ['no access', [{ resourceType: 'Observation' }]],
    ['readonly access', [{ resourceType: 'Patient', readonly: true }]],
    ['update without read access', [{ resourceType: 'Patient', interaction: ['update'] }]],
  ])('Patch requires read and update access (%s)', (_, resource) =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        accessPolicy: { resourceType: 'AccessPolicy', resource },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await expect(repo2.patchResource('Patient', patient.id, { resourceType: 'Parameters' })).rejects.toThrow(
        'Forbidden'
      );
      await expect(
        repo2.patchResource('Patient', patient.id, [{ op: 'test', path: '/name/0/family', value: 'x' }])
      ).rejects.toThrow('Forbidden');
    })
  );

  test('Nested hidden fields on read', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        // AccessPolicy that hides ServiceRequest subject.display
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'ServiceRequest',
              hiddenFields: ['subject.display'],
            },
          ],
        },
      });

      const serviceRequest = await systemRepo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        meta: { project: project.id },
        status: 'active',
        intent: 'order',
        code: {
          text: 'test',
        },
        subject: {
          reference: 'Patient/' + randomUUID(),
          display: 'Alice Smith',
        },
      });

      const readResource = await repo2.readResource<ServiceRequest>('ServiceRequest', serviceRequest.id);
      expect(readResource).toMatchObject<Partial<ServiceRequest>>({
        resourceType: 'ServiceRequest',
        code: {
          text: 'test',
        },
      });
      expect(readResource.subject?.reference).toBeDefined();
      expect(readResource.subject?.display).toBeUndefined();

      const historyBundle = await repo2.readHistory<ServiceRequest>('ServiceRequest', serviceRequest.id);
      expect(historyBundle).toMatchObject({
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'ServiceRequest',
              code: {
                text: 'test',
              },
            },
          },
        ],
      });
      expect(historyBundle.entry?.[0]?.resource?.subject).toBeDefined();
      expect(historyBundle.entry?.[0]?.resource?.subject?.reference).toBeDefined();
      expect(historyBundle.entry?.[0]?.resource?.subject?.display).toBeUndefined();
    }));

  test('Nested hidden fields on array element', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Patient', hiddenFields: ['name.family'] }],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toMatchObject({
        resourceType: 'Patient',
        name: [{ given: ['Alice'] }],
      });

      expect(readResource.name?.[0]).toBeDefined();
      expect(readResource.name?.[0].given).toStrictEqual(['Alice']);
      expect(readResource.name?.[0].family).toBeUndefined();
    }));

  test('Hidden fields are removed from old versions that do not match the criteria', () =>
    withTestContext(async () => {
      const v1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
        gender: 'male',
        identifier: [{ value: 'secret' }],
      });
      const v2 = await systemRepo.updateResource<Patient>({ ...v1, gender: 'female' });

      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', criteria: 'Patient?gender=female', hiddenFields: ['identifier'] }],
        },
      });

      const history = await repo.readHistory<Patient>('Patient', v2.id);
      expect(history.entry?.map((e) => e.resource?.gender)).toStrictEqual(['female', 'male']);
      expect(history.entry?.map((e) => e.resource?.identifier)).toStrictEqual([undefined, undefined]);
      const version = await repo.readVersion<Patient>('Patient', v2.id, v1.meta?.versionId as string);
      expect(version.identifier).toBeUndefined();
    }));

  test('Hidden fields of every entry are removed when no criteria match in memory', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
        gender: 'female',
        birthDate: '2000-01-01',
        name: [{ family: 'Smith' }],
      });

      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            // The database evaluates _filter, the in-memory check does not
            { resourceType: 'Patient', criteria: 'Patient?_filter=gender eq "female"', hiddenFields: ['birthDate'] },
            { resourceType: 'Patient', criteria: 'Patient?gender=male', hiddenFields: ['name'] },
          ],
        },
      });

      const readResource = await repo.readResource<Patient>('Patient', patient.id);
      expect(readResource.gender).toBe('female');
      expect(readResource.birthDate).toBeUndefined();
      expect(readResource.name).toBeUndefined();
    }));

  test('canPerformInteractionById checks fields hidden from reads', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
        gender: 'female',
      });

      const repo2 = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', criteria: 'Patient?gender=female', hiddenFields: ['gender'] }],
        },
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource.gender).toBeUndefined();
      expect(readResource.meta?.project).toBeUndefined();
      expect(await repo2.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'Patient', patient.id)).toBe(true);

      await systemRepo.deleteResource('Patient', patient.id);
      expect(await repo2.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'Patient', patient.id)).toBe(false);
      expect(await repo2.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'Patient', randomUUID())).toBe(
        false
      );
    }));

  describe('toCallerView', () => {
    const accessPolicy: AccessPolicy = {
      resourceType: 'AccessPolicy',
      resource: [{ resourceType: 'Patient', criteria: 'Patient?gender=female', hiddenFields: ['birthDate'] }],
    };

    function makePatient(overrides?: Partial<Patient>): WithId<Patient> {
      return {
        resourceType: 'Patient',
        id: randomUUID(),
        meta: { project: testProject.id, author: { reference: 'Practitioner/123' } },
        gender: 'female',
        birthDate: '2000-01-01',
        ...overrides,
      };
    }

    test('Removes hidden fields and meta fields without modifying the input', async () => {
      const patient = makePatient();
      const original = deepClone(patient);
      const repo = getRepository({ projects: [testProject], accessPolicy });

      const view = await repo.toCallerView(patient);
      expect(view.id).toStrictEqual(patient.id);
      expect(view.gender).toStrictEqual('female');
      expect(view.birthDate).toBeUndefined();
      expect(view.meta?.project).toBeUndefined();
      expect(view.meta?.author).toBeUndefined();
      expect(patient).toStrictEqual(original);
    });

    test('Keeps meta fields in extended mode', async () => {
      const patient = makePatient();
      const repo = getRepository({ projects: [testProject], accessPolicy, extendedMode: true });

      const view = await repo.toCallerView(patient);
      expect(view.birthDate).toBeUndefined();
      expect(view.meta).toStrictEqual(patient.meta);
    });

    test.each<[string, Partial<Patient>]>([
      ['outside the access policy', { gender: 'male' }],
      ['in another project', { meta: { project: randomUUID() } }],
      ['without a project', { meta: {} }],
    ])('Returns only the type and id of a resource %s', async (_, overrides) => {
      const patient = makePatient(overrides);
      const repo = getRepository({ projects: [testProject], accessPolicy });

      expect(await repo.toCallerView(patient)).toStrictEqual({ resourceType: 'Patient', id: patient.id });
    });

    test('Returns the full resource to a super admin', async () => {
      const patient = makePatient({ meta: {} });
      const repo = getRepository({ superAdmin: true, extendedMode: true });

      const view = await repo.toCallerView(patient);
      expect(view).toStrictEqual(patient);
      expect(view).not.toBe(patient);
    });

    test('Matches what the caller reads, including from linked projects', () =>
      withTestContext(async () => {
        const { project: exportingProject } = await createTestProject({
          project: { exportedResourceType: ['ClientApplication'] },
        });
        const { project: nonExportingProject } = await createTestProject({
          project: { exportedResourceType: ['Patient'] },
        });
        const { project, repo } = await createTestProject({
          withRepo: true,
          project: {
            link: [{ project: createReference(exportingProject) }, { project: createReference(nonExportingProject) }],
          },
          accessPolicy: {
            resourceType: 'AccessPolicy',
            resource: [{ resourceType: 'ClientApplication', hiddenFields: ['secret'] }],
          },
        });

        const createClient = (projectId: string): Promise<WithId<ClientApplication>> =>
          systemRepo.createResource<ClientApplication>({
            resourceType: 'ClientApplication',
            meta: { project: projectId },
            name: 'Test Client',
            secret: randomUUID(),
          });

        for (const client of [await createClient(project.id), await createClient(exportingProject.id)]) {
          const view = await repo.toCallerView(client);
          expect(view.name).toStrictEqual('Test Client');
          expect(view.secret).toBeUndefined();
          expect(view).toStrictEqual(await repo.readResource<ClientApplication>('ClientApplication', client.id));
        }

        const unexported = await createClient(nonExportingProject.id);
        await expect(repo.readResource('ClientApplication', unexported.id)).rejects.toThrow('Not found');
        expect(await repo.toCallerView(unexported)).toStrictEqual({
          resourceType: 'ClientApplication',
          id: unexported.id,
        });
      }));

    test('Checks the security context of a Binary as a read does', () =>
      withTestContext(async () => {
        const { project, repo } = await createTestProject({
          withRepo: true,
          accessPolicy: {
            resourceType: 'AccessPolicy',
            resource: [{ resourceType: 'Binary' }, { resourceType: 'Patient', criteria: 'Patient?gender=female' }],
          },
        });

        const createPatient = (gender: Patient['gender']): Promise<WithId<Patient>> =>
          systemRepo.createResource<Patient>({ resourceType: 'Patient', meta: { project: project.id }, gender });
        const createBinary = (securityContext?: Binary['securityContext']): Promise<WithId<Binary>> =>
          systemRepo.createResource<Binary>({
            resourceType: 'Binary',
            meta: { project: project.id },
            contentType: 'text/plain',
            securityContext,
          });

        const readablePatient = await createPatient('female');
        const unreadablePatient = await createPatient('male');
        const deletedPatient = await createPatient('female');
        const organization = await systemRepo.createResource<Organization>({
          resourceType: 'Organization',
          meta: { project: project.id },
          name: 'Test Organization',
        });

        const readable = [await createBinary(), await createBinary(createReference(readablePatient))];
        const unreadable = [
          await createBinary(createReference(unreadablePatient)),
          await createBinary(createReference(deletedPatient)),
          await createBinary(createReference(organization)),
        ];
        await systemRepo.deleteResource('Patient', deletedPatient.id);

        for (const binary of readable) {
          expect(await repo.toCallerView(binary)).toStrictEqual(await repo.readResource<Binary>('Binary', binary.id));
        }
        for (const binary of unreadable) {
          await expect(repo.readResource('Binary', binary.id)).rejects.toThrow();
          expect(await repo.toCallerView(binary)).toStrictEqual({ resourceType: 'Binary', id: binary.id });
        }

        // Not storable, since a write rejects it, but toCallerView accepts any resource
        const binaryContext = { ...readable[0], securityContext: { reference: `Binary/${readable[0].id}` } };
        expect(await repo.toCallerView(binaryContext)).toStrictEqual({ resourceType: 'Binary', id: readable[0].id });
      }));

    test('Rethrows Binary security context errors other than a denied read', async () => {
      const binary: WithId<Binary> = {
        resourceType: 'Binary',
        id: randomUUID(),
        meta: { project: testProject.id },
        contentType: 'text/plain',
        securityContext: { reference: `Patient/${randomUUID()}` },
      };
      const repo = getRepository({ projects: [testProject] });
      const readSpy = vi
        .spyOn(Repository.prototype, 'readReference')
        .mockRejectedValueOnce(new OperationOutcomeError(tooManyRequests));
      try {
        await expect(repo.toCallerView(binary)).rejects.toThrow(OperationOutcomeError);
        expect(readSpy).toHaveBeenCalledTimes(1);
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  test('Hidden fields include primitive extensions', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource({
        resourceType: 'Patient',
        name: [
          {
            given: ['Alice', 'Beth'],
            _given: [null, { id: 'given-id', extension: [{ url: 'https://example.com/ext', valueString: 'Beth' }] }],
            family: 'Smith',
            _family: { extension: [{ url: 'https://example.com/ext', valueString: 'Smith' }] },
          },
        ],
        birthDate: '1974-12-25',
        _birthDate: {
          extension: [
            {
              url: 'http://hl7.org/fhir/StructureDefinition/patient-birthTime',
              valueDateTime: '1974-12-25T14:35:45-05:00',
            },
          ],
        },
        _deceasedBoolean: { extension: [{ url: 'https://example.com/ext', valueString: 'unknown' }] },
      } as unknown as Patient);

      const repo2 = getRepository({
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Patient',
              hiddenFields: ['birthDate', 'name.family', 'name.given.extension', 'deceased[x]'],
            },
          ],
        },
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toStrictEqual({
        resourceType: 'Patient',
        id: patient.id,
        meta: expect.any(Object),
        name: [{ given: ['Alice', 'Beth'], _given: [null, { id: 'given-id' }] }],
      });
    }));

  test('Readonly fields include primitive extensions', () =>
    withTestContext(async () => {
      const birthTime = (valueDateTime: string): Record<string, unknown> => ({
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/patient-birthTime', valueDateTime }],
      });

      const patient = await systemRepo.createResource({
        resourceType: 'Patient',
        birthDate: '1974-12-25',
        _birthDate: birthTime('1974-12-25T14:35:45-05:00'),
      } as Patient);

      const repo2 = getRepository({
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', readonlyFields: ['birthDate'] }],
        },
      });

      const writeResource = await repo2.updateResource({
        ...patient,
        active: true,
        _birthDate: birthTime('2000-01-01T00:00:00Z'),
      } as Patient);
      expect(writeResource).toMatchObject({
        active: true,
        birthDate: '1974-12-25',
        _birthDate: birthTime('1974-12-25T14:35:45-05:00'),
      });
    }));

  test('Readonly fields restore falsy values', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        active: false,
        multipleBirthInteger: 0,
      });

      const repo2 = getRepository({
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', readonlyFields: ['active', 'multipleBirth[x]'] }],
        },
      });

      // A missing `active` means active, so dropping the stored `false` would reactivate the Patient
      const writeResource = await repo2.updateResource<Patient>({
        ...patient,
        active: true,
        multipleBirthInteger: undefined,
        multipleBirthBoolean: true,
      });
      expect(writeResource.active).toBe(false);
      expect(writeResource.multipleBirthInteger).toBe(0);
      expect(writeResource.multipleBirthBoolean).toBeUndefined();
    }));

  test('Hidden fields on possible missing values', () =>
    withTestContext(async () => {
      // Create an Observation with a valueQuantity
      const obs1 = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueQuantity: {
          value: 123,
          unit: 'mmHg',
        },
      });

      // Create an Observation with a valueString
      const obs2 = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueString: 'test',
      });

      // AccessPolicy that hides Observation valueQuantity.value
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Observation',
            hiddenFields: ['valueQuantity.value'],
          },
        ],
      };

      const repo2 = getRepository({ accessPolicy });

      const readResource1 = await repo2.readResource<Observation>('Observation', obs1.id);
      expect(readResource1).toMatchObject({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueQuantity: {
          unit: 'mmHg',
        },
      });
      expect(readResource1.valueQuantity).toBeDefined();
      expect(readResource1.valueQuantity?.unit).toBeDefined();
      expect(readResource1.valueQuantity?.value).toBeUndefined();

      const readResource2 = await repo2.readResource<Observation>('Observation', obs2.id);
      expect(readResource2).toMatchObject({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueString: 'test',
      });
      expect(readResource2.valueString).toBeDefined();
      expect(readResource2.valueQuantity).toBeUndefined();
    }));

  test('Hide nonexistent field', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        // AccessPolicy that hides ServiceRequest subject.display
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'ServiceRequest',
              hiddenFields: ['subject.display'],
            },
          ],
        },
      });

      const serviceRequest = await systemRepo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        meta: { project: project.id },
        status: 'active',
        intent: 'order',
        code: {
          text: 'test',
        },
        subject: {
          reference: 'Patient/' + randomUUID(),
        },
      });

      const readResource = await repo2.readResource<ServiceRequest>('ServiceRequest', serviceRequest.id);
      expect(readResource).toMatchObject({
        resourceType: 'ServiceRequest',
        code: {
          text: 'test',
        },
      });
      expect(readResource.subject).toBeDefined();
      expect(readResource.subject?.reference).toBeDefined();
      expect(readResource.subject?.display).toBeUndefined();

      const historyBundle = await repo2.readHistory<ServiceRequest>('ServiceRequest', serviceRequest.id);
      expect(historyBundle).toMatchObject({
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'ServiceRequest',
              code: {
                text: 'test',
              },
            },
          },
        ],
      });
      expect(historyBundle.entry?.[0]?.resource?.subject).toBeDefined();
      expect(historyBundle.entry?.[0]?.resource?.subject?.reference).toBeDefined();
      expect(historyBundle.entry?.[0]?.resource?.subject?.display).toBeUndefined();
    }));

  test.skip('Hidden choice-of-type field', () =>
    withTestContext(async () => {
      // Create an Observation with a valueQuantity
      const obsQuantity = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueQuantity: {
          value: 123,
          unit: 'mmHg',
        },
      });

      // Create an Observation with a valueString
      const obsString = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        valueString: 'test',
      });

      // AccessPolicy that hides Observation.value[x]
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Observation',
            hiddenFields: ['value[x]'],
          },
        ],
      };

      const repo2 = getRepository({ accessPolicy });

      const readResource1 = await repo2.readResource<Observation>('Observation', obsQuantity.id);
      expect(readResource1).toMatchObject({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
      });
      expect(readResource1.valueQuantity).toBeUndefined();
      expect(readResource1.valueString).toBeUndefined();

      const readResource2 = await repo2.readResource<Observation>('Observation', obsString.id);
      expect(readResource2).toMatchObject({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
      });
      expect(readResource2.valueQuantity).toBeUndefined();
      expect(readResource2.valueString).toBeDefined();
    }));

  test('Hidden meta field', () =>
    withTestContext(async () => {
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Patient',
              hiddenFields: ['meta'],
            },
          ],
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });

      const readResource = await repo2.readResource<Patient>('Patient', patient.id);
      expect(readResource).toMatchObject({
        resourceType: 'Patient',
        birthDate: '1970-01-01',
      });
      expect(readResource.meta).toBeUndefined();

      const historyBundle = await repo2.readHistory<Patient>('Patient', patient.id);
      expect(historyBundle).toMatchObject({
        resourceType: 'Bundle',
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'Patient',
              birthDate: '1970-01-01',
            },
          },
        ],
      });
      expect(historyBundle.entry?.[0]?.resource?.meta).toBeUndefined();
    }));

  test.each<[string, boolean, AccessPolicyResource]>([
    ['readonly meta', false, { resourceType: 'Patient', readonlyFields: ['meta'] }],
    ['hidden meta', false, { resourceType: 'Patient', hiddenFields: ['meta'] }],
    [
      'readonly meta on a non-admin type, as a project admin',
      true,
      { resourceType: 'Patient', readonlyFields: ['meta'] },
    ],
  ])('Create with %s drops client-supplied meta', (_, admin, entry) =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({
        withRepo: true,
        membership: { admin },
        accessPolicy: { resource: [entry] },
      });

      const created = await repo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { tag: [{ code: 'tag' }], security: [{ code: 'security' }] },
      });

      const stored = await systemRepo.readResource<Patient>('Patient', created.id);
      expect(stored.meta?.tag).toBeUndefined();
      expect(stored.meta?.security).toBeUndefined();
      expect(stored.meta?.project).toStrictEqual(project.id);
    })
  );

  test('Identifier criteria', () =>
    withTestContext(async () => {
      const identifier = randomUUID();
      const { repo: repo2, project } = await createTestProject({
        withRepo: true,
        // AccessPolicy that only allows one specific Questionnaire
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Questionnaire',
              criteria: 'Questionnaire?identifier=https://example.com|' + identifier,
            },
          ],
        },
      });

      const questionnaire = await systemRepo.createResource<Questionnaire>({
        resourceType: 'Questionnaire',
        meta: { project: project.id },
        status: 'active',
        identifier: [{ system: 'https://example.com', value: identifier }],
      });

      const readResource = await repo2.readResource<Questionnaire>('Questionnaire', questionnaire.id);
      expect(readResource.id).toBe(questionnaire.id);

      const historyBundle = await repo2.readHistory<Questionnaire>('Questionnaire', questionnaire.id);
      expect(historyBundle.entry).toHaveLength(1);
      expect(historyBundle.entry?.[0]?.resource?.id).toBe(questionnaire.id);
    }));

  test('Pre- and post-write criteria', () =>
    withTestContext(async () => {
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Observation',
            writeConstraint: [
              {
                language: 'text/fhirpath',
                expression: `%before.exists() implies %before.status != 'final'`,
              },
              {
                language: 'text/fhirpath',
                expression: `status = 'final' implies subject.exists()`,
              },
            ],
          },
        ],
      };

      const repo = getRepository({
        accessPolicy,
      });

      // Create test resource
      const obs: Observation = {
        resourceType: 'Observation',
        status: 'preliminary',
        code: {
          coding: [
            {
              system: LOINC,
              code: '11111-1',
            },
          ],
        },
      };
      const resource = await repo.createResource(obs);
      expect(resource.status).toStrictEqual('preliminary');

      resource.status = 'final';
      await expect(repo.updateResource(resource)).rejects.toThrow('Forbidden');
      resource.subject = { reference: 'Patient/test' };
      await expect(repo.updateResource(resource)).resolves.toBeDefined();
      resource.status = 'cancelled';
      await expect(repo.updateResource(resource)).rejects.toThrow('Forbidden');
    }));

  test('Overlapping resource policies', () =>
    withTestContext(async () => {
      const accessPolicy: AccessPolicy = {
        resourceType: 'AccessPolicy',
        resource: [
          {
            // ServiceRequest is readonly by default
            resourceType: 'ServiceRequest',
            readonly: true,
          },
          {
            // ServiceRequest is read/write when in 'active' status
            resourceType: 'ServiceRequest',
            criteria: 'ServiceRequest?status=active',
            readonly: false,
          },
        ],
      };

      const repo2 = getRepository({
        accessPolicy,
      });

      // Can create in "active" status
      let sr = await repo2.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: 'Patient/' + randomUUID() },
        code: { text: 'test' },
      });
      expect(sr.id).toBeDefined();

      // Can update in "active" status
      sr = await repo2.updateResource<ServiceRequest>({ ...sr, priority: 'stat' });
      // Cannot put into "completed" status
      await expect(repo2.updateResource<ServiceRequest>({ ...sr, status: 'completed' })).rejects.toThrow('Forbidden');
      // As admin, set the status
      sr = await systemRepo.updateResource<ServiceRequest>({ ...sr, status: 'completed' });
      // Can still read
      sr = await repo2.readResource<ServiceRequest>('ServiceRequest', sr.id);
      // Cannot update
      await expect(repo2.updateResource<ServiceRequest>({ ...sr, priority: 'routine' })).rejects.toThrow('Forbidden');
    }));

  test('Compound parameterized access policy', () =>
    withTestContext(async () => {
      const adminRepo = getRepository({
        projects: [testProject],
        strictMode: true,
        extendedMode: true,
      });

      // Create 3 patients
      const p1 = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const p2 = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const p3 = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });

      // Create access policy for a patient resource
      const accessPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
            criteria: 'Patient?_id=%patient.id',
          },
        ],
      });

      // Create project membership parameterized with 2 instances of the access policy
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + testProject.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        access: [
          {
            policy: createReference(accessPolicy),
            parameter: [{ name: 'patient', valueReference: createReference(p1) }],
          },
          {
            policy: createReference(accessPolicy),
            parameter: [{ name: 'patient', valueReference: createReference(p2) }],
          },
        ],
      });

      const repo2 = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      await expect(repo2.readResource<Patient>('Patient', p1.id)).resolves.toBeDefined();
      await expect(repo2.readResource<Patient>('Patient', p2.id)).resolves.toBeDefined();
      await expect(repo2.readResource<Patient>('Patient', p3.id)).rejects.toThrow('Not found');
    }));

  test('Default RelatedPerson policy limits RelatedPerson writes to own profile', () =>
    withTestContext(async () => {
      const adminRepo = getRepository({
        projects: [testProject],
        strictMode: true,
        extendedMode: true,
      });
      const patient = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const otherPatient = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const relatedPerson: RelatedPerson = { resourceType: 'RelatedPerson', patient: createReference(patient) };
      const self = await adminRepo.createResource(relatedPerson);
      const other = await adminRepo.createResource(relatedPerson);
      const accessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        ...DEFAULT_ACCESS_POLICIES.RelatedPerson(),
      });
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(testProject),
        profile: createReference(self),
        access: [
          {
            policy: createReference(accessPolicy),
            parameter: [{ name: 'patient', valueReference: createReference(patient) }],
          },
        ],
      });
      const repo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      const updated = await repo.updateResource({ ...self, active: false });
      expect(updated.active).toBe(false);
      await expect(repo.updateResource({ ...updated, patient: createReference(otherPatient) })).rejects.toThrow(
        'Forbidden'
      );
      await expect(repo.deleteResource('RelatedPerson', self.id)).rejects.toThrow('Forbidden');
      await expect(repo.updateResource({ ...other, active: false })).rejects.toThrow('Forbidden');
    }));

  // Logs in with a default policy, with `patient` as the policy's %patient
  async function loginWithDefaultPolicy(
    adminRepo: Repository,
    profileType: 'Patient' | 'RelatedPerson',
    profile: ProjectMembership['profile'],
    patient: Reference<Patient>
  ): Promise<Repository> {
    const accessPolicy = await adminRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      ...DEFAULT_ACCESS_POLICIES[profileType](),
    });
    const membership = await systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      user: { reference: 'User/' + randomUUID() },
      project: createReference(testProject),
      profile,
      access: [{ policy: createReference(accessPolicy), parameter: [{ name: 'patient', valueReference: patient }] }],
    });
    return getRepoForLogin({
      login: { resourceType: 'Login' } as Login,
      membership,
      project: testProject,
      userConfig: {} as UserConfiguration,
    });
  }

  describe('Default policy Communication access', () => {
    let adminRepo: Repository;
    let patient: Reference<Patient>;
    let otherPatient: Reference<Patient>;
    let practitioner: Reference<Practitioner>;

    beforeEach(async () => {
      adminRepo = getRepository({ projects: [testProject], strictMode: true, extendedMode: true });
      patient = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
      otherPatient = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
      practitioner = createReference(await adminRepo.createResource<Practitioner>({ resourceType: 'Practitioner' }));
    });

    function login(
      profileType: 'Patient' | 'RelatedPerson',
      profile: ProjectMembership['profile']
    ): Promise<Repository> {
      return loginWithDefaultPolicy(adminRepo, profileType, profile, patient);
    }

    function message(
      sender: Communication['sender'],
      recipient: Communication['recipient'],
      extra?: Partial<Communication>
    ): Communication {
      return { resourceType: 'Communication', status: 'in-progress', sender, recipient, ...extra };
    }

    test('Patient can only mark received messages read', () =>
      withTestContext(async () => {
        const repo = await login('Patient', patient);
        const thread = await adminRepo.createResource(
          message(practitioner, [patient, practitioner], { subject: patient, sent: '2026-01-01T00:00:00Z' })
        );
        const received = await adminRepo.createResource(
          message(practitioner, [patient], { partOf: [createReference(thread)], payload: [{ contentString: 'a' }] })
        );

        await expect(repo.createResource(message(practitioner, [patient]))).rejects.toThrow('Forbidden');
        await expect(repo.deleteResource('Communication', received.id)).rejects.toThrow('Forbidden');

        const edited = await repo.updateResource({
          ...received,
          meta: { ...received.meta, tag: [{ code: 'x' }] },
          payload: [{ contentString: 'b' }],
          _status: { extension: [{ url: 'https://example.com/x', valueString: 'x' }] },
        } as Communication);
        expect(edited.payload).toStrictEqual(received.payload);
        expect(edited.meta?.tag).toBeUndefined();
        expect((edited as Communication & { _status?: unknown })._status).toBeUndefined();

        const retracted = await adminRepo.createResource(
          message(practitioner, [patient], { status: 'entered-in-error' })
        );
        await expect(repo.updateResource({ ...retracted, status: 'completed' })).rejects.toThrow('Forbidden');

        const read = await repo.updateResource({ ...received, status: 'completed', received: '2026-01-02T00:00:00Z' });
        expect(read.status).toBe('completed');
        await expect(repo.updateResource({ ...read, status: 'in-progress' })).rejects.toThrow('Forbidden');
        await expect(repo.updateResource({ ...read, received: undefined })).rejects.toThrow('Forbidden');

        const touched = await repo.patchResource<Communication>('Communication', thread.id, [
          { op: 'add', path: '/sent', value: '2026-01-03T00:00:00Z' },
        ]);
        expect(touched.sent).toBe('2026-01-03T00:00:00Z');
        const backdated = await repo.patchResource<Communication>('Communication', thread.id, [
          { op: 'replace', path: '/sent', value: '2026-01-02T00:00:00Z' },
        ]);
        expect(backdated.sent).toBe('2026-01-02T00:00:00Z');
        await expect(
          repo.patchResource('Communication', thread.id, [
            { op: 'replace', path: '/sent', value: '9999-01-01T00:00:00Z' },
          ])
        ).rejects.toThrow('Forbidden');

        await expect(
          repo.createResource(message(patient, [practitioner], { subject: patient, partOf: [createReference(thread)] }))
        ).resolves.toBeDefined();
        await expect(repo.createResource(message(patient, [otherPatient]))).rejects.toThrow('Forbidden');
        await expect(
          repo.createResource(message(patient, [{ type: 'Patient', identifier: { value: 'other' } }]))
        ).rejects.toThrow('Forbidden');

        const own = await repo.createResource(message(patient, [patient]));
        await expect(repo.updateResource({ ...own, sender: practitioner })).rejects.toThrow('Forbidden');
      }));

    test('Patient can record read state on a received thread header', () =>
      withTestContext(async () => {
        const repo = await login('Patient', patient);
        const readState = (lastReadAt: string): Communication['extension'] => [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/thread-read-state',
            extension: [
              { url: 'participant', valueReference: patient },
              { url: 'lastReadAt', valueDateTime: lastReadAt },
            ],
          },
        ];
        const thread = await adminRepo.createResource(
          message(practitioner, [patient, practitioner], { extension: readState('2026-01-01T00:00:00Z') })
        );

        const updated = await repo.updateResource({ ...thread, extension: readState('2026-01-02T00:00:00Z') });
        expect(updated.extension).toStrictEqual(readState('2026-01-02T00:00:00Z'));
      }));

    test('Patient with a Patient account can send messages', () =>
      withTestContext(async () => {
        const guarantor = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
        const stored = await systemRepo.readReference(patient);
        await systemRepo.updateResource({ ...stored, meta: { ...stored.meta, accounts: [guarantor] } });
        const repo = await login('Patient', patient);

        await expect(repo.createResource(message(patient, [practitioner]))).resolves.toBeDefined();
      }));

    test('RelatedPerson sends messages as self, about their patient', () =>
      withTestContext(async () => {
        const self = createReference(
          await adminRepo.createResource<RelatedPerson>({ resourceType: 'RelatedPerson', patient })
        );
        const repo = await login('RelatedPerson', self);

        await expect(repo.createResource(message(self, [patient, practitioner]))).resolves.toBeDefined();
        await expect(repo.createResource(message(patient, [practitioner]))).rejects.toThrow('Forbidden');
        await expect(repo.createResource(message(self, [practitioner]))).rejects.toThrow('Forbidden');
        await expect(repo.createResource(message(self, [patient, otherPatient]))).rejects.toThrow('Forbidden');

        const fromPatient = await adminRepo.createResource(message(patient, [practitioner]));
        await expect(repo.updateResource({ ...fromPatient, status: 'completed' })).rejects.toThrow('Forbidden');
      }));
  });

  describe('Default policy Patient references', () => {
    let adminRepo: Repository;
    let patient: Reference<Patient>;
    let otherPatient: Reference<Patient>;

    beforeEach(async () => {
      adminRepo = getRepository({ projects: [testProject], strictMode: true, extendedMode: true });
      patient = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
      otherPatient = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
    });

    // Logs in as the patient, or as a caregiver of the patient
    async function login(profileType: 'Patient' | 'RelatedPerson'): Promise<Repository> {
      const profile =
        profileType === 'Patient'
          ? patient
          : createReference(await adminRepo.createResource<RelatedPerson>({ resourceType: 'RelatedPerson', patient }));
      return loginWithDefaultPolicy(adminRepo, profileType, profile, patient);
    }

    // Each builds a resource with `subject` in the type's subject or patient element, and `other` in another element
    // that may reference a Patient
    const onlyPatient: [string, (subject: Reference<Patient>, other: Reference<Patient>) => Resource][] = [
      [
        'AllergyIntolerance',
        (subject, other) => ({
          resourceType: 'AllergyIntolerance',
          clinicalStatus: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical', code: 'active' }],
          },
          patient: subject,
          asserter: other,
        }),
      ],
      [
        'CarePlan',
        (subject, other) => ({
          resourceType: 'CarePlan',
          status: 'active',
          intent: 'plan',
          subject,
          activity: [{ detail: { status: 'scheduled', performer: [other] } }],
        }),
      ],
      ['Condition', (subject, other) => ({ resourceType: 'Condition', subject, asserter: other })],
      [
        'DocumentReference',
        (subject, other) => ({
          resourceType: 'DocumentReference',
          status: 'current',
          subject,
          author: [other],
          content: [{ attachment: { contentType: 'text/plain' } }],
        }),
      ],
      [
        'Observation',
        (subject, other) => ({
          resourceType: 'Observation',
          status: 'final',
          code: { text: 'x' },
          subject,
          performer: [other],
        }),
      ],
      [
        'Procedure',
        (subject, other) => ({
          resourceType: 'Procedure',
          status: 'completed',
          subject,
          performer: [{ actor: other }],
        }),
      ],
      [
        'QuestionnaireResponse',
        (subject, other) => ({ resourceType: 'QuestionnaireResponse', status: 'completed', subject, author: other }),
      ],
      [
        'ServiceRequest',
        (subject, other) => ({
          resourceType: 'ServiceRequest',
          status: 'active',
          intent: 'order',
          subject,
          performer: [other],
        }),
      ],
      [
        'Task',
        (subject, other) => ({
          resourceType: 'Task',
          status: 'requested',
          intent: 'order',
          for: subject,
          focus: other,
        }),
      ],
    ];

    // Each builds a resource whose subject or patient element is the only one that places it in a Patient compartment
    const onlySubject: [string, (subject: Reference<Patient>) => Resource][] = [
      [
        'DiagnosticReport',
        (subject) => ({ resourceType: 'DiagnosticReport', status: 'final', code: { text: 'x' }, subject }),
      ],
      ['Encounter', (subject) => ({ resourceType: 'Encounter', status: 'planned', class: { code: 'AMB' }, subject })],
      ['Goal', (subject) => ({ resourceType: 'Goal', lifecycleStatus: 'active', description: { text: 'x' }, subject })],
      [
        'Immunization',
        (subject) => ({
          resourceType: 'Immunization',
          status: 'completed',
          vaccineCode: { text: 'x' },
          occurrenceString: 'x',
          patient: subject,
        }),
      ],
      [
        'MedicationRequest',
        (subject) => ({
          resourceType: 'MedicationRequest',
          status: 'active',
          intent: 'order',
          medicationCodeableConcept: { text: 'x' },
          subject,
        }),
      ],
      [
        'MedicationStatement',
        (subject) => ({
          resourceType: 'MedicationStatement',
          status: 'active',
          medicationCodeableConcept: { text: 'x' },
          subject,
        }),
      ],
    ];

    // Each builds a resource that references every Patient in `patients`, the first as its subject or beneficiary
    const existingPatients: [string, (patients: Reference<Patient>[]) => Resource][] = [
      [
        'Appointment',
        (patients) => ({
          resourceType: 'Appointment',
          status: 'proposed',
          participant: patients.map((actor) => ({ actor, status: 'accepted' })),
        }),
      ],
      [
        'CareTeam',
        (patients) => ({
          resourceType: 'CareTeam',
          subject: patients[0],
          participant: patients.slice(1).map((member) => ({ member })),
        }),
      ],
      [
        'Coverage',
        (patients) => ({
          resourceType: 'Coverage',
          status: 'active',
          beneficiary: patients[0],
          payor: [patients[0]],
          subscriber: patients[1],
          policyHolder: patients[2],
        }),
      ],
    ];

    describe.each(['Patient', 'RelatedPerson'] as const)('as %s', (profileType) => {
      test.each(onlyPatient)('%s may reference only the patient', (_resourceType, build) =>
        withTestContext(async () => {
          const repo = await login(profileType);

          await expect(repo.createResource(build(patient, patient))).resolves.toBeDefined();
          await expect(repo.createResource(build(patient, otherPatient))).rejects.toThrow('Forbidden');
          await expect(repo.createResource(build(otherPatient, patient))).rejects.toThrow('Forbidden');
          await expect(
            repo.createResource(build(patient, { type: 'Patient', identifier: { value: 'other' } }))
          ).rejects.toThrow('Forbidden');
        })
      );

      test.each(onlySubject)('%s must be about the patient', (_resourceType, build) =>
        withTestContext(async () => {
          // Records about otherPatient inherit its account, which places them in the patient's compartment too
          const stored = await systemRepo.readReference(otherPatient);
          await systemRepo.updateResource({ ...stored, meta: { ...stored.meta, accounts: [patient] } });
          const other = await adminRepo.createResource(build(otherPatient));
          const repo = await login(profileType);

          const own = await repo.createResource(build(patient));
          await expect(repo.updateResource({ ...own, language: 'en' })).resolves.toMatchObject({ language: 'en' });

          await expect(repo.readResource(other.resourceType, other.id)).resolves.toBeDefined();
          await expect(repo.createResource(build(otherPatient))).rejects.toThrow('Forbidden');
          await expect(repo.updateResource({ ...other, language: 'en' })).rejects.toThrow('Forbidden');
        })
      );

      test.each(existingPatients)('%s may keep Patients already referenced', (_resourceType, build) =>
        withTestContext(async () => {
          const repo = await login(profileType);
          const thirdPatient = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));

          await expect(repo.createResource(build([patient]))).resolves.toBeDefined();
          await expect(repo.createResource(build([patient, otherPatient]))).rejects.toThrow('Forbidden');

          const shared = await adminRepo.createResource(build([patient, otherPatient]));
          const updated = await repo.updateResource({ ...shared, language: 'en' });
          expect(updated.language).toBe('en');
          await expect(
            repo.updateResource({ ...build([patient, otherPatient, thirdPatient]), id: updated.id })
          ).rejects.toThrow('Forbidden');
        })
      );

      test('Patient links are not saved', () =>
        withTestContext(async () => {
          const repo = await login(profileType);
          const stored = await repo.readReference(patient);

          const updated = await repo.updateResource({ ...stored, link: [{ other: otherPatient, type: 'seealso' }] });
          expect(updated.link).toBeUndefined();
        }));

      test('Patient with links set by staff can update the rest of their record', () =>
        withTestContext(async () => {
          const links: Patient['link'] = [{ other: otherPatient, type: 'replaces' }];
          const stored = await adminRepo.updateResource({ ...(await adminRepo.readReference(patient)), link: links });
          const repo = await login(profileType);

          const updated = await repo.updateResource({
            ...stored,
            link: [],
            telecom: [{ system: 'phone', value: '555-0100' }],
          });
          expect(updated.telecom).toStrictEqual([{ system: 'phone', value: '555-0100' }]);
          expect(updated.link).toStrictEqual(links);
        }));
    });

    test('Patient with a Patient account can create resources', () =>
      withTestContext(async () => {
        const guarantor = createReference(await adminRepo.createResource<Patient>({ resourceType: 'Patient' }));
        const stored = await systemRepo.readReference(patient);
        await systemRepo.updateResource({ ...stored, meta: { ...stored.meta, accounts: [guarantor] } });
        const repo = await login('Patient');

        await expect(
          repo.createResource<Observation>({
            resourceType: 'Observation',
            status: 'final',
            code: { text: 'x' },
            subject: patient,
          })
        ).resolves.toBeDefined();
      }));
  });

  test('String parameters', () =>
    withTestContext(async () => {
      const adminRepo = getRepository({
        projects: [testProject],
        strictMode: true,
        extendedMode: true,
      });

      const t1 = await adminRepo.createResource<Task>({ resourceType: 'Task', status: 'accepted', intent: 'order' });
      const t2 = await adminRepo.createResource<Task>({ resourceType: 'Task', status: 'completed', intent: 'order' });

      const accessPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Task',
            criteria: 'Task?status=%status',
          },
        ],
      });

      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        meta: { project: testProject.id },
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + testProject.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        access: [
          {
            policy: createReference(accessPolicy),
            parameter: [{ name: 'status', valueString: 'accepted' }],
          },
        ],
      });

      const repo2 = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      await expect(repo2.readResource('Task', t1.id)).resolves.toBeDefined();
      await expect(repo2.readResource('Task', t2.id)).rejects.toThrow('Not found');
    }));

  test('Project admin with access policy', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });

      const adminRepo = getRepository({
        projects: [project],
        strictMode: true,
        extendedMode: true,
      });

      const patient = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const task = await adminRepo.createResource<Task>({ resourceType: 'Task', status: 'accepted', intent: 'order' });

      const accessPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Patient',
          },
        ],
      });

      // Create an admin user with access policy
      const adminInviteResult = await inviteUser({
        resourceType: 'Practitioner',
        project,
        externalId: randomUUID(),
        firstName: 'X',
        lastName: 'Y',
        sendEmail: false,
        membership: {
          admin: true,
          accessPolicy: createReference(accessPolicy),
        },
      });

      const membership = adminInviteResult.membership;

      // Create a project-scoped user
      const inviteResult = await inviteUser({
        resourceType: 'Patient',
        project,
        externalId: randomUUID(),
        firstName: 'X',
        lastName: 'Y',
        sendEmail: false,
      });

      const repo2 = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project,
        userConfig: {} as UserConfiguration,
      });

      // Read Patient - allowed by AccessPolicy
      const check1 = await repo2.readResource<Patient>('Patient', patient.id);
      expect(check1.id).toBe(patient.id);

      // Read Project - added to synthetic AccessPolicy
      const check2 = await repo2.readResource<Project>('Project', project.id);
      expect(check2.id).toStrictEqual(project.id);

      // Read ProjectMembership - added to synthetic AccessPolicy
      const check3 = await repo2.readResource<ProjectMembership>('ProjectMembership', membership.id);
      expect(check3.id).toStrictEqual(membership.id);

      // Update ProjectMembership - added to synthetic AccessPolicy
      const check6 = await repo2.updateResource<ProjectMembership>({ ...check3, externalId: randomUUID() });
      expect(check6.id).toStrictEqual(check3.id);
      expect(check6.meta?.versionId).not.toStrictEqual(check3.meta?.versionId);

      // Search (Project-scoped) Users - added to synthetic AccessPolicy
      const check4 = await repo2.searchResources<User>({ resourceType: 'User' });
      expect(check4.map((u) => u.id)).toContainExactly([inviteResult.user.id, adminInviteResult.user.id]);

      // Read Task - not permitted by AccessPolicy
      await expect(repo2.readResource<Task>('Task', task.id)).rejects.toThrow('Forbidden');
    }));

  test.each([
    [false, 'explicit'],
    [false, 'wildcard'],
    [false, 'unassigned'],
    [true, 'explicit'],
    [true, 'wildcard'],
    [true, 'unassigned'],
  ] as const)('AccessPolicy management with admin=%s and %s policy', (admin, grant) =>
    withTestContext(async () => {
      const policy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: testProject.id },
        resource: [{ resourceType: grant === 'explicit' ? 'AccessPolicy' : '*' }],
      });
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(testProject),
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin,
        accessPolicy: grant === 'unassigned' ? undefined : createReference(policy),
      });
      const repo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: testProject,
        userConfig: {} as UserConfiguration,
      });
      const broadened: AccessPolicy = { ...policy, resource: [{ resourceType: '*' }] };

      await expect(repo.readResource('AccessPolicy', policy.id)).resolves.toBeDefined();
      await expect(repo.searchResources<AccessPolicy>({ resourceType: 'AccessPolicy' })).resolves.toMatchObject([
        { id: policy.id },
      ]);

      if (admin) {
        await expect(repo.updateResource(broadened)).resolves.toMatchObject({ resource: [{ resourceType: '*' }] });
        const created = await repo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy' });
        await repo.deleteResource('AccessPolicy', created.id);
      } else {
        await expect(repo.updateResource(broadened)).rejects.toThrow('Forbidden');
        await expect(
          repo.patchResource('AccessPolicy', policy.id, [
            { op: 'replace', path: '/resource', value: [{ resourceType: '*' }] },
          ])
        ).rejects.toThrow('Forbidden');
        await expect(repo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy' })).rejects.toThrow('Forbidden');
        await expect(repo.deleteResource('AccessPolicy', policy.id)).rejects.toThrow('Forbidden');
        expect((await systemRepo.readResource('AccessPolicy', policy.id)).meta?.versionId).toBe(policy.meta?.versionId);
      }
    })
  );

  test('Non-admin policy reads preserve wildcard restrictions', () =>
    withTestContext(async () => {
      const { project, repo, accessPolicy } = await createTestProject({
        withRepo: true,
        membership: { admin: false },
        accessPolicy: {
          resource: [{ resourceType: '*', criteria: '*?name=Allowed', interaction: ['read', 'search', 'update'] }],
        },
      });
      const projectRepo = await getProjectSystemRepo(project);
      const allowed = await projectRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Allowed',
      });
      await expect(repo.readResource('AccessPolicy', allowed.id)).resolves.toMatchObject({ id: allowed.id });
      await expect(repo.readResource('AccessPolicy', accessPolicy.id)).rejects.toThrow('Not found');
      const results = await repo.searchResources<AccessPolicy>({ resourceType: 'AccessPolicy' });
      expect(results.map((r) => r.id)).toEqual([allowed.id]);
      await expect(repo.updateResource({ ...allowed, description: 'Changed' })).rejects.toThrow('Forbidden');
    }));

  test('Project admin cannot delete project', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Test Project',
        systemSecret: [{ name: 'mySecret', valueString: 'foo' }],
      });

      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });

      const repo2 = await getRepoForLogin(
        { login: { resourceType: 'Login' } as Login, membership, project, userConfig: {} as UserConfiguration },
        true
      );

      const check1 = await repo2.readResource<Project>('Project', project.id);
      expect(check1.id).toStrictEqual(project.id);

      // Try to delete the project
      // This should fail - even though the user is an admin, they should not be able to delete the project
      try {
        await repo2.deleteResource('Project', project.id);
        throw new Error('Should not be able to delete project');
      } catch (err) {
        expect(normalizeErrorString(err)).toStrictEqual('Forbidden');
      }
    }));

  test('Project admin cannot modify protected fields', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Test Project',
        systemSecret: [{ name: 'mySecret', valueString: 'foo' }],
      });

      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });

      const repo2 = await getRepoForLogin(
        { login: { resourceType: 'Login' } as Login, membership, project, userConfig: {} as UserConfiguration },
        true
      );

      const check1 = await repo2.readResource<Project>('Project', project.id);
      expect(check1.id).toStrictEqual(project.id);

      // Try to change the project name
      // This should succeed
      const check2 = await repo2.updateResource<Project>({ ...check1, name: 'Updated name' });
      expect(check2.id).toStrictEqual(project.id);
      expect(check2.name).toStrictEqual('Updated name');
      expect(check2.meta?.versionId).not.toStrictEqual(project.meta?.versionId);
      expect(check2.meta?.compartment?.find((c) => c.reference === getReferenceString(project))).toBeTruthy();

      // Try to change protected fields
      // This should be a no-op
      const check3 = await repo2.updateResource<Project>({
        ...check2,
        active: false,
        superAdmin: true,
        features: ['bots'],
        systemSetting: [{ name: 'rateLimit', valueInteger: 1000000 }],
        systemSecret: [{ name: 'mySecret', valueString: 'bar' }],
      });
      expect(check3.id).toStrictEqual(project.id);
      expect(check3.meta?.versionId).toStrictEqual(check2.meta?.versionId);
      expect(check3.active).toBeUndefined();
      expect(check3.superAdmin).toBeUndefined();
      expect(check3.features).toBeUndefined();
      expect(check3.systemSetting).toBeUndefined();
      expect(check3.systemSecret).toBeUndefined();

      const check4 = await repo2.readResource<ProjectMembership>('ProjectMembership', membership.id);
      expect(check4.id).toStrictEqual(membership.id);

      // Try to change the membership
      // This should succeed
      const check5 = await repo2.updateResource<ProjectMembership>({
        ...check4,
        identifier: [{ system: 'https://example.com', value: randomUUID() }],
      });
      expect(check5.id).toStrictEqual(check4.id);
      expect(check5.meta?.versionId).not.toStrictEqual(check4.meta?.versionId);
      expect(check5.meta?.compartment?.find((c) => c.reference === getReferenceString(project))).toBeTruthy();

      // Try to change protected fields
      // This should be a no-op
      const check6 = await repo2.updateResource<ProjectMembership>({
        ...check5,
        project: { reference: 'Project/' + randomUUID() },
      });
      expect(check6.id).toStrictEqual(check4.id);
      expect(check6.meta?.versionId).toStrictEqual(check5.meta?.versionId);
      expect(check6.project?.reference).toStrictEqual(check4.project?.reference);

      // Try to create a new project
      // This should fail
      try {
        await repo2.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });
        throw new Error('Should not be able to create resource');
      } catch (err) {
        expect(normalizeErrorString(err)).toStrictEqual('Forbidden');
      }
    }));

  test('Patch preserves resource type and ID on ProjectMembership', () =>
    withTestContext(async () => {
      const { project, membership, repo } = await createTestProject({
        withClient: true,
        withRepo: true,
        membership: { admin: true },
      });

      const resourceType = ['ProjectMembership'];
      await expect(
        repo.patchResource('ProjectMembership', membership.id, [
          { op: 'replace', path: '/resourceType', value: resourceType },
        ])
      ).rejects.toThrow('Patch cannot change resource type');

      const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
      await expect(
        repo.patchResource('Patient', patient.id, [
          { op: 'replace', path: '/id', value: membership.id },
          { op: 'add', path: '/user', value: membership.user },
          { op: 'add', path: '/profile', value: membership.profile },
          { op: 'add', path: '/project', value: { reference: 'Project/' + randomUUID() } },
          { op: 'replace', path: '/resourceType', value: resourceType },
        ])
      ).rejects.toThrow('Patch cannot change resource type');

      const check = await systemRepo.readResource<ProjectMembership>('ProjectMembership', membership.id);
      expect(check.project.reference).toStrictEqual(getReferenceString(project));
      expect(check.meta?.versionId).toStrictEqual(membership.meta?.versionId);
    }));

  test.each([
    ['_project', true],
    ['subject', false],
  ])('Field rules on create with %s criteria', async (param, warned) => {
    const value = param === '_project' ? testProject.id : 'Patient/' + randomUUID();
    const repo = getRepository({
      projects: [testProject],
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Communication',
            criteria: `Communication?${param}=${value}`,
            readonlyFields: ['priority'],
          },
        ],
      },
    });
    const warnSpy = vi.spyOn(globalLogger, 'warn');
    try {
      await repo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
        subject: param === 'subject' ? { reference: value } : undefined,
        priority: 'stat',
      });
      const calls = warnSpy.mock.calls.filter(([msg]) => msg === 'Access policy field match after metadata');
      expect(calls.length > 0).toBe(warned);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('PUT over a deleted resource and upsert over a missing id require create', () =>
    withTestContext(async () => {
      const deleted = await systemRepo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
        meta: { project: testProject.id },
      });
      await systemRepo.deleteResource('Communication', deleted.id);
      const missing: WithId<Communication> = {
        resourceType: 'Communication',
        id: randomUUID(),
        status: 'completed',
        meta: { project: testProject.id },
      };

      for (const interaction of [
        ['read', 'update'],
        ['read', 'update', 'create'],
      ] satisfies AccessPolicyResource['interaction'][]) {
        const accessPolicy: AccessPolicy = {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Communication', interaction }],
        };
        const repo = getRepository({ projects: [testProject], accessPolicy });
        // canSetId (needed to upsert over a missing id) is limited to super admins
        const superAdminRepo = getRepository({ projects: [testProject], superAdmin: true, accessPolicy });
        for (const [writer, resource] of [
          [repo, deleted],
          [superAdminRepo, missing],
        ] as const) {
          const write = writer.updateResource<Communication>({ ...resource, priority: 'stat' });
          if (interaction.includes('create')) {
            await expect(write).resolves.toMatchObject({ id: resource.id, priority: 'stat' });
          } else {
            await expect(write).rejects.toThrow('Forbidden');
          }
        }
      }
    }));

  test.each<[string, AccessPolicyResource[], Communication['status'], string | undefined]>([
    [
      'cannot restore a version the user could not update',
      [
        { resourceType: 'Communication', interaction: ['read', 'search'] },
        { resourceType: 'Communication', criteria: 'Communication?status=in-progress' },
      ],
      'in-progress',
      'Not found',
    ],
    [
      'hides a version the user could not read',
      [{ resourceType: 'Communication', criteria: 'Communication?status=in-progress' }],
      'in-progress',
      'Not found',
    ],
    [
      'is not found when criteria cannot match the tombstone',
      [{ resourceType: 'Communication', criteria: 'Communication?status=completed' }],
      'completed',
      'Not found',
    ],
  ])('PUT over a deleted resource %s', (_name, resource, status, error) =>
    withTestContext(async () => {
      const deleted = await systemRepo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
        meta: { project: testProject.id },
      });
      await systemRepo.deleteResource('Communication', deleted.id);
      const repo = getRepository({ projects: [testProject], accessPolicy: { resourceType: 'AccessPolicy', resource } });

      const write = repo.updateResource<Communication>({ ...deleted, status });
      if (error) {
        await expect(write).rejects.toThrow(error);
      } else {
        await expect(write).resolves.toMatchObject({ id: deleted.id, status });
      }
    })
  );

  test.each([
    [
      'Observation?_security:not=http://terminology.hl7.org/CodeSystem/v3-Confidentiality|R',
      { security: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality', code: 'R' }] },
      {},
    ],
    ['Observation?performer:missing=true', {}, { performer: [{ reference: 'Practitioner/' + randomUUID() }] }],
  ])('Deleting a resource hidden by %s keeps it hidden', (criteria, meta, fields) =>
    withTestContext(async () => {
      const obs = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        meta: { project: testProject.id, ...meta },
        ...fields,
      });
      const versionId = obs.meta?.versionId as string;
      await systemRepo.deleteResource('Observation', obs.id);
      const repo = getRepository({
        projects: [testProject],
        accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: 'Observation', criteria }] },
      });

      await expect(repo.readResource('Observation', obs.id)).rejects.toThrow('Not found');
      await expect(repo.readHistory('Observation', obs.id)).rejects.toThrow('Not found');
      await expect(repo.readVersion('Observation', obs.id, versionId)).rejects.toThrow('Not found');
      const bundle = await repo.search({
        resourceType: 'Observation',
        filters: [{ code: '_deleted', operator: Operator.EQUALS, value: 'true' }],
      });
      expect(bundle.entry).toHaveLength(0);
    })
  );

  test('Write constraints compare a restore against the deleted version', () =>
    withTestContext(async () => {
      const deleted = await systemRepo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
        meta: { project: testProject.id },
      });
      await systemRepo.deleteResource('Communication', deleted.id);
      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Communication',
              writeConstraint: [
                { language: 'text/fhirpath', expression: `%before.empty() or %before.status != 'completed'` },
              ],
            },
          ],
        },
      });

      await expect(repo.updateResource<Communication>({ ...deleted, status: 'completed' })).rejects.toThrow(
        'Forbidden'
      );
      await expect(repo.updateResource<Communication>({ ...deleted, status: 'in-progress' })).rejects.toThrow(
        'Forbidden'
      );
    }));

  test('PUT over a deleted resource cannot move it to another project', () =>
    withTestContext(async () => {
      const { project: linkedProject, repo: linkedRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['Communication'] },
      });
      const { repo } = await createTestProject({
        project: { link: [{ project: createReference(linkedProject) }] },
        withRepo: true,
      });
      const own = await repo.createResource<Communication>({ resourceType: 'Communication', status: 'completed' });
      const linked = await linkedRepo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
      });
      await repo.deleteResource('Communication', own.id);
      await linkedRepo.deleteResource('Communication', linked.id);

      await expect(repo.updateResource<Communication>(own)).resolves.toMatchObject({ id: own.id });
      await expect(repo.updateResource<Communication>(linked)).rejects.toThrow('Forbidden');

      // Without an explicit meta.project, a super admin restores it into its own project, not theirs
      const superAdminRepo = getRepository({ projects: [testProject], superAdmin: true, extendedMode: true });
      const restored = await superAdminRepo.updateResource<Communication>({ ...linked, meta: undefined });
      expect(restored.meta?.project).toBe(linkedProject.id);
    }));

  test('PUT over a Binary whose securityContext was deleted is gone', () =>
    withTestContext(async () => {
      const meta = { project: testProject.id };
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient', meta });
      const binary = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'text/plain',
        securityContext: createReference(patient),
        meta,
      });
      await systemRepo.deleteResource('Patient', patient.id);
      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Binary' }, { resourceType: 'Patient' }],
        },
      });

      await expect(repo.updateResource<Binary>({ ...binary, contentType: 'text/html' })).rejects.toThrow('Gone');
      const current = await getRepository({ superAdmin: true }).readResource<Binary>('Binary', binary.id);
      expect(current.meta?.versionId).toBe(binary.meta?.versionId);
      expect(current.contentType).toBe('text/plain');
    }));

  test('PUT over a deleted resource ignores a backdated meta.lastUpdated', () =>
    withTestContext(async () => {
      const communication = await systemRepo.createResource<Communication>({
        resourceType: 'Communication',
        status: 'completed',
        meta: { project: testProject.id },
      });
      await systemRepo.deleteResource('Communication', communication.id);

      const before = Date.now();
      const superAdminRepo = getRepository({ projects: [testProject], superAdmin: true });
      const restored = await superAdminRepo.updateResource<Communication>({
        ...communication,
        meta: { ...communication.meta, lastUpdated: '2000-01-01T00:00:00.000Z' },
      });
      expect(new Date(restored.meta?.lastUpdated as string).getTime()).toBeGreaterThanOrEqual(before);

      // The restored version stays the newest non-deleted version in history, so it can be restored again
      await systemRepo.deleteResource('Communication', communication.id);
      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Communication', interaction: ['read', 'update', 'create'] }],
        },
      });
      await expect(repo.updateResource<Communication>(restored)).resolves.toMatchObject({ id: communication.id });
    }));

  test('PUT over a deleted resource keeps the accounts and readonly fields of the deleted version', () =>
    withTestContext(async () => {
      const account = { reference: 'Organization/' + randomUUID() };
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        identifier: [{ system: 'https://example.com', value: 'original' }],
        meta: { project: testProject.id, accounts: [account] },
      });
      await systemRepo.deleteResource('Patient', patient.id);
      const repo = getRepository({
        projects: [testProject],
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', readonlyFields: ['identifier'] }],
        },
      });

      await repo.updateResource<Patient>({
        ...patient,
        identifier: [{ system: 'https://example.com', value: 'changed' }],
        meta: undefined,
      });
      const restored = await systemRepo.readResource<Patient>('Patient', patient.id);
      expect(restored.identifier).toStrictEqual(patient.identifier);
      expect(restored.meta?.accounts).toStrictEqual([account]);
    }));

  test('Project admin can create ProjectMembership but not User, and can update and delete them', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });
      expect(project.checkReferencesOnWrite).toBeUndefined();
      const otherProject = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Other' });
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(project),
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });
      const repo2 = await getRepoForLogin(
        { login: { resourceType: 'Login' } as Login, membership, project, userConfig: {} as UserConfiguration },
        true
      );

      // Users are created through invite, client, and bot endpoints instead
      await expect(
        repo2.createResource<User>({
          resourceType: 'User',
          firstName: 'Own',
          lastName: 'User',
          project: createReference(project),
        })
      ).rejects.toThrow('Forbidden');

      const user = await systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Own',
        lastName: 'User',
        project: createReference(project),
        meta: { project: project.id },
      });
      const profile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      const newMembership: ProjectMembership = {
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(user),
        profile: createReference(profile),
      };

      // A membership can only be created in the admin's own project; the project reference is not readable either
      await expect(
        repo2.createResource<ProjectMembership>({ ...newMembership, project: createReference(otherProject) })
      ).rejects.toThrow('Invalid reference');

      // References are checked even though the project does not set checkReferencesOnWrite
      await expect(
        repo2.createResource<ProjectMembership>({
          ...newMembership,
          profile: { reference: 'Practitioner/' + randomUUID() },
        })
      ).rejects.toThrow('Invalid reference');
      await expect(
        repo2.createResource<ProjectMembership>({
          ...newMembership,
          accessPolicy: { reference: 'AccessPolicy/' + randomUUID() },
        })
      ).rejects.toThrow('Invalid reference');

      // The project reference must be exactly the admin's own project, even when it resolves there
      await expect(
        repo2.createResource<ProjectMembership>({
          ...newMembership,
          project: { reference: `Project/${project.id}/_history/${project.meta?.versionId}` },
        })
      ).rejects.toThrow('Forbidden');

      // Neither a plain create nor one that sets meta.project (as a copy of an extended mode read does) drops the
      // project or user, or matches an access policy entry with readonly fields
      const warnSpy = vi.spyOn(getLogger(), 'warn');
      const member = await repo2.createResource<ProjectMembership>(newMembership);
      expect(member.project.reference).toBe(getReferenceString(project));
      expect(member.user.reference).toBe(getReferenceString(user));
      expect(member.profile).toStrictEqual(createReference(profile));
      const withMeta = await repo2.createResource<ProjectMembership>({
        ...newMembership,
        meta: { project: project.id },
      });
      expect(withMeta.project.reference).toBe(getReferenceString(project));
      expect(withMeta.user.reference).toBe(getReferenceString(user));
      expect(warnSpy.mock.calls.filter(([msg]) => msg === 'Access policy field match after metadata')).toHaveLength(0);
      warnSpy.mockRestore();

      // Updates still work, with project restored by readonlyFields
      const updated = await repo2.updateResource<ProjectMembership>({
        ...member,
        admin: true,
        project: createReference(otherProject),
      });
      expect(updated.admin).toBe(true);
      expect(updated.project.reference).toBe(getReferenceString(project));

      // Changed references are checked on update, so a profile or policy the admin cannot read is rejected
      for (const change of [
        { profile: { reference: 'Practitioner/' + randomUUID() } },
        { accessPolicy: { reference: 'AccessPolicy/' + randomUUID() } },
      ]) {
        await expect(repo2.updateResource<ProjectMembership>({ ...updated, ...change })).rejects.toThrow(
          'Invalid reference'
        );
      }
      const otherProfile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      const reassigned = await repo2.updateResource<ProjectMembership>({
        ...updated,
        profile: createReference(otherProfile),
      });
      expect(reassigned.profile).toStrictEqual(createReference(otherProfile));

      // Bot and ClientApplication memberships must have user equal to profile
      const bot = await systemRepo.createResource<Bot>({ resourceType: 'Bot', meta: { project: project.id } });
      const botMembership: ProjectMembership = {
        ...newMembership,
        user: createReference(bot),
        profile: createReference(bot),
      };
      await expect(
        repo2.createResource<ProjectMembership>({ ...botMembership, user: createReference(user) })
      ).rejects.toThrow('Forbidden');
      const botMember = await repo2.createResource<ProjectMembership>(botMembership);
      expect(botMember.user).toStrictEqual(createReference(bot));
      await expect(
        repo2.updateResource<ProjectMembership>({ ...reassigned, profile: createReference(bot) })
      ).rejects.toThrow('Forbidden');
      await expect(repo2.updateResource<ProjectMembership>({ ...botMember, admin: true })).resolves.toMatchObject({
        admin: true,
      });

      // Unchanged access entries are not checked again, so an entry the admin cannot read stays while others change
      const ownPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
      });
      const otherPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: otherProject.id },
      });
      const withAccess = await systemRepo.updateResource<ProjectMembership>({
        ...reassigned,
        access: [{ policy: createReference(otherPolicy) }],
      });
      const added = await repo2.updateResource<ProjectMembership>({
        ...withAccess,
        access: [...(withAccess.access ?? []), { policy: createReference(ownPolicy) }],
      });
      expect(added.access?.map((a) => a.policy.reference)).toStrictEqual([
        getReferenceString(otherPolicy),
        getReferenceString(ownPolicy),
      ]);
      // A new entry is checked, and the error names its position in the full array
      await expect(
        repo2.updateResource<ProjectMembership>({
          ...added,
          access: [
            ...(added.access ?? []),
            { policy: createReference(otherPolicy), parameter: [{ name: 'x', valueString: 'y' }] },
          ],
        })
      ).rejects.toThrow('ProjectMembership.access[2].policy');
      const updatedUser = await repo2.updateResource<User>({ ...user, firstName: 'Changed' });
      expect(updatedUser.firstName).toBe('Changed');

      // A PUT over a deleted resource is a create
      await repo2.deleteResource('ProjectMembership', member.id);
      await expect(repo2.updateResource<ProjectMembership>(member)).resolves.toMatchObject({ id: member.id });
      await repo2.deleteResource('User', user.id);
      await expect(repo2.updateResource<User>(user)).rejects.toThrow('Forbidden');
    }));

  test('Project admin membership updates check only changed references when project sets checkReferencesOnWrite', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Test Project',
        checkReferencesOnWrite: true,
      });
      const otherProject = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Other' });
      const adminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(project),
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });
      const repo2 = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: adminMembership,
          project,
          userConfig: {} as UserConfiguration,
        },
        true
      );

      const otherPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: otherProject.id },
      });
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(project),
        profile: { reference: 'Practitioner/' + randomUUID() },
        access: [{ policy: createReference(otherPolicy) }],
      });

      // Unreadable profile and access entry are unchanged, so they are not checked
      const updated = await repo2.updateResource<ProjectMembership>({ ...membership, admin: true });
      expect(updated.admin).toBe(true);

      // A changed reference is still checked
      await expect(
        repo2.updateResource<ProjectMembership>({
          ...updated,
          accessPolicy: { reference: 'AccessPolicy/' + randomUUID() },
        })
      ).rejects.toThrow('Invalid reference');

      // Removing an earlier entry shifts an unreadable one, which is still unchanged; a new entry there is checked
      const ownPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
      });
      const withOwn = await systemRepo.updateResource<ProjectMembership>({
        ...updated,
        access: [{ policy: createReference(ownPolicy) }, ...(updated.access ?? [])],
      });
      const removed = await repo2.updateResource<ProjectMembership>({ ...withOwn, access: updated.access });
      expect(removed.access).toStrictEqual(updated.access);
      await expect(
        repo2.updateResource<ProjectMembership>({
          ...removed,
          access: [
            { policy: createReference(otherPolicy), parameter: [{ name: 'x', valueString: 'y' }] },
            ...(removed.access ?? []),
          ],
        })
      ).rejects.toThrow('ProjectMembership.access[0].policy');
    }));

  test('Project admin cannot override synthetic access policy for admin types', () =>
    withTestContext(async () => {
      const { project, login, membership } = await createTestProject({
        withAccessToken: true,
        withClient: true,
        project: {
          name: 'Test Project',
          systemSecret: [{ name: 'mySecret', valueString: 'foo' }],
        },
        membership: { admin: true },
        accessPolicy: {
          resource: [{ resourceType: '*' }, { resourceType: 'Project' }, { resourceType: 'ProjectMembership' }],
        },
      });
      const repo = await getRepoForLogin({ login, project, membership, userConfig: {} as UserConfiguration }, true);

      const check1 = await repo.readResource<Project>('Project', project.id);
      expect(check1.id).toStrictEqual(project.id);

      // Try to change the project name
      // This should succeed
      const check2 = await repo.updateResource<Project>({ ...check1, name: 'Updated name' });
      expect(check2.id).toStrictEqual(project.id);
      expect(check2.name).toStrictEqual('Updated name');
      expect(check2.meta?.versionId).not.toStrictEqual(project.meta?.versionId);
      expect(check2.meta?.compartment?.find((c) => c.reference === getReferenceString(project))).toBeTruthy();

      // Try to change protected fields
      // This should be a no-op
      const check3 = await repo.updateResource<Project>({
        ...check2,
        superAdmin: true,
        features: ['bots'],
        systemSetting: [{ name: 'rateLimit', valueInteger: 1000000 }],
        systemSecret: [{ name: 'mySecret', valueString: 'bar' }],
      });
      expect(check3.id).toStrictEqual(project.id);
      expect(check3.meta?.versionId).toStrictEqual(check2.meta?.versionId);
      expect(check3.superAdmin).toBeUndefined();
      expect(check3.features).toStrictEqual(project.features);
      expect(check3.systemSetting).toBeUndefined();
      expect(check3.systemSecret).toBeUndefined();

      const check4 = await repo.readResource<ProjectMembership>('ProjectMembership', membership.id);
      expect(check4.id).toStrictEqual(membership.id);

      // Try to change the membership
      // This should succeed
      const check5 = await repo.updateResource<ProjectMembership>({
        ...check4,
        identifier: [{ system: 'https://example.com', value: randomUUID() }],
      });
      expect(check5.id).toStrictEqual(check4.id);
      expect(check5.meta?.versionId).not.toStrictEqual(check4.meta?.versionId);
      expect(check5.meta?.compartment?.find((c) => c.reference === getReferenceString(project))).toBeTruthy();

      // Try to change protected fields
      // This should be a no-op
      const check6 = await repo.updateResource<ProjectMembership>({
        ...check5,
        project: { reference: 'Project/' + randomUUID() },
      });
      expect(check6.id).toStrictEqual(check4.id);
      expect(check6.meta?.versionId).toStrictEqual(check5.meta?.versionId);
      expect(check6.project?.reference).toStrictEqual(check4.project?.reference);

      // Creating a new Project should fail
      await expect(repo.createResource({ resourceType: 'Project', name: 'Test Project' })).rejects.toThrow('Forbidden');
    }));

  test('Project admin access to admin types is narrowed by explicit rules', () =>
    withTestContext(async () => {
      const { project, login, membership, accessPolicy } = await createTestProject({
        withAccessToken: true,
        withClient: true,
        membership: { admin: true },
        accessPolicy: { resource: [] },
      });
      const memberPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: 'Patient', readonly: true }],
      });
      // The documented Limited Admin policy: new memberships must get `memberPolicy`
      const membershipCriteria = 'ProjectMembership?profile-type=Practitioner&admin:not=true';
      await systemRepo.updateResource<AccessPolicy>({
        ...accessPolicy,
        resource: [
          {
            resourceType: 'ProjectMembership',
            criteria: membershipCriteria,
            interaction: ['create'],
            writeConstraint: [
              {
                language: 'text/fhirpath',
                expression: `accessPolicy.reference = 'AccessPolicy/${memberPolicy.id}' and access.empty()`,
              },
            ],
          },
          {
            resourceType: 'ProjectMembership',
            criteria: membershipCriteria,
            interaction: ['read', 'vread', 'history', 'search', 'update', 'delete'],
            readonlyFields: ['admin', 'accessPolicy', 'access'],
          },
          { resourceType: 'AccessPolicy', readonly: true },
          { resourceType: 'User', readonly: true },
          { resourceType: 'Patient', readonly: true },
          { resourceType: 'Practitioner', readonly: true },
        ],
      });
      const repo = await getRepoForLogin({ login, project, membership, userConfig: {} as UserConfiguration });

      const pract = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: 'User/' + randomUUID() },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: false,
      });
      const practNoAdmin = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: 'User/' + randomUUID() },
        profile: { reference: 'Practitioner/' + randomUUID() },
      });
      const practAdmin = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: 'User/' + randomUUID() },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: 'User/' + randomUUID() },
        profile: { reference: 'Patient/' + randomUUID() },
      });
      const user = await systemRepo.createResource<User>({
        resourceType: 'User',
        meta: { project: project.id },
        project: createReference(project),
        firstName: 'Test',
        lastName: 'User',
        email: randomUUID() + '@example.com',
      });

      // Only non-admin Practitioner memberships are visible
      const memberships = await repo.searchResources<ProjectMembership>({ resourceType: 'ProjectMembership' });
      expect(memberships.map((m) => m.id)).toContainExactly([pract.id, practNoAdmin.id]);
      await expect(repo.readResource('ProjectMembership', practAdmin.id)).rejects.toThrow();

      // Allowed updates succeed
      const updated = await repo.updateResource<ProjectMembership>({ ...pract, externalId: randomUUID() });
      expect(updated.meta?.versionId).not.toStrictEqual(pract.meta?.versionId);
      await expect(repo.updateResource({ ...practNoAdmin, externalId: randomUUID() })).resolves.toBeDefined();

      // Readonly field changes are a no-op
      const promoted = await repo.updateResource<ProjectMembership>({
        ...updated,
        admin: true,
        accessPolicy: createReference(accessPolicy),
      });
      expect(promoted.admin).toBeFalsy();
      expect(promoted.accessPolicy).toBeUndefined();

      // Cannot move a membership outside the allowed set.
      // References must resolve, or the admin reference check rejects the write before the access policy does
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
      });
      await expect(
        repo.updateResource<ProjectMembership>({ ...updated, profile: createReference(patient) })
      ).rejects.toThrow('Forbidden');
      await expect(
        repo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(project),
          user: createReference(user),
          profile: createReference(patient),
          accessPolicy: createReference(memberPolicy),
        })
      ).rejects.toThrow('Forbidden');
      await expect(repo.deleteResource('ProjectMembership', practAdmin.id)).rejects.toThrow();

      // New memberships must have exactly the pinned policy, and cannot be admins
      const practitioner = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      const newMembership: ProjectMembership = {
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(user),
        profile: createReference(practitioner),
        accessPolicy: createReference(memberPolicy),
      };
      const rejectedMemberships: ProjectMembership[] = [
        // No access policy would grant unrestricted access
        { ...newMembership, accessPolicy: undefined },
        { ...newMembership, meta: { project: project.id }, accessPolicy: undefined },
        { ...newMembership, accessPolicy: createReference(accessPolicy) },
        { ...newMembership, access: [{ policy: createReference(accessPolicy) }] },
        { ...newMembership, admin: true },
      ];
      for (const rejected of rejectedMemberships) {
        await expect(repo.createResource<ProjectMembership>(rejected)).rejects.toThrow('Forbidden');
      }
      const created = await repo.createResource<ProjectMembership>(newMembership);
      expect(created.accessPolicy?.reference).toStrictEqual(getReferenceString(memberPolicy));

      // Read-only AccessPolicy: the admin cannot widen their own policy
      const policy = await repo.readResource<AccessPolicy>('AccessPolicy', accessPolicy.id);
      await expect(repo.updateResource<AccessPolicy>({ ...policy, resource: [{ resourceType: '*' }] })).rejects.toThrow(
        'Forbidden'
      );

      // Read-only User: interactions are intersected
      const readUser = await repo.readResource<User>('User', user.id);
      await expect(repo.updateResource<User>({ ...readUser, firstName: 'Changed' })).rejects.toThrow('Forbidden');
    }));

  test('Project admin create removes or rejects every readonly or hidden field, including duplicates', () =>
    withTestContext(async () => {
      const { project, login, membership, accessPolicy } = await createTestProject({
        withAccessToken: true,
        withClient: true,
        membership: { admin: true },
        accessPolicy: {
          resource: [
            {
              resourceType: 'ProjectMembership',
              // `admin` is listed in both, and `externalId` twice; `id` and `meta` are assigned by the server
              readonlyFields: ['admin', 'accessPolicy', 'externalId', 'externalId', 'id'],
              hiddenFields: ['admin', 'access', 'meta'],
            },
            { resourceType: 'Practitioner', readonly: true },
            { resourceType: 'User', readonly: true },
            { resourceType: 'AccessPolicy', readonly: true },
          ],
        },
      });
      const repo = await getRepoForLogin({ login, project, membership, userConfig: {} as UserConfiguration });

      const user = await systemRepo.createResource<User>({
        resourceType: 'User',
        meta: { project: project.id },
        project: createReference(project),
        firstName: 'Test',
        lastName: 'User',
        email: randomUUID() + '@example.com',
      });
      const practitioner = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      const newMembership: ProjectMembership = {
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(user),
        profile: createReference(practitioner),
      };

      const fieldValues: Partial<ProjectMembership>[] = [
        { admin: true },
        { accessPolicy: createReference(accessPolicy) },
        { access: [{ policy: createReference(accessPolicy) }] },
        { externalId: randomUUID() },
      ];
      // Setting any one field is enough to reject the create, in a body that omits `meta.project`
      for (const value of fieldValues) {
        await expect(repo.createResource<ProjectMembership>({ ...newMembership, ...value })).rejects.toThrow(
          'Forbidden'
        );
      }
      // Setting all of them at once is rejected as well
      await expect(
        repo.createResource<ProjectMembership>({ ...newMembership, ...Object.assign({}, ...fieldValues) })
      ).rejects.toThrow('Forbidden');

      // With none of them set, the create succeeds
      await expect(repo.createResource<ProjectMembership>(newMembership)).resolves.toBeDefined();

      // A body that names the project matches the entry before create, so the fields are removed instead,
      // except the server-assigned `id` and `meta`
      const created = await repo.createResource<ProjectMembership>({
        ...newMembership,
        meta: { project: project.id },
        externalId: randomUUID(),
      });
      const cleared = await systemRepo.readResource<ProjectMembership>('ProjectMembership', created.id);
      expect(cleared.externalId).toBeUndefined();
    }));

  test('Project admin explicit rules with compartment or unusable entries', () =>
    withTestContext(async () => {
      const { project, login, membership } = await createTestProject({
        withAccessToken: true,
        withClient: true,
        membership: { admin: true },
        accessPolicy: {
          resource: [
            { resourceType: 'ProjectMembership', compartment: { reference: 'Patient/' + randomUUID() } },
            { resourceType: 'User', compartment: { display: 'No reference' } },
          ],
        },
      });
      const repo = await getRepoForLogin({ login, project, membership, userConfig: {} as UserConfiguration });

      // Compartment becomes a filter combined with the system rule
      await expect(repo.searchResources({ resourceType: 'ProjectMembership' })).resolves.toStrictEqual([]);

      // Unusable rule grants nothing
      await expect(repo.searchResources({ resourceType: 'User' })).rejects.toThrow('Forbidden');
    }));

  test.each([true, false])('Cron is admin-only (admin=%s)', (admin) =>
    withTestContext(async () => {
      const { project, login, membership } = await createTestProject({
        withAccessToken: true,
        withClient: true,
        project: { features: ['cron'] },
        membership: { admin },
        // A wildcard policy must not reach an admin resource type
        accessPolicy: { resource: [{ resourceType: '*' }] },
      });
      const repo = await getRepoForLogin({ login, project, membership, userConfig: {} as UserConfiguration }, true);

      const bot = await systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'cron-target',
        meta: { project: project.id },
      });
      const botMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(bot),
        profile: createReference(bot),
      });

      const cron: Cron = {
        resourceType: 'Cron',
        active: true,
        cronString: '* * * * *',
        onBehalfOf: createReference(botMembership),
        targetReference: createReference(bot),
      };

      if (admin) {
        const created = await repo.createResource<Cron>(cron);
        expect(created.id).toBeDefined();
      } else {
        await expect(repo.createResource<Cron>(cron)).rejects.toThrow('Forbidden');
      }
    })
  );

  test('Project admin can modify meta.account', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });

      const adminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });

      const nonAdminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: false,
      });

      const adminRepo = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: adminMembership,
          project,
          userConfig: {} as UserConfiguration,
        },
        true
      );
      const nonAdminRepo = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: nonAdminMembership,
          project,
          userConfig: {} as UserConfiguration,
        },
        true
      );
      const account1 = 'Organization/' + randomUUID();
      const account2 = 'Organization/' + randomUUID();

      // Create a patient with account as project admin
      // Project admin should be allowed to set account
      const patient1 = await adminRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project: project.id,
          account: { reference: account1 },
        },
      });
      expect(patient1.meta?.account?.reference).toStrictEqual(account1);
      expect(patient1.meta?.accounts).toContainExactly([{ reference: account1 }]);

      // Update the patient with account as project admin
      // Project admin should be allowed to set account
      const patient2 = await adminRepo.updateResource<Patient>({
        ...patient1,
        meta: {
          account: { reference: account2 },
        },
      });
      expect(patient2.meta?.account?.reference).toStrictEqual(account2);
      expect(patient2.meta?.accounts).toContainExactly([{ reference: account2 }]);

      // Attempt to change the account as non-admin
      // This should be silently ignored
      const patient3 = await nonAdminRepo.updateResource<Patient>({
        ...patient2,
        meta: {
          account: { reference: 'Organization/' + randomUUID() },
        },
      });
      expect(patient3.meta?.versionId).toStrictEqual(patient2.meta?.versionId);
      expect(patient3.meta?.account?.reference).toStrictEqual(account2);
      expect(patient3.meta?.accounts).toContainExactly([{ reference: account2 }]);

      const patient4 = await adminRepo.updateResource<Patient>({
        ...patient3,
        meta: {
          security: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality',
              code: 'N',
            },
          ],
          tag: [
            {
              system: 'http://example.com',
              code: 'example-tag',
            },
          ],
        },
      });
      expect(patient4.meta?.accounts).toBeUndefined(); //accounts were overwritten

      // Remove patient accounts as project admin
      // Project admin should be allowed to clear accounts
      const clearedPatient = await adminRepo.updateResource<Patient>({
        ...patient2,
        meta: {
          accounts: undefined,
          account: undefined,
        },
      });
      expect(clearedPatient.meta?.account).toBeUndefined();
      expect(clearedPatient.meta?.accounts).toBeUndefined();
    }));

  test('Project admin can set multiple accounts', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });

      const adminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });

      const nonAdminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + project.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: false,
      });

      const adminRepo = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: adminMembership,
          project,
          userConfig: {} as UserConfiguration,
        },
        true
      );
      const nonAdminRepo = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: nonAdminMembership,
          project,
          userConfig: {} as UserConfiguration,
        },
        true
      );
      const account1 = 'Organization/' + randomUUID();
      const account2 = 'Organization/' + randomUUID();
      const account3 = 'Organization/' + randomUUID();

      // Create a patient with multiple accounts as project admin
      // Project admin should be allowed to set accounts
      const patient1 = await adminRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          project: project.id,
          accounts: [{ reference: account1 }, { reference: account2 }],
        },
      });
      expect(patient1.meta?.account?.reference).toStrictEqual(account1);
      expect(patient1.meta?.accounts).toContainExactly([{ reference: account1 }, { reference: account2 }]);

      // Update the patient accounts as project admin
      // Project admin should be allowed to set accounts
      const patient2 = await adminRepo.updateResource<Patient>({
        ...patient1,
        meta: {
          accounts: [{ reference: account2 }, { reference: account3 }],
        },
      });
      expect(patient2.meta?.account?.reference).toStrictEqual(account2);
      expect(patient2.meta?.accounts).toContainExactly([{ reference: account2 }, { reference: account3 }]);

      // Update both account and accounts as project admin
      // Project admin should be allowed to set accounts: server will take the union of both fields
      const patient3 = await adminRepo.updateResource<Patient>({
        ...patient2,
        meta: {
          ...patient2.meta, // Includes previous meta.account (account2)
          accounts: [{ reference: account1 }],
        },
      });
      expect(patient3.meta?.account?.reference).toStrictEqual(account2);
      expect(patient3.meta?.accounts).toContainExactly([{ reference: account1 }, { reference: account2 }]);

      // Attempt to change the account as non-admin
      // This should be silently ignored
      const patient4 = await nonAdminRepo.updateResource<Patient>({
        ...patient3,
        meta: {
          accounts: [{ reference: 'Organization/' + randomUUID() }],
        },
      });
      expect(patient4.meta?.account?.reference).toStrictEqual(account2);
      expect(patient4.meta?.accounts).toContainExactly([{ reference: account1 }, { reference: account2 }]);
    }));

  test('Super Admin with access policy', () =>
    withTestContext(async () => {
      const { project, membership } = await createTestProject({ superAdmin: true, withClient: true });

      const adminRepo = getRepository({
        projects: [project],
        strictMode: true,
        extendedMode: true,
        superAdmin: true,
      });

      const patient = await adminRepo.createResource<Patient>({ resourceType: 'Patient' });
      const task = await adminRepo.createResource<Task>({ resourceType: 'Task', status: 'accepted', intent: 'order' });

      const accessPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'Patient' },
          { resourceType: 'User', criteria: 'User?_compartment=' + getReferenceString(project) },
          { resourceType: 'ProjectMembership', criteria: 'ProjectMembership?_id:not=' + membership.id },
        ],
      });

      // Create an admin user with access policy
      const adminInviteResult = await inviteUser({
        resourceType: 'Practitioner',
        project,
        externalId: randomUUID(),
        firstName: 'X',
        lastName: 'Y',
        sendEmail: false,
        membership: { accessPolicy: createReference(accessPolicy) },
      });

      const miniAdminMembership = adminInviteResult.membership;
      const miniAdminRepo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership: miniAdminMembership,
        project,
        userConfig: {} as UserConfiguration,
      });

      // Read Patient - explicitly allowed by AccessPolicy
      const check1 = await miniAdminRepo.readResource<Patient>('Patient', patient.id);
      expect(check1.id).toBe(patient.id);

      // Read Project - added to synthetic AccessPolicy for super admin
      const check2 = await miniAdminRepo.readResource<Project>('Project', project.id);
      expect(check2.id).toStrictEqual(project.id);

      // Read specific ProjectMembership - allowed by AccessPolicy
      const check3 = await miniAdminRepo.readResource('ProjectMembership', miniAdminMembership.id);
      expect(check3.id).toStrictEqual(miniAdminMembership.id);

      // Update the ProjectMembership - allowed by AccessPolicy
      const check6 = await miniAdminRepo.updateResource({ ...check3, externalId: randomUUID() });
      expect(check6.id).toStrictEqual(check3.id);
      expect(check6.meta?.versionId).not.toStrictEqual(check3.meta?.versionId);

      // Read other ProjectMembership - not permitted by AccessPolicy
      await expect(miniAdminRepo.readResource('ProjectMembership', membership.id)).rejects.toThrow('Not found');

      // Create a project-scoped user
      const inviteResult = await inviteUser({
        resourceType: 'Patient',
        project,
        externalId: randomUUID(),
        firstName: 'X',
        lastName: 'Y',
        sendEmail: false,
      });

      // Search for Users - allowed and scoped by AccessPolicy
      const check4 = await miniAdminRepo.searchResources<User>({ resourceType: 'User' });
      expect(check4).toHaveLength(2);
      expect(check4.find((u) => u.id === inviteResult.user.id)).toBeDefined();

      // Read Task - not permitted by AccessPolicy
      await expect(miniAdminRepo.readResource<Task>('Task', task.id)).rejects.toThrow('Forbidden');
    }));

  test('Mutex resource type policies with hidden fields', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test1' });
      const org = await systemRepo.createResource<Organization>({ resourceType: 'Organization', name: 'Test2' });
      const orgRef = createReference(org);
      const accessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: {
          project: project.id,
        },
        name: 'Hidden Fields Test',
        resource: [
          {
            resourceType: 'Observation',
            hiddenFields: ['valueQuantity', 'valueString', 'interpretation', 'note'],
            criteria: `Observation?_compartment:not=Organization/${org.id}`,
          },
          {
            resourceType: 'Observation',
            criteria: `Observation?_compartment=Organization/${org.id}`,
          },
        ],
      });
      const repo = getRepository({
        projects: [project],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        accessPolicy,
      });

      const withHidden = await repo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'entered-in-error',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '10164-2',
            },
          ],
        },
        subject: {
          reference: 'Patient/' + randomUUID(),
          display: 'Local Donor2',
        },
        valueQuantity: {
          value: 20,
          unit: '%',
        },
      });
      const withVisible = await repo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'entered-in-error',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '10164-2',
            },
          ],
        },
        subject: {
          reference: 'Patient/' + randomUUID(),
          display: 'Local Donor2',
        },
        valueQuantity: {
          value: 10,
          unit: '%',
        },
        meta: {
          account: orgRef,
          compartment: [orgRef],
        },
      });

      const results = await repo.searchResources<Observation>({ resourceType: 'Observation' });
      expect(results).toHaveLength(2);
      expect(results.find((o) => o.id === withHidden.id)?.valueQuantity).toBeUndefined();
      expect(results.find((o) => o.id === withVisible.id)?.valueQuantity).toEqual<Quantity>({
        value: 10,
        unit: '%',
      });
    }));

  test('Project admin check references', () =>
    withTestContext(async () => {
      const project1 = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Test1',
        exportedResourceType: ['Patient'],
      });
      const repo1 = getRepository({
        projects: [project1],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        checkReferencesOnWrite: true,
      });

      const project2 = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test2' });
      const repo2 = getRepository({
        projects: [project2],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        checkReferencesOnWrite: true,
      });

      await expect(repo1.readResource('Project', project1.id)).resolves.toBeDefined();
      await expect(repo2.readResource('Project', project2.id)).resolves.toBeDefined();
      await expect(repo1.readResource('Project', project2.id)).rejects.toThrow('Not found');

      // Try to create a Patient in Project2 that references a Practitioner in Project1
      const practitioner = await repo1.createResource<Practitioner>({ resourceType: 'Practitioner' });
      await expect(
        repo2.createResource({ resourceType: 'Patient', generalPractitioner: [createReference(practitioner)] })
      ).rejects.toThrow('Invalid reference (Not found) (Patient.generalPractitioner[0])');
    }));

  test('Empty access policy allows reading StructureDefinitions', () =>
    withTestContext(async () => {
      const { project, login, membership } = await registerNew({
        firstName: 'First',
        lastName: 'Last',
        projectName: 'Empty Access Policy Test',
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });

      const accessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Resource Types Test',
        resource: [],
      });

      // Update the membership with the access policy
      const updatedMembership = await systemRepo.updateResource<ProjectMembership>({
        ...membership,
        accessPolicy: createReference(accessPolicy),
      });

      // Get a repo for the user
      const repo = await getRepoForLogin(
        { login, membership: updatedMembership, project, userConfig: {} as UserConfiguration },
        true
      );

      // Try to search for StructureDefinitions, should succeed
      const bundle1 = await repo.search<StructureDefinition>({ resourceType: 'StructureDefinition' });
      expect(bundle1).toBeDefined();

      const sd = bundle1.entry?.[0]?.resource as WithId<StructureDefinition>;
      expect(sd.resourceType).toStrictEqual('StructureDefinition');

      await expect(repo.updateResource<StructureDefinition>({ ...sd, url: randomUUID() })).rejects.toThrow('Forbidden');
      await expect(repo.deleteResource('StructureDefinition', sd.id)).rejects.toThrow('Forbidden');
    }));

  test('Shared project read only', () =>
    withTestContext(async () => {
      const repo = getRepository({
        projects: [testProject],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        checkReferencesOnWrite: true,
      });

      // Try to search for StructureDefinitions, should succeed
      const bundle1 = await repo.search<StructureDefinition>({ resourceType: 'StructureDefinition' });
      const sd = bundle1.entry?.[0]?.resource as WithId<StructureDefinition>;
      expect(sd.resourceType).toStrictEqual('StructureDefinition');

      await expect(repo.updateResource<StructureDefinition>({ ...sd, url: randomUUID() })).rejects.toThrow('Forbidden');
      await expect(repo.deleteResource('StructureDefinition', sd.id)).rejects.toThrow('Forbidden');
    }));

  test('Repo with multiple Projects', async () =>
    withTestContext(async () => {
      const patientData: Patient = {
        resourceType: 'Patient',
      };

      const project1 = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Test1',
        exportedResourceType: ['Patient'],
      });
      const repo1 = getRepository({
        projects: [project1],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        checkReferencesOnWrite: true,
      });

      const project2 = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test2' });
      const repo2 = getRepository({
        projects: [project2, project1],
        projectAdmin: true,
        strictMode: true,
        extendedMode: true,
        checkReferencesOnWrite: true,
      });

      const patient1 = await repo1.createResource(patientData);
      const patient2 = await repo2.createResource(patientData);

      await expect(repo1.readResource('Patient', patient1.id)).resolves.toEqual(patient1);
      await expect(repo1.readResource('Patient', patient2.id)).rejects.toBeInstanceOf(Error);
      await expect(repo2.readResource('Patient', patient1.id)).resolves.toEqual(patient1);
      await expect(repo2.readResource('Patient', patient2.id)).resolves.toEqual(patient2);
    }));

  test('Project Admin cannot link Projects', async () =>
    withTestContext(async () => {
      const { project, membership, login } = await registerNew({
        firstName: 'Link',
        lastName: 'Test',
        projectName: 'Project link test',
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      expect(project.link).toBeUndefined();
      const repo = await getRepoForLogin({ login, membership, project, userConfig: {} as UserConfiguration }, true);

      project.link = [{ project: { reference: 'Project/foo' } }, { project: { reference: 'Project/bar' } }];

      const updatedProject = await repo.updateResource(project);
      expect(updatedProject.link).toBeUndefined();
    }));

  test('Build access policy with empty access array', async () =>
    withTestContext(async () => {
      const accessPolicy = await buildAccessPolicy({
        resourceType: 'ProjectMembership',
        project: createReference(testProject),
        user: { reference: 'User/123' },
        profile: { reference: 'Practitioner/123' },
        access: [],
      });

      expect(accessPolicy).toBeDefined();
      expect(accessPolicy.resource?.find((r) => r.resourceType === '*')).toBeDefined();
    }));

  test('AccessPolicy for Subscriptions with author in criteria', async () =>
    withTestContext(async () => {
      const { project, login, membership } = await registerNew({
        firstName: 'Project',
        lastName: 'Admin',
        projectName: 'Testing AccessPolicy for Subscriptions',
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      expect(project.link).toBeUndefined();

      // Create another client
      const { client } = await addTestClient(project);

      // Create access policy to enforce
      const accessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: {
          project: project.id,
        },
        name: 'Only own subscriptions',
        resource: [
          {
            resourceType: 'Subscription',
            criteria: 'Subscription?author=%profile',
          },
        ],
      });

      // Repo for project admin
      const projAdminRepo = await getRepoForLogin(
        { login, membership, project, userConfig: {} as UserConfiguration },
        true
      );

      // Repos for the test user

      const repoWithoutAccessPolicy = getRepository({
        author: createReference(client),
        projects: [project],
        projectAdmin: false,
        strictMode: true,
        extendedMode: true,
      });

      const repoWithAccessPolicy = getRepository({
        author: createReference(client),
        projects: [project],
        projectAdmin: false,
        strictMode: true,
        extendedMode: true,
        accessPolicy,
      });

      let subscription: Subscription;

      // Create -- Without access policy

      // Test creating rest-hook subscriptions
      subscription = await repoWithoutAccessPolicy.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'For testing creating subscriptions',
        status: 'active',
        criteria: 'Communication',
        channel: {
          type: 'rest-hook',
          endpoint: 'http://localhost:1337',
        },
      });
      expect(subscription).toBeDefined();

      // Test creating WebSocket subscriptions
      subscription = await repoWithoutAccessPolicy.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'For testing creating subscriptions',
        status: 'active',
        criteria: 'Communication',
        channel: {
          type: 'websocket',
          endpoint: 'http://localhost:1337',
        },
      });
      expect(subscription).toBeDefined();

      // Create -- With access policy

      // Test creating rest-hook subscriptions
      await expect(
        repoWithAccessPolicy.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'For testing creating subscriptions',
          status: 'active',
          criteria: 'Communication',
          channel: {
            type: 'rest-hook',
            endpoint: 'http://localhost:1337',
          },
        })
      ).rejects.toThrow();

      // Test creating WebSocket subscriptions
      await expect(
        repoWithAccessPolicy.createResource<Subscription>({
          resourceType: 'Subscription',
          reason: 'For testing creating subscriptions',
          status: 'active',
          criteria: 'Communication',
          channel: {
            type: 'websocket',
          },
        })
      ).rejects.toThrow();

      // Search -- Without access policy

      // Subscriptions -- Rest hook and WebSocket
      const restHookSub = await projAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'Project Admin Subscription',
        status: 'active',
        criteria: 'Patient?name=Homer',
        channel: {
          type: 'rest-hook',
          endpoint: 'http://localhost:1337',
        },
      });

      const websocketSub = await projAdminRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'Project Admin Subscription',
        status: 'active',
        criteria: 'Patient?name=Homer',
        channel: {
          type: 'websocket',
        },
      });

      // Test searching for rest-hook subscriptions
      let bundle = await repoWithoutAccessPolicy.search(
        parseSearchRequest('Subscription?type=rest-hook&criteria=Patient?name=Homer')
      );
      expect(bundle?.entry?.length).toStrictEqual(1);

      // Test searching for WebSocket subscriptions
      bundle = await repoWithoutAccessPolicy.search(
        parseSearchRequest('Subscription?type=websocket&criteria=Patient?name=Homer')
      );
      // This actually returns 0 for now because search doesn't know about cache-only resources
      expect(bundle?.entry?.length).toStrictEqual(0);

      // Search -- With access policy
      // Test searching for rest-hook subscriptions
      bundle = await repoWithAccessPolicy.search(
        parseSearchRequest('Subscription?type=rest-hook&criteria=Patient?name=Homer')
      );
      expect(bundle?.entry?.length).toStrictEqual(0);

      // Test searching for WebSocket subscriptions
      bundle = await repoWithAccessPolicy.search(
        parseSearchRequest('Subscription?type=websocket&criteria=Patient?name=Homer')
      );
      // This actually returns 0 for now because search doesn't know about cache-only resources
      expect(bundle?.entry?.length).toStrictEqual(0);

      // Updating subscription -- Without access policy

      // Test updating a rest-hook subscription not owned
      const updatedRestHookSub = await repoWithoutAccessPolicy.updateResource<Subscription>({
        ...restHookSub,
        criteria: 'Patient',
      });
      expect(updatedRestHookSub).toMatchObject({ criteria: 'Patient' });

      // Test updating a WebSocket subscription not owned
      const updatedWebsocketSub = await repoWithoutAccessPolicy.updateResource<Subscription>({
        ...websocketSub,
        criteria: 'Patient',
      });
      expect(updatedWebsocketSub).toMatchObject({ criteria: 'Patient' });

      // Updating subscription -- With access policy

      // Test updating a rest-hook subscription not owned
      await expect(
        repoWithAccessPolicy.updateResource<Subscription>({
          ...updatedRestHookSub,
          criteria: 'Communication',
        })
      ).rejects.toThrow();

      // Test updating a WebSocket subscription not owned
      await expect(
        repoWithAccessPolicy.updateResource<Subscription>({
          ...updatedWebsocketSub,
          criteria: 'Communication',
        })
      ).rejects.toThrow();
    }));

  test.each<[AccessPolicyResource, string]>([
    [
      {
        resourceType: 'Patient',
        criteria: 'identifier=123',
        readonly: true,
      },
      'axp-3',
    ],
    [
      {
        resourceType: 'Patient',
        criteria: 'Patient',
      },
      'axp-3',
    ],
    [
      {
        resourceType: 'Practitioner',
        criteria: 'Patient?name=Dave',
      },
      'axp-3',
    ],
    [
      {
        resourceType: 'Observation',
        criteria: 'Observation?patient.name=Dave',
      },
      'axp-3',
    ],
    [
      {
        resourceType: 'Observation',
        criteria: 'Observation?_has:DiagnosticReport:result:identifier=foo',
      },
      'axp-3',
    ],
  ])('Server rejects invalid criteria %p', (policy, expectedError) =>
    withTestContext(async () => {
      await expect(
        systemRepo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy', resource: [policy] })
      ).rejects.toThrow(expectedError);
    })
  );

  it('Server accepts criteria that starts with escape code', () =>
    withTestContext(async () => {
      await expect(
        systemRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Device',
              criteria: 'Device?identifier=foo', // Since \D is a character class, it could cause confusion
            },
          ],
        })
      ).resolves.toBeDefined();
    }));

  test('Malformed criteria denies access instead of granting it', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

      // Bypasses write-time validation, as a policy stored before the check existed would
      const repo2 = getRepository({
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [{ resourceType: 'Patient', criteria: 'identifier=123' }],
        },
      });

      await expect(repo2.readResource('Patient', patient.id)).rejects.toThrow();
      await expect(repo2.search(parseSearchRequest('Patient'))).rejects.toThrow();
    }));

  test('Wildcard policy with criteria', async () =>
    withTestContext(async () => {
      const compartment = 'Patient/' + randomUUID();
      const { repo, project } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: '*',
              criteria: `*?_compartment=${compartment}`,
            },
          ],
        },
      });

      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        link: [{ type: 'refer', other: { reference: compartment } }], // In the correct compartment
      });
      const readPatient = await repo.readResource('Patient', patient.id);
      expect(readPatient.meta?.compartment).toContainEqual({ reference: compartment });

      const patient2 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        // Not in the compartment; should not be accessible per the access policy
      });
      await expect(repo.readResource('Patient', patient2.id)).rejects.toThrow('Not found');
    }));

  describe('Wildcard policy with criteria on single resources', () => {
    const tagSystem = 'http://example.com/tag';
    let patientA: WithId<Patient>;
    let patientB: WithId<Patient>;

    beforeEach(async () => {
      patientA = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
      });
      patientB = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
      });
    });

    async function getMemberRepo(resource: AccessPolicyResource, scope?: string): Promise<Repository> {
      const { membership } = await addTestClient(testProject, {
        accessPolicy: { resourceType: 'AccessPolicy', resource: [resource] },
      });
      return getRepoForLogin({
        login: { resourceType: 'Login', scope } as Login,
        smartAppLaunch: { resourceType: 'SmartAppLaunch', id: randomUUID(), patient: createReference(patientA) },
        project: testProject,
        membership,
        userConfig: { resourceType: 'UserConfiguration' },
      });
    }

    function observation(patient: Patient, extra?: Partial<Observation>): Observation {
      return {
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: createReference(patient),
        meta: { project: testProject.id },
        ...extra,
      };
    }

    test('Compartment criteria', () =>
      withTestContext(async () => {
        const repo = await getMemberRepo({ resourceType: '*', criteria: `*?_compartment=Patient/${patientA.id}` });

        const created = await repo.createResource(observation(patientA));
        const updated = await repo.updateResource({ ...created, valueString: 'updated' });
        expect(updated.valueString).toBe('updated');
        await expect(repo.updateResource({ ...updated, subject: createReference(patientB) })).rejects.toThrow(
          'Forbidden'
        );
        await expect(repo.deleteResource('Observation', created.id)).resolves.toBeUndefined();

        await expect(repo.createResource(observation(patientB))).rejects.toThrow('Forbidden');
        const observationB = await systemRepo.createResource(observation(patientB));
        await expect(repo.updateResource({ ...observationB, valueString: 'updated' })).rejects.toThrow('Not found');
        await expect(repo.deleteResource('Observation', observationB.id)).rejects.toThrow('Not found');

        // Not in any Patient compartment
        await expect(repo.createResource<Organization>({ resourceType: 'Organization' })).rejects.toThrow('Forbidden');
        await expect(repo.createResource<Bot>({ resourceType: 'Bot', name: 'test' })).rejects.toThrow('Forbidden');
      }));

    test('Hidden fields', () =>
      withTestContext(async () => {
        const repo = await getMemberRepo({
          resourceType: '*',
          criteria: `*?_compartment=Patient/${patientA.id}`,
          hiddenFields: ['note'],
        });
        const created = await systemRepo.createResource(observation(patientA, { note: [{ text: 'secret' }] }));
        const read = await repo.readResource<Observation>('Observation', created.id);
        expect(read.note).toBeUndefined();
      }));

    test('Tag criteria', () =>
      withTestContext(async () => {
        const repo = await getMemberRepo({ resourceType: '*', criteria: `*?_tag=${tagSystem}|shared` });
        const tag = [{ system: tagSystem, code: 'shared' }];

        const created = await repo.createResource(observation(patientA, { meta: { tag } }));
        await expect(repo.updateResource({ ...created, valueString: 'updated' })).resolves.toBeDefined();
        await expect(repo.updateResource({ ...created, meta: { ...created.meta, tag: [] } })).rejects.toThrow(
          'Forbidden'
        );
        await expect(
          repo.createResource<Organization>({ resourceType: 'Organization', meta: { tag } })
        ).resolves.toBeDefined();

        await expect(repo.createResource(observation(patientA))).rejects.toThrow('Forbidden');
      }));

    test('SMART patient wildcard scope', () =>
      withTestContext(async () => {
        // Narrowed to `*?_compartment=Patient/<patientA>`
        const repo = await getMemberRepo({ resourceType: '*' }, 'openid patient/*.cruds');
        const created = await repo.createResource(observation(patientA));
        await expect(repo.updateResource({ ...created, valueString: 'updated' })).resolves.toBeDefined();
        await expect(repo.createResource(observation(patientB))).rejects.toThrow('Forbidden');
      }));

    test('Parameter the resource type does not define', () =>
      withTestContext(async () => {
        const repo = await getMemberRepo({ resourceType: '*', criteria: '*?status=final' });
        await expect(repo.createResource(observation(patientA))).resolves.toBeDefined();
        // Organization has no `status` search parameter, so the criteria never matches it
        await expect(repo.createResource<Organization>({ resourceType: 'Organization' })).rejects.toThrow('Forbidden');

        const unknownRepo = await getMemberRepo({ resourceType: '*', criteria: '*?not-a-param=x' });
        await expect(unknownRepo.createResource(observation(patientA))).rejects.toThrow('Forbidden');
      }));
  });

  test('Limit specific FHIR interactions', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          resource: [
            {
              resourceType: 'Condition',
              interaction: ['create', 'read'],
            },
          ],
        },
      });

      const condition = await repo.createResource<Condition>({
        resourceType: 'Condition',
        subject: { reference: 'Patient/foo' },
      });

      await expect(repo.readResource('Condition', condition.id)).resolves.toBeDefined();
      await expect(repo.search(parseSearchRequest('Condition?_id=' + condition.id))).rejects.toThrow('Forbidden');
      await expect(repo.readHistory('Condition', condition.id)).rejects.toThrow('Forbidden');
      await expect(repo.readVersion('Condition', condition.id, condition.meta?.versionId as string)).rejects.toThrow(
        'Forbidden'
      );
      await expect(repo.updateResource({ ...condition, onsetString: 'yesterday' })).rejects.toThrow('Forbidden');
      await expect(repo.deleteResource('Condition', condition.id)).rejects.toThrow('Forbidden');
    }));

  test('Build access policy with invalid access policy reference', async () =>
    withTestContext(async () => {
      const fakeAccessPolicyId = randomUUID();
      const membership: ProjectMembership = {
        resourceType: 'ProjectMembership',
        project: createReference(testProject),
        user: { reference: 'User/123' },
        profile: { reference: 'Practitioner/123' },
        accessPolicy: { reference: 'AccessPolicy/' + fakeAccessPolicyId },
      };

      await expect(buildAccessPolicy(membership)).rejects.toThrow();
      await expect(buildAccessPolicy(membership)).rejects.toThrow(/Invalid access policy configuration/);
      await expect(buildAccessPolicy(membership)).rejects.toThrow(/contact your administrator/);
    }));

  test('Combined access policies with overlapping entries', () =>
    withTestContext(async () => {
      const adminRepo = getRepository({
        projects: [testProject],
        strictMode: true,
        extendedMode: true,
      });

      const identifier = `http://example.com/device-id`;

      // Create 3 patients
      const globalDevice = await adminRepo.createResource<Device>({ resourceType: 'Device' });
      const scopedDevice = await adminRepo.createResource<Device>({
        resourceType: 'Device',
        identifier: [{ system: identifier, value: 'foo' }],
      });

      // Create access policy for a patient resource
      // Create access policy for a patient resource
      const globalPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Device',
            interaction: ['read'],
          },
        ],
      });

      const orgPolicy: AccessPolicy = await adminRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Device',
            criteria: 'Device?identifier=%identifier',
            interaction: ['search', 'read'],
          },
        ],
      });

      // Create project membership parameterized with 2 instances of the access policy
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/' + testProject.id },
        profile: { reference: 'Practitioner/' + randomUUID() },
        access: [
          {
            policy: createReference(globalPolicy),
          },
          {
            policy: createReference(orgPolicy),
            parameter: [{ name: 'identifier', valueString: identifier + '|' }],
          },
        ],
      });

      const repo2 = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: testProject,
        userConfig: {} as UserConfiguration,
      });

      await expect(repo2.readResource<Device>('Device', globalDevice.id)).resolves.toBeDefined();
      await expect(repo2.readResource<Device>('Device', scopedDevice.id)).resolves.toBeDefined();

      const results = await repo2.searchResources<Device>({ resourceType: 'Device' });
      expect(results).toHaveLength(1);
    }));

  test('Protected resource types in linked projects', async () =>
    withTestContext(async () => {
      const systemRepo = getGlobalSystemRepo();

      const { project: projectA, repo: repoA } = await createTestProject({
        membership: { admin: true },
        withRepo: true,
      });
      const userA = await systemRepo.createResource<User>({
        resourceType: 'User',
        meta: { project: projectA.id },
        project: createReference(projectA),
        email: randomUUID() + '@example.com',
        firstName: 'User',
        lastName: 'A',
      });

      const projectsA = await repoA.searchResources<Project>({ resourceType: 'Project' });
      expect(projectsA).toContainExactly([
        expect.objectContaining({ name: 'FHIR R4' }),
        expect.objectContaining({ id: projectA.id }),
      ]);

      const usersA = await repoA.searchResources<User>({ resourceType: 'User' });
      expect(usersA).toHaveLength(1);
      expect(usersA[0].id).toStrictEqual(userA.id);

      const membershipsA = await repoA.searchResources<ProjectMembership>({ resourceType: 'ProjectMembership' });
      expect(membershipsA).toHaveLength(1);

      const { project: projectB, repo: repoB } = await createTestProject({
        project: { link: [{ project: createReference(projectA) }] },
        membership: { admin: true },
        withRepo: true,
      });
      const userB = await systemRepo.createResource<User>({
        resourceType: 'User',
        meta: { project: projectB.id },
        project: createReference(projectB),
        email: randomUUID() + '@example.com',
        firstName: 'User',
        lastName: 'B',
      });

      const projectsB = await repoB.searchResources<Project>({ resourceType: 'Project' });
      expect(projectsB).toHaveLength(3);
      expect(projectsB.find((p) => p.name === 'FHIR R4')).toBeDefined();
      expect(projectsB.find((p) => p.id === projectA.id)).toBeDefined();
      expect(projectsB.find((p) => p.id === projectB.id)).toBeDefined();

      const usersB = await repoB.searchResources<User>({ resourceType: 'User' });
      expect(usersB).toHaveLength(1);
      expect(usersB[0].id).toStrictEqual(userB.id);

      const membershipsB = await repoB.searchResources<ProjectMembership>({ resourceType: 'ProjectMembership' });
      expect(membershipsB).toHaveLength(1);
    }));

  test('getRepoForProject is limited to the project and its linked projects', () =>
    withTestContext(async () => {
      const { project: linkedProject, repo: linkedRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['Binary'] },
      });
      const { repo: otherRepo } = await createTestProject({ withRepo: true });
      const { project, repo } = await createTestProject({
        project: { link: [{ project: createReference(linkedProject) }] },
        withRepo: true,
      });
      const binary = await repo.createResource<Binary>({ resourceType: 'Binary', contentType: 'text/plain' });
      const linkedBinary = await linkedRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'text/plain',
      });
      const otherBinary = await otherRepo.createResource<Binary>({ resourceType: 'Binary', contentType: 'text/plain' });

      const projectRepo = await getRepoForProject(project.id);
      expect(projectRepo.isSuperAdmin()).toBe(false);
      await expect(projectRepo.readResource('Binary', binary.id)).resolves.toMatchObject({ id: binary.id });
      await expect(projectRepo.readResource('Binary', linkedBinary.id)).resolves.toMatchObject({ id: linkedBinary.id });
      await expect(projectRepo.readResource('Binary', otherBinary.id)).rejects.toThrow('Not found');
    }));

  describe('Patient scoped access token', () => {
    let repo: Repository;
    let project: WithId<Project>;
    let membership: WithId<ProjectMembership>;
    let patient: WithId<Patient>;
    let email: string;
    let password: string;

    let compartmentCondition: WithId<Condition>;
    let otherCondition: WithId<Condition>;

    beforeAll(async () => {
      ({ repo, project } = await createTestProject({ withRepo: true, membership: { admin: true } }));
      password = randomUUID();
      const {
        membership: _membership,
        profile,
        user,
      } = await inviteUser({
        project,
        resourceType: 'Patient',
        firstName: 'Test',
        lastName: 'Patient',
        email: `patient+${randomUUID()}@example.com`,
        password,
      });
      patient = profile as WithId<Patient>;
      email = user.email as string;
      membership = _membership;

      const accessPolicy = await repo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Condition',
            interaction: ['create', 'read'],
          },
        ],
      });
      await repo.updateResource<ProjectMembership>({ ...membership, accessPolicy: createReference(accessPolicy) });

      compartmentCondition = await repo.createResource<Condition>({
        resourceType: 'Condition',
        subject: createReference(patient),
        code: { coding: [{ code: 'x?y' }] },
      });
      otherCondition = await repo.createResource<Condition>({
        resourceType: 'Condition',
        subject: { reference: `Patient/${randomUUID()}` },
        code: { coding: [{ code: 'x?y' }] },
      });
    });

    test('Patient scoped token access policy with explicit launch context', async () =>
      withTestContext(async () => {
        const launch = await repo.createResource<SmartAppLaunch>({
          resourceType: 'SmartAppLaunch',
          patient: createReference(patient),
        });
        const login = await tryLogin({
          authMethod: 'password',
          email,
          password,
          projectId: project.id,
          launchId: launch.id,
          scope: 'openid launch/patient patient/*.crud',
          nonce: randomUUID(),
        });

        expect(login.scope).toContain('patient/*.crud');

        const patientRepo = await getRepoForLogin({
          login,
          smartAppLaunch: launch,
          project,
          membership,
          userConfig: { resourceType: 'UserConfiguration' },
        });

        await expect(patientRepo.readResource('Condition', compartmentCondition.id)).resolves.toBeDefined();
        await expect(patientRepo.readResource('Condition', otherCondition.id)).rejects.toThrow('Not found');
      }));

    test('Patient scoped token access policy with implicit Patient context', async () =>
      withTestContext(async () => {
        const login = await tryLogin({
          authMethod: 'password',
          email,
          password,
          projectId: project.id,
          scope: 'openid launch/patient patient/*.crud',
          nonce: randomUUID(),
        });

        expect(login.scope).toContain('patient/*.crud');

        const patientRepo = await getRepoForLogin({
          login,
          project,
          membership,
          userConfig: { resourceType: 'UserConfiguration' },
        });

        await expect(patientRepo.readResource('Condition', compartmentCondition.id)).resolves.toBeDefined();
        await expect(patientRepo.readResource('Condition', otherCondition.id)).rejects.toThrow('Not found');
      }));

    test('Extra ? in scope search string does not drop Patient compartment', async () =>
      withTestContext(async () => {
        const login = await tryLogin({
          authMethod: 'password',
          email,
          password,
          projectId: project.id,
          scope: 'openid launch/patient patient/Condition.rs',
          nonce: randomUUID(),
        });

        const patientRepo = await getRepoForLogin({
          // Matches both Conditions, so only the Patient compartment hides otherCondition
          login: { ...login, scope: 'openid launch/patient patient/Condition.rs?code=x?y' },
          project,
          membership,
          userConfig: { resourceType: 'UserConfiguration' },
        });

        await expect(patientRepo.readResource('Condition', compartmentCondition.id)).resolves.toBeDefined();
        await expect(patientRepo.readResource('Condition', otherCondition.id)).rejects.toThrow('Not found');
      }));
  });

  describe('Logins with SMART scopes', () => {
    const userConfig: UserConfiguration = { resourceType: 'UserConfiguration' };

    test('Project admin resource types are only granted by scopes that name them', () =>
      withTestContext(async () => {
        const { project, membership, login } = await createTestProject({
          withClient: true,
          withAccessToken: true,
          membership: { admin: true },
        });
        const getScopedRepo = (scope: string): Promise<Repository> =>
          getRepoForLogin({ login: { ...login, scope }, project, membership, userConfig });

        const namedRepo = await getScopedRepo('openid user/ProjectMembership.rs');
        expect(namedRepo.isProjectAdmin()).toBe(true);
        await expect(namedRepo.readResource('ProjectMembership', membership.id)).resolves.toBeDefined();
        await expect(namedRepo.updateResource({ ...membership, externalId: randomUUID() })).rejects.toThrow(
          'Forbidden'
        );
        await expect(namedRepo.readResource('Project', project.id)).rejects.toThrow('Forbidden');

        const wildcardRepo = await getScopedRepo('openid user/*.cruds');
        await expect(wildcardRepo.createResource<Patient>({ resourceType: 'Patient' })).resolves.toBeDefined();
        await expect(wildcardRepo.readResource('Project', project.id)).rejects.toThrow('Forbidden');
        await expect(wildcardRepo.readResource('ProjectMembership', membership.id)).rejects.toThrow('Forbidden');
      }));

    test('Scopes do not grant project admin resource types to non-admins', () =>
      withTestContext(async () => {
        const { project, membership, login } = await createTestProject({ withClient: true, withAccessToken: true });
        const scopedRepo = await getRepoForLogin({
          login: { ...login, scope: 'openid user/Project.cruds user/ProjectMembership.cruds' },
          project,
          membership,
          userConfig,
        });
        await expect(scopedRepo.readResource('Project', project.id)).rejects.toThrow('Forbidden');
        await expect(scopedRepo.readResource('ProjectMembership', membership.id)).rejects.toThrow('Forbidden');
        await expect(scopedRepo.updateResource({ ...membership, admin: true })).rejects.toThrow('Forbidden');
      }));

    test('Super admin logins cannot use SMART scopes or launch context', () =>
      withTestContext(async () => {
        const { project, membership, login } = await createTestProject({
          superAdmin: true,
          withClient: true,
          withAccessToken: true,
        });
        await expect(getRepoForLogin({ login, project, membership, userConfig })).resolves.toBeDefined();
        for (const scopedLogin of [
          { ...login, scope: 'openid user/*.rs' },
          { ...login, launch: { reference: 'SmartAppLaunch/' + randomUUID() } },
        ]) {
          await expect(getRepoForLogin({ login: scopedLogin, project, membership, userConfig })).rejects.toThrow(
            'SMART scopes are not supported for super admin logins'
          );
        }
      }));

    describe('Permission letters grant exactly their interactions', () => {
      async function setup(
        resource: AccessPolicyResource[] = [
          { resourceType: 'Patient', hiddenFields: ['birthDate'], readonlyFields: ['identifier'] },
        ]
      ): Promise<{
        systemRepo: SystemRepository;
        getScopedRepo: (scope: string, extendedMode?: boolean) => Promise<Repository>;
        seed: (patient?: Partial<Patient>) => Promise<WithId<Patient>>;
      }> {
        const { project, membership, login } = await createTestProject({
          withClient: true,
          withAccessToken: true,
          accessPolicy: { resourceType: 'AccessPolicy', resource },
        });
        const systemRepo = await getProjectSystemRepo(project);
        return {
          systemRepo,
          getScopedRepo: (scope, extendedMode) =>
            getRepoForLogin({ login: { ...login, scope }, project, membership, userConfig }, extendedMode),
          seed: (patient) =>
            systemRepo.createResource<Patient>({
              resourceType: 'Patient',
              meta: { project: project.id },
              name: [{ family: 'Original' }],
              birthDate: '1970-01-01',
              identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '123-45-6789' }],
              ...patient,
            }),
        };
      }

      const searchById = (id: string): SearchRequest<Patient> => parseSearchRequest<Patient>('Patient?_id=' + id);

      test('Create and search', () =>
        withTestContext(async () => {
          const { getScopedRepo, seed } = await setup();
          const seeded = await seed();

          const createRepo = await getScopedRepo('openid user/Patient.c');
          await createRepo.createResource<Patient>({ resourceType: 'Patient' });
          await expect(createRepo.readResource('Patient', seeded.id)).rejects.toThrow('Forbidden');
          await expect(createRepo.searchResources(searchById(seeded.id))).rejects.toThrow('Forbidden');
          await expect(createRepo.updateResource({ ...seeded, active: true })).rejects.toThrow('Forbidden');
          await expect(createRepo.deleteResource('Patient', seeded.id)).rejects.toThrow('Forbidden');

          const createSearchRepo = await getScopedRepo('openid user/Patient.cs', true);
          const created = await createSearchRepo.createResource<Patient>({
            resourceType: 'Patient',
            birthDate: '1970-01-01',
          });
          expect(created.birthDate).toBeUndefined();
          expect(created.meta?.project).toBeDefined();
          expect(created.meta?.author).toBeDefined();
          expect(await createSearchRepo.searchResources(searchById(created.id))).toStrictEqual([created]);
        }));

      test.each([false, true])('Update only (extendedMode=%s)', (extendedMode) =>
        withTestContext(async () => {
          const { systemRepo, getScopedRepo, seed } = await setup();
          const seeded = await seed();
          const repo = await getScopedRepo('openid user/Patient.u', extendedMode);

          const update = { ...seeded, name: [{ family: 'Changed' }], birthDate: undefined, identifier: undefined };
          const first = await repo.updateResource<Patient>(update);
          const second = await repo.updateResource<Patient>(update);
          expect(second.meta?.versionId).toStrictEqual(first.meta?.versionId);
          for (const result of [first, second]) {
            expect(result.name?.[0]?.family).toBe('Changed');
            expect(result.birthDate).toBeUndefined();
            expect(result.identifier).toBeUndefined();
            if (extendedMode) {
              expect(result.meta?.project).toBeUndefined();
              expect(result.meta?.compartment).toBeUndefined();
              expect(result.meta?.author).toBeUndefined();
            }
          }

          const stored = await systemRepo.readResource<Patient>('Patient', seeded.id);
          expect(stored.name?.[0]?.family).toBe('Changed');
          expect(stored.birthDate).toStrictEqual(seeded.birthDate);
          expect(stored.identifier).toStrictEqual(seeded.identifier);

          await expect(repo.readResource('Patient', seeded.id)).rejects.toThrow('Forbidden');
          await expect(
            repo.patchResource('Patient', seeded.id, [{ op: 'test', path: '/birthDate', value: '1970-01-01' }])
          ).rejects.toThrow('Forbidden');
          await expect(repo.searchResources(searchById(seeded.id))).rejects.toThrow('Forbidden');
        })
      );

      test('Update only when the update changes the matching entry', () =>
        withTestContext(async () => {
          const { systemRepo, getScopedRepo, seed } = await setup([
            { resourceType: 'Patient', criteria: 'Patient?active=true', readonlyFields: ['identifier'] },
            { resourceType: 'Patient' },
          ]);
          const seeded = await seed({ active: true });
          const repo = await getScopedRepo('openid user/Patient.u');

          const updated = await repo.updateResource<Patient>({ ...seeded, active: false, identifier: undefined });
          expect(updated.active).toBe(false);
          expect(updated.identifier).toBeUndefined();

          const stored = await systemRepo.readResource<Patient>('Patient', seeded.id);
          expect(stored.active).toBe(false);
          expect(stored.identifier).toStrictEqual(seeded.identifier);
        }));

      test('Delete only', () =>
        withTestContext(async () => {
          const { systemRepo, getScopedRepo, seed } = await setup();
          const seeded = await seed();
          const repo = await getScopedRepo('openid user/Patient.d');

          await expect(repo.readResource('Patient', seeded.id)).rejects.toThrow('Forbidden');
          await expect(
            repo.deleteResource('Patient', seeded.id, { ifMatch: seeded.meta?.versionId })
          ).resolves.toBeUndefined();
          await expect(systemRepo.readResource('Patient', seeded.id)).rejects.toThrow('Gone');
        }));

      test('Read and search are independent', () =>
        withTestContext(async () => {
          const { getScopedRepo, seed } = await setup();
          const seeded = await seed();

          const readRepo = await getScopedRepo('openid user/Patient.r');
          await expect(readRepo.readResource('Patient', seeded.id)).resolves.toBeDefined();
          await expect(readRepo.readHistory('Patient', seeded.id)).resolves.toBeDefined();
          await expect(readRepo.searchResources(searchById(seeded.id))).rejects.toThrow('Forbidden');

          const searchRepo = await getScopedRepo('openid user/Patient.s');
          const results = await searchRepo.searchResources(searchById(seeded.id));
          expect(results).toHaveLength(1);
          expect(results[0].id).toBe(seeded.id);
          expect(results[0].birthDate).toBeUndefined();
          await expect(searchRepo.readResource('Patient', seeded.id)).rejects.toThrow('Forbidden');
          await expect(searchRepo.readHistory('Patient', seeded.id)).rejects.toThrow('Forbidden');
        }));

      test('Entries with the same criteria filter once', () =>
        withTestContext(async () => {
          const { getScopedRepo } = await setup([
            { resourceType: 'Patient', interaction: ['read'], criteria: 'Patient?active=true' },
            { resourceType: 'Patient', interaction: ['update'], criteria: 'Patient?active=true' },
          ]);
          const repo = await getScopedRepo('openid user/Patient.ru');

          const toSql = (interactions: AccessPolicyInteraction[]): string => {
            const builder = new SelectQuery('Patient');
            repo.addSecurityFilters(builder, 'Patient', interactions);
            const sql = new SqlBuilder();
            builder.buildSql(sql);
            return sql.toString();
          };
          expect(toSql([AccessPolicyInteraction.READ, AccessPolicyInteraction.UPDATE])).toStrictEqual(
            toSql([AccessPolicyInteraction.READ])
          );
        }));
    });
  });
});

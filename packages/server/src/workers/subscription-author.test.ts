// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString } from '@medplum/core';
import type {
  AccessPolicyResource,
  Bot,
  ClientApplication,
  Practitioner,
  Project,
  ProjectMembership,
  Resource,
  Subscription,
  User,
  UserSecurityRequest,
} from '@medplum/fhirtypes';
import { mockClient } from 'aws-sdk-client-mock';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { loadTestConfig } from '../config/loader';
import { DEFAULT_ACCESS_POLICIES } from '../fhir/default-access-policies';
import type { Repository, SystemRepository } from '../fhir/repo';
import { getShardSystemRepo } from '../fhir/repo';
import { PLACEHOLDER_SHARD_ID } from '../fhir/sharding';
import { createTestProject, withTestContext } from '../test.setup';
import { mockFetchStatus } from '../test.setup.fetch';
import { findAndExecSubscriptionJob } from './test-utils';

const fetchMock = vi.spyOn(globalThis, 'fetch');
const url = 'https://example.com/subscription';

describe('Subscription author read access', () => {
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    const { initAppServices } = await import('../app');
    await initAppServices(config);
    systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);
  });

  afterAll(async () => {
    const { shutdownApp } = await import('../app');
    await shutdownApp();
  });

  beforeEach(() => {
    fetchMock.mockClear();
    fetchMock.mockImplementation(() => mockFetchStatus(200));
  });

  function setup(
    resource: AccessPolicyResource[],
    membership?: Partial<ProjectMembership>
  ): Promise<{ project: WithId<Project>; membership: WithId<ProjectMembership>; repo: Repository }> {
    return createTestProject({ withClient: true, withRepo: true, accessPolicy: { resource }, membership });
  }

  function subscribe(
    repo: Repository,
    criteria: string,
    options?: Partial<Subscription>
  ): Promise<WithId<Subscription>> {
    return repo.createResource<Subscription>({
      resourceType: 'Subscription',
      reason: 'test',
      status: 'active',
      criteria,
      channel: { type: 'rest-hook', endpoint: url },
      ...options,
    });
  }

  // Throws if no job was queued, so undefined means that the delivery itself was skipped
  async function deliver(
    resource: WithId<Resource>,
    subscription: WithId<Subscription>,
    interaction: 'create' | 'update' = 'create'
  ): Promise<any> {
    await findAndExecSubscriptionJob(resource, interaction, subscription);
    const call = fetchMock.mock.calls.find((c) => c[0] === url);
    return call && JSON.parse((call[1] as RequestInit).body as string);
  }

  function createMembership(project: WithId<Project>): Promise<WithId<ProjectMembership>> {
    return systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      project: createReference(project),
      user: { reference: 'User/' + randomUUID() },
      profile: { reference: 'Practitioner/' + randomUUID() },
    });
  }

  function createUser(project: WithId<Project>): Promise<WithId<User>> {
    return systemRepo.createResource<User>({
      resourceType: 'User',
      meta: { project: project.id },
      project: createReference(project),
      firstName: 'Test',
      lastName: 'User',
      email: `${randomUUID()}@example.com`,
      passwordHash: 'test-hash',
    });
  }

  function createClient(project: WithId<Project>): Promise<WithId<ClientApplication>> {
    return systemRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      meta: { project: project.id },
      name: 'Test',
      secret: randomUUID(),
    });
  }

  test.each<[string, AccessPolicyResource[], (project: WithId<Project>) => Promise<WithId<Resource>>]>([
    ['ProjectMembership', [{ resourceType: '*' }], createMembership],
    ['User', [{ resourceType: '*' }], createUser],
    // Logins drop these entries for non-admins, so naming the type in the policy grants nothing
    ['User', [{ resourceType: 'Subscription' }, { resourceType: 'User' }], createUser],
    ['ClientApplication', [{ resourceType: 'Subscription' }], createClient],
  ])('Does not deliver %s to an author without read access: %j', (resourceType, policy, create) =>
    withTestContext(async () => {
      const { project, repo } = await setup(policy);
      const subscription = await subscribe(repo, resourceType);
      expect(await deliver(await create(project), subscription)).toBeUndefined();
    })
  );

  test('Does not deliver UserSecurityRequest to the default Practitioner policy', () =>
    withTestContext(async () => {
      const { project, repo } = await setup(DEFAULT_ACCESS_POLICIES.Practitioner().resource as AccessPolicyResource[]);
      const subscription = await subscribe(repo, 'UserSecurityRequest');
      const request = await systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        meta: { project: project.id },
        type: 'reset',
        user: { reference: 'User/' + randomUUID() },
        secret: 'test-secret',
      });
      expect(await deliver(request, subscription)).toBeUndefined();
    }));

  test('Removes fields hidden from the author', () =>
    withTestContext(async () => {
      const { project, repo } = await setup(DEFAULT_ACCESS_POLICIES.Practitioner().resource as AccessPolicyResource[]);
      const subscription = await subscribe(repo, 'ClientApplication');
      const body = await deliver(await createClient(project), subscription);
      expect(body).toMatchObject({ resourceType: 'ClientApplication', name: 'Test' });
      expect(body.secret).toBeUndefined();
    }));

  test('Delivers what a project admin can read', () =>
    withTestContext(async () => {
      const { project, repo } = await setup([{ resourceType: '*' }], { admin: true });
      const subscription = await subscribe(repo, 'Project');
      const updated = await systemRepo.updateResource<Project>({
        ...project,
        systemSecret: [{ name: 'test', valueString: 'test' }],
      });
      const body = await deliver(updated, subscription, 'update');
      expect(body).toMatchObject({ id: project.id, secret: project.secret, meta: { project: project.id } });
      expect(body.systemSecret).toBeUndefined();
    }));

  test.each<[string, (membership: WithId<ProjectMembership>) => Promise<unknown>]>([
    ['deactivated', (membership) => systemRepo.updateResource({ ...membership, active: false })],
    ['removed', (membership) => systemRepo.deleteResource('ProjectMembership', membership.id)],
  ])('Does not deliver to a project admin whose membership was %s', (_, change) =>
    withTestContext(async () => {
      const { project, repo, membership } = await setup([{ resourceType: '*' }], { admin: true });
      const subscription = await subscribe(repo, 'User');
      await change(membership);
      expect(await deliver(await createUser(project), subscription)).toBeUndefined();
    })
  );

  test('Uses the access of the user that an admin client wrote on behalf of', () =>
    withTestContext(async () => {
      const { project, repo } = await setup([{ resourceType: '*' }], { admin: true });
      const practitioner = await repo.createResource<Practitioner>({ resourceType: 'Practitioner' });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: 'User/' + randomUUID() },
        profile: createReference(practitioner),
      });
      const subscription = await subscribe(
        repo.withOverrideConfig({ onBehalfOf: createReference(practitioner) }),
        'User'
      );
      expect(await deliver(await createUser(project), subscription)).toBeUndefined();
    }));

  test('Limits a system-authored Subscription to what a project admin can read', () =>
    withTestContext(async () => {
      const { project } = await setup([{ resourceType: '*' }]);
      const subscription = await subscribe(systemRepo, 'User', { meta: { project: project.id } });
      const user = await createUser(project);
      const body = await deliver(user, subscription);
      expect(body.email).toStrictEqual(user.email);
      expect(body.passwordHash).toBeUndefined();
    }));

  test('Delivers to a super admin from another project', () =>
    withTestContext(async () => {
      const { project } = await setup([{ resourceType: '*' }]);
      const { repo: superAdminRepo } = await createTestProject({ superAdmin: true, withClient: true, withRepo: true });
      const subscription = await subscribe(superAdminRepo, 'User', { meta: { project: project.id } });
      const user = await createUser(project);
      expect(await deliver(user, subscription)).toMatchObject({ id: user.id });
    }));

  test.each<[string, (project: WithId<Project>, membership: WithId<ProjectMembership>) => Promise<unknown>]>([
    ['deactivated', (_, membership) => systemRepo.updateResource({ ...membership, active: false })],
    ['in a deleted project', (project) => systemRepo.deleteResource('Project', project.id)],
  ])('Delivers to a super admin who also has a membership that is %s', (_, change) =>
    withTestContext(async () => {
      const { project } = await setup([{ resourceType: '*' }]);
      const stale = await createTestProject({ superAdmin: true, withClient: true, withRepo: true });
      const subscription = await subscribe(stale.repo, 'User', { meta: { project: project.id } });
      await change(stale.project, stale.membership);
      // Created last, so that the lookup reaches the stale membership first
      const { project: activeProject } = await createTestProject({ superAdmin: true });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(activeProject),
        user: stale.membership.user,
        profile: stale.membership.profile,
      });
      const user = await createUser(project);
      expect(await deliver(user, subscription)).toMatchObject({ id: user.id });
    })
  );

  test('Applies to Bot endpoints', () =>
    withTestContext(async () => {
      const lambda = mockClient(LambdaClient);
      lambda.on(InvokeCommand).resolves({});
      try {
        const { project, repo } = await setup([{ resourceType: '*' }]);
        const bot = await repo.createResource<Bot>({ resourceType: 'Bot', name: 'Test', runtimeVersion: 'awslambda' });
        await systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(project),
          user: createReference(bot),
          profile: createReference(bot),
        });
        const subscription = await subscribe(repo, 'User', {
          channel: { type: 'rest-hook', endpoint: getReferenceString(bot) },
        });
        await deliver(await createUser(project), subscription);
        expect(lambda.commandCalls(InvokeCommand)).toHaveLength(0);
      } finally {
        lambda.restore();
      }
    }));
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString } from '@medplum/core';
import type {
  AccessPolicy,
  Login,
  Practitioner,
  Project,
  ProjectMembership,
  User,
  UserConfiguration,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { withTestContext } from '../test.setup';
import { getRepoForLogin } from './accesspolicy';
import type { SystemRepository } from './repo';
import { getProjectSystemRepo } from './repo';

describe('ProjectMembership access policy fill', () => {
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
    systemRepo = await getProjectSystemRepo(randomUUID());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  async function createUser(project: Project): Promise<User> {
    return systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Test',
      lastName: 'User',
      project: createReference(project),
      meta: { project: project.id },
    });
  }

  test('Memberships saved without a policy get the Legacy policy', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });
      const createPolicy = (name: string): Promise<AccessPolicy> =>
        systemRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: project.id },
          name,
          resource: [{ resourceType: '*' }],
        });
      const practitionerPolicy = await createPolicy('Practitioner');
      const legacyPolicy = await createPolicy('Legacy');
      const explicitPolicy = await createPolicy('Explicit');
      const projectWithDefaults = await systemRepo.updateResource<Project>({
        ...project,
        defaultAccessPolicies: [
          { profileType: 'Practitioner', accessPolicy: createReference(practitionerPolicy) },
          { profileType: 'Legacy', accessPolicy: createReference(legacyPolicy) },
        ],
      });
      const adminMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(project),
        profile: { reference: 'Practitioner/' + randomUUID() },
        admin: true,
      });
      const repo = await getRepoForLogin(
        {
          login: { resourceType: 'Login' } as Login,
          membership: adminMembership,
          project: projectWithDefaults,
          userConfig: {} as UserConfiguration,
        },
        true
      );

      const practitioner = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });

      // Profile type defaults are chosen by the endpoints that create memberships, not the repository.
      // The filled-in policy passes the reference checks on project admin writes.
      const member = await repo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(await createUser(project)),
        profile: createReference(practitioner),
      });
      expect(member.accessPolicy?.reference).toBe(getReferenceString(legacyPolicy));

      // Removing the policy on update fills it in again
      const updated = await repo.updateResource<ProjectMembership>({ ...member, accessPolicy: undefined });
      expect(updated.accessPolicy?.reference).toBe(getReferenceString(legacyPolicy));

      const explicitMember = await repo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(await createUser(project)),
        profile: createReference(practitioner),
        accessPolicy: createReference(explicitPolicy),
      });
      expect(explicitMember.accessPolicy?.reference).toBe(getReferenceString(explicitPolicy));
    }));

  test('Memberships saved without a policy are allowed when the project has no Legacy policy', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Test Project' });
      const membership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        user: { reference: 'User/' + randomUUID() },
        project: createReference(project),
        profile: { reference: 'Practitioner/' + randomUUID() },
      });
      expect(membership.accessPolicy).toBeUndefined();
    }));
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, Operator } from '@medplum/core';
import type { AccessPolicy, Project, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { DatabaseMode, getDatabasePool } from '../../database';
import { buildAccessPolicy } from '../../fhir/accesspolicy';
import { getDefaultAccessPolicy } from '../../fhir/default-access-policies';
import { getShardSystemRepo, Repository } from '../../fhir/repo';
import { GLOBAL_SHARD_ID, PLACEHOLDER_SHARD_ID } from '../../fhir/sharding';
import { withTestContext } from '../../test.setup';
import { backfillLegacyAccessPolicy, findProjectsWithoutMembershipAccessPolicies } from './v60';

describe('Post-deploy migration v60', () => {
  const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);
  let client: PoolClient;

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
    client = await getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID).connect();
  });

  afterAll(async () => {
    client.release();
    await shutdownApp();
  });

  function createMembership(project: Project, details?: Partial<ProjectMembership>): Promise<ProjectMembership> {
    return systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      project: createReference(project),
      user: { reference: 'User/' + randomUUID() },
      profile: { reference: 'Practitioner/' + randomUUID() },
      ...details,
    });
  }

  test('Points memberships without a policy at a new Legacy policy, and keeps their access', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Legacy Project' });
      const scopedProject = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Scoped' });
      const policy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: 'Patient' }],
      });

      const unscoped = await createMembership(project);
      const unscopedAdmin = await createMembership(project, { admin: true });
      const withPolicy = await createMembership(project, { accessPolicy: createReference(policy) });
      const withAccess = await createMembership(project, { access: [{ policy: createReference(policy) }] });
      await createMembership(scopedProject, { accessPolicy: createReference(policy) });

      const projectIds = await findProjectsWithoutMembershipAccessPolicies(client);
      expect(projectIds).toContain(project.id);
      expect(projectIds).not.toContain(scopedProject.id);

      expect(await backfillLegacyAccessPolicy(client, project.id)).toBe(2);

      const updatedProject = await systemRepo.readResource<Project>('Project', project.id);
      const legacy = getDefaultAccessPolicy(updatedProject, 'Legacy');
      expect(legacy).toBeDefined();
      for (const membership of [unscoped, unscopedAdmin]) {
        const updated = await systemRepo.readResource<ProjectMembership>('ProjectMembership', membership.id as string);
        expect(updated.accessPolicy?.reference).toBe(legacy?.reference);
        // The Legacy policy grants exactly what no policy did
        expect((await buildAccessPolicy(updated)).resource).toStrictEqual(
          (await buildAccessPolicy(membership)).resource
        );
      }
      for (const membership of [withPolicy, withAccess]) {
        const unchanged = await systemRepo.readResource<ProjectMembership>(
          'ProjectMembership',
          membership.id as string
        );
        expect(unchanged.meta?.versionId).toBe(membership.meta?.versionId);
      }
      expect(await findProjectsWithoutMembershipAccessPolicies(client)).not.toContain(project.id);

      // New memberships without a policy get the Legacy policy when written, so running again changes nothing
      const later = await createMembership(project);
      expect(later.accessPolicy?.reference).toBe(legacy?.reference);
      expect(await backfillLegacyAccessPolicy(client, project.id)).toBe(0);
      const rereadProject = await systemRepo.readResource<Project>('Project', project.id);
      expect(rereadProject.defaultAccessPolicies?.filter((p) => p.profileType === 'Legacy')).toHaveLength(1);
    }));

  test('Retries when the project changes concurrently, keeping the concurrent change', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Before' });
      const membership = await createMembership(project);

      // The first attempt's Project update hits a real version conflict, which rolls back its transaction
      const updateResource = Repository.prototype.updateResource;
      let conflicted = false;
      const updateSpy = vi.spyOn(Repository.prototype, 'updateResource').mockImplementation(async function (
        this: Repository,
        resource,
        options
      ) {
        if (resource.resourceType === 'Project' && resource.id === project.id && !conflicted) {
          conflicted = true;
          await Reflect.apply(updateResource, systemRepo, [{ ...project, name: 'After' }]);
        }
        return Reflect.apply(updateResource, this, [resource, options]);
      });
      try {
        expect(await backfillLegacyAccessPolicy(client, project.id)).toBe(1);
      } finally {
        updateSpy.mockRestore();
      }

      const updatedProject = await systemRepo.readResource<Project>('Project', project.id);
      expect(updatedProject.name).toBe('After');
      const legacy = getDefaultAccessPolicy(updatedProject, 'Legacy');
      const updated = await systemRepo.readResource<ProjectMembership>('ProjectMembership', membership.id as string);
      expect(updated.accessPolicy?.reference).toBe(legacy?.reference);
      // The policy from the rolled-back attempt is gone
      const policies = await systemRepo.searchResources<AccessPolicy>({
        resourceType: 'AccessPolicy',
        filters: [{ code: '_project', operator: Operator.EQUALS, value: project.id }],
      });
      expect(policies.map((p) => `AccessPolicy/${p.id}`)).toStrictEqual([legacy?.reference]);
    }));
});

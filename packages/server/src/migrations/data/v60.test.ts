// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString, Operator } from '@medplum/core';
import type { AccessPolicy, Project, ProjectMembership, Resource } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import type { MockInstance } from 'vitest';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { buildAccessPolicy } from '../../fhir/accesspolicy';
import { getDefaultAccessPolicy } from '../../fhir/default-access-policies';
import { getShardSystemRepo, Repository } from '../../fhir/repo';
import { PLACEHOLDER_SHARD_ID } from '../../fhir/sharding';
import { withTestContext } from '../../test.setup';
import type { LegacyBackfillResult } from './v60';
import { backfillLegacyAccessPolicies } from './v60';

describe('Post-deploy migration v60', () => {
  const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);
  // Concurrent changes go through systemRepo, so the migration needs its own repository
  const migrationRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
  });

  afterAll(async () => {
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

  function backfill(...projects: Project[]): Promise<LegacyBackfillResult> {
    return backfillLegacyAccessPolicies(migrationRepo, [
      { code: 'project', operator: Operator.EQUALS, value: projects.map(getReferenceString).join(',') },
    ]);
  }

  // The first migration update of the resource hits a real version conflict with this change
  function changeConcurrently<T extends Resource>(original: WithId<T>, change: Partial<T>): MockInstance {
    const updateResource = Repository.prototype.updateResource;
    let changed = false;
    return vi.spyOn(Repository.prototype, 'updateResource').mockImplementation(async function (
      this: Repository,
      resource,
      options
    ) {
      if (resource.id === original.id && !changed) {
        changed = true;
        await Reflect.apply(updateResource, systemRepo, [{ ...original, ...change }]);
      }
      return Reflect.apply(updateResource, this, [resource, options]);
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

      expect(await backfill(project, scopedProject)).toStrictEqual({ projects: 1, memberships: 2, failed: 0 });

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

      // New memberships without a policy get the Legacy policy when written, so running again changes nothing
      const later = await createMembership(project);
      expect(later.accessPolicy?.reference).toBe(legacy?.reference);
      expect(await backfill(project, scopedProject)).toStrictEqual({ projects: 0, memberships: 0, failed: 0 });
      const rereadProject = await systemRepo.readResource<Project>('Project', project.id);
      expect(rereadProject.defaultAccessPolicies?.filter((p) => p.profileType === 'Legacy')).toHaveLength(1);
    }));

  test('Retries when the project changes concurrently, keeping the concurrent change', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Before' });
      const membership = await createMembership(project);

      const updateSpy = changeConcurrently(project, { name: 'After' });
      try {
        expect(await backfill(project)).toStrictEqual({ projects: 1, memberships: 1, failed: 0 });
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

  test('Uses a Legacy policy added concurrently', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Concurrent' });
      const membership = await createMembership(project);
      const concurrentPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: '*' }],
      });

      const updateSpy = changeConcurrently(project, {
        defaultAccessPolicies: [{ profileType: 'Legacy', accessPolicy: createReference(concurrentPolicy) }],
      });
      try {
        expect(await backfill(project)).toStrictEqual({ projects: 1, memberships: 1, failed: 0 });
      } finally {
        updateSpy.mockRestore();
      }

      const updatedProject = await systemRepo.readResource<Project>('Project', project.id);
      expect(updatedProject.defaultAccessPolicies?.filter((p) => p.profileType === 'Legacy')).toHaveLength(1);
      const updated = await systemRepo.readResource<ProjectMembership>('ProjectMembership', membership.id as string);
      expect(updated.accessPolicy?.reference).toBe(getReferenceString(concurrentPolicy));
    }));

  test('Keeps a policy given to the membership concurrently', () =>
    withTestContext(async () => {
      const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Concurrent' });
      const membership = (await createMembership(project)) as WithId<ProjectMembership>;
      const policy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: 'Patient' }],
      });

      const updateSpy = changeConcurrently(membership, { accessPolicy: createReference(policy) });
      try {
        expect(await backfill(project)).toStrictEqual({ projects: 1, memberships: 0, failed: 0 });
      } finally {
        updateSpy.mockRestore();
      }

      const updated = await systemRepo.readResource<ProjectMembership>('ProjectMembership', membership.id);
      expect(updated.accessPolicy?.reference).toBe(getReferenceString(policy));
    }));
});

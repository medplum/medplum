// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference } from '@medplum/core';
import type { AsyncJob, Project, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { withTestContext } from '../../test.setup';
import { migration } from './v62';

describe('Post-deploy migration v62', () => {
  const systemRepo = getShardSystemRepo(GLOBAL_SHARD_ID);

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  async function runMigration(): Promise<AsyncJob> {
    const asyncJob = await systemRepo.createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'accepted',
      dataVersion: 62,
      requestTime: new Date().toISOString(),
      request: '/admin/super/migrate',
    });
    const jobData = migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob });
    expect(await migration.run(systemRepo, undefined, jobData)).toBe('finished');
    return systemRepo.readResource<AsyncJob>('AsyncJob', asyncJob.id);
  }

  test('Allows memberships without an access policy written after v60 ran', () =>
    withTestContext(async () => {
      // 5.3 saved a membership without an access policy in a project that v60 did not change. The legacy setting
      // is only there to write the membership in this test.
      const project = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Written after v60',
        systemSetting: [{ name: 'legacyAllowNoAccessPolicy', valueBoolean: true }],
      });
      await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: { reference: `User/${randomUUID()}` },
        profile: { reference: `Practitioner/${randomUUID()}` },
      });
      await systemRepo.updateResource<Project>({ ...project, systemSetting: undefined });

      expect((await runMigration()).status).toBe('completed');
      const migrated = await systemRepo.readResource<Project>('Project', project.id);
      expect(migrated.systemSetting).toStrictEqual([{ name: 'legacyAllowNoAccessPolicy', valueBoolean: true }]);

      expect((await runMigration()).status).toBe('completed');
      expect((await systemRepo.readResource<Project>('Project', project.id)).meta?.versionId).toBe(
        migrated.meta?.versionId
      );
    }));
});

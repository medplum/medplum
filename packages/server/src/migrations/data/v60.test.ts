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
import { migration } from './v60';

describe('Post-deploy migration v60', () => {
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
      dataVersion: 60,
      requestTime: new Date().toISOString(),
      request: '/admin/super/migrate',
    });
    const jobData = migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob });
    expect(await migration.run(systemRepo, undefined, jobData)).toBe('finished');
    return systemRepo.readResource<AsyncJob>('AsyncJob', asyncJob.id);
  }

  async function createProjectWithMembership(
    name: string,
    membership: Partial<ProjectMembership>,
    systemSetting?: Project['systemSetting']
  ): Promise<Project> {
    // Memberships without an access policy are only writable while the project has the legacy setting
    const project = await systemRepo.createResource<Project>({
      resourceType: 'Project',
      name,
      systemSetting: [{ name: 'legacyAllowNoAccessPolicy', valueBoolean: true }],
    });
    await systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      project: createReference(project),
      user: { reference: `User/${randomUUID()}` },
      profile: { reference: `Practitioner/${randomUUID()}` },
      ...membership,
    });
    return systemRepo.updateResource<Project>({ ...project, systemSetting });
  }

  test('Allows memberships without an access policy only in projects that have them', () =>
    withTestContext(async () => {
      const policy = { reference: `AccessPolicy/${randomUUID()}` };
      const legacy = await createProjectWithMembership('Legacy', {}, [{ name: 'other', valueString: 'kept' }]);
      const scoped = await createProjectWithMembership('Scoped', { accessPolicy: policy });
      const scopedByAccess = await createProjectWithMembership('Scoped by access', { access: [{ policy }] });
      const optedOut = await createProjectWithMembership('Opted out', {}, [
        { name: 'legacyAllowNoAccessPolicy', valueBoolean: false },
      ]);

      expect((await runMigration()).status).toBe('completed');

      const read = (project: Project): Promise<Project> =>
        systemRepo.readResource<Project>('Project', project.id as string);
      expect((await read(legacy)).systemSetting).toStrictEqual([
        { name: 'other', valueString: 'kept' },
        { name: 'legacyAllowNoAccessPolicy', valueBoolean: true },
      ]);
      expect((await read(scoped)).systemSetting).toBeUndefined();
      expect((await read(scopedByAccess)).systemSetting).toBeUndefined();
      expect((await read(optedOut)).systemSetting).toStrictEqual([
        { name: 'legacyAllowNoAccessPolicy', valueBoolean: false },
      ]);

      // Safe to run again
      const version = (await read(legacy)).meta?.versionId;
      expect((await runMigration()).status).toBe('completed');
      expect((await read(legacy)).meta?.versionId).toBe(version);
    }));
});

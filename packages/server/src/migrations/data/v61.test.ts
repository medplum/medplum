// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AsyncJob, Project } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { withTestContext } from '../../test.setup';
import { writeLegacyDefaultPatientAccessPolicy } from './project-test-utils';
import { migration } from './v61';

describe('Post-deploy migration v61', () => {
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
      dataVersion: 61,
      requestTime: new Date().toISOString(),
      request: '/admin/super/migrate',
    });
    const jobData = migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob });
    expect(await migration.run(systemRepo, undefined, jobData)).toBe('finished');
    return systemRepo.readResource<AsyncJob>('AsyncJob', asyncJob.id);
  }

  test('Moves defaultPatientAccessPolicy written after v59 ran', () =>
    withTestContext(async () => {
      // A restored pre-5.3.0 Project, stored after v59 already ran
      const project = await writeLegacyDefaultPatientAccessPolicy(
        await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Restored after v59' }),
        { reference: 'AccessPolicy/' + randomUUID() }
      );

      expect((await runMigration()).status).toBe('completed');
      const migrated = await systemRepo.readResource<Project>('Project', project.id);
      expect(migrated).not.toHaveProperty('defaultPatientAccessPolicy');
      expect(migrated.defaultAccessPolicies).toStrictEqual([
        { profileType: 'Patient', accessPolicy: project.defaultPatientAccessPolicy },
      ]);

      expect((await runMigration()).status).toBe('completed');
      expect((await systemRepo.readResource<Project>('Project', project.id)).meta?.versionId).toBe(
        migrated.meta?.versionId
      );
    }));
});

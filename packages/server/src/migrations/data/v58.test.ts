// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AsyncJob, Organization, Patient } from '@medplum/fhirtypes';
import type { Queue } from 'bullmq';
import { DelayedError, Job } from 'bullmq';
import { randomUUID } from 'crypto';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { DatabaseMode, getDatabasePool } from '../../database';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { createTestProject, withTestContext } from '../../test.setup';
import { PostDeployMigrationQueueName } from '../../workers/post-deploy-migration';
import { queueRegistry } from '../../workers/utils';
import type { MigrationActionResult } from '../types';
import type { BackfillCheckpoint, BackfillOptions } from './lookup-table-project-id-backfill';
import { backfillLookupTableProjectId } from './lookup-table-project-id-backfill';
import type { CustomPostDeployMigrationJobData } from './types';
import { addressBackfillTarget, migration } from './v58';

async function runBackfill(shardId: string, options?: BackfillOptions): Promise<MigrationActionResult[]> {
  const client = await getDatabasePool(DatabaseMode.WRITER, shardId).connect();
  const results: MigrationActionResult[] = [];
  try {
    await backfillLookupTableProjectId(client, results, addressBackfillTarget, options);
  } finally {
    client.release();
  }
  return results;
}

async function clearProjectIds(shardId: string, ...resourceIds: string[]): Promise<void> {
  await getDatabasePool(DatabaseMode.WRITER, shardId).query(
    'UPDATE "Address" SET "projectId" = NULL WHERE "resourceId" = ANY($1::uuid[])',
    [resourceIds]
  );
}

async function getProjectIds(shardId: string, resourceId: string): Promise<(string | null)[]> {
  const result = await getDatabasePool(DatabaseMode.WRITER, shardId).query<{ projectId: string | null }>(
    'SELECT "projectId" FROM "Address" WHERE "resourceId" = $1',
    [resourceId]
  );
  return result.rows.map((row) => row.projectId);
}

describe('v58: backfill Address.projectId', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Sets missing and stale projectId from the resource table', () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ withRepo: true });
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        address: [{ line: [randomUUID()] }, { line: [randomUUID()] }],
      });
      const organization = await repo.createResource<Organization>({
        resourceType: 'Organization',
        address: [{ line: [randomUUID()] }],
      });

      const pool = getDatabasePool(DatabaseMode.WRITER, repo.shardId);
      await pool.query('UPDATE "Address" SET "projectId" = NULL WHERE "resourceId" = $1', [patient.id]);
      await pool.query('UPDATE "Address" SET "projectId" = $1 WHERE "resourceId" = $2', [
        randomUUID(),
        organization.id,
      ]);

      await runBackfill(repo.shardId, { delayBetweenBatches: 0 });

      const rows = await pool.query<{ resourceId: string; projectId: string }>(
        'SELECT "resourceId", "projectId" FROM "Address" WHERE "resourceId" = ANY($1::uuid[])',
        [[patient.id, organization.id]]
      );
      expect(rows.rows).toHaveLength(3);
      for (const row of rows.rows) {
        expect(row.projectId).toStrictEqual(project.id);
      }

      // Every row is now correct, so a rerun (e.g. after a failed job restarts from scratch) rewrites nothing
      const rerun = await runBackfill(repo.shardId, { delayBetweenBatches: 0 });
      expect(rerun.every((r) => r.updated === 0)).toBe(true);
    }));

  test('Resuming from the last checkpoint after an interruption backfills every row', () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ withRepo: true });
      const patientIds: string[] = [];
      for (let i = 0; i < 8; i++) {
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          address: [{ line: [randomUUID()] }],
        });
        patientIds.push(patient.id);
      }
      patientIds.sort();
      const organization = await repo.createResource<Organization>({
        resourceType: 'Organization',
        address: [{ line: [randomUUID()] }],
      });
      await clearProjectIds(repo.shardId, ...patientIds, organization.id);

      // Interrupt partway through Patient, as a shutdown would
      const midpoint = patientIds[3];
      const interruption = new Error('Interrupted');
      const checkpoints: BackfillCheckpoint[] = [];
      await expect(
        runBackfill(repo.shardId, {
          // At most 2 rows per batch, so the batch reaching the midpoint stops short of the last test Patient
          batchSize: 2,
          delayBetweenBatches: 0,
          onCheckpoint: async (checkpoint) => {
            checkpoints.push(checkpoint);
            if ('lastId' in checkpoint && checkpoint.resourceType === 'Patient' && checkpoint.lastId >= midpoint) {
              throw interruption;
            }
          },
        })
      ).rejects.toBe(interruption);

      const checkpoint = checkpoints.at(-1) as { resourceType: 'Patient'; lastId: string };
      const remaining = patientIds.filter((id) => id > checkpoint.lastId);
      expect(remaining.length).toBeGreaterThan(0);
      // A checkpoint is only reported once its batch has committed
      for (const id of patientIds.filter((id) => id <= checkpoint.lastId)) {
        expect(await getProjectIds(repo.shardId, id)).toStrictEqual([project.id]);
      }

      await runBackfill(repo.shardId, { checkpoint, delayBetweenBatches: 0 });
      for (const id of [...patientIds, organization.id]) {
        expect(await getProjectIds(repo.shardId, id)).toStrictEqual([project.id]);
      }
    }));

  test('Saves the checkpoint to job data and yields when the queue is closing', async () => {
    const systemRepo = getShardSystemRepo(GLOBAL_SHARD_ID);
    const asyncJob = await systemRepo.createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'accepted',
      dataVersion: 58,
      requestTime: new Date().toISOString(),
      request: 'data-migration-v58',
    });

    let job = {} as Job<CustomPostDeployMigrationJobData>;
    await withTestContext(async () => {
      // Resume at the last resource type, past every id, so the backfill finishes in one empty batch
      const jobData = {
        ...migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob }),
        addressBackfill: { resourceType: 'Organization', lastId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
      };
      job = new Job({} as Queue, 'PostDeployMigrationJobData', jobData);
      // The Job class is mocked, so its fields have to be set by hand
      job.data = jobData;
      job.token = 'some-token';
      Object.assign(job, { queueName: PostDeployMigrationQueueName });
    });

    const isClosingSpy = vi.spyOn(queueRegistry, 'isClosing').mockReturnValue(true);
    try {
      await expect(migration.run(systemRepo, job, job.data)).rejects.toBeInstanceOf(DelayedError);
    } finally {
      isClosingSpy.mockRestore();
    }

    expect(job.updateData).toHaveBeenCalledWith({ ...job.data, addressBackfill: { done: true } });
  });
});

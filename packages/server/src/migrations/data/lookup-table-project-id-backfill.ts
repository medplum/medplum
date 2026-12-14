// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { sleep } from '@medplum/core';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { globalLogger } from '../../logger';
import { moveToDelayedAndThrow, queueRegistry } from '../../workers/utils';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigrationJobData } from './types';

export interface LookupTableProjectIdBackfillTarget {
  /** Lookup table whose rows receive their resource's `projectId`. */
  readonly tableName: string;
  /** Resource tables scanned in order; checkpoints name one of these. */
  readonly resourceTypes: readonly string[];
}

const minId = '00000000-0000-0000-0000-000000000000';

/** Where to resume the backfill: after `lastId` in one resource type's table, or past the end of all of them. */
export type BackfillCheckpoint = { readonly resourceType: string; readonly lastId: string } | { readonly done: true };

export interface BackfillOptions {
  /** Resources scanned per statement. Bounds how long any single row lock is held. */
  readonly batchSize?: number;
  /** Milliseconds to pause between batches, giving replicas and autovacuum time to keep up with the rewrite. */
  readonly delayBetweenBatches?: number;
  /** Log progress each time this many more resources of a type have been scanned. */
  readonly progressLogThreshold?: number;
  /** Resume from a checkpoint previously passed to `onCheckpoint`. */
  readonly checkpoint?: BackfillCheckpoint;
  /** Called after each batch with the checkpoint to resume from if the backfill is interrupted. */
  readonly onCheckpoint?: (checkpoint: BackfillCheckpoint) => Promise<void>;
}

const defaultOptions: Required<Pick<BackfillOptions, 'batchSize' | 'delayBetweenBatches' | 'progressLogThreshold'>> = {
  batchSize: 5000,
  delayBetweenBatches: 100,
  progressLogThreshold: 100_000,
};

interface BatchResult {
  readonly maxId: string | null;
  readonly scanned: number;
  readonly updated: number;
}

/**
 * Runs one backfill batch in its own READ COMMITTED transaction.
 *
 * Pool connections default to REPEATABLE READ, where a concurrent resource write that rewrites a batch's
 * lookup rows fails the whole statement; READ COMMITTED skips those rows, whose replacements already carry
 * the right `projectId`.
 * @param client - The database client.
 * @param sql - The batch statement.
 * @param params - The batch statement parameters.
 * @returns The batch result.
 */
async function runBatch(client: PoolClient, sql: string, params: unknown[]): Promise<BatchResult> {
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    const result = await client.query<BatchResult>(sql, params);
    await client.query('COMMIT');
    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

/**
 * Copies each resource's `projectId` onto each lookup row, covering rows written before the column existed.
 *
 * Paginates by resource `id` so each batch is a primary key range scan joined to the lookup table via its `resourceId`
 * index, rather than re-selecting `projectId IS NULL` rows each pass, which is not indexed and would rescan the table.
 * Matches on `IS DISTINCT FROM` so stale values are corrected too, and re-running is safe.
 * @param client - The database client.
 * @param results - The list of action results to push operations performed.
 * @param target - The lookup table and the resource tables whose rows it indexes.
 * @param options - Batching, pacing, logging, and checkpointing overrides.
 */
export async function backfillLookupTableProjectId(
  client: PoolClient,
  results: MigrationActionResult[],
  target: LookupTableProjectIdBackfillTarget,
  options?: BackfillOptions
): Promise<void> {
  const { tableName, resourceTypes } = target;
  const { batchSize, delayBetweenBatches, progressLogThreshold, checkpoint, onCheckpoint } = {
    ...defaultOptions,
    ...options,
  };

  // A non-positive batch size would scan nothing, and either loop forever or mark the backfill done without running it
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`Invalid ${tableName}.projectId backfill batch size: ${batchSize}`);
  }

  if (checkpoint && 'done' in checkpoint) {
    results.push({ name: `Backfill ${tableName}.projectId`, durationMs: 0, skipped: 'Already completed' });
    return;
  }

  const startIndex = checkpoint ? resourceTypes.indexOf(checkpoint.resourceType) : 0;
  if (startIndex < 0) {
    throw new Error(`Invalid ${tableName}.projectId backfill checkpoint: ${JSON.stringify(checkpoint)}`);
  }
  if (checkpoint) {
    globalLogger.info(`Resuming ${tableName}.projectId backfill`, checkpoint);
  }

  for (let i = startIndex; i < resourceTypes.length; i++) {
    const resourceType = resourceTypes[i];
    const start = Date.now();
    const sql = `
      WITH batch AS (
        SELECT id, "projectId"
        FROM "${resourceType}"
        WHERE id > $1
        ORDER BY id
        LIMIT $2
      ), updated AS (
        UPDATE "${tableName}" h
        SET "projectId" = b."projectId"
        FROM batch b
        WHERE h."resourceId" = b.id
          AND h."projectId" IS DISTINCT FROM b."projectId"
        RETURNING 1
      )
      SELECT
        (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS "maxId",
        (SELECT count(*)::int FROM batch) AS "scanned",
        (SELECT count(*)::int FROM updated) AS "updated"`;

    let lastId = i === startIndex && checkpoint ? checkpoint.lastId : minId;
    let scanned = 0;
    let updated = 0;
    let hasMore = true;
    while (hasMore) {
      const row = await runBatch(client, sql, [lastId, batchSize]);
      // A partial batch means the end of the table was reached
      hasMore = row.scanned === batchSize;

      if (row.scanned > 0) {
        // Canonical lowercase UUID strings sort in the same order as Postgres uuids
        if (!row.maxId || row.maxId <= lastId) {
          throw new Error(`${tableName}.projectId backfill made no progress on ${resourceType} past ${lastId}`);
        }
        lastId = row.maxId;
        scanned += row.scanned;
        updated += row.updated;

        if (Math.floor(scanned / progressLogThreshold) !== Math.floor((scanned - row.scanned) / progressLogThreshold)) {
          globalLogger.info(`${tableName}.projectId backfill in progress`, {
            resourceType,
            lastId,
            scanned,
            updated,
            durationMs: Date.now() - start,
          });
        }
      }

      if (hasMore) {
        await onCheckpoint?.({ resourceType, lastId });
        if (delayBetweenBatches > 0) {
          await sleep(delayBetweenBatches);
        }
      }
    }

    const durationMs = Date.now() - start;
    globalLogger.info(`${tableName}.projectId backfill completed`, { resourceType, scanned, updated, durationMs });
    results.push({
      name: `Backfill ${tableName}.projectId from ${resourceType}`,
      durationMs,
      scanned,
      updated,
    });

    const nextResourceType = resourceTypes[i + 1];
    await onCheckpoint?.(nextResourceType ? { resourceType: nextResourceType, lastId: minId } : { done: true });
  }
}

/**
 * Runs the backfill as part of a post-deploy migration job, resuming from and saving its checkpoint in job data.
 * @param client - The database client.
 * @param results - The list of action results to push operations performed.
 * @param target - The lookup table and the resource tables whose rows it indexes.
 * @param job - The BullMQ job, if the migration is running through BullMQ.
 * @param jobData - The job data holding any previously saved checkpoint.
 * @param checkpointKey - The job data key the checkpoint is saved under.
 */
export async function backfillLookupTableProjectIdForJob(
  client: PoolClient,
  results: MigrationActionResult[],
  target: LookupTableProjectIdBackfillTarget,
  job: Job<CustomPostDeployMigrationJobData> | undefined,
  jobData: CustomPostDeployMigrationJobData,
  checkpointKey: string
): Promise<void> {
  await backfillLookupTableProjectId(client, results, target, {
    checkpoint: (jobData as unknown as Record<string, BackfillCheckpoint | undefined>)[checkpointKey],
    onCheckpoint: async (checkpoint) => {
      if (!job) {
        return;
      }
      // Saved to the job so a re-queued or stalled job resumes from here instead of rescanning every table
      await job.updateData({ ...job.data, [checkpointKey]: checkpoint });
      if (queueRegistry.isClosing(job.queueName)) {
        await moveToDelayedAndThrow(job, `${target.tableName}.projectId backfill delayed since queue is closing`);
      }
    },
  });
}

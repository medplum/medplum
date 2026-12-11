// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import * as fns from '../migrate-functions';
import type { MigrationActionResult } from '../types';
import type { LookupTableProjectIdBackfillTarget } from './lookup-table-project-id-backfill';
import { backfillLookupTableProjectIdForJob } from './lookup-table-project-id-backfill';
import type { CustomPostDeployMigration, CustomPostDeployMigrationJobData } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

const humanNameTarget = {
  tableName: 'HumanName',
  resourceTypes: ['Patient', 'Person', 'Practitioner', 'RelatedPerson'],
} as const satisfies LookupTableProjectIdBackfillTarget;

// prettier-ignore
async function callback(client: PoolClient, results: MigrationActionResult[], job: Job<CustomPostDeployMigrationJobData> | undefined, jobData: CustomPostDeployMigrationJobData): Promise<void> {
  // Backfill before building the indexes, so the rewrite doesn't have to maintain them
  await backfillLookupTableProjectIdForJob(client, results, humanNameTarget, job, jobData, 'humanNameBackfill');

  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_name_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_name_idx" ON "HumanName" ("projectId", "name")`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_given_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_given_idx" ON "HumanName" ("projectId", "given")`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_family_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_family_idx" ON "HumanName" ("projectId", "family")`);

  // A multicolumn GIN index serves conditions on any subset of its columns, so each scoped index replaces its unscoped one
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_nameTrgm_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_nameTrgm_idx" ON "HumanName" USING gin ("projectId", name gin_trgm_ops)`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_nameTrgm_idx"`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_givenTrgm_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_givenTrgm_idx" ON "HumanName" USING gin ("projectId", given gin_trgm_ops)`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_givenTrgm_idx"`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_familyTrgm_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_familyTrgm_idx" ON "HumanName" USING gin ("projectId", family gin_trgm_ops)`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_familyTrgm_idx"`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_name_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_name_idx_tsv" ON "HumanName" USING gin ("projectId", to_tsvector('simple'::regconfig, name))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_name_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_given_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_given_idx_tsv" ON "HumanName" USING gin ("projectId", to_tsvector('simple'::regconfig, given))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_given_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'HumanName_projectId_family_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "HumanName_projectId_family_idx_tsv" ON "HumanName" USING gin ("projectId", to_tsvector('simple'::regconfig, family))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "HumanName_family_idx_tsv"`);
}

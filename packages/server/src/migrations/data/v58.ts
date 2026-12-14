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

export const addressBackfillTarget = {
  tableName: 'Address',
  resourceTypes: ['Patient', 'Person', 'Practitioner', 'RelatedPerson', 'InsurancePlan', 'Location', 'Organization'],
} as const satisfies LookupTableProjectIdBackfillTarget;

// prettier-ignore
async function callback(client: PoolClient, results: MigrationActionResult[], job: Job<CustomPostDeployMigrationJobData> | undefined, jobData: CustomPostDeployMigrationJobData): Promise<void> {
  // Backfill before building the indexes, so the rewrite doesn't have to maintain them
  await backfillLookupTableProjectIdForJob(client, results, addressBackfillTarget, job, jobData, 'addressBackfill');

  await fns.idempotentCreateIndex(client, results, 'Address_projectId_address_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_address_idx" ON "Address" ("projectId", "address")`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_city_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_city_idx" ON "Address" ("projectId", "city")`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_country_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_country_idx" ON "Address" ("projectId", "country")`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_postalCode_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_postalCode_idx" ON "Address" ("projectId", "postalCode")`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_state_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_state_idx" ON "Address" ("projectId", "state")`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_use_idx', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_use_idx" ON "Address" ("projectId", "use")`);

  // A multicolumn GIN index serves conditions on any subset of its columns, so each scoped index replaces its unscoped one
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_address_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_address_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, address))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_address_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_postalCode_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_postalCode_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, "postalCode"))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_postalCode_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_city_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_city_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, city))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_city_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_use_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_use_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, use))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_use_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_country_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_country_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, country))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_country_idx_tsv"`);
  await fns.idempotentCreateIndex(client, results, 'Address_projectId_state_idx_tsv', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Address_projectId_state_idx_tsv" ON "Address" USING gin ("projectId", to_tsvector('simple'::regconfig, state))`);
  await fns.query(client, results, `DROP INDEX CONCURRENTLY IF EXISTS "Address_state_idx_tsv"`);
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  createReference,
  isGone,
  isNotFound,
  normalizeErrorString,
  OperationOutcomeError,
  preconditionFailed,
} from '@medplum/core';
import { getDefinitionResource } from '@medplum/definitions';
import type { AccessPolicy, CodeSystem, Project, ProjectMembership, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { NIL } from 'uuid';
import { buildLegacyAccessPolicy, getDefaultAccessPolicy, hasAccessPolicy } from '../../fhir/default-access-policies';
import { replaceBaseTerminologyResource } from '../../fhir/operations/rebuild-base-definitions';
import type { SystemRepository } from '../../fhir/repo';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { globalLogger } from '../../logger';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration, CustomPostDeployMigrationJobData } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  // A new server seeds the Legacy code and gives every membership it creates an access policy
  prepareJobData: (ctx) => ({ ...prepareCustomMigrationJobData(ctx), skipInFirstBootMode: true }),
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

const PROFILE_TYPE_CODE_SYSTEM = 'https://medplum.com/fhir/CodeSystem/project-membership-profile-type';
const BATCH_SIZE = 500;
const MAX_ATTEMPTS = 3;

// The `accessPolicy` column indexes `ProjectMembership.accessPolicy | ProjectMembership.access.policy`
const WITHOUT_ACCESS_POLICY = `"deleted" = false AND ("accessPolicy" IS NULL OR "accessPolicy" = '{}')`;

/**
 * Returns the system repository the migration writes with.
 * It uses the connection pool rather than borrowing the migration's database client: a failed transaction gives up a
 * borrowed connection, so the repository could neither retry a transaction that hit a concurrent change nor carry on
 * with the next project. The migration's client is only used for the read-only scans.
 * @param shardId - The shard to write to.
 * @returns The system repository.
 */
function getMigrationRepo(shardId: string): SystemRepository {
  return getShardSystemRepo(shardId, undefined, {
    // Server bookkeeping, not a change made by the project: don't trigger its subscriptions or bots
    skipBackgroundJobs: true,
    // Loose validation: the change only adds an access policy reference, so strict mode could only fail on
    // pre-existing issues in projects that were written without strict mode
    strictMode: false,
  });
}

async function callback(
  client: PoolClient,
  results: MigrationActionResult[],
  _job: Job<CustomPostDeployMigrationJobData> | undefined,
  jobData: CustomPostDeployMigrationJobData
): Promise<void> {
  const shardId = jobData.target.shardId;

  // Every shard has its own copy of the base terminology.
  // Load the Legacy code before any Project uses it, so projects that validate terminology can still update theirs.
  let start = Date.now();
  await replaceBaseTerminologyResource(
    getMigrationRepo(shardId),
    getDefinitionResource<CodeSystem>('fhir/r4/valuesets-medplum.json', 'CodeSystem', PROFILE_TYPE_CODE_SYSTEM)
  );
  results.push({ name: 'rebuildProfileTypeCodeSystem', durationMs: Date.now() - start });

  // Project and ProjectMembership live on the global shard
  if (shardId !== GLOBAL_SHARD_ID) {
    return;
  }

  start = Date.now();
  const projectIds = await findProjectsWithoutMembershipAccessPolicies(client);
  let memberships = 0;
  let failed = 0;
  for (const projectId of projectIds) {
    try {
      memberships += await backfillLegacyAccessPolicy(client, projectId);
    } catch (err) {
      failed++;
      globalLogger.error('Failed to backfill Legacy access policy', {
        projectId,
        error: normalizeErrorString(err),
      });
    }
  }
  results.push({
    name: 'backfillLegacyAccessPolicies',
    durationMs: Date.now() - start,
    projects: projectIds.length,
    memberships,
    failed,
  });

  if (failed) {
    throw new Error(`Failed to backfill Legacy access policy on ${failed} project(s)`);
  }
}

/**
 * Returns the IDs of projects with at least one membership that has no access policy.
 * @param client - A global shard database client.
 * @returns The project IDs.
 */
export async function findProjectsWithoutMembershipAccessPolicies(client: PoolClient): Promise<string[]> {
  const result = await client.query<{ projectId: string }>(
    `SELECT DISTINCT "projectId" FROM "ProjectMembership" WHERE "projectId" IS NOT NULL AND ${WITHOUT_ACCESS_POLICY}`
  );
  return result.rows.map((row) => row.projectId);
}

/**
 * Points every membership in the project that has no access policy at the project's `Legacy` access policy,
 * creating the policy first if the project doesn't have one. Safe to run again.
 * @param client - A global shard database client.
 * @param projectId - The project ID.
 * @returns The number of memberships updated.
 */
export async function backfillLegacyAccessPolicy(client: PoolClient, projectId: string): Promise<number> {
  const repo = getMigrationRepo(GLOBAL_SHARD_ID);
  const project = await readIfExists<Project>(repo, 'Project', projectId);
  if (!project) {
    globalLogger.warn('Skipping memberships of missing project', { projectId });
    return 0;
  }

  let accessPolicy: Reference<AccessPolicy> | undefined;
  let count = 0;
  let lastId: string = NIL;
  for (;;) {
    const { rows } = await client.query<{ id: string }>(
      `SELECT "id" FROM "ProjectMembership" WHERE "projectId" = $1 AND ${WITHOUT_ACCESS_POLICY} AND "id" > $2 ORDER BY "id" LIMIT $3`,
      [projectId, lastId, BATCH_SIZE]
    );
    for (const { id } of rows) {
      const membership = await readIfExists<ProjectMembership>(repo, 'ProjectMembership', id);
      if (!membership || hasAccessPolicy(membership)) {
        continue;
      }
      accessPolicy ??= await getOrCreateLegacyAccessPolicy(repo, project);
      await repo.updateResource<ProjectMembership>({ ...membership, accessPolicy });
      count++;
    }
    if (rows.length < BATCH_SIZE) {
      return count;
    }
    lastId = rows[rows.length - 1].id;
  }
}

/**
 * Returns the project's `Legacy` access policy, creating it and the project's `Legacy` entry if needed.
 * Retries when the project changes concurrently.
 * @param repo - The global shard system repository.
 * @param project - The project.
 * @returns The `Legacy` access policy reference.
 */
async function getOrCreateLegacyAccessPolicy(
  repo: SystemRepository,
  project: WithId<Project>
): Promise<Reference<AccessPolicy>> {
  let current = project;
  for (let attempt = 1; ; attempt++) {
    const existing = getDefaultAccessPolicy(current, 'Legacy');
    if (existing) {
      return existing;
    }
    try {
      return await repo.withTransaction(
        async (txRepo) => {
          const accessPolicy = await txRepo.createResource<AccessPolicy>({
            ...buildLegacyAccessPolicy(),
            resourceType: 'AccessPolicy',
            meta: { project: current.id },
          });
          const reference = createReference(accessPolicy);
          await txRepo.updateResource<Project>(
            {
              ...current,
              defaultAccessPolicies: [
                ...(current.defaultAccessPolicies ?? []),
                { profileType: 'Legacy', accessPolicy: reference },
              ],
            },
            { ifMatch: current.meta?.versionId }
          );
          return reference;
        },
        { resourceTypes: ['AccessPolicy', 'Project'], source: 'v60.getOrCreateLegacyAccessPolicy' }
      );
    } catch (err) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !(err instanceof OperationOutcomeError && err.outcome.id === preconditionFailed.id)
      ) {
        throw err;
      }
      current = await repo.readResource<Project>('Project', current.id);
    }
  }
}

async function readIfExists<T extends Project | ProjectMembership>(
  repo: SystemRepository,
  resourceType: T['resourceType'],
  id: string
): Promise<WithId<T> | undefined> {
  try {
    return await repo.readResource<T>(resourceType, id);
  } catch (err) {
    if (err instanceof OperationOutcomeError && (isNotFound(err.outcome) || isGone(err.outcome))) {
      return undefined;
    }
    throw err;
  }
}

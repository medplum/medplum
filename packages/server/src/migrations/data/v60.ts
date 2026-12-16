// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  getReferenceString,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  preconditionFailed,
} from '@medplum/core';
import type { AccessPolicy, Project, ProjectMembership, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { buildLegacyAccessPolicy, getDefaultAccessPolicy, hasAccessPolicy } from '../../fhir/default-access-policies';
import type { SystemRepository } from '../../fhir/repo';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { globalLogger } from '../../logger';
import { rebuildR4ValueSets } from '../../seeds/valuesets';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration, CustomPostDeployMigrationJobData } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  // A new server seeds the Legacy code and gives every membership it creates an access policy
  prepareJobData: (ctx) => ({ ...prepareCustomMigrationJobData(ctx), skipInFirstBootMode: true }),
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

const MAX_ATTEMPTS = 3;

async function callback(
  _client: PoolClient,
  results: MigrationActionResult[],
  _job: Job<CustomPostDeployMigrationJobData> | undefined,
  jobData: CustomPostDeployMigrationJobData
): Promise<void> {
  const shardId = jobData.target.shardId;

  // Uses the connection pool rather than borrowing the migration's client: a failed transaction gives up a borrowed
  // connection, so the repository could neither retry a transaction that hit a concurrent change nor carry on with the
  // next project.
  const repo = getShardSystemRepo(shardId, undefined, {
    // Server bookkeeping, not a change made by the project: don't trigger its subscriptions or bots
    skipBackgroundJobs: true,
    // Loose validation: the change only adds an access policy reference, so strict mode could only fail on
    // pre-existing issues in projects that were written without strict mode
    strictMode: false,
  });

  // Every shard has its own copy of the base terminology.
  // Load the Legacy code before any Project uses it, so projects that validate terminology can still update theirs.
  let start = Date.now();
  await rebuildR4ValueSets(repo);
  results.push({ name: 'rebuildR4ValueSets', durationMs: Date.now() - start });

  // Project and ProjectMembership live on the global shard
  if (shardId !== GLOBAL_SHARD_ID) {
    return;
  }

  start = Date.now();
  let projects = 0;
  let memberships = 0;
  let failed = 0;
  await repo.processAllResources<Project>(
    {
      resourceType: 'Project',
      count: DEFAULT_MAX_SEARCH_COUNT,
      // Adding a Legacy policy gives a project a later lastUpdated, which would bring it back into the cursor
      filters: [{ code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: new Date(start).toISOString() }],
      sortRules: [{ code: '_lastUpdated' }],
    },
    async (project) => {
      try {
        const count = await backfillLegacyAccessPolicy(repo, project);
        if (count) {
          projects++;
          memberships += count;
        }
      } catch (err) {
        failed++;
        globalLogger.error('Failed to backfill Legacy access policy', {
          projectId: project.id,
          error: normalizeErrorString(err),
        });
      }
    }
  );
  results.push({
    name: 'backfillLegacyAccessPolicies',
    durationMs: Date.now() - start,
    projects,
    memberships,
    failed,
  });

  if (failed) {
    throw new Error(`Failed to backfill Legacy access policy on ${failed} project(s)`);
  }
}

/**
 * Points every membership in the project that has no access policy at the project's `Legacy` access policy,
 * creating the policy first if the project doesn't have one. Safe to run again.
 * @param repo - The global shard system repository.
 * @param project - The project.
 * @returns The number of memberships updated.
 */
export async function backfillLegacyAccessPolicy(repo: SystemRepository, project: WithId<Project>): Promise<number> {
  let accessPolicy: Reference<AccessPolicy> | undefined;
  let count = 0;
  await repo.processAllResources<ProjectMembership>(
    {
      resourceType: 'ProjectMembership',
      count: DEFAULT_MAX_SEARCH_COUNT,
      filters: [
        { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) },
        // Updated memberships get a later lastUpdated, which would bring them back into the cursor
        { code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: new Date().toISOString() },
      ],
      sortRules: [{ code: '_lastUpdated' }],
    },
    async (membership) => {
      if (hasAccessPolicy(membership)) {
        return;
      }
      accessPolicy ??= await getOrCreateLegacyAccessPolicy(repo, project);
      await repo.updateResource<ProjectMembership>(
        { ...membership, accessPolicy },
        { ifMatch: membership.meta?.versionId }
      );
      count++;
    }
  );
  return count;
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
  const existing = getDefaultAccessPolicy(project, 'Legacy');
  if (existing) {
    return existing;
  }

  let current = project;
  for (let attempt = 1; ; attempt++) {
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

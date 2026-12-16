// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, WithId } from '@medplum/core';
import {
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  preconditionFailed,
  resolveId,
} from '@medplum/core';
import { getDefinitionResource } from '@medplum/definitions';
import type { AccessPolicy, CodeSystem, Project, ProjectMembership, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { buildLegacyAccessPolicy, getDefaultAccessPolicy, hasAccessPolicy } from '../../fhir/default-access-policies';
import { replaceBaseTerminologyResource } from '../../fhir/operations/rebuild-base-definitions';
import type { SystemRepository } from '../../fhir/repo';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { globalLogger } from '../../logger';
import { readIfPresent } from '../../util/not-found';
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
  await replaceBaseTerminologyResource(
    repo,
    getDefinitionResource<CodeSystem>('fhir/r4/valuesets-medplum.json', 'CodeSystem', PROFILE_TYPE_CODE_SYSTEM)
  );
  results.push({ name: 'rebuildProfileTypeCodeSystem', durationMs: Date.now() - start });

  // Project and ProjectMembership live on the global shard
  if (shardId !== GLOBAL_SHARD_ID) {
    return;
  }

  start = Date.now();
  const { projects, memberships, failed } = await backfillLegacyAccessPolicies(repo);
  results.push({ name: 'backfillLegacyAccessPolicies', durationMs: Date.now() - start, projects, memberships, failed });

  if (failed) {
    throw new Error(`Failed to backfill Legacy access policy on ${failed} project(s)`);
  }
}

export interface LegacyBackfillResult {
  /** Projects that had memberships without a policy. */
  projects: number;
  /** Memberships updated. */
  memberships: number;
  /** Projects that failed. */
  failed: number;
}

/**
 * Points every membership that has no access policy at its project's `Legacy` access policy, creating the policy
 * first if the project doesn't have one. Safe to run again.
 *
 * A membership that fails is logged, and the rest of its project is skipped.
 * @param repo - The global shard system repository.
 * @param filters - Narrows the memberships to backfill, e.g. to some projects.
 * @returns The counts of projects and memberships.
 */
export async function backfillLegacyAccessPolicies(
  repo: SystemRepository,
  filters: Filter[] = []
): Promise<LegacyBackfillResult> {
  // Undefined for a project that no longer exists
  const legacyPolicies = new Map<string, Reference<AccessPolicy> | undefined>();
  const failedProjects = new Set<string>();
  let memberships = 0;
  // A membership leaves the results once it has a policy, so no `_lastUpdated` bound is needed: one written during
  // the scan still without a policy comes back at the end of the cursor
  await repo.processAllResources<ProjectMembership>(
    {
      resourceType: 'ProjectMembership',
      count: DEFAULT_MAX_SEARCH_COUNT,
      filters: [{ code: 'access-policy', operator: Operator.MISSING, value: 'true' }, ...filters],
      sortRules: [{ code: '_lastUpdated' }],
    },
    async (membership) => {
      const projectId = resolveId(membership.project) as string;
      if (hasAccessPolicy(membership) || failedProjects.has(projectId)) {
        return;
      }
      try {
        if (!legacyPolicies.has(projectId)) {
          const project = await readIfPresent(() => repo.readResource<Project>('Project', projectId));
          if (!project) {
            globalLogger.warn('Skipping memberships of missing project', { projectId });
          }
          legacyPolicies.set(projectId, project && (await getOrCreateLegacyAccessPolicy(repo, project)));
        }
        const accessPolicy = legacyPolicies.get(projectId);
        if (accessPolicy && (await setMembershipAccessPolicy(repo, membership, accessPolicy))) {
          memberships++;
        }
      } catch (err) {
        failedProjects.add(projectId);
        globalLogger.error('Failed to backfill Legacy access policy', {
          projectId,
          membershipId: membership.id,
          error: normalizeErrorString(err),
        });
      }
    }
  );
  return { projects: legacyPolicies.size, memberships, failed: failedProjects.size };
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

/**
 * Points the membership at the access policy. Retries when the membership changes concurrently, unless the change
 * gave it a policy or deleted it.
 * @param repo - The global shard system repository.
 * @param membership - The membership, without an access policy.
 * @param accessPolicy - The project's `Legacy` access policy.
 * @returns True if the membership was updated.
 */
async function setMembershipAccessPolicy(
  repo: SystemRepository,
  membership: WithId<ProjectMembership>,
  accessPolicy: Reference<AccessPolicy>
): Promise<boolean> {
  let current = membership;
  for (let attempt = 1; ; attempt++) {
    try {
      await repo.updateResource<ProjectMembership>({ ...current, accessPolicy }, { ifMatch: current.meta?.versionId });
      return true;
    } catch (err) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !(err instanceof OperationOutcomeError && err.outcome.id === preconditionFailed.id)
      ) {
        throw err;
      }
      const reread = await readIfPresent(() => repo.readResource<ProjectMembership>('ProjectMembership', current.id));
      if (!reread || hasAccessPolicy(reread)) {
        return false;
      }
      current = reread;
    }
  }
}

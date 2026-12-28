// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  DEFAULT_MAX_SEARCH_COUNT,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  preconditionFailed,
  resolveId,
} from '@medplum/core';
import type { Project, ProjectMembership } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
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
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

const MAX_ATTEMPTS = 3;

// Sets the legacyAllowNoAccessPolicy system setting on every project with a membership that has no access policy,
// so those projects keep working when v6 requires an access policy on every membership (#11361)
async function callback(
  _client: PoolClient,
  results: MigrationActionResult[],
  _job: Job<CustomPostDeployMigrationJobData> | undefined,
  jobData: CustomPostDeployMigrationJobData
): Promise<void> {
  if (jobData.target.shardId !== GLOBAL_SHARD_ID) {
    return;
  }

  // Pooled rather than borrowed: a failed transaction on a borrowed connection breaks every later write through it.
  // Loose validation: strict mode could only fail on pre-existing issues in projects written without it.
  const repo = getShardSystemRepo(GLOBAL_SHARD_ID, undefined, { skipBackgroundJobs: true, strictMode: false });

  const start = Date.now();
  const projectIds = new Set<string>();
  await repo.processAllResources<ProjectMembership>(
    {
      resourceType: 'ProjectMembership',
      count: DEFAULT_MAX_SEARCH_COUNT,
      filters: [{ code: 'access-policy', operator: Operator.MISSING, value: 'true' }],
      // Cursor paging: offset paging stops at 10,000 results
      sortRules: [{ code: '_lastUpdated', descending: false }],
    },
    async (membership) => {
      projectIds.add(resolveId(membership.project) as string);
    }
  );

  let migrated = 0;
  let failed = 0;
  for (const projectId of projectIds) {
    try {
      if (await allowNoAccessPolicy(repo, projectId)) {
        migrated++;
      }
    } catch (err) {
      failed++;
      globalLogger.error('Failed to set legacyAllowNoAccessPolicy', { projectId, error: normalizeErrorString(err) });
    }
  }
  results.push({ name: 'allowNoAccessPolicy', durationMs: Date.now() - start, migrated, failed });

  if (failed) {
    throw new Error(`Failed to set legacyAllowNoAccessPolicy on ${failed} project(s)`);
  }
}

/**
 * Adds `legacyAllowNoAccessPolicy` to the project's system settings, unless the project already has an entry for it
 * (a super admin may have set it to false).
 * Retries when the project changes concurrently.
 * @param repo - The global shard system repository.
 * @param projectId - The ID of the project to update.
 * @returns True if the project was updated.
 */
export async function allowNoAccessPolicy(repo: SystemRepository, projectId: string): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const project = await readIfPresent(() => repo.readResource<Project>('Project', projectId));
    if (!project || project.systemSetting?.some((s) => s.name === 'legacyAllowNoAccessPolicy')) {
      return false;
    }
    try {
      await repo.updateResource<Project>(
        {
          ...project,
          systemSetting: [...(project.systemSetting ?? []), { name: 'legacyAllowNoAccessPolicy', valueBoolean: true }],
        },
        { ifMatch: project.meta?.versionId }
      );
      return true;
    } catch (err) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !(err instanceof OperationOutcomeError && err.outcome.id === preconditionFailed.id)
      ) {
        throw err;
      }
    }
  }
}

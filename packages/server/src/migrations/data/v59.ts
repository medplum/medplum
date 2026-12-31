// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  DEFAULT_MAX_SEARCH_COUNT,
  isGone,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
  preconditionFailed,
} from '@medplum/core';
import type { AccessPolicy, Project, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import type { PoolClient } from 'pg';
import { getDefaultAccessPolicy } from '../../fhir/default-access-policies';
import type { SystemRepository } from '../../fhir/repo';
import { getShardSystemRepo } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { globalLogger } from '../../logger';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration, CustomPostDeployMigrationJobData } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

// Typed locally so this still compiles once 6.0.0 removes the field, which reruns this migration
type LegacyProject = WithId<Project> & { defaultPatientAccessPolicy?: Reference<AccessPolicy> };

const MAX_ATTEMPTS = 3;

// Moves the deprecated Project.defaultPatientAccessPolicy into the Patient entry of defaultAccessPolicies (#11362)
async function callback(
  _client: PoolClient,
  results: MigrationActionResult[],
  _job: Job<CustomPostDeployMigrationJobData> | undefined,
  jobData: CustomPostDeployMigrationJobData
): Promise<void> {
  if (jobData.target.shardId !== GLOBAL_SHARD_ID) {
    return;
  }

  // Pooled rather than the borrowed migration client: a failed transaction drops a borrowed connection, which
  // would fail the retry and every project after it.
  // Loose validation: the change only moves an already stored reference, so strict mode could only fail on
  // pre-existing issues in projects that were written without strict mode.
  const repo = getShardSystemRepo(GLOBAL_SHARD_ID, undefined, { skipBackgroundJobs: true, strictMode: false });

  const start = Date.now();
  let migrated = 0;
  let failed = 0;
  await repo.processAllResources<Project>(
    {
      resourceType: 'Project',
      count: DEFAULT_MAX_SEARCH_COUNT,
      // Migrated projects get a later lastUpdated, which would bring them back into the cursor
      filters: [{ code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: new Date(start).toISOString() }],
      sortRules: [{ code: '_lastUpdated', descending: false }],
    },
    async (project) => {
      if (!(project as LegacyProject).defaultPatientAccessPolicy) {
        return;
      }
      try {
        if (await migrateDefaultPatientAccessPolicy(repo, project)) {
          migrated++;
        }
      } catch (err) {
        failed++;
        globalLogger.error('Failed to migrate Project.defaultPatientAccessPolicy', {
          projectId: project.id,
          error: normalizeErrorString(err),
        });
      }
    }
  );
  results.push({ name: 'migrateDefaultPatientAccessPolicy', durationMs: Date.now() - start, migrated, failed });

  if (failed) {
    throw new Error(`Failed to migrate Project.defaultPatientAccessPolicy on ${failed} project(s)`);
  }
}

/**
 * Adds the project's `defaultPatientAccessPolicy` as its `Patient` default access policy unless it already has one,
 * then removes `defaultPatientAccessPolicy`. Retries when the project changes concurrently.
 * @param repo - The global shard system repository.
 * @param project - The project to migrate.
 * @returns True if the project was updated.
 */
export async function migrateDefaultPatientAccessPolicy(
  repo: SystemRepository,
  project: WithId<Project>
): Promise<boolean> {
  let current = project as LegacyProject;
  for (let attempt = 1; ; attempt++) {
    const { defaultPatientAccessPolicy: legacy, ...updated } = current;
    if (!legacy) {
      return false;
    }

    const patientPolicy = getDefaultAccessPolicy(current, 'Patient');
    if (!patientPolicy) {
      updated.defaultAccessPolicies = [
        ...(current.defaultAccessPolicies ?? []),
        { profileType: 'Patient', accessPolicy: legacy },
      ];
    } else if (patientPolicy.reference !== legacy.reference) {
      globalLogger.warn('Removing unused Project.defaultPatientAccessPolicy', {
        projectId: current.id,
        defaultPatientAccessPolicy: legacy.reference,
        patientDefaultAccessPolicy: patientPolicy.reference,
      });
    }

    try {
      await repo.updateResource<Project>(updated, { ifMatch: current.meta?.versionId });
      return true;
    } catch (err) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !(err instanceof OperationOutcomeError && err.outcome.id === preconditionFailed.id)
      ) {
        throw err;
      }
      try {
        current = await repo.readResource<Project>('Project', current.id);
      } catch (readErr) {
        // Deleted since the scan; v59 leaves deleted projects alone
        if (readErr instanceof OperationOutcomeError && isGone(readErr.outcome)) {
          return false;
        }
        throw readErr;
      }
    }
  }
}

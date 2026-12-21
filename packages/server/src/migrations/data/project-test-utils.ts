// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { AccessPolicy, Project, Reference } from '@medplum/fhirtypes';
import { DatabaseMode, getDatabasePool } from '../../database';
import { buildResourceCacheDelete, writeResourceCache } from '../../fhir/repository/resource-cache';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';

export type LegacyProject = WithId<Project> & { defaultPatientAccessPolicy: Reference<AccessPolicy> };

/**
 * Stores a legacy `Project.defaultPatientAccessPolicy` directly, bypassing validation that rejects it.
 * @param project - The stored Project.
 * @param defaultPatientAccessPolicy - The legacy policy reference to store on it.
 * @returns The Project as now stored.
 */
export async function writeLegacyDefaultPatientAccessPolicy(
  project: WithId<Project>,
  defaultPatientAccessPolicy: Reference<AccessPolicy>
): Promise<LegacyProject> {
  const legacy = { ...project, defaultPatientAccessPolicy };
  await getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID).query('UPDATE "Project" SET content = $1 WHERE id = $2', [
    JSON.stringify(legacy),
    project.id,
  ]);
  await writeResourceCache([buildResourceCacheDelete('Project', [project.id])]);
  return legacy;
}

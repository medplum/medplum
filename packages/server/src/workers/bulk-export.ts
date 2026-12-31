// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SearchRequest, WithId } from '@medplum/core';
import { assert } from '@medplum/core';
import { RepositoryMode } from '@medplum/fhir-router';
import type { AsyncJob, Group } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Queue, Worker } from 'bullmq';
import { getAuthenticatedContext } from '../context';
import { exportResources } from '../fhir/operations/export';
import { groupExportResources } from '../fhir/operations/groupexport';
import { archiveProject } from '../fhir/operations/projectarchive';
import { BulkExporter } from '../fhir/operations/utils/bulkexporter';
import { globalLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import type { AsyncJobTracking } from './base';
import { getAsyncJobTracking, getTrackingAsyncJobExecutor } from './base';
import type { WorkerInitializer } from './utils';
import {
  defaultQueueOptions,
  getWorkerBullmqConfig,
  isJobActive,
  queueRegistry,
  runJobInAuthenticatedContext,
  trackJobMetrics,
} from './utils';

export interface BulkExportJobData {
  readonly tracking: AsyncJobTracking;
  readonly authState: Readonly<AuthState>;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly exportLevel: 'System' | 'Patient' | 'Group';
  readonly types?: string[];
  readonly since?: string;
  readonly typeFilters?: SearchRequest[];
  readonly groupId?: string;
  /** True to write resources deleted since `since` to the `deleted` output. Not supported for Group exports. */
  readonly includeDeleted?: boolean;
}

export interface ProjectArchiveJobData extends Pick<
  BulkExportJobData,
  'tracking' | 'authState' | 'requestId' | 'traceId'
> {
  readonly includeAuditEvents?: boolean;
}

const queueName = 'BulkExportQueue';
const projectArchiveJobName = 'ProjectArchive';

export const initBulkExportWorker: WorkerInitializer = (config, options) => {
  const queueOptions = defaultQueueOptions(config);
  const queue = new Queue<BulkExportJobData | ProjectArchiveJobData>(queueName, {
    ...queueOptions,
    defaultJobOptions: { ...queueOptions.defaultJobOptions, attempts: 1 },
  });
  const worker =
    options?.workerEnabled === false
      ? undefined
      : new Worker<BulkExportJobData | ProjectArchiveJobData>(
          queueName,
          trackJobMetrics('bulk-export', execBulkExportJob),
          getWorkerBullmqConfig(config, 'bulk-export', queueOptions, { concurrency: 1 })
        );
  worker?.on('failed', async (job, err) => {
    if (!job) {
      return;
    }
    try {
      const exec = await getTrackingAsyncJobExecutor(job.data.tracking);
      await exec.failJob(err);
    } catch (failErr) {
      globalLogger.error('Failed to mark bulk export as failed', { jobId: job.id, error: failErr });
    }
  });
  return { name: queueName, queue, worker };
};

export function queueBulkExport(
  asyncJob: WithId<AsyncJob>,
  params: Pick<BulkExportJobData, 'exportLevel' | 'types' | 'since' | 'typeFilters' | 'groupId' | 'includeDeleted'>
): Promise<void> {
  return addJob('BulkExport', asyncJob, params);
}

export function queueProjectArchive(
  asyncJob: WithId<AsyncJob>,
  params: Pick<ProjectArchiveJobData, 'includeAuditEvents'>
): Promise<void> {
  return addJob(projectArchiveJobName, asyncJob, params);
}

async function addJob(name: string, asyncJob: WithId<AsyncJob>, params: object): Promise<void> {
  const { authState, requestId, traceId } = getAuthenticatedContext();
  const queue = queueRegistry.get<BulkExportJobData | ProjectArchiveJobData>(queueName);
  if (!queue) {
    throw new Error(`Job queue ${queueName} not available`);
  }
  const data = { ...params, tracking: getAsyncJobTracking(asyncJob), authState, requestId, traceId };
  await queue.add(name, data, { jobId: asyncJob.id });
}

export async function execBulkExportJob(job: Job<BulkExportJobData | ProjectArchiveJobData>): Promise<void> {
  const exec = await getTrackingAsyncJobExecutor(job.data.tracking);
  if (!isJobActive(exec.getAsyncJob())) {
    return;
  }
  const { authState, requestId, traceId } = job.data;
  await runJobInAuthenticatedContext(authState, requestId, traceId, { async: true }, async () => {
    const { repo, project } = getAuthenticatedContext();
    const exporter = new BulkExporter(repo, exec.getAsyncJob());
    if (job.name === projectArchiveJobName) {
      await archiveProject(exporter, project, (job.data as ProjectArchiveJobData).includeAuditEvents);
      return;
    }
    const { exportLevel, types, since, typeFilters, groupId, includeDeleted } = job.data as BulkExportJobData;
    if (exportLevel === 'Group') {
      assert(groupId, 'Group export requires a group ID');
      // Read the Group on the writer so one created just before kickoff isn't missed to replica lag
      const group = await repo.readResource<Group>('Group', groupId);
      repo.setMode(RepositoryMode.READER);
      await groupExportResources(repo, exporter, project, group, types, since);
    } else {
      repo.setMode(RepositoryMode.READER);
      await exportResources(exporter, project, types, exportLevel, since, typeFilters, includeDeleted);
    }
  });
}

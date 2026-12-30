// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ResourceNotFoundException } from '@aws-sdk/client-lambda';
import type { BackgroundJobContext, BackgroundJobInteraction, WithId } from '@medplum/core';
import type { DicomInstance, Project, Resource, ResourceType } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Queue, Worker } from 'bullmq';
import { deleteLambda, getLambdaNameForBot } from '../cloud/aws/deploy';
import { getBotManagementLambdaClient } from '../cloud/aws/lambda';
import { getConfig } from '../config/loader';
import { isPackageCodeContext, tryGetRequestContext, tryRunInRequestContext } from '../context';
import { getLogger } from '../logger';
import type { ProjectJobTarget } from './base';
import { getJobSystemRepo, getProjectJobTarget } from './base';
import { addCronJobs } from './cron';
import { addDicomJobs } from './dicom';
import { addDownloadJobs } from './download';
import { addSubscriptionJobs } from './subscription';
import type { WorkerInitializer, WorkerInitializerOptions } from './utils';
import { defaultQueueOptions, getWorkerBullmqConfig, queueRegistry, trackJobMetrics } from './utils';

/*
 * The dispatch worker dispatches resource changes to other async jobs.
 *
 * Historically, this work was performed synchronously as part of the main request processing pipeline.
 * However, this caused performance issues under load, and also made it difficult to retry failed dispatches.
 *
 * This change also enables moving all of this work outside of HTTP server hosts, and on to dedicated worker hosts.
 */

export interface DispatchJobData {
  readonly target: ProjectJobTarget;
  readonly interaction: BackgroundJobInteraction;
  readonly resourceType: ResourceType;
  readonly id: string;
  readonly versionId: string;
  readonly previousVersionId?: string;
  readonly requestId?: string;
  readonly traceId?: string;
  /** Whether package code made the change, so that bots its subscriptions run are limited as package code */
  readonly fromPackageCode?: boolean;
}

const queueName = 'DispatchQueue';
const jobName = 'DispatchJobData';

export const initDispatchWorker: WorkerInitializer = (config, options?: WorkerInitializerOptions) => {
  const queueOptions = defaultQueueOptions(config);
  const queue = new Queue<DispatchJobData>(queueName, queueOptions);

  let worker: Worker<DispatchJobData> | undefined;
  if (options?.workerEnabled !== false) {
    worker = new Worker<DispatchJobData>(
      queueName,
      trackJobMetrics('dispatch', (job) =>
        tryRunInRequestContext(job.data.requestId, job.data.traceId, () => execDispatchJob(job))
      ),
      getWorkerBullmqConfig(config, 'dispatch', queueOptions)
    );
  }

  return { queue, worker, name: queueName };
};

/**
 * Returns the dispatch queue instance.
 * This is used by the unit tests.
 *
 * @returns The dispatch queue.
 * @throws Error if the dispatch queue is not initialized.
 */
export function getDispatchQueue(): Queue<DispatchJobData> {
  const queue = queueRegistry.get<DispatchJobData>(queueName);
  if (!queue) {
    throw new Error(`${queueName} is not initialized; call initWorkers() before enqueuing dispatch jobs`);
  }
  return queue;
}

/**
 * Adds all dispatch jobs for a given resource.
 *
 * @param resource - The resource that was created or updated.
 * @param previousVersion - The previous version of the resource, if available
 * @param context - The background job context.
 */
export async function addDispatchJobs(
  resource: WithId<Resource>,
  previousVersion: Resource | undefined,
  context: BackgroundJobContext
): Promise<void> {
  const ctx = tryGetRequestContext();
  await addDispatchJobData({
    target: getProjectJobTarget(resource),
    resourceType: resource.resourceType,
    id: resource.id,
    versionId: resource.meta?.versionId as string,
    previousVersionId: previousVersion?.meta?.versionId,
    interaction: context.interaction,
    requestId: ctx?.requestId,
    traceId: ctx?.traceId,
    fromPackageCode: isPackageCodeContext() || undefined,
  });
}

/**
 * Adds a dispatch job to the queue.
 * @param job - The dispatch job details.
 */
async function addDispatchJobData(job: DispatchJobData): Promise<void> {
  await getDispatchQueue().add(jobName, job);
}

// For system resources, only these types have dispatch work: Bot Lambda and cron teardown.
const SYSTEM_DISPATCH_TYPES: readonly ResourceType[] = ['Bot', 'Cron'];
function hasDispatchWork(data: DispatchJobData): boolean {
  // Subscriptions never fire for AuditEvents, and no other target applies to them
  if (data.resourceType === 'AuditEvent') {
    return false;
  }

  // skip system resources except SYSTEM_DISPATCH_TYPES
  return !data.target.system || SYSTEM_DISPATCH_TYPES.includes(data.resourceType);
}

/**
 * Executes a dispatch job.
 * @param job - The dispatch job details.
 */
export async function execDispatchJob(job: Job<DispatchJobData>): Promise<void> {
  if (!getConfig().dispatchEnabled || !hasDispatchWork(job.data)) {
    return;
  }

  const systemRepo = await getJobSystemRepo(job.data.target);
  const { resourceType, id, versionId, previousVersionId } = job.data;
  const resource = await systemRepo.readVersion(resourceType, id, versionId);
  const previousVersion = previousVersionId
    ? await systemRepo.readVersion(resourceType, id, previousVersionId)
    : undefined;
  const projectId = resource.meta?.project;
  const project = projectId ? await systemRepo.readResource<Project>('Project', projectId) : undefined;
  const interaction = job.data.interaction;
  const context = { interaction, project, systemRepo } as BackgroundJobContext;

  // Check if this resource was a Bot deployed to Lambda, if it was and this was a delete operation, we should remove the corresponding Lambda
  if (resource.resourceType === 'Bot' && resource.runtimeVersion === 'awslambda' && interaction === 'delete') {
    const name = getLambdaNameForBot(resource);
    try {
      const client = getBotManagementLambdaClient();
      await deleteLambda(client, name);
      getLogger().info('Lambda for Bot deleted', { botId: resource.id, lambdaName: name });
    } catch (err) {
      if (err instanceof ResourceNotFoundException) {
        getLogger().info('Lambda for Bot does not exist. Skipping delete', { botId: resource.id, lambdaName: name });
        return;
      }
      getLogger().error('Error deleting Lambda for Bot', {
        botId: resource.id,
        lambdaName: name,
        err,
      });
    }
  }

  try {
    await addSubscriptionJobs(resource, previousVersion, context, { fromPackageCode: job.data.fromPackageCode });
  } catch (err) {
    getLogger().error('Error adding subscription jobs', {
      resourceType: resource.resourceType,
      resource: resource.id,
      err,
    });
  }

  // Runs on delete as well: a deleted resource still has a schedule to tear down.
  try {
    await addCronJobs(resource, previousVersion, context);
  } catch (err) {
    getLogger().error('Error adding cron jobs', {
      resourceType: resource.resourceType,
      resource: resource.id,
      err,
    });
  }

  if (interaction !== 'delete') {
    try {
      await addDownloadJobs(resource, previousVersion, context);
    } catch (err) {
      getLogger().error('Error adding download jobs', {
        resourceType: resource.resourceType,
        resource: resource.id,
        err,
      });
    }

    if (resource.resourceType === 'DicomInstance') {
      try {
        await addDicomJobs(resource, previousVersion as DicomInstance);
      } catch (err) {
        getLogger().error('Error adding DICOM jobs', {
          resourceType: resource.resourceType,
          resource: resource.id,
          err,
        });
      }
    }
  }
}

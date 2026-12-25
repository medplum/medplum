// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { validateCcda } from '@medplum/ccda';
import { allOk, indexStructureDefinitionBundle } from '@medplum/core';
import { readJson } from '@medplum/definitions';
import type { OperationOutcome, Parameters } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Queue, Worker } from 'bullmq';
import { globalLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import type { AsyncJobTracking } from './base';
import { getTrackingAsyncJobExecutor } from './base';
import type { WorkerInitializer, WorkerInitializerOptions } from './utils';
import {
  addVerboseQueueLogging,
  defaultQueueOptions,
  getWorkerBullmqConfig,
  isJobActive,
  queueRegistry,
  runJobInAuthenticatedContext,
  trackJobMetrics,
} from './utils';

/*
 * The C-CDA validation worker runs $ccda-validate off the HTTP servers. C-CDA documents are routinely large,
 * and validation is synchronous CPU work that would otherwise block the event loop of an HTTP server.
 */

export interface CcdaValidateJobData {
  readonly tracking: AsyncJobTracking;
  readonly document: string;
  readonly authState: Readonly<AuthState>;
  readonly requestId?: string;
  readonly traceId?: string;
}

const queueName = 'CcdaValidateQueue';
const jobName = 'CcdaValidateJobData';

export const initCcdaValidateWorker: WorkerInitializer = (config, options?: WorkerInitializerOptions) => {
  const queueOptions = defaultQueueOptions(config);
  const queue = new Queue<CcdaValidateJobData>(queueName, {
    ...queueOptions,
    // Do not retry untrusted input, and do not keep documents in Redis
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  });

  let worker: Worker<CcdaValidateJobData> | undefined;
  if (options?.workerEnabled !== false) {
    worker = new Worker<CcdaValidateJobData>(
      queueName,
      trackJobMetrics('ccda-validate', (job) => {
        const { authState, requestId, traceId } = job.data;
        return runJobInAuthenticatedContext(authState, requestId, traceId, { async: true }, () =>
          execCcdaValidateJob(job)
        );
      }),
      getWorkerBullmqConfig(config, 'ccda-validate', queueOptions, { concurrency: 1 })
    );
    addVerboseQueueLogging<CcdaValidateJobData>(queue, worker, (job) => {
      return { asyncJob: 'AsyncJob/' + job.data.tracking.asyncJobId };
    });

    worker.on('failed', async (job, err) => {
      if (!job) {
        return;
      }
      try {
        const exec = await getTrackingAsyncJobExecutor(job.data.tracking);
        await exec.failJob(err);
      } catch (failErr) {
        globalLogger.error('Failed to mark C-CDA validation as failed', { jobId: job.id, error: failErr });
      }
    });
  }

  return { queue, worker, name: queueName };
};

/**
 * Returns the C-CDA validation queue instance.
 * This is used by the unit tests.
 * @returns The C-CDA validation queue (if available).
 */
export function getCcdaValidateQueue(): Queue<CcdaValidateJobData> | undefined {
  return queueRegistry.get(queueName);
}

/**
 * Adds a C-CDA validation job to the queue.
 * @param job - The job details.
 * @returns The enqueued job.
 */
export async function addCcdaValidateJobData(job: CcdaValidateJobData): Promise<Job<CcdaValidateJobData>> {
  const queue = queueRegistry.get<CcdaValidateJobData>(queueName);
  if (!queue) {
    throw new Error(`Job queue ${queueName} not available`);
  }
  return queue.add(jobName, job);
}

export async function execCcdaValidateJob(job: Job<CcdaValidateJobData>): Promise<void> {
  const exec = await getTrackingAsyncJobExecutor(job.data.tracking);
  if (!isJobActive(exec.getAsyncJob())) {
    return;
  }

  await exec.startAsync(async (): Promise<Parameters> => {
    loadCdaDefinitions();
    const issues = validateCcda(job.data.document);
    const outcome: OperationOutcome = { resourceType: 'OperationOutcome', issue: issues.length ? issues : allOk.issue };
    return { resourceType: 'Parameters', parameter: [{ name: 'return', resource: outcome }] };
  });
}

let cdaDefinitionsLoaded = false;

// The CDA logical model is loaded on first use, since most servers never validate C-CDA
function loadCdaDefinitions(): void {
  if (!cdaDefinitionsLoaded) {
    indexStructureDefinitionBundle(readJson('fhir/cda/hl7.cda.uv.core-2.0.0-sd.json'));
    cdaDefinitionsLoaded = true;
  }
}

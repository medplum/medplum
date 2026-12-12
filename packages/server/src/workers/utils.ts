// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getExtension } from '@medplum/core';
import type { AsyncJob, Parameters, Subscription } from '@medplum/fhirtypes';
import type {
  ConnectionOptions,
  Job,
  Processor,
  Queue,
  QueueOptions,
  Worker,
  WorkerListener,
  WorkerOptions,
} from 'bullmq';
import { DelayedError, UnrecoverableError } from 'bullmq';
import * as semver from 'semver';
import type { MedplumBullmqConfig, WorkerName } from '../config/types';
import type { ServerConfig } from '../config/utils';
import type { AuthenticatedContextOptions } from '../context';
import { RevokedAuthStateError, runInAuthenticatedContext } from '../context';
import type { Repository } from '../fhir/repo';
import { getLogger, globalLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import { addToUpDownCounter, BASE_METRIC_OPTIONS, getQueueMetricName, incrementCounter } from '../otel/otel';
import { reconnectOnError } from '../redis';
import { getServerVersion } from '../util/version';

export function isJobSuccessful(subscription: Subscription, status: number): boolean {
  const successCodes = getExtension(
    subscription,
    'https://medplum.com/fhir/StructureDefinition/subscription-success-codes'
  );

  if (!successCodes?.valueString) {
    return defaultStatusCheck(status);
  }

  // Removing any white space
  const codesTrimSpace = successCodes.valueString.replaceAll(' ', '');
  const listOfSuccessCodes = codesTrimSpace.split(',');

  for (const code of listOfSuccessCodes) {
    if (code.includes('-')) {
      const codeRange = code.split('-');
      const lowerBound = Number(codeRange[0]);
      const upperBound = Number(codeRange[1]);
      if (!(Number.isInteger(lowerBound) && Number.isInteger(upperBound))) {
        getLogger().debug(
          `${lowerBound} and ${upperBound} aren't an integer, configured status codes need to be changed. Resorting to default codes`
        );
        return defaultStatusCheck(status);
      }
      if (status >= lowerBound && status <= upperBound) {
        return true;
      }
    } else {
      const codeValue = Number(code);
      if (!Number.isInteger(codeValue)) {
        getLogger().debug(
          `${code} isn't an integer, configured status codes need to be changed. Resorting to default codes`
        );
        return defaultStatusCheck(status);
      }
      if (status === Number(code)) {
        return true;
      }
    }
  }
  return false;
}

function defaultStatusCheck(status: number): boolean {
  return status >= 200 && status < 400;
}

export const InProgressAsyncJobStatuses: AsyncJob['status'][] = ['accepted', 'active'];

export function isJobActive(asyncJob: WithId<AsyncJob>): boolean {
  return InProgressAsyncJobStatuses.includes(asyncJob.status);
}

export function isJobCompatible(asyncJob: WithId<AsyncJob>): boolean {
  return !asyncJob.minServerVersion || semver.gte(getServerVersion(), asyncJob.minServerVersion);
}

export async function updateAsyncJobOutput(
  repo: Repository,
  asyncJob: WithId<AsyncJob>,
  output: Parameters
): Promise<WithId<AsyncJob>> {
  return repo.updateResource<AsyncJob>(
    {
      ...asyncJob,
      output,
    },
    {
      // Conditional update to ensure this update does not clobber another,
      // which could result in e.g. continuing a job that was cancelled
      ifMatch: asyncJob.meta?.versionId,
    }
  );
}

export interface WorkerInitializerOptions {
  workerEnabled?: boolean;
}

export type WorkerInitializer = (
  config: ServerConfig,
  options?: WorkerInitializerOptions
) => { queue: Queue | undefined; worker: Worker | undefined; name: string };

export interface QueueRegistry {
  add(name: string, queue: Queue, worker: Worker | undefined): void;
  get<T>(name: string): Queue<T> | undefined;
  isClosing(name: string): boolean | undefined;
  runAll(): void;
  closeAll(): Promise<void>;
}

type QueueEntry = { name: string; queue: Queue | undefined; worker: Worker | undefined; isClosing: boolean };

// exported for testing only, use `queueRegistry` for non-test code
export class DefaultQueueRegistry implements QueueRegistry {
  private queues: QueueEntry[];

  constructor() {
    this.queues = [];
  }

  add(name: string, queue: Queue, worker: Worker | undefined): void {
    if (this.queues.some((q) => q.name === name)) {
      throw new Error(`Queue ${name} already registered`);
    }

    this.queues.push({ name, queue, worker, isClosing: false });

    if (worker) {
      worker.on('closing', () => {
        const queue = this.queues.find((q) => q.name === name);
        if (queue) {
          queue.isClosing = true;
        }
      });
    }
  }

  get<T>(name: string): Queue<T> | undefined {
    return this.queues.find((q) => q.name === name)?.queue as Queue<T> | undefined;
  }

  runAll(): void {
    for (const entry of this.queues) {
      entry.worker?.run().catch((err) => globalLogger.error('Worker run failed', err));
    }
  }

  async closeAll(): Promise<void> {
    // Close workers in reverse registration order
    for (let i = this.queues.length - 1; i >= 0; i--) {
      const entry = this.queues[i];
      // Drain worker first, so any jobs that need to finish can enqueue the next job before exiting
      if (entry.worker) {
        await entry.worker.close();
        entry.worker = undefined;
      }

      if (entry.queue) {
        await entry.queue.close();
        entry.queue = undefined;
      }
    }
    this.queues = [];
  }

  isClosing(name: string): boolean | undefined {
    return this.queues.find((q) => q.name === name)?.isClosing;
  }
}

export const queueRegistry: QueueRegistry = new DefaultQueueRegistry();

function getFinishedJobFieldsForLogging(job: Job): Record<string, string | number | undefined> {
  return {
    jobId: job.id,
    jobTimestamp: job.timestamp,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    queuedDurationMs: job.processedOn && job.processedOn - job.timestamp,
    executionDurationMs: job.processedOn && job.finishedOn && job.finishedOn - job.processedOn,
    totalDurationMs: job.finishedOn && job.finishedOn - job.timestamp,
    attemptsMade: job.attemptsMade,
    attemptsStarted: job.attemptsStarted,
  };
}

/** The worker events that {@link addVerboseQueueLogging} can log. */
export type VerboseQueueEvent = 'active' | 'completed' | 'failed' | 'stalled' | 'error' | 'closing' | 'closed';

const ALL_VERBOSE_QUEUE_EVENTS: readonly VerboseQueueEvent[] = [
  'active',
  'completed',
  'failed',
  'stalled',
  'error',
  'closing',
  'closed',
];

/**
 * Logs a worker's events at info level.
 * @param queue - The queue the worker processes.
 * @param worker - The worker whose events are logged.
 * @param getJobDataLoggingFields - Extra fields to log from each job's data.
 * @param events - The events to log; defaults to all. High-volume queues whose processor writes its
 * own per-job summary line should omit `active` and `completed`.
 */
export function addVerboseQueueLogging<TDataType>(
  queue: Queue,
  worker: Worker,
  getJobDataLoggingFields?: (job: Job<TDataType>) => Record<string, string | number | boolean | undefined>,
  events: readonly VerboseQueueEvent[] = ALL_VERBOSE_QUEUE_EVENTS
): void {
  const listeners: { [E in VerboseQueueEvent]: WorkerListener<TDataType>[E] } = {
    active: (job, prev) => {
      globalLogger.info(`${queue.name} worker: active`, {
        jobId: job.id,
        attemptsMade: job.attemptsMade,
        attemptsStarted: job.attemptsStarted,
        ...getJobDataLoggingFields?.(job),
        prev,
      });
    },
    completed: (job, result, prev) => {
      globalLogger.info(`${queue.name} worker: completed`, {
        ...getFinishedJobFieldsForLogging(job),
        ...getJobDataLoggingFields?.(job),
        result,
        prev,
      });
    },
    closing: (message) => {
      globalLogger.info(`${queue.name} worker: closing`, { message });
    },
    closed: () => {
      globalLogger.info(`${queue.name} worker: closed`);
    },
    error: (failedReason) => {
      globalLogger.info(`${queue.name} worker: error`, {
        error: failedReason instanceof Error ? failedReason.message : String(failedReason),
        stack: failedReason instanceof Error ? failedReason.stack : undefined,
      });
    },
    failed: (job, error, prev) => {
      globalLogger.info(`${queue.name} worker: failed`, {
        ...(job && getFinishedJobFieldsForLogging(job)),
        ...(job && getJobDataLoggingFields?.(job)),
        prev,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
    },
    stalled: (jobId, prev) => {
      globalLogger.info(`${queue.name} worker: stalled`, { jobId, prev });
    },
  };
  for (const event of events) {
    worker.on(event, listeners[event]);
  }
}

/**
 * Runs a job as the user who queued it, via {@link runInAuthenticatedContext}.
 *
 * A {@link RevokedAuthStateError} is rethrown as an `UnrecoverableError` so BullMQ fails the job
 * without retrying; the original is kept as its `cause`, whose outcome `AsyncJobExecutor.failJob` records.
 * @param authState - The auth state serialized into the job data.
 * @param requestId - The request ID that queued the job, if any.
 * @param traceId - The trace ID that queued the job, if any.
 * @param options - Options for the authenticated context.
 * @param fn - The job work.
 * @returns The result of `fn`.
 */
export async function runJobInAuthenticatedContext<T>(
  authState: Readonly<AuthState>,
  requestId: string | undefined,
  traceId: string | undefined,
  options: AuthenticatedContextOptions | undefined,
  fn: () => T
): Promise<T> {
  try {
    return await runInAuthenticatedContext(authState, requestId, traceId, options, fn);
  } catch (err) {
    if (err instanceof RevokedAuthStateError) {
      throw Object.assign(new UnrecoverableError(err.message), { cause: err });
    }
    throw err;
  }
}

/**
 * Wraps a worker's job processor to report the queue's `inFlightJobs` and `jobsCompleted` metrics.
 *
 * Wrapping is necessary because the worker's `active`/`completed`/`failed` events cannot be used: they
 * do not pair up. BullMQ suppresses `failed` for a job moved to delayed (see
 * {@link moveToDelayedAndThrow}) and suppresses both terminal events once the connection is closing,
 * either of which would strand the in-flight count above zero. The `finally` below runs on every exit
 * path instead.
 *
 * A processor that throws counts as neither completed nor in flight, so a job re-queued as delayed is
 * counted only by the attempt that eventually runs to the end. Both metrics cover a single host; see
 * `QueueMetric` in `otel/otel.ts` for how they relate to the cluster-wide gauges.
 * @param workerName - The worker whose jobs are tracked.
 * @param processor - The worker's job processor.
 * @returns The processor, wrapped to maintain the queue's job metrics.
 */
export function trackJobMetrics<TData, TResult, TName extends string>(
  workerName: WorkerName,
  processor: Processor<TData, TResult, TName>
): Processor<TData, TResult, TName> {
  const inFlightMetric = getQueueMetricName(workerName, 'inFlightJobs');
  const completedMetric = getQueueMetricName(workerName, 'jobsCompleted');
  // All three parameters stay declared and forwarded: BullMQ introspects `processor.length >= 3` to
  // decide whether to supply an abort signal, so dropping the third would disable cancellation.
  return async (job, token, signal) => {
    addToUpDownCounter(inFlightMetric, 1, BASE_METRIC_OPTIONS);
    try {
      const result = await processor(job, token, signal);
      incrementCounter(completedMetric, BASE_METRIC_OPTIONS);
      return result;
    } finally {
      addToUpDownCounter(inFlightMetric, -1, BASE_METRIC_OPTIONS);
    }
  };
}

/**
 * Applies the configured global concurrency and rate limits to a queue.
 *
 * Both limits are queue-level properties persisted in Redis and enforced across every worker for the
 * queue, so they must be set imperatively rather than through queue/worker constructor options. Each
 * configured limit is set; each omitted limit is removed so that clearing the config takes effect on
 * the next startup.
 *
 * The config is validated before anything is written to Redis. If it is invalid, or an underlying
 * Redis command fails, the error is allowed to propagate: it is unsafe to start the workers without
 * the configured limits applied, so the caller should let startup fail rather than run with the wrong
 * limits.
 * @param queue - The queue to apply the limits to.
 * @param config - The merged BullMQ config for the queue's worker, if any.
 */
export async function applyGlobalQueueLimits(
  queue: Queue,
  config: Partial<MedplumBullmqConfig> | undefined
): Promise<void> {
  // Config may come from JSON, where an explicit `null` means "unset", same as `undefined`
  const globalConcurrency = config?.globalConcurrency ?? undefined;
  const limiter = config?.limiter ?? undefined;
  validateGlobalQueueLimits(queue.name, globalConcurrency, limiter);

  if (globalConcurrency === undefined) {
    await queue.removeGlobalConcurrency();
  } else {
    await queue.setGlobalConcurrency(globalConcurrency);
  }

  if (limiter === undefined) {
    await queue.removeGlobalRateLimit();
  } else {
    await queue.setGlobalRateLimit(limiter.max, limiter.duration);
  }
}

function validateGlobalQueueLimits(
  queueName: string,
  globalConcurrency: unknown,
  limiter: MedplumBullmqConfig['limiter']
): void {
  if (globalConcurrency !== undefined && !isPositiveInteger(globalConcurrency)) {
    throw new Error(
      `Invalid globalConcurrency for ${queueName}: expected a positive integer, got ${JSON.stringify(globalConcurrency)}`
    );
  }
  if (limiter !== undefined && (!isPositiveInteger(limiter?.max) || !isPositiveInteger(limiter?.duration))) {
    throw new Error(
      `Invalid limiter for ${queueName}: expected { max, duration } as positive integers, got ${JSON.stringify(limiter)}`
    );
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export async function moveToDelayedAndThrow(job: Job, reason: string): Promise<never> {
  if (job.token) {
    const delayMs = 60_000;
    globalLogger.info(reason, {
      queueName: job.queueName,
      jobId: job.id,
      delayMs,
    });
    await job.moveToDelayed(Date.now() + delayMs, job.token);
    throw new DelayedError(reason);
  }
  globalLogger.error('Cannot delay job since job.token is not available', {
    queueName: job.queueName,
    jobId: job.id,
    reason,
  });

  // This is one of those "this should never happen" errors. job.token is expected to always be set
  // given the way we use bullmq.
  throw new Error('Cannot delay Post-deploy migration job since job.token is not available');
}

/**
 * Merges the BullMQ server config for a worker, in increasing order of precedence: the global
 * `bullmq` server config, worker-specific defaults from code, and the per-worker
 * `workers.bullmq.<workerName>` server config.
 * @param config - The server config.
 * @param workerName - The worker to build the config for.
 * @param workerDefaults - Worker-specific defaults that supersede the global `bullmq` server
 * config (including the defaults added by `addDefaults`) but are overridden by the per-worker
 * `workers.bullmq.<workerName>` server config.
 * @returns The merged BullMQ config for the worker.
 */
export function getMedplumBullmqConfig(
  config: ServerConfig,
  workerName: WorkerName,
  workerDefaults?: Partial<MedplumBullmqConfig>
): Partial<MedplumBullmqConfig> {
  return { ...config.bullmq, ...workerDefaults, ...config.workers?.bullmq?.[workerName] };
}

/**
 * Builds the effective `Worker` options by merging, in increasing order of precedence: the given
 * default queue options (for the shared `connection`), the global `bullmq` server config,
 * worker-specific defaults from code, and the per-worker `workers.bullmq.<workerName>` server
 * config.
 *
 * `limiter` is omitted: it is applied to the queue by {@link applyGlobalQueueLimits}, and a worker
 * `limiter` would override the queue's rate limit `duration` with this server's value.
 * @param config - The server config.
 * @param workerName - The worker to build the config for.
 * @param queueOptions - The queue options for this worker, typically returned by
 * {@link defaultQueueOptions}
 * @param workerDefaults - Worker-specific defaults that supersede the global `bullmq` server
 * config (including the defaults added by `addDefaults`) but are overridden by the per-worker
 * `workers.bullmq.<workerName>` server config.
 * @returns The merged `Worker` options for the worker.
 */
export function getWorkerBullmqConfig(
  config: ServerConfig,
  workerName: WorkerName,
  queueOptions: QueueOptions,
  workerDefaults?: Partial<MedplumBullmqConfig>
): WorkerOptions {
  const { limiter: _limiter, ...bullmqConfig } = getMedplumBullmqConfig(config, workerName, workerDefaults);
  // `queueOptions.defaultJobOptions` field and potentially others is not a valid `WorkerOptions`
  // property. It rides along as an inert excess key on the returned object (harmless, since `Worker`
  // ignores unrecognized options)
  return { ...queueOptions, ...bullmqConfig, autorun: false };
}

export function getBullmqRedisConnectionOptions(config: ServerConfig): ConnectionOptions {
  return { ...(config.backgroundJobsRedis ?? config.redis), reconnectOnError };
}

export function defaultQueueOptions(config: ServerConfig): QueueOptions {
  return {
    connection: getBullmqRedisConnectionOptions(config),
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1000,
      },
    },
  };
}

export class CancelledError extends Error {
  name = 'CancelledError';
}

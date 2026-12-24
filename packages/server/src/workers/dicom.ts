// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { SearchRequest, WithId } from '@medplum/core';
import {
  createReference,
  isGone,
  isNotFound,
  isString,
  normalizeOperationOutcome,
  Operator,
  resolveId,
} from '@medplum/core';
import type { Binary, DicomInstance, DicomSeries, DicomStudy, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Queue, Worker } from 'bullmq';
import dcmjs from 'dcmjs';
import { Readable } from 'node:stream';
import { tryGetRequestContext, tryRunInRequestContext } from '../context';
import {
  dcmjsSeriesToMedplumSeries,
  dcmjsStudyToMedplumStudy,
  updateSeriesAggregates,
  updateStudyAggregates,
} from '../dicom/utils';
import { getRepoForProject } from '../fhir/accesspolicy';
import type { Repository } from '../fhir/repo';
import { getLogger, globalLogger } from '../logger';
import { getBinaryStorage } from '../storage/loader';
import type { ProjectJobTarget } from './base';
import { getJobSystemRepo, getProjectJobTarget } from './base';
import type { WorkerInitializer, WorkerInitializerOptions } from './utils';
import { defaultQueueOptions, getWorkerBullmqConfig, queueRegistry, trackJobMetrics } from './utils';

const { async, data, utilities } = dcmjs;
const { AsyncDicomReader } = async;
const { DicomMetaDictionary } = data;
const { DicomMetadataListener } = utilities;

/*
 * The DICOM worker processes DICOM instances, extracts metadata, and updates corresponding resources.
 */

export interface DicomJobData {
  readonly target: ProjectJobTarget;
  readonly id: string;
  readonly requestId?: string;
  readonly traceId?: string;
}

export interface DicomStudyJobData {
  readonly target: ProjectJobTarget;
  readonly studyId: string;
  readonly requestId?: string;
  readonly traceId?: string;
}

type DicomQueueJobData = DicomJobData | DicomStudyJobData;

const queueName = 'DicomQueue';
const jobName = 'DicomJobData';
const studyJobName = 'DicomStudyJobData';

/**
 * How long a study job waits before running. Later requests for the same study are dropped in favor
 * of it for `STUDY_JOB_DEDUP_TTL_MS`. Instances of one study usually arrive in a burst, often one per
 * STOW request, so this bounds the study to roughly one recomputation per window while it is ingesting.
 */
const STUDY_JOB_DELAY_MS = 5000;
const STUDY_JOB_DEDUP_TTL_MS = 4000;

export const initDicomWorker: WorkerInitializer = (config, options?: WorkerInitializerOptions) => {
  const defaultOptions = defaultQueueOptions(config);
  const queue = new Queue<DicomQueueJobData>(queueName, {
    ...defaultOptions,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 1000,
      },
    },
  });

  let worker: Worker<DicomQueueJobData> | undefined;
  if (options?.workerEnabled !== false) {
    worker = new Worker<DicomQueueJobData>(
      queueName,
      trackJobMetrics('dicom', (job) =>
        tryRunInRequestContext(job.data.requestId, job.data.traceId, () =>
          job.name === studyJobName
            ? execDicomStudyJob(job as Job<DicomStudyJobData>)
            : execDicomJob(job as Job<DicomJobData>)
        )
      ),
      getWorkerBullmqConfig(config, 'dicom', defaultOptions)
    );
    worker.on('completed', (job) => globalLogger.info(`Completed job ${job.id} successfully`));
    worker.on('failed', (job, err) => globalLogger.info(`Failed job ${job?.id} with ${err}`));
  }

  return { queue, worker, name: queueName };
};

/**
 * Returns the DICOM queue instance.
 * This is used by the unit tests.
 * @returns The DICOM queue (if available).
 */
export function getDicomQueue(): Queue<DicomQueueJobData> | undefined {
  return queueRegistry.get(queueName);
}

/**
 * Adds DICOM jobs for a given resource.
 * Only enqueues jobs for DicomInstance resources.
 * Only enqueues jobs if DicomInstance.rawData is added or updated.
 * @param resource - The resource that was created or updated.
 * @param previousVersion - The previous version of the resource, if available
 */
export async function addDicomJobs(resource: WithId<DicomInstance>, previousVersion: DicomInstance): Promise<void> {
  if (!resource.meta?.project) {
    return;
  }

  if (resource.raw?.reference !== previousVersion?.raw?.reference) {
    const ctx = tryGetRequestContext();
    await addDicomJobData({
      target: getProjectJobTarget(resource),
      id: resource.id,
      requestId: ctx?.requestId,
      traceId: ctx?.traceId,
    });
  }
}

/**
 * Adds a download job to the queue.
 * @param job - The download job details.
 */
async function addDicomJobData(job: DicomJobData): Promise<void> {
  const queue = getDicomQueue();
  if (queue) {
    await queue.add(jobName, job);
  }
}

/**
 * Schedules a recomputation of a study's aggregates, throttled per study.
 * @param target - The job's routing target.
 * @param studyId - The ID of the `DicomStudy` to recompute.
 */
export async function addDicomStudyJob(target: ProjectJobTarget, studyId: string): Promise<void> {
  const queue = getDicomQueue();
  if (queue) {
    const ctx = tryGetRequestContext();
    // The TTL must be strictly less than the delay: a request dropped by deduplication relies on the
    // pending job not having started yet, so that the job still sees the instance that request was for.
    // The margin covers clock skew, since Redis times the TTL and the app servers time the delay.
    await queue.add(
      studyJobName,
      { target, studyId, requestId: ctx?.requestId, traceId: ctx?.traceId },
      { delay: STUDY_JOB_DELAY_MS, deduplication: { id: `dicom-study:${studyId}`, ttl: STUDY_JOB_DEDUP_TTL_MS } }
    );
  }
}

/**
 * Executes a DICOM processor job.
 * @param job - The DICOM processor job details.
 */
export async function execDicomJob(job: Job<DicomJobData>): Promise<void> {
  const systemRepo = await getJobSystemRepo(job.data.target);
  const log = getLogger();
  const { id } = job.data;

  let resource: WithId<DicomInstance>;
  try {
    resource = await systemRepo.readResource<DicomInstance>('DicomInstance', id);
  } catch (err) {
    const outcome = normalizeOperationOutcome(err);
    if (isGone(outcome)) {
      // If the resource was deleted, then stop processing it.
      return;
    }
    throw err;
  }

  const projectId = resource.meta?.project;
  if (!projectId) {
    log.info('DICOM instance has no project', { id });
    return;
  }

  try {
    // Read the raw file with the instance's project access, because the reference is user-supplied
    using projectRepo = await getRepoForProject(projectId);
    let binary: WithId<Binary>;
    try {
      binary = await projectRepo.readReference(resource.raw);
    } catch (err) {
      if (isNotFound(normalizeOperationOutcome(err))) {
        log.info('DICOM instance raw Binary not found', { id });
        return;
      }
      throw err;
    }
    const stream = await getBinaryStorage().readBinary(binary);
    const listener = new DicomMetadataListener();
    listener.startObject({});
    const reader = new AsyncDicomReader();
    await reader.stream.fromAsyncStream(stream);
    const result = await reader.readFile({ listener });

    // Kept in step with `raw`, and removed when the file has none, so WADO-RS never serves a stale label
    const fileMeta = DicomMetaDictionary.naturalizeDataset(result.meta ?? {}) as Record<string, unknown>;
    const transferSyntaxUid = fileMeta.TransferSyntaxUID as string | undefined;
    if (transferSyntaxUid !== resource.transferSyntaxUid) {
      await systemRepo.patchResource('DicomInstance', id, [
        transferSyntaxUid
          ? { op: resource.transferSyntaxUid ? 'replace' : 'add', path: '/transferSyntaxUid', value: transferSyntaxUid }
          : { op: 'remove', path: '/transferSyntaxUid' },
      ]);
    }

    const dict = result.dict as Record<string, unknown> | undefined;
    if (!dict) {
      log.info('No DICOM metadata found in instance', { id });
      return;
    }

    const naturalized = DicomMetaDictionary.naturalizeDataset(dict) as Record<string, unknown>;
    const parents =
      resource.study && resource.series ? undefined : await linkStudyAndSeries(systemRepo, projectId, naturalized);
    if (parents) {
      await systemRepo.patchResource('DicomInstance', id, [
        { op: 'add', path: '/study', value: parents.study },
        { op: 'add', path: '/series', value: parents.series },
      ]);
    }

    const studyId = resolveId(parents?.study ?? resource.study);
    if (studyId) {
      await addDicomStudyJob(job.data.target, studyId);
    }

    const pixelData = naturalized.PixelData;
    if (!pixelData) {
      log.info('No PixelData found in DICOM instance', { id });
      return;
    }

    if (!Array.isArray(pixelData) || pixelData.length === 0) {
      log.info('PixelData is empty or not an array', { id, pixelData });
      return;
    }

    const contentType = getContentTypeForTransferSyntax(transferSyntaxUid);
    // The frames are as readable as the file they come from
    const securityContext = binary.securityContext ?? createReference(resource);
    const binaries: Binary[] = [];

    async function processPixelData(pixelData: unknown): Promise<void> {
      if (Array.isArray(pixelData)) {
        for (const entry of pixelData) {
          await processPixelData(entry);
        }
      } else if (pixelData instanceof ArrayBuffer) {
        const buffer = Buffer.from(pixelData);
        const readable = Readable.from(buffer);
        const binary = await systemRepo.createResource<Binary>({
          resourceType: 'Binary',
          contentType,
          meta: {
            project: resource.meta?.project,
          },
          securityContext,
        });
        await getBinaryStorage().writeBinary(binary, 'pixeldata.bin', contentType, readable);
        binaries.push(binary);
      } else {
        log.info('Unexpected PixelData format', { id, pixelData });
      }
    }

    await processPixelData(pixelData);

    await systemRepo.patchResource('DicomInstance', id, [
      { op: 'replace', path: '/meta/author', value: { reference: 'system' } },
      {
        op: resource.pixelData ? 'replace' : 'add',
        path: '/pixelData',
        value: binaries.map(createReference),
      },
    ]);
  } catch (err) {
    log.info('DICOM processing error', { id, err });
    throw err;
  }
}

/**
 * Finds or creates the `DicomStudy` and `DicomSeries` an instance belongs to, by UID.
 * @param systemRepo - The repository to read and write with.
 * @param projectId - The project the instance belongs to.
 * @param naturalized - The instance's naturalized DICOM dataset.
 * @returns The references to set on the instance, or undefined if the dataset has no study or series UID.
 */
async function linkStudyAndSeries(
  systemRepo: Repository,
  projectId: string,
  naturalized: Record<string, unknown>
): Promise<{ study: Reference<DicomStudy>; series: Reference<DicomSeries> } | undefined> {
  const { StudyInstanceUID: studyUid, SeriesInstanceUID: seriesUid } = naturalized;
  if (!isString(studyUid) || !isString(seriesUid)) {
    getLogger().warn('DICOM instance has no study or series UID', { projectId });
    return undefined;
  }
  const study = await findOrCreateByUid(
    systemRepo,
    projectId,
    dcmjsStudyToMedplumStudy(naturalized),
    'study-instance-uid',
    studyUid
  );
  const series = await findOrCreateByUid(
    systemRepo,
    projectId,
    dcmjsSeriesToMedplumSeries(createReference(study), naturalized),
    'series-instance-uid',
    seriesUid
  );
  return { study: createReference(study), series: createReference(series) };
}

/**
 * Returns the resource in a project with the given DICOM UID, creating it if there is none.
 *
 * Searched first because every instance after a study's first finds it, and a search is cheaper than
 * the serializable transaction of `conditionalCreate`, which is what keeps concurrent first arrivals
 * to a single resource. The system repository spans the shard, so both are confined to the project.
 *
 * @param systemRepo - The repository to read and write with.
 * @param projectId - The project to search and create in.
 * @param resource - The resource to create if none exists.
 * @param code - The UID search parameter.
 * @param uid - The UID to match.
 * @returns The stored resource.
 */
async function findOrCreateByUid<T extends DicomStudy | DicomSeries>(
  systemRepo: Repository,
  projectId: string,
  resource: T,
  code: string,
  uid: string
): Promise<WithId<T>> {
  const search: SearchRequest<T> = {
    resourceType: resource.resourceType,
    filters: [
      { code: '_project', operator: Operator.EQUALS, value: projectId },
      { code, operator: Operator.EXACT, value: uid },
    ],
  };
  const existing = await systemRepo.searchOne<T>(search);
  if (existing) {
    return existing;
  }
  const result = await systemRepo.conditionalCreate<T>({ ...resource, meta: { project: projectId } }, search);
  return result.resource;
}

/**
 * Recomputes the Q/R aggregate attributes of a study and each of its series.
 * @param job - The DICOM study job details.
 */
export async function execDicomStudyJob(job: Job<DicomStudyJobData>): Promise<void> {
  const systemRepo = await getJobSystemRepo(job.data.target);
  const { studyId } = job.data;

  let study: WithId<DicomStudy>;
  try {
    study = await systemRepo.readResource<DicomStudy>('DicomStudy', studyId);
  } catch (err) {
    const outcome = normalizeOperationOutcome(err);
    if (isGone(outcome) || isNotFound(outcome)) {
      return;
    }
    throw err;
  }

  const projectId = study.meta?.project;
  if (!projectId) {
    return;
  }

  await systemRepo.processAllResources<DicomSeries>(
    {
      resourceType: 'DicomSeries',
      filters: [
        { code: '_project', operator: Operator.EQUALS, value: projectId },
        { code: 'study', operator: Operator.EQUALS, value: `DicomStudy/${studyId}` },
      ],
      count: 1000,
    },
    async (series) => updateSeriesAggregates(systemRepo, projectId, series.id)
  );
  await updateStudyAggregates(systemRepo, projectId, studyId);
}

function getContentTypeForTransferSyntax(transferSyntaxUID: string | undefined): string {
  switch (transferSyntaxUID) {
    case '1.2.840.10008.1.2.4.50':
      return 'image/jpeg';
    case '1.2.840.10008.1.2.4.57':
      return 'image/jpeg';
    case '1.2.840.10008.1.2.4.70':
      return 'image/jpeg';
    case '1.2.840.10008.1.2.4.90':
      return 'image/jp2';
    case '1.2.840.10008.1.2.4.91':
      return 'image/jp2';
    case '1.2.840.10008.1.2.4.201':
      return 'image/jxl';
    case '1.2.840.10008.1.2.4.202':
      return 'image/jxl';
    default:
      return 'application/octet-stream';
  }
}

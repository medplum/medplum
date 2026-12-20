// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, resolveId } from '@medplum/core';
import type { Binary, DicomInstance, DicomSeries, DicomStudy, Patient, Reference } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { Repository } from '../fhir/repo';
import { getProjectSystemRepo } from '../fhir/repo';
import { getTestProjectSystemRepo } from '../fhir/repository/test-utils';
import { getLogger } from '../logger';
import { getBinaryStorage } from '../storage/loader';
import { createTestProject, streamToString, withTestContext } from '../test.setup';
import type { DicomJobData, DicomStudyJobData } from './dicom';
import { addDicomJobs, execDicomJob, execDicomStudyJob, getDicomQueue, initDicomWorker } from './dicom';
import { queueRegistry } from './utils';

let mockReadResult: { meta?: Record<string, unknown>; dict?: Record<string, unknown> };
let mockNaturalized: Record<string, unknown>;
let dicomProjectId: string;
const mockFromAsyncStream = vi.fn();
const mockReadFile = vi.fn();
const mockStartObject = vi.fn();

vi.mock('dcmjs', () => ({
  __esModule: true,
  default: {
    async: {
      AsyncDicomReader: vi.fn().mockImplementation(function () {
        return {
          stream: {
            fromAsyncStream: mockFromAsyncStream,
          },
          readFile: mockReadFile,
        };
      }),
    },
    data: {
      DicomMetaDictionary: {
        naturalizeDataset: vi.fn(function () {
          return mockNaturalized;
        }),
      },
    },
    utilities: {
      DicomMetadataListener: vi.fn().mockImplementation(function () {
        return {
          startObject: mockStartObject,
        };
      }),
    },
  },
}));

describe('DICOM Worker', () => {
  let repo: Repository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
    const testProject = await createTestProject({ withRepo: true });
    repo = testProject.repo;
    dicomProjectId = testProject.project.id;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    mockReadResult = { meta: { TransferSyntaxUID: '1.2.840.10008.1.2.4.50' }, dict: { PixelData: true } };
    mockNaturalized = {
      TransferSyntaxUID: '1.2.840.10008.1.2.4.50',
      PixelData: [new Uint8Array([1, 2, 3]).buffer],
    };
    mockFromAsyncStream.mockResolvedValue(undefined);
    mockReadFile.mockImplementation(async () => mockReadResult);
    mockStartObject.mockClear();
  });

  test('initializes queue without worker', () => {
    const result = initDicomWorker({} as any, { workerEnabled: false });
    expect(result.name).toBe('DicomQueue');
    expect(result.queue).toBeDefined();
    expect(result.worker).toBeUndefined();
  });

  test('getDicomQueue returns queue from registry', () => {
    const queue = { add: vi.fn() };
    vi.spyOn(queueRegistry, 'get').mockReturnValue(queue as any);
    expect(getDicomQueue()).toBe(queue);
  });

  test('addDicomJobs queues job when raw binary changes', async () => {
    const add = vi.fn();
    vi.spyOn(queueRegistry, 'get').mockReturnValue({ add } as any);

    await withTestContext(
      () =>
        addDicomJobs(
          {
            resourceType: 'DicomInstance',
            id: 'instance-id',
            meta: { project: 'project-id' },
            raw: { reference: 'Binary/new' },
          } as WithId<DicomInstance>,
          {
            resourceType: 'DicomInstance',
            raw: { reference: 'Binary/old' },
          } as DicomInstance
        ),
      { requestId: 'request-id', traceId: 'trace-id' }
    );

    expect(add).toHaveBeenCalledWith('DicomJobData', {
      target: { kind: 'project', projectId: 'project-id' },
      id: 'instance-id',
      requestId: 'request-id',
      traceId: 'trace-id',
    });
  });

  test('addDicomJobs skips job when raw binary is unchanged', async () => {
    const add = vi.fn();
    vi.spyOn(queueRegistry, 'get').mockReturnValue({ add } as any);

    await addDicomJobs(
      {
        resourceType: 'DicomInstance',
        id: 'instance-id',
        raw: { reference: 'Binary/same' },
      } as WithId<DicomInstance>,
      {
        resourceType: 'DicomInstance',
        raw: { reference: 'Binary/same' },
      } as DicomInstance
    );

    expect(add).not.toHaveBeenCalled();
  });

  test('execDicomJob skips deleted instances', async () => {
    const instance = await createDicomInstance();
    await repo.deleteResource('DicomInstance', instance.id);

    await expect(execDicomJob(createJob(instance.id))).resolves.toBeUndefined();
  });

  test('execDicomJob removes a stale transfer syntax when the file has none', async () => {
    const instance = await createDicomInstance({ transferSyntaxUid: '1.2.840.10008.1.2.1' });
    mockReadResult = { dict: { PixelData: true } };
    mockNaturalized = {};

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.transferSyntaxUid).toBeUndefined();
  });

  test('execDicomJob skips instance without DICOM dict', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const instance = await createDicomInstance();
    mockReadResult = { meta: { TransferSyntaxUID: '1.2.840.10008.1.2.4.50' } };

    await execDicomJob(createJob(instance.id));

    expect(info).toHaveBeenCalledWith('No DICOM metadata found in instance', { id: instance.id });
  });

  test('execDicomJob skips instance without pixel data', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const instance = await createDicomInstance();
    mockNaturalized = { TransferSyntaxUID: '1.2.840.10008.1.2.4.50' };

    await execDicomJob(createJob(instance.id));

    expect(info).toHaveBeenCalledWith('No PixelData found in DICOM instance', { id: instance.id });
    // Recorded even for instances without frames
    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.transferSyntaxUid).toBe('1.2.840.10008.1.2.4.50');
  });

  test('execDicomJob skips empty pixel data array', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const instance = await createDicomInstance();
    mockNaturalized = { TransferSyntaxUID: '1.2.840.10008.1.2.4.50', PixelData: [] };

    await execDicomJob(createJob(instance.id));

    expect(info).toHaveBeenCalledWith('PixelData is empty or not an array', { id: instance.id, pixelData: [] });
  });

  test('execDicomJob logs unexpected nested pixel data and stores valid frames', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const instance = await createDicomInstance({
      pixelData: [{ reference: 'Binary/replaced' }],
    });
    mockNaturalized = {
      TransferSyntaxUID: '1.2.840.10008.1.2.4.90',
      PixelData: [[new Uint8Array([4, 5]).buffer], 'unexpected'],
    };

    await execDicomJob(createJob(instance.id));

    expect(info).toHaveBeenCalledWith('Unexpected PixelData format', { id: instance.id, pixelData: 'unexpected' });
    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.meta?.author?.reference).toBe('system');
    expect(updated.pixelData).toHaveLength(1);
    const binary = await repo.readReference<Binary>(getFirstPixelData(updated));
    expect(binary.contentType).toBe('image/jp2');
    await expect(streamToString(await getBinaryStorage().readBinary(binary))).resolves.toBe('\u0004\u0005');
  });

  test('execDicomJob stores pixel data using default content type', async () => {
    const instance = await createDicomInstance();
    mockNaturalized = {
      TransferSyntaxUID: 'unknown',
      PixelData: [new Uint8Array([6, 7]).buffer],
    };

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.pixelData).toHaveLength(1);
    const binary = await repo.readReference<Binary>(getFirstPixelData(updated));
    expect(binary.contentType).toBe(ContentType.OCTET_STREAM);
  });

  test.each([
    ['1.2.840.10008.1.2.4.50', 'image/jpeg'],
    ['1.2.840.10008.1.2.4.57', 'image/jpeg'],
    ['1.2.840.10008.1.2.4.70', 'image/jpeg'],
    ['1.2.840.10008.1.2.4.91', 'image/jp2'],
    ['1.2.840.10008.1.2.4.201', 'image/jxl'],
    ['1.2.840.10008.1.2.4.202', 'image/jxl'],
  ])('execDicomJob maps transfer syntax %s to %s', async (transferSyntaxUid, expectedContentType) => {
    const instance = await createDicomInstance();
    mockNaturalized = {
      TransferSyntaxUID: transferSyntaxUid,
      PixelData: [new Uint8Array([8]).buffer],
    };

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    const binary = await repo.readReference<Binary>(getFirstPixelData(updated));
    expect(binary.contentType).toBe(expectedContentType);
  });

  test('execDicomJob skips instance without project', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const { study, series, raw } = await createDicomInstance();
    const instance = await withTestContext(() =>
      getTestProjectSystemRepo().createResource<DicomInstance>({
        resourceType: 'DicomInstance',
        study,
        series,
        sopClassUid: '1.2.3',
        sopInstanceUid: `instance-${Date.now()}-${Math.random()}`,
        metadata: '{}',
        raw,
      })
    );
    expect(instance.meta?.project).toBeUndefined();

    await execDicomJob(createJob(instance.id));

    expect(info).toHaveBeenCalledWith('DICOM instance has no project', { id: instance.id });
  });

  test('execDicomJob skips raw Binary in another project', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const { repo: otherRepo } = await createTestProject({ withRepo: true });
    const otherRaw = await withTestContext(() =>
      otherRepo.createResource<Binary>({ resourceType: 'Binary', contentType: 'application/dicom' })
    );
    // The author could not write this reference, so set it with the system repository
    const created = await createDicomInstance();
    const systemRepo = await getProjectSystemRepo(dicomProjectId);
    const instance = await systemRepo.patchResource<DicomInstance>('DicomInstance', created.id, [
      { op: 'replace', path: '/raw', value: createReference(otherRaw) },
    ]);

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.pixelData).toBeUndefined();
    expect(info).toHaveBeenCalledWith('DICOM instance raw Binary not found', { id: instance.id });
  });

  test('execDicomJob gives frames the security context of the raw Binary', async () => {
    const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
    const raw = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'application/dicom',
      securityContext: createReference(patient),
    });
    await getBinaryStorage().writeBinary(raw, 'instance.dcm', 'application/dicom', Readable.from(Buffer.from('dicom')));
    const instance = await createDicomInstance({ raw: createReference(raw) });

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    const frame = await repo.readReference<Binary>(getFirstPixelData(updated));
    expect(frame.securityContext?.reference).toBe(getReferenceString(patient));
  });

  test('execDicomJob gives frames the security context of the instance when the raw Binary has none', async () => {
    const instance = await createDicomInstance();

    await execDicomJob(createJob(instance.id));

    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    const frame = await repo.readReference<Binary>(getFirstPixelData(updated));
    expect(frame.securityContext?.reference).toBe(getReferenceString(instance));
  });

  test('execDicomJob rethrows missing non-deleted instances', async () => {
    await expect(execDicomJob(createJob('00000000-0000-0000-0000-000000000000'))).rejects.toMatchObject({
      outcome: {
        issue: [expect.objectContaining({ code: 'not-found' })],
      },
    });
  });

  test('execDicomJob rethrows processing errors', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const instance = await createDicomInstance();
    mockReadFile.mockRejectedValueOnce(new Error('reader failed'));

    await expect(execDicomJob(createJob(instance.id))).rejects.toThrow('reader failed');
    expect(info).toHaveBeenCalledWith('DICOM processing error', { id: instance.id, err: expect.any(Error) });
  });

  test('execDicomJob links instances to one study and series in their own project', async () => {
    const add = vi.fn();
    vi.spyOn(queueRegistry, 'get').mockReturnValue({ add } as any);
    const studyInstanceUid = `study-${randomUUID()}`;
    mockNaturalized = {
      TransferSyntaxUID: '1.2.840.10008.1.2.1',
      StudyInstanceUID: studyInstanceUid,
      SeriesInstanceUID: `series-${randomUUID()}`,
      Modality: 'CT',
    };

    // A study with the same UID in another project is never linked
    const otherProject = await createTestProject({ withRepo: true });
    const otherStudy = await otherProject.repo.createResource<DicomStudy>({
      resourceType: 'DicomStudy',
      studyInstanceUid,
    });

    const first = await createDicomInstance({ study: undefined, series: undefined });
    const second = await createDicomInstance({ study: undefined, series: undefined });
    await execDicomJob(createJob(first.id));
    await execDicomJob(createJob(second.id));

    const linkedFirst = await repo.readResource<DicomInstance>('DicomInstance', first.id);
    const linkedSecond = await repo.readResource<DicomInstance>('DicomInstance', second.id);
    expect(linkedSecond.study).toStrictEqual(linkedFirst.study);
    expect(linkedSecond.series).toStrictEqual(linkedFirst.series);
    const study = await repo.readReference(linkedFirst.study as Reference<DicomStudy>);
    expect(study.id).not.toBe(otherStudy.id);
    expect(study.meta?.project).toBe(dicomProjectId);

    expect(add).toHaveBeenCalledWith('DicomStudyJobData', expect.objectContaining({ studyId: study.id }), {
      delay: 5000,
      deduplication: { id: `dicom-study:${study.id}`, ttl: 4000 },
    });
  });

  test('execDicomStudyJob recomputes study and series aggregates', async () => {
    const instance = await createDicomInstance();
    await createDicomInstance({ study: instance.study, series: instance.series });
    const studyId = resolveId(instance.study) as string;

    await execDicomStudyJob({
      data: { target: { kind: 'project', projectId: dicomProjectId }, studyId },
    } as Job<DicomStudyJobData>);

    const study = await repo.readResource<DicomStudy>('DicomStudy', studyId);
    expect(study.numberOfStudyRelatedSeries).toBe(1);
    expect(study.numberOfStudyRelatedInstances).toBe(2);
    const series = await repo.readReference(instance.series as Reference<DicomSeries>);
    expect(series.numberOfSeriesRelatedInstances).toBe(2);
  });

  test('Worker runs study jobs, and skips a deleted study', async () => {
    initDicomWorker(await loadTestConfig());
    const processor = vi.mocked(Worker).mock.calls.at(-1)?.[1] as (job: Job) => Promise<void>;
    const instance = await createDicomInstance();
    const studyId = resolveId(instance.study) as string;
    await repo.deleteResource('DicomStudy', studyId);

    await expect(
      processor({
        name: 'DicomStudyJobData',
        data: { target: { kind: 'project', projectId: dicomProjectId }, studyId },
      } as Job<DicomStudyJobData>)
    ).resolves.toBeUndefined();
  });

  test('execDicomJob does not link an instance without study or series UIDs', async () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    const instance = await createDicomInstance({ study: undefined, series: undefined });
    mockNaturalized = { TransferSyntaxUID: '1.2.840.10008.1.2.4.50' };

    await execDicomJob(createJob(instance.id));

    expect(warn).toHaveBeenCalledWith('DICOM instance has no study or series UID', { projectId: dicomProjectId });
    const updated = await repo.readResource<DicomInstance>('DicomInstance', instance.id);
    expect(updated.study).toBeUndefined();
  });

  async function createDicomInstance(options?: Partial<DicomInstance>): Promise<WithId<DicomInstance>> {
    const raw = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'application/dicom',
    });
    await getBinaryStorage().writeBinary(raw, 'instance.dcm', 'application/dicom', Readable.from(Buffer.from('dicom')));

    const study = await repo.createResource<DicomStudy>({
      resourceType: 'DicomStudy',
      studyInstanceUid: `study-${Date.now()}-${Math.random()}`,
    });
    const series = await repo.createResource<DicomSeries>({
      resourceType: 'DicomSeries',
      study: createReference(study),
      seriesInstanceUid: `series-${Date.now()}-${Math.random()}`,
    });

    return repo.createResource<DicomInstance>({
      resourceType: 'DicomInstance',
      study: createReference(study),
      series: createReference(series),
      sopClassUid: '1.2.3',
      sopInstanceUid: `instance-${Date.now()}-${Math.random()}`,
      metadata: '{}',
      raw: createReference(raw),
      ...options,
    });
  }
});

function createJob(id: string): Job<DicomJobData> {
  return { data: { target: { kind: 'project', projectId: dicomProjectId }, id } } as Job<DicomJobData>;
}

function getFirstPixelData(instance: DicomInstance): Reference<Binary> {
  expect(instance.pixelData).toHaveLength(1);
  return instance.pixelData?.[0] as Reference<Binary>;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { assert, ContentType, sleep } from '@medplum/core';
import type { FhirRequest } from '@medplum/fhir-router';
import type {
  AsyncJob,
  Binary,
  BulkDataExportOutput,
  Bundle,
  CodeableConcept,
  Encounter,
  Observation,
  Patient,
} from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import express from 'express';
import request from 'supertest';
import type { MockInstance } from 'vitest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { getConfig, loadTestConfig } from '../../config/loader';
import { DatabaseMode, getDatabasePool } from '../../database';
import type { FileSystemStorage } from '../../storage/filesystem';
import { getBinaryStorage } from '../../storage/loader';
import {
  addTestClient,
  createTestProject,
  initTestAuth,
  streamToString,
  waitForAsyncJob,
  withTestContext,
} from '../../test.setup';
import { execBulkExportJob } from '../../workers/bulk-export';
import { queueRegistry } from '../../workers/utils';
import { getTestProjectSystemRepo } from '../repository/test-utils';
import type { ExportParameters } from './export';
import { exportResources, exportResourceType, parseExportParameters } from './export';
import { BulkExporter } from './utils/bulkexporter';

function spyOnDatabasePools(shardId: string): {
  readerSpy: MockInstance;
  writerSpy: MockInstance;
  restore: () => void;
} {
  const readerSpy = vi.spyOn(getDatabasePool(DatabaseMode.READER, shardId), 'query');
  const writerSpy = vi.spyOn(getDatabasePool(DatabaseMode.WRITER, shardId), 'query');
  return {
    readerSpy,
    writerSpy,
    restore: () => {
      readerSpy.mockRestore();
      writerSpy.mockRestore();
    },
  };
}

describe('Export', () => {
  const app = express();
  const systemRepo = getTestProjectSystemRepo();

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    vi.mocked(queueRegistry.get('BulkExportQueue')?.add)?.mockImplementation(async (name, data) => {
      const job = { name, data, queueName: 'BulkExportQueue' } as Job;
      await execBulkExportJob(job);
      return job;
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Kickoff queues the export without running it', async () => {
    const { accessToken, repo } = await createTestProject({ withAccessToken: true, withRepo: true });
    const queue = queueRegistry.get('BulkExportQueue');
    assert(queue);
    vi.mocked(queue.add).mockImplementationOnce(async (name, data) => ({ name, data }) as Job);
    const res = await request(app)
      .get('/fhir/R4/$export?_type=Patient')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(202);
    const id = res.headers['content-location'].split('/').pop() as string;
    expect((await repo.readResource<AsyncJob>('AsyncJob', id)).status).toBe('active');
    expect(queue.add).toHaveBeenLastCalledWith(
      'BulkExport',
      expect.objectContaining({ exportLevel: 'System', types: ['Patient'] }),
      { jobId: id }
    );
  });

  test('Success', async () => {
    const accessToken = await initTestAuth({ membership: { admin: true } });

    const res1 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        address: [{ use: 'home', line: ['123 Main St'], city: 'Anywhere', state: 'CA', postalCode: '90210' }],
        telecom: [
          { system: 'phone', value: '555-555-5555' },
          { system: 'email', value: 'alice@example.com' },
        ],
      });
    expect(res1).toHaveStatus(201);

    // Create observation
    const res2 = await request(app)
      .post(`/fhir/R4/Observation`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: { reference: `Patient/${res1.body.id}` },
      });
    expect(res2).toHaveStatus(201);

    // Start the export
    const initRes = await request(app)
      .post('/fhir/R4/$export')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({});
    expect(initRes).toHaveStatus(202);
    expect(initRes.headers['content-location']).toBeDefined();

    // Check the export status
    const contentLocation = new URL(initRes.headers['content-location']);
    await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);

    const statusRes = await request(app)
      .get(contentLocation.pathname)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(statusRes).toHaveStatus(200);
    const resBody = statusRes.body;
    expect(resBody.requiresAccessToken).toBe(false);

    const output = resBody?.output as BulkDataExportOutput[];
    expect(Object.values(output).map((ex) => ex.type)).toContainExactly([
      'AccessPolicy',
      'ClientApplication',
      'Observation',
      'Patient',
      'Project',
      'ProjectMembership',
    ]);

    // Get the export content
    const outputLocation = new URL(output.find((o) => o.type === 'Observation')?.url as string);
    const outputContent = (getBinaryStorage() as FileSystemStorage).readFileByUrlForTests(outputLocation);

    // Output format is "ndjson", new line delimited JSON
    // However, we only expect one Observation, so we can parse it as JSON
    const resourceJSON = outputContent.trim().split('\n');
    expect(resourceJSON).toHaveLength(1);
    expect(JSON.parse(resourceJSON[0])?.subject?.reference).toStrictEqual(`Patient/${res1.body.id}`);
  });

  test('Export output Binary is bound to async job security context', async () => {
    const testProject = await createTestProject({ withAccessToken: true });

    const patientRes = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + testProject.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
        name: [{ given: ['Bound'], family: 'Context' }],
      });
    expect(patientRes).toHaveStatus(201);

    const initRes = await request(app)
      .post('/fhir/R4/$export')
      .set('Authorization', 'Bearer ' + testProject.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({});
    expect(initRes).toHaveStatus(202);

    await waitForAsyncJob(initRes.headers['content-location'], app, testProject.accessToken);

    const statusPath = new URL(initRes.headers['content-location']).pathname;
    const statusRes = await request(app)
      .get(statusPath)
      .set('Authorization', 'Bearer ' + testProject.accessToken);
    expect(statusRes).toHaveStatus(200);
    expect(statusRes.body.requiresAccessToken).toBe(false);

    const output = statusRes.body.output as BulkDataExportOutput[];
    const patientOutput = output.find((entry) => entry.type === 'Patient');
    expect(patientOutput?.url).toBeDefined();
    const binaryId = new URL(patientOutput?.url as string).pathname.split('/').filter(Boolean)[1];
    expect(binaryId).toBeDefined();

    const binaryRes = await request(app)
      .get(`/fhir/R4/Binary/${binaryId}`)
      .set('Authorization', 'Bearer ' + testProject.accessToken)
      .set('Accept', ContentType.FHIR_JSON);
    expect(binaryRes).toHaveStatus(200);
    expect((binaryRes.body as Binary).securityContext?.reference).toStrictEqual(
      `AsyncJob/${new URL(initRes.headers['content-location']).pathname.split('/').filter(Boolean).at(-1)}`
    );

    const restrictedUser = await addTestClient(testProject.project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Binary', interaction: ['read'] }],
      },
    });

    const restrictedBinaryReadRes = await request(app)
      .get(`/fhir/R4/Binary/${binaryId}`)
      .set('Authorization', 'Bearer ' + restrictedUser.accessToken);
    expect(restrictedBinaryReadRes).toHaveStatus(403);

    const restrictedPresignRes = await request(app)
      .get(`/fhir/R4/Binary/${binaryId}/$presigned-url`)
      .set('Authorization', 'Bearer ' + restrictedUser.accessToken);
    expect(restrictedPresignRes).toHaveStatus(403);
  });

  test('System Export Accepted with GET', async () => {
    const accessToken = await initTestAuth();

    // Start the export
    const initRes = await request(app)
      .get('/fhir/R4/$export')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({});
    expect(initRes).toHaveStatus(202);
    expect(initRes.headers['content-location']).toBeDefined();
    await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);
  });

  test('Patient Export Accepted with GET', async () => {
    const accessToken = await initTestAuth();

    // Start the export
    const initRes = await request(app)
      .get('/fhir/R4/Patient/$export')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({});
    expect(initRes).toHaveStatus(202);
    expect(initRes.headers['content-location']).toBeDefined();
    await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);
  });

  test.each([
    '',
    'Observation?_sort=date',
    'Observation?_include=Observation:subject',
    'Patient/123/Observation?status=final',
    'Observation?unknown=x',
  ])('Rejects unsupported _typeFilter %s before starting a job', async (typeFilter) => {
    const accessToken = await initTestAuth();
    const res = await request(app)
      .get('/fhir/R4/$export?_typeFilter=' + encodeURIComponent(typeFilter))
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
    expect(res.headers['content-location']).toBeUndefined();
  });

  test('_typeFilter', async () => {
    const { repo, accessToken } = await createTestProject({ withAccessToken: true, withRepo: true });
    const lab = { coding: [{ code: 'laboratory' }] };
    const vitals = { coding: [{ code: 'vital-signs' }] };
    const createObservation = (status: Observation['status'], category: CodeableConcept): Promise<Observation> =>
      repo.createResource<Observation>({
        resourceType: 'Observation',
        status,
        category: [category],
        code: { text: 'test' },
      });
    const finalLab = await createObservation('final', lab);
    const preliminaryLab = await createObservation('preliminary', lab);
    const finalVitals = await createObservation('final', vitals);
    await createObservation('preliminary', vitals);
    const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
    await repo.createResource<Encounter>({ resourceType: 'Encounter', status: 'finished', class: { code: 'AMB' } });

    const initRes = await request(app)
      .post('/fhir/R4/$export')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: '_type', valueString: 'Patient' },
          { name: '_type', valueString: 'Observation' },
          { name: '_typeFilter', valueString: 'Observation?status=final' },
          { name: '_typeFilter', valueString: 'Observation?category=laboratory' },
          { name: '_typeFilter', valueString: 'Encounter?status=finished' },
        ],
      });
    expect(initRes).toHaveStatus(202);
    await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);

    const statusRes = await request(app)
      .get(new URL(initRes.headers['content-location']).pathname)
      .set('Authorization', 'Bearer ' + accessToken);
    const output = statusRes.body.output as BulkDataExportOutput[];
    const getIds = (type: string): string[] =>
      (getBinaryStorage() as FileSystemStorage)
        .readFileByUrlForTests(new URL(output.find((o) => o.type === type)?.url as string))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).id);

    // Encounter is filtered but not selected by _type, and unfiltered Patient output is unaffected
    expect(output.map((o) => o.type)).toContainExactly(['Observation', 'Patient']);
    expect(getIds('Patient')).toStrictEqual([patient.id]);
    // Filters for the same type are ORed, and finalLab matches both without being duplicated
    expect(getIds('Observation')).toContainExactly([finalLab.id, preliminaryLab.id, finalVitals.id]);
  });

  test.each<[string, Pick<FhirRequest, 'method' | 'query' | 'body'>, ExportParameters]>([
    ['no parameters', { method: 'GET', query: {}, body: undefined }, {}],
    [
      'repeated and comma-delimited query values',
      {
        method: 'GET',
        query: { _type: ['Patient,Observation', 'Encounter'], _since: '2024-01-01T00:00:00Z' },
        body: {},
      },
      { types: ['Patient', 'Observation', 'Encounter'], since: '2024-01-01T00:00:00Z' },
    ],
    ['explicitly empty _type', { method: 'GET', query: { _type: '' }, body: {} }, { types: [''] }],
    [
      'repeated and comma-delimited body values',
      {
        method: 'POST',
        query: {},
        body: {
          resourceType: 'Parameters',
          parameter: [
            { name: '_type', valueString: 'Patient,Observation' },
            { name: '_type', valueString: 'Encounter' },
            { name: '_typeFilter', valueString: 'Observation?status=final,preliminary' },
            { name: '_typeFilter', valueString: 'Encounter?status=finished' },
            { name: '_since', valueInstant: '2024-01-01T00:00:00Z' },
          ],
        },
      },
      {
        types: ['Patient', 'Observation', 'Encounter'],
        typeFilters: ['Observation?status=final,preliminary', 'Encounter?status=finished'],
        since: '2024-01-01T00:00:00Z',
      },
    ],
    [
      'body takes precedence, query fills omitted parameters',
      {
        method: 'POST',
        query: { _type: 'Encounter', _since: '2023-01-01T00:00:00Z' },
        body: { resourceType: 'Parameters', parameter: [{ name: '_type', valueString: 'Patient' }] },
      },
      { types: ['Patient'], since: '2023-01-01T00:00:00Z' },
    ],
  ])('parseExportParameters: %s', (_name, req, expected) => {
    expect(parseExportParameters({ url: '', pathname: '/$export', params: {}, ...req })).toStrictEqual({
      since: undefined,
      types: undefined,
      typeFilters: undefined,
      ...expected,
    });
  });

  test('parseExportParameters rejects non-string _type', () => {
    expect(() =>
      parseExportParameters({
        method: 'POST',
        url: '',
        pathname: '/$export',
        params: {},
        query: {},
        body: { resourceType: 'Parameters', parameter: [{ name: '_type', valueInteger: 5 }] },
      })
    ).toThrow('_type and _typeFilter values must be strings');
  });

  test('exportResourceType iterating through paginated search results', async () =>
    withTestContext(async () => {
      // Scope export to observations created in this test so pagination stays fast.
      const since = new Date().toISOString();

      await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'preliminary',
        subject: { reference: 'Patient/123' },
        code: {
          text: 'patient observation 1',
        },
      });

      await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'preliminary',
        subject: { reference: 'Patient/123' },
        code: {
          text: 'patient observation 2',
        },
      });

      const exporter = new BulkExporter(systemRepo);
      const exportWriteResourceSpy = vi.spyOn(exporter, 'writeResource');
      await exporter.start('http://example.com');

      const { project } = await createTestProject();
      await exportResourceType(exporter, 'Observation', 1, since);
      const bulkDataExport = await exporter.close(project);
      expect(bulkDataExport.status).toBe('completed');
      expect(exportWriteResourceSpy).toHaveBeenCalled();
    }));

  test('Expunges the files of an export cancelled while running', async () =>
    withTestContext(async () => {
      const exporter = new BulkExporter(systemRepo);
      const job = await exporter.start('http://example.com');
      await exporter.writeResource(await systemRepo.createResource<Patient>({ resourceType: 'Patient' }));
      await systemRepo.updateResource<AsyncJob>({ ...job, status: 'cancelled' });

      const { project } = await createTestProject();
      expect(await exporter.close(project)).toMatchObject({ status: 'active' });
      const binary = (await exporter.getWriter('Patient')).binary;
      await expect(systemRepo.readResource('Binary', binary.id)).rejects.toThrow('Not found');
      await expect(getBinaryStorage().readBinary(binary)).rejects.toThrow();
    }));

  test('closeWriter removes only specified resource type from tracking', async () =>
    withTestContext(async () => {
      const exporter = new BulkExporter(systemRepo);
      await exporter.start('http://example.com');

      // Create and write multiple resource types
      const patient = await systemRepo.createResource({
        resourceType: 'Patient',
        name: [{ given: ['Test'], family: 'Patient' }],
      });

      const observation = await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: { reference: `Patient/${patient.id}` },
      });

      await exporter.writeResource(patient);
      await exporter.writeResource(observation);

      // Verify both resource types are tracked
      expect(exporter.resourceSets.size).toBe(2);
      expect(exporter.resourceSets.has('Patient')).toBe(true);
      expect(exporter.resourceSets.has('Observation')).toBe(true);
      expect(exporter.resourceSets.get('Patient')?.has(patient.id)).toBe(true);
      expect(exporter.resourceSets.get('Observation')?.has(observation.id)).toBe(true);

      // Close writer for Observation (which clears tracking for that type)
      await exporter.closeWriter('Observation');

      // Verify only Observation was removed from tracking
      expect(exporter.resourceSets.size).toBe(1);
      expect(exporter.resourceSets.has('Patient')).toBe(true);
      expect(exporter.resourceSets.has('Observation')).toBe(false);
      expect(exporter.resourceSets.get('Patient')?.has(patient.id)).toBe(true);

      const { project } = await createTestProject();
      await exporter.close(project);
    }));

  test('closeWriter called for each resource type during export', async () =>
    withTestContext(async () => {
      // Create test resources
      await systemRepo.createResource({
        resourceType: 'Patient',
        name: [{ given: ['Test'], family: 'Patient' }],
      });

      await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
      });

      const exporter = new BulkExporter(systemRepo);
      const closeWriterSpy = vi.spyOn(exporter, 'closeWriter');

      await exporter.start('http://example.com');
      const { project } = await createTestProject();

      // Export only Patient and Observation types
      await exportResources(exporter, project, ['Patient', 'Observation'], 'System');

      // Verify closeWriter was called for each exported resource type
      expect(closeWriterSpy).toHaveBeenCalledWith('Patient');
      expect(closeWriterSpy).toHaveBeenCalledWith('Observation');

      // Verify that tracking was cleared (resourceSets should be empty after close)
      expect(exporter.resourceSets.size).toBe(0);
    }));

  test('exportResourceType does not track exported resources for dedupe', async () =>
    withTestContext(async () => {
      const since = new Date().toISOString();
      await systemRepo.createResource<Observation>({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'no dedupe' },
      });

      const exporter = new BulkExporter(systemRepo);
      await exporter.start('http://example.com');
      const closeWriter = exporter.closeWriter.bind(exporter);
      let trackedBeforeClose: boolean | undefined;
      vi.spyOn(exporter, 'closeWriter').mockImplementation(async (resourceType) => {
        trackedBeforeClose = exporter.resourceSets.has(resourceType);
        return closeWriter(resourceType);
      });

      await exportResourceType(exporter, 'Observation', 1, since);
      expect(trackedBeforeClose).toBe(false);
      expect(exporter.writers.Observation).toBeDefined();

      const { project } = await createTestProject();
      await exporter.close(project);
    }));

  test('writeResource dedupes by default', async () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

      const exporter = new BulkExporter(systemRepo);
      await exporter.start('http://example.com');
      await exporter.writeResource(patient);
      await exporter.writeResource(patient);

      const { project } = await createTestProject();
      await exporter.close(project);

      const binary = await systemRepo.readResource<Binary>('Binary', exporter.writers.Patient.binary.id);
      const content = await streamToString(await getBinaryStorage().readBinary(binary));
      expect(content.trim().split('\n')).toHaveLength(1);
    }));

  test('Backpressure waits do not leak stream listeners', async () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

      const exporter = new BulkExporter(systemRepo);
      await exporter.start('http://example.com');
      await exporter.writeResource(patient, { skipDedupe: true });
      const stream = exporter.writers.Patient['stream'];
      // Wait for the storage pipeline to attach its own listeners before sampling
      await vi.waitFor(() => expect(stream.listenerCount('error')).toBeGreaterThan(0));
      const baseline = stream.listenerCount('error');

      // Simulate a full buffer on every write so each one waits for 'drain'
      const writeSpy = vi.spyOn(stream, 'write').mockImplementation(() => {
        setImmediate(() => stream.emit('drain'));
        return false;
      });
      for (let i = 0; i < 20; i++) {
        await exporter.writeResource(patient, { skipDedupe: true });
      }
      expect(writeSpy).toHaveBeenCalledTimes(20);
      expect(stream.listenerCount('error')).toBe(baseline);
      writeSpy.mockRestore();

      const { project } = await createTestProject();
      await exporter.close(project);
    }));

  async function exportPatientsSince(accessToken: string, since: string, extra = ''): Promise<Record<string, unknown>> {
    const initRes = await request(app)
      .get(`/fhir/R4/$export?_type=Patient&_since=${encodeURIComponent(since)}${extra}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(initRes).toHaveStatus(202);
    await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);
    const statusRes = await request(app)
      .get(new URL(initRes.headers['content-location']).pathname)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(statusRes).toHaveStatus(200);
    return statusRes.body;
  }

  const readNdjson = <T>(url: string): T[] =>
    (getBinaryStorage() as FileSystemStorage)
      .readFileByUrlForTests(new URL(url))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as T);

  test('Admin _since export lists resources deleted since then in deleted, not output', async () => {
    const { repo, accessToken } = await createTestProject({
      withAccessToken: true,
      withRepo: true,
      membership: { admin: true },
    });
    const deletedBefore = await repo.createResource<Patient>({ resourceType: 'Patient' });
    await repo.deleteResource('Patient', deletedBefore.id);
    await sleep(5);
    const kept = await repo.createResource<Patient>({ resourceType: 'Patient' });
    const since = kept.meta?.lastUpdated as string;
    const deletedAfter = await repo.createResource<Patient>({ resourceType: 'Patient' });
    await repo.deleteResource('Patient', deletedAfter.id);

    const manifest = await exportPatientsSince(accessToken, since);
    const output = manifest.output as BulkDataExportOutput[];
    expect(readNdjson<Patient>(output[0].url).map((p) => p.id)).toStrictEqual([kept.id]);

    const deleted = manifest.deleted as BulkDataExportOutput[];
    expect(deleted.map((d) => d.type)).toStrictEqual(['Bundle']);
    const bundles = readNdjson<Bundle>(deleted[0].url);
    expect(bundles.map((b) => b.type)).toStrictEqual(['transaction']);
    expect(bundles[0].entry).toStrictEqual([{ request: { method: 'DELETE', url: `Patient/${deletedAfter.id}` } }]);
  });

  test.each([
    ['non-admins', {}, ''],
    ['_typeFilter types', { membership: { admin: true } }, `&_typeFilter=${encodeURIComponent('Patient?active=true')}`],
    [
      'admins with a criteria access policy',
      {
        membership: { admin: true },
        accessPolicy: {
          resource: [
            { resourceType: 'AsyncJob' },
            { resourceType: 'Patient' },
            { resourceType: 'Observation', criteria: 'Observation?status=final' },
          ],
        },
      },
      '',
    ],
  ])('Omits deleted for %s', async (_label, options, extra) => {
    const { repo, accessToken } = await createTestProject({ withAccessToken: true, withRepo: true, ...options });
    const since = new Date().toISOString();
    const patient = await repo.createResource<Patient>({ resourceType: 'Patient', active: true });
    await repo.deleteResource('Patient', patient.id);
    expect(await exportPatientsSince(accessToken, since, extra)).not.toHaveProperty('deleted');
  });

  test('transactionTime bounds the export to resources modified before it', async () =>
    withTestContext(async () => {
      const since = new Date().toISOString();
      const before = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      const exporter = new BulkExporter(systemRepo);
      await exporter.start('http://example.com');

      await sleep(5);
      const after = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      await exportResourceType(exporter, 'Patient', 1000, since);
      await sleep(5);
      const updated = await systemRepo.updateResource<Patient>({ ...before, active: true });

      const { project } = await createTestProject();
      const job = await exporter.close(project);

      const binary = await systemRepo.readResource<Binary>('Binary', exporter.writers.Patient.binary.id);
      const content = await streamToString(await getBinaryStorage().readBinary(binary));
      const ids = content
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).id);
      expect(ids).toContain(before.id);
      expect(ids).not.toContain(after.id);

      assert(job.transactionTime);
      expect(job.transactionTime).toBe(exporter.transactionTime);
      expect(Date.parse(job.transactionTime)).toBeLessThan(Date.parse(after.meta?.lastUpdated as string));
      expect(Date.parse(job.transactionTime)).toBeLessThan(Date.parse(updated.meta?.lastUpdated as string));
    }));

  test('transactionTime subtracts the configured margin', async () =>
    withTestContext(async () => {
      const config = getConfig();
      const original = config.bulkExportTransactionTimeMarginMs;
      config.bulkExportTransactionTimeMarginMs = 60_000;
      try {
        const t0 = Date.now();
        const exporter = new BulkExporter(systemRepo);
        const t1 = Date.now();
        const time = Date.parse(exporter.transactionTime);
        expect(time).toBeGreaterThanOrEqual(t0 - 60_000);
        expect(time).toBeLessThanOrEqual(t1 - 60_000);
      } finally {
        config.bulkExportTransactionTimeMarginMs = original;
      }
    }));

  test('System export searches run on the reader pool', async () => {
    const { accessToken, repo } = await createTestProject({
      withAccessToken: true,
      withRepo: true,
      membership: { admin: true },
    });
    await repo.createResource<Patient>({ resourceType: 'Patient' });

    const { readerSpy, writerSpy, restore } = spyOnDatabasePools(repo.shardId);
    try {
      const initRes = await request(app)
        .get('/fhir/R4/$export?_type=Patient')
        .set('Authorization', 'Bearer ' + accessToken);
      expect(initRes).toHaveStatus(202);
      await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);
      const statusRes = await request(app)
        .get(new URL(initRes.headers['content-location']).pathname)
        .set('Authorization', 'Bearer ' + accessToken);
      expect(statusRes).toHaveStatus(200);
      expect((statusRes.body.output as BulkDataExportOutput[]).map((o) => o.type)).toContain('Patient');

      const selectsFrom = (spy: MockInstance): boolean =>
        spy.mock.calls.some(([sql]) => typeof sql === 'string' && sql.includes('FROM "Patient"'));
      expect(selectsFrom(readerSpy)).toBe(true);
      expect(selectsFrom(writerSpy)).toBe(false);
    } finally {
      restore();
    }
  });
});

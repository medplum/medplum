// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString } from '@medplum/core';
import type {
  Binary,
  BulkDataExportOutput,
  Group,
  Observation,
  Organization,
  Patient,
  PractitionerRole,
  Project,
} from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { MockInstance } from 'vitest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { getConfig, loadTestConfig } from '../../config/loader';
import { DatabaseMode, getDatabasePool } from '../../database';
import type { FileSystemStorage } from '../../storage/filesystem';
import { getBinaryStorage } from '../../storage/loader';
import { createTestProject, streamToString, waitForAsyncJob, withTestContext } from '../../test.setup';
import { execBulkExportJob } from '../../workers/bulk-export';
import { queueRegistry } from '../../workers/utils';
import type { Repository, SystemRepository } from '../repo';
import { groupExportResources, groupMemberChunkSize } from './groupexport';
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

describe('Group Export', () => {
  const app = express();
  let accessToken: string;
  let project: WithId<Project>;
  let repo: Repository;
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    vi.mocked(queueRegistry.get('BulkExportQueue')?.add)?.mockImplementation(async (name, data) => {
      const job = { name, data, queueName: 'BulkExportQueue' } as Job;
      await execBulkExportJob(job);
      return job;
    });
    ({ project, accessToken, repo } = await createTestProject({ withAccessToken: true, withRepo: true }));
    systemRepo = repo.getSystemRepo();
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Export Group', async () => {
    // Create first patient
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

    // Create second patient
    const res2 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
        name: [{ given: ['Bob'], family: 'Jones' }],
        address: [{ use: 'home', line: ['456 Happy St'], city: 'Anywhere', state: 'CA', postalCode: '90210' }],
        telecom: [
          { system: 'phone', value: '555-555-1234' },
          { system: 'email', value: 'bob@example.com' },
        ],
      });
    expect(res2).toHaveStatus(201);

    // Create observation
    const res3 = await request(app)
      .post(`/fhir/R4/Observation`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: { reference: `Patient/${res1.body.id}` },
      });
    expect(res3).toHaveStatus(201);

    // Create device
    const res4 = await request(app)
      .post(`/fhir/R4/Device`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Device',
      });
    expect(res4).toHaveStatus(201);

    // Create a group
    const res5 = await request(app)
      .post(`/fhir/R4/Group`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Group',
        type: 'person',
        actual: true,
        member: [
          { entity: { reference: `Patient/${res1.body.id}` } },
          { entity: { reference: `Patient/${res2.body.id}` } },
          { entity: { reference: `Device/${res4.body.id}` } },
        ],
      });
    expect(res5).toHaveStatus(201);

    // Start the export
    const res6 = await request(app)
      .get(`/fhir/R4/Group/${res5.body.id}/$export`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res6).toHaveStatus(202);
    expect(res6.headers['content-location']).toBeDefined();

    const exportResult = await waitForAsyncJob(res6.headers['content-location'], app, accessToken);

    const output = exportResult.output as unknown as BulkDataExportOutput[];
    expect(output).toHaveLength(4);
    expect(output.some((o) => o.type === 'Patient')).toBeTruthy();
    expect(output.some((o) => o.type === 'Device')).toBeTruthy();
    expect(output.some((o) => o.type === 'Observation')).toBeTruthy();
    expect(output.some((o) => o.type === 'Group')).toBeTruthy();
    expect(output[0].url.startsWith(getConfig().storageBaseUrl)).toBeTruthy();
  });

  test('Export Group Accepted with POST', async () => {
    const patientRes = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
    expect(patientRes).toHaveStatus(201);

    const groupRes = await request(app)
      .post(`/fhir/R4/Group`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Group',
        type: 'person',
        actual: true,
        member: [{ entity: { reference: `Patient/${patientRes.body.id}` } }],
      });
    expect(groupRes).toHaveStatus(201);

    const exportRes = await request(app)
      .post(`/fhir/R4/Group/${groupRes.body.id}/$export`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(exportRes).toHaveStatus(202);
    expect(exportRes.headers['content-location']).toBeDefined();
    await waitForAsyncJob(exportRes.headers['content-location'], app, accessToken);
  });

  test('Since filter', async () => {
    const now = new Date();

    // 7 days ago
    const before = new Date(now.getTime() - 1000 * 60 * 60 * 24 * 7);

    // 3 days ago
    const since = new Date(now.getTime() - 1000 * 60 * 60 * 24 * 3);

    // Create patient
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
    // (Use extended mode to get the project metadata)
    const res2 = await request(app)
      .post(`/fhir/R4/Observation`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: { reference: `Patient/${res1.body.id}` },
      });
    expect(res2).toHaveStatus(201);

    // Create observation "3 days ago"
    // (Use systemRepo to set meta.lastUpdated)
    await withTestContext(() =>
      systemRepo.createResource({
        ...res2.body,
        id: undefined,
        meta: {
          ...res2.body.meta,
          lastUpdated: before.toISOString(),
          versionId: undefined,
        },
      })
    );

    // Create group
    const res4 = await request(app)
      .post(`/fhir/R4/Group`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Group',
        type: 'person',
        actual: true,
        member: [{ entity: { reference: `Patient/${res1.body.id}` } }],
      });
    expect(res4).toHaveStatus(201);

    // Start the export with the "_since" filter
    const res5 = await request(app)
      .get(`/fhir/R4/Group/${res4.body.id}/$export?_since=${encodeURIComponent(since.toISOString())}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res5).toHaveStatus(202);
    expect(res5.headers['content-location']).toBeDefined();

    const exportResult = await waitForAsyncJob(res5.headers['content-location'], app, accessToken);

    const output = exportResult.output as unknown as BulkDataExportOutput[];
    expect(output).toHaveLength(3);
    expect(output.some((o) => o.type === 'Patient')).toBeTruthy();
    expect(output.some((o) => o.type === 'Observation')).toBeTruthy();

    // Get the export content
    const outputLocation = new URL(output.find((o) => o.type === 'Observation')?.url as string);
    const outputContent = (getBinaryStorage() as FileSystemStorage).readFileByUrlForTests(outputLocation);
    expect(outputContent).toBeDefined();

    // Output format is "ndjson", new line delimited JSON
    // However, we only expect one Observation, so we can parse it as JSON
    expect(outputContent.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(outputContent).id).toStrictEqual(res2.body.id);
  });

  test('Type filter', async () => {
    // Create patient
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
    // (Use extended mode to get the project metadata)
    const res2 = await request(app)
      .post(`/fhir/R4/Observation`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: { reference: `Patient/${res1.body.id}` },
      });
    expect(res2).toHaveStatus(201);

    // Create group
    const res3 = await request(app)
      .post(`/fhir/R4/Group`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Group',
        type: 'person',
        actual: true,
        member: [{ entity: { reference: `Patient/${res1.body.id}` } }],
      });
    expect(res3).toHaveStatus(201);

    // Start the export with the "_type" filter
    const res4 = await request(app)
      .get(`/fhir/R4/Group/${res3.body.id}/$export?_type=Patient`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res4).toHaveStatus(202);
    expect(res4.headers['content-location']).toBeDefined();

    const exportResult = await waitForAsyncJob(res4.headers['content-location'], app, accessToken);

    const output = exportResult.output as unknown as BulkDataExportOutput[];
    expect(output.some((o) => o.type === 'Patient')).toBeTruthy();
    expect(output.some((o) => o.type === 'Observation')).not.toBeTruthy();
  });

  test('Rejects _typeFilter', async () => {
    const res = await request(app)
      .get('/fhir/R4/Group/123/$export?_typeFilter=Observation?status=final')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('_typeFilter is not supported');
  });

  test('status accepted with error', async () => {
    // Create group
    const groupRes = await request(app)
      .post(`/fhir/R4/Group`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Group',
        type: 'person',
        actual: true,
        member: [{ entity: { reference: `Patient/1234` } }],
      });
    expect(groupRes).toHaveStatus(201);
    const res4 = await request(app)
      .get(`/fhir/R4/Group/${groupRes.body.id}/$export`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res4).toHaveStatus(202);
    expect(res4.headers['content-location']).toBeDefined();
    await waitForAsyncJob(res4.headers['content-location'], app, accessToken);
  });

  test('groupExportResources without members', async () => {
    const exporter = new BulkExporter(systemRepo);
    const exportWriteResourceSpy = vi.spyOn(exporter, 'writeResource');

    const group: Group = await systemRepo.createResource<Group>({
      resourceType: 'Group',
      type: 'person',
      actual: true,
    });
    await exporter.start('http://example.com');
    await groupExportResources(systemRepo, exporter, project, group);
    const bulkDataExport = await exporter.close(project);
    expect(bulkDataExport.status).toBe('completed');
    expect(exportWriteResourceSpy).toHaveBeenCalledTimes(0);
  });

  test('groupExportResources members without reference', async () => {
    const exporter = new BulkExporter(systemRepo);

    const patient: Patient = await systemRepo.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Alice'], family: 'Smith' }],
      address: [{ use: 'home', line: ['123 Main St'], city: 'Anywhere', state: 'CA', postalCode: '90210' }],
      telecom: [
        { system: 'phone', value: '555-555-5555' },
        { system: 'email', value: 'alice@example.com' },
      ],
    });
    const group: Group = await systemRepo.createResource<Group>({
      resourceType: 'Group',
      type: 'person',
      actual: true,
      member: [{ entity: { display: 'No reference' } }, { entity: { reference: `Patient/${patient.id}` } }],
    });
    await exporter.start('http://example.com');
    await groupExportResources(systemRepo, exporter, project, group);
    const bulkDataExport = await exporter.close(project);
    expect(bulkDataExport.status).toBe('completed');
  });

  test('groupExportResources includes referenced resources', async () => {
    const organization = await repo.createResource<Organization>({ resourceType: 'Organization' });
    const role = await repo.createResource<PractitionerRole>({
      resourceType: 'PractitionerRole',
      organization: createReference(organization),
    });
    const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
    const observation = await repo.createResource<Observation>({
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: createReference(patient),
      performer: [createReference(role)],
    });
    const group = await repo.createResource<Group>({
      resourceType: 'Group',
      type: 'person',
      actual: true,
      member: [{ entity: createReference(patient) }],
    });

    const getExportedReferences = async (types?: string[]): Promise<string[]> => {
      const exporter = new BulkExporter(repo);
      const writeResourceSpy = vi.spyOn(exporter, 'writeResource');
      await exporter.start('http://example.com');
      await groupExportResources(repo, exporter, project, group, types);
      return writeResourceSpy.mock.calls.map(([resource]) => getReferenceString(resource));
    };

    // The Organization is only referenced by the PractitionerRole, which is referenced by the Observation
    expect(await getExportedReferences()).toContainExactly(
      [patient, observation, group, role, organization].map(getReferenceString)
    );
    expect(await getExportedReferences(['Observation'])).toStrictEqual([getReferenceString(observation)]);
    // The Organization is still reached through the PractitionerRole, which _type excludes
    expect(await getExportedReferences(['Observation', 'Organization'])).toContainExactly(
      [observation, organization].map(getReferenceString)
    );
  });

  test('groupExportResources searches large groups in chunks', async () => {
    const patient1 = await repo.createResource<Patient>({ resourceType: 'Patient' });
    const patient2 = await repo.createResource<Patient>({ resourceType: 'Patient' });
    // In the compartments of both patients, which fall in different member chunks
    const observation = await repo.createResource<Observation>({
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: createReference(patient1),
      performer: [createReference(patient2)],
    });
    const group = await repo.createResource<Group>({
      resourceType: 'Group',
      type: 'person',
      actual: true,
      member: [
        { entity: createReference(patient1) },
        ...Array.from({ length: groupMemberChunkSize }, () => ({ entity: { reference: `Patient/${randomUUID()}` } })),
        { entity: createReference(patient2) },
      ],
    });

    const exporter = new BulkExporter(repo);
    await exporter.start('http://example.com');
    await groupExportResources(repo, exporter, project, group, ['Patient', 'Observation']);
    const bulkDataExport = await exporter.close(project);
    expect(bulkDataExport.status).toBe('completed');

    const readOutput = async (resourceType: string): Promise<string[]> => {
      const url = bulkDataExport.output?.parameter?.find((param) => param.part?.[0]?.valueCode === resourceType)
        ?.part?.[1]?.valueUri as string;
      const binary = await systemRepo.readReference<Binary>({ reference: url });
      const content = await streamToString(await getBinaryStorage().readBinary(binary));
      return content
        .trim()
        .split('\n')
        .map((line) => getReferenceString(JSON.parse(line)));
    };
    expect(await readOutput('Patient')).toContainExactly([patient1, patient2].map(getReferenceString));
    expect(await readOutput('Observation')).toStrictEqual([getReferenceString(observation)]);
  });

  test('Export with read-only access policy (no write scope)', () =>
    withTestContext(async () => {
      // Regression: $export is fundamentally a read operation. Its internal AsyncJob
      // and Binary resources are server-side bookkeeping and must not require the caller
      // to have write access -- e.g. a read-only `system/*.read` scope must still work.
      // BulkExporter creates these via the system repo, scoped to the caller's project.

      const readOnlyRepo = repo.clone({
        accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: '*', readonly: true }] },
      });

      const exporter = new BulkExporter(readOnlyRepo);

      // Previously threw OperationOutcomeError(Forbidden): the AsyncJob was created via
      // the caller's (read-only) repo.
      const asyncJob = await exporter.start('http://example.com');
      expect(asyncJob.id).toBeDefined();
      expect(asyncJob.meta?.project).toBe(project.id);

      // Writing output creates a Binary, which must also not require write access.
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Read'], family: 'Only' }],
      });
      await exporter.writeResource(patient);

      const bulkDataExport = await exporter.close(project);
      expect(bulkDataExport.status).toBe('completed');
    }));

  test('Export carries access-policy compartment as account', () =>
    withTestContext(async () => {
      // A caller whose access policy is compartment-scoped must still be able to read back
      // the export's bookkeeping resources, so those resources carry the compartment as an
      // account -- mirroring what the caller's own repo would have assigned on create.
      const org = await systemRepo.createResource<Organization>({ resourceType: 'Organization', name: 'Acme' });
      const compartment = { reference: getReferenceString(org) };
      const { repo, project } = await createTestProject({
        withRepo: true,
        accessPolicy: {
          compartment,
          resource: [{ resourceType: '*', readonly: true }],
        },
      });

      const exporter = new BulkExporter(repo);
      const asyncJob = await exporter.start('http://example.com');
      expect(asyncJob.meta?.accounts).toContainEqual(compartment);

      // Writing output creates a Binary, which carries the same account.
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Compartment'], family: 'Scoped' }],
      });
      await exporter.writeResource(patient);
      expect(exporter.writers.Patient.binary.meta?.accounts).toContainEqual(compartment);

      // The account survives close() so the completed job stays readable.
      const completed = await exporter.close(project);
      expect(completed.meta?.accounts).toContainEqual(compartment);
    }));

  test('Group export searches compartment data on the reader pool', async () => {
    const { accessToken, repo } = await createTestProject({
      withAccessToken: true,
      withRepo: true,
      membership: { admin: true },
    });
    const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
    await repo.createResource<Observation>({
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: createReference(patient),
    });
    const group = await repo.createResource<Group>({
      resourceType: 'Group',
      type: 'person',
      actual: true,
      member: [{ entity: createReference(patient) }],
    });

    const { readerSpy, writerSpy, restore } = spyOnDatabasePools(repo.shardId);
    try {
      const initRes = await request(app)
        .get(`/fhir/R4/Group/${group.id}/$export`)
        .set('Authorization', 'Bearer ' + accessToken);
      expect(initRes).toHaveStatus(202);
      await waitForAsyncJob(initRes.headers['content-location'], app, accessToken);
      const statusRes = await request(app)
        .get(new URL(initRes.headers['content-location']).pathname)
        .set('Authorization', 'Bearer ' + accessToken);
      expect(statusRes).toHaveStatus(200);
      expect((statusRes.body.output as BulkDataExportOutput[]).map((o) => o.type)).toContain('Observation');

      const selectsFrom = (spy: MockInstance): boolean =>
        spy.mock.calls.some(([sql]) => typeof sql === 'string' && sql.includes('FROM "Observation"'));
      expect(selectsFrom(readerSpy)).toBe(true);
      expect(selectsFrom(writerSpy)).toBe(false);
    } finally {
      restore();
    }
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString } from '@medplum/core';
import type {
  Bundle,
  BundleEntryResponse,
  CareTeam,
  Coverage,
  Observation,
  OperationOutcome,
  OperationOutcomeIssue,
  Parameters,
  Patient,
  Practitioner,
  RelatedPerson,
  Task,
  UserConfiguration,
} from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import { randomUUID } from 'crypto';
import express from 'express';
import type { PoolClient } from 'pg';
import type { RateLimiterRes } from 'rate-limiter-flexible';
import { RateLimiterRedis } from 'rate-limiter-flexible';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { AuthenticatedRequestContext, runInAuthenticatedContext, tryGetRequestContext } from '../context';
import { DatabaseMode, getDatabasePool } from '../database';
import { generateAccessToken } from '../oauth/keys';
import * as otelModule from '../otel/otel';
import { createTestProject, initTestAuth, waitForAsyncJob } from '../test.setup';
import type { BatchJobData } from '../workers/batch';
import { execBatchJob as execBatchJobImpl, getBatchQueue } from '../workers/batch';
import { queueRegistry } from '../workers/utils';
import { Repository } from './repo';
import { normalizeShardId, TODO_SHARD_ID } from './sharding';
import { PostgresError } from './sql';

/**
 * Builds a minimal mock BullMQ Job for driving execBatchJob in tests. Provides an in-memory
 * `updateData` so the re-entrant worker can persist its progress marker, and `queueName`/`token`
 * so graceful-shutdown/delay code paths can be exercised.
 * @param data - The batch job data.
 * @param overrides - Optional overrides applied on top of the defaults.
 * @returns A mock Job usable with execBatchJob.
 */
function mockBatchJob(data: BatchJobData, overrides?: Record<string, unknown>): Job<BatchJobData> {
  const job: any = {
    id: '1',
    data,
    queueName: 'BatchQueue',
    token: 'test-token',
    async updateData(newData: BatchJobData) {
      job.data = newData;
    },
    async moveToDelayed() {},
    ...overrides,
  };
  return job as Job<BatchJobData>;
}

async function execBatchJob(job: Job<BatchJobData>): Promise<void> {
  const { authState, requestId, traceId } = job.data;
  await runInAuthenticatedContext(authState, requestId, traceId, { async: true }, () => execBatchJobImpl(job));
}

describe('Batch and Transaction processing', () => {
  const app = express();
  let accessToken: string;
  let baseUrl: string;
  let projectScopedAccessToken: string;
  let projectId: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    baseUrl = config.baseUrl;
    await initApp(app, config);
    const testProject = await createTestProject({
      withAccessToken: true,
      withClient: true,
      project: {
        features: ['transaction-bundles', 'async-batch'],
      },
      membership: { admin: true },
    });
    accessToken = testProject.accessToken;
    projectId = testProject.project.id;
    projectScopedAccessToken = await generateAccessToken(
      {
        login_id: testProject.login.id,
        sub: testProject.client.id,
        username: testProject.client.id,
        client_id: testProject.client.id,
        profile: `${testProject.client.resourceType}/${testProject.client.id}`,
        scope: testProject.login.scope as string,
      },
      { issuer: `${config.issuer}projects/${projectId}/` }
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Batch success', async () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const idSystem = 'http://example.com/uuid';

    const res1 = await request(app)
      .post(`/fhir/R4/Practitioner`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Practitioner' });
    expect(res1).toHaveStatus(201);
    expect(res1.body.resourceType).toStrictEqual('Practitioner');
    const practitioner = res1.body as WithId<Practitioner>;

    const res2 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toStrictEqual('Patient');
    const toDelete = res2.body as WithId<Patient>;

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id1 }],
          },
        },
        {
          request: {
            method: 'GET',
            url: 'Patient?identifier=http://example.com/uuid|' + randomUUID(),
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id2 }],
          },
        },
        {
          request: {
            method: 'DELETE',
            url: getReferenceString(toDelete),
          },
        },
        {
          request: {
            method: 'PUT',
            url: getReferenceString(practitioner),
          },
          resource: {
            ...practitioner,
            gender: 'unknown',
          },
        },
        {
          // Will produce a 404 error in the batch response, but shouldn't fail the entire batch
          request: {
            method: 'GET',
            url: 'Practitioner/does-not-exist',
          },
        },
      ],
    };
    const histogram = vi.spyOn(otelModule, 'recordHistogramValue');
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);

    try {
      const metricOptions = { attributes: { bundleType: 'batch', async: false } };
      expect(histogram).toHaveBeenCalledWith('medplum.batch.entries', 6, metricOptions);
      expect(histogram).toHaveBeenCalledWith('medplum.batch.errors', 1, metricOptions);
      expect(histogram).toHaveBeenCalledWith('medplum.batch.size', expect.any(Number), metricOptions);
    } finally {
      histogram.mockRestore();
    }

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const results = res.body as Bundle;
    expect(results.type).toStrictEqual('batch-response');
    expect(results.entry).toHaveLength(6);

    expect(results.entry?.[0]?.response?.status).toStrictEqual('201');
    expect(results.entry?.[0]?.resource).toMatchObject<Partial<Patient>>({
      resourceType: 'Patient',
      identifier: [{ system: idSystem, value: id1 }],
    });

    expect(results.entry?.[1]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[1]?.resource).toMatchObject<Partial<Bundle>>({
      resourceType: 'Bundle',
      type: 'searchset',
    });
    expect((results.entry?.[1]?.resource as Partial<Bundle>).entry).toBeUndefined();

    expect(results.entry?.[2]?.response?.status).toStrictEqual('201');
    expect(results.entry?.[2]?.resource).toMatchObject<Partial<Patient>>({
      resourceType: 'Patient',
      identifier: [{ system: idSystem, value: id2 }],
    });

    expect(results.entry?.[3]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[3]?.resource).toBeUndefined();

    expect(results.entry?.[4]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[4]?.resource).toMatchObject<Partial<Practitioner>>({
      resourceType: 'Practitioner',
      gender: 'unknown',
    });

    expect(results.entry?.[5]?.response?.status).toStrictEqual('404');
    expect(results.entry?.[5]?.resource).toBeUndefined();
  });

  test('FHIRPath Patch in batch', async () => {
    const created = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(created).toHaveStatus(201);
    const patient = created.body as WithId<Patient>;

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: { method: 'PATCH', url: 'Patient/' + patient.id },
          resource: {
            resourceType: 'Parameters',
            parameter: [
              {
                name: 'operation',
                part: [
                  { name: 'type', valueCode: 'add' },
                  { name: 'path', valueString: 'Patient' },
                  { name: 'name', valueString: 'gender' },
                  { name: 'value', valueCode: 'unknown' },
                ],
              },
            ],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/projects/${projectId}/fhir/R4/`)
      .set('Authorization', 'Bearer ' + projectScopedAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(200);
    const results = res.body as Bundle;
    expect(results.entry?.[0]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[0]?.resource).toMatchObject<Patient>({ resourceType: 'Patient', gender: 'unknown' });

    const reread = await request(app)
      .get(`/fhir/R4/Patient/` + patient.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(reread).toHaveStatus(200);
    expect(reread.body).toMatchObject<Patient>({ resourceType: 'Patient', gender: 'unknown' });
  });

  test('Transaction success', async () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const idSystem = 'http://example.com/uuid';

    const res1 = await request(app)
      .post(`/fhir/R4/Practitioner`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Practitioner' });
    expect(res1).toHaveStatus(201);
    expect(res1.body.resourceType).toStrictEqual('Practitioner');
    const practitioner = res1.body as WithId<Practitioner>;

    const res2 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toStrictEqual('Patient');
    const toDelete = res2.body as WithId<Patient>;

    const res3 = await request(app)
      .post(`/fhir/R4/RelatedPerson`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'RelatedPerson',
        patient: { reference: getReferenceString(toDelete) },
      });
    expect(res3).toHaveStatus(201);
    expect(res3.body.resourceType).toStrictEqual('RelatedPerson');
    const relatedPerson = res3.body as WithId<RelatedPerson>;

    const createdPatientIdentity = 'urn:uuid:c5db5c3b-bd41-4c39-aa8e-2d2a9a038167';
    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: createdPatientIdentity,
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id1 }],
          },
        },
        {
          request: {
            method: 'GET',
            url: 'Patient?identifier=http://example.com/uuid|' + randomUUID(),
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id2 }],
          },
        },
        {
          request: {
            method: 'DELETE',
            url: getReferenceString(toDelete),
          },
        },
        {
          request: {
            method: 'PUT',
            url: getReferenceString(practitioner),
          },
          resource: {
            ...practitioner,
            gender: 'unknown',
          },
        },
        {
          request: {
            method: 'GET',
            url: 'RelatedPerson',
          },
        },
        {
          request: {
            method: 'PUT',
            url: 'RelatedPerson?patient=' + getReferenceString(toDelete),
          },
          resource: { ...relatedPerson, patient: { reference: createdPatientIdentity } },
        },
      ],
    };
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const results = res.body as Bundle;
    expect(results.entry).toHaveLength(7);
    expect(results.type).toStrictEqual('transaction-response');

    expect(results.entry?.[0]?.response?.status).toStrictEqual('201');
    const createdPatient = results.entry?.[0]?.resource as WithId<Patient>;
    expect(createdPatient).toMatchObject<Patient>({
      resourceType: 'Patient',
      identifier: [{ system: idSystem, value: id1 }],
    });

    expect(results.entry?.[1]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[1]?.resource).toMatchObject<Partial<Bundle>>({
      resourceType: 'Bundle',
      type: 'searchset',
    });
    expect((results.entry?.[1]?.resource as Partial<Bundle>).entry).toBeUndefined();

    expect(results.entry?.[2]?.response?.status).toStrictEqual('201');
    expect(results.entry?.[2]?.resource).toMatchObject<Patient>({
      resourceType: 'Patient',
      identifier: [{ system: idSystem, value: id2 }],
    });

    expect(results.entry?.[3]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[3]?.resource).toBeUndefined();

    expect(results.entry?.[4]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[4]?.resource).toMatchObject<Practitioner>({
      resourceType: 'Practitioner',
      gender: 'unknown',
    });

    expect(results.entry?.[5]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[5]?.resource).toMatchObject<Bundle<RelatedPerson>>({
      resourceType: 'Bundle',
      type: 'searchset',
      entry: [
        expect.objectContaining({
          resource: expect.objectContaining({ resourceType: 'RelatedPerson' }),
        }),
      ],
    });

    expect(results.entry?.[6]?.response?.status).toStrictEqual('200');
    expect(results.entry?.[6]?.resource).toMatchObject<Partial<RelatedPerson>>({
      resourceType: 'RelatedPerson',
      patient: { reference: getReferenceString(createdPatient) },
    });
  });

  test('Transaction rollback', async () => {
    const id1 = randomUUID();
    const id2 = randomUUID();
    const idSystem = 'http://example.com/uuid';

    const res1 = await request(app)
      .post(`/fhir/R4/Practitioner`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Practitioner' });
    expect(res1).toHaveStatus(201);
    expect(res1.body.resourceType).toStrictEqual('Practitioner');
    const practitioner = res1.body as WithId<Practitioner>;

    const res2 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toStrictEqual('Patient');
    const toDelete = res2.body as WithId<Patient>;

    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id1 }],
          },
        },
        {
          request: {
            method: 'GET',
            url: 'Patient?identifier=http://example.com/uuid|' + randomUUID(),
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: idSystem, value: id2 }],
          },
        },
        {
          request: {
            method: 'DELETE',
            url: getReferenceString(toDelete),
          },
        },
        {
          request: {
            method: 'PUT',
            url: getReferenceString(practitioner),
          },
          resource: {
            ...practitioner,
            gender: 'unknown',
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Practitioner',
          },
          // Invalid resource — should cause the transaction to be rolled back
          resource: { ...practitioner, gender: ['male', 'female'] as any },
        },
      ],
    };
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(400);
    expect(res.body.resourceType).toStrictEqual('OperationOutcome');

    const res3 = await request(app)
      .get(`/fhir/R4/${getReferenceString(toDelete)}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    // Although DELETE was processed before the failed POST in the transaction,
    // rollback means the resource should still exist after the transaction fails
    expect(res3).toHaveStatus(200);
    expect(res3.body).toMatchObject<Patient>({
      resourceType: 'Patient',
      id: toDelete.id,
    });
  });

  test('Create batch wrong content type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');
    expect(res).toHaveStatus(400);
  });

  test('Conditional create in transaction', async () => {
    const patientIdentifier = randomUUID();
    const encounterIdentifier = randomUUID();
    const conditionIdentifier = randomUUID();
    const practitionerIdentifier = randomUUID();

    const createdPractitioner = await request(app)
      .post('/fhir/R4/Practitioner')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });
    expect(createdPractitioner).toHaveStatus(201);
    const practitionerReference = {
      reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier,
    };

    const patientCreateCondition = 'identifier=http://example.com|' + patientIdentifier;

    const tx: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: 'urn:uuid:' + patientIdentifier,
          request: {
            method: 'POST',
            url: 'Patient',
            ifNoneExist: patientCreateCondition,
          },
          resource: {
            resourceType: 'Patient',
            name: [{ given: ['Bobby' + patientIdentifier], family: 'Tables' }],
            gender: 'unknown',
            identifier: [{ system: 'http://example.com', value: patientIdentifier }],
          },
        },
        {
          fullUrl: 'urn:uuid:' + encounterIdentifier,
          request: {
            method: 'POST',
            url: 'Encounter',
          },
          resource: {
            resourceType: 'Encounter',
            status: 'finished',
            class: {
              system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
              code: 'AMB',
            },
            subject: { reference: 'urn:uuid:' + patientIdentifier },
            diagnosis: [{ condition: { reference: 'urn:uuid:' + conditionIdentifier } }],
          },
        },
        {
          fullUrl: 'urn:uuid:' + conditionIdentifier,
          request: {
            method: 'POST',
            url: 'Condition',
          },
          resource: {
            resourceType: 'Condition',
            verificationStatus: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }],
            },
            subject: { reference: 'urn:uuid:' + patientIdentifier },
            encounter: { reference: 'urn:uuid:' + encounterIdentifier },
            asserter: practitionerReference,
            code: {
              coding: [{ system: 'http://snomed.info/sct', code: '83157008' }],
              text: 'FFI',
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Observation',
          },
          resource: {
            resourceType: 'Observation',
            status: 'final',
            code: {
              coding: [{ system: 'http://loinc.org', code: '31989-7' }],
              text: 'Prion test',
            },
            subject: { reference: 'urn:uuid:' + patientIdentifier },
            valueCodeableConcept: {
              coding: [{ system: 'http://loinc.org', code: 'LA6576-8', display: 'Positive' }],
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Task',
          },
          resource: {
            resourceType: 'Task',
            status: 'requested',
            intent: 'plan',
            encounter: { reference: 'urn:uuid:' + encounterIdentifier },
            owner: practitionerReference,
            description: 'Follow up with B. Tables regarding prognosis',
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(tx);

    expect(res).toHaveStatus(200);
    const ccreateResult = res.body.entry[0].response as BundleEntryResponse;
    expect(ccreateResult.status).toStrictEqual('201');
  });

  test('Conditional update in transaction', async () => {
    const patientIdentifier = randomUUID();

    const createdPatient = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', identifier: [{ value: patientIdentifier }] });
    expect(createdPatient).toHaveStatus(201);
    const patient = createdPatient.body;

    const tx: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: 'urn:uuid:' + patientIdentifier,
          request: {
            method: 'PUT',
            url: 'Patient?identifier=' + patientIdentifier,
          },
          resource: patient,
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(tx);

    expect(res).toHaveStatus(200);
    const updateResult = res.body.entry[0].response as BundleEntryResponse;
    expect(updateResult.status).toStrictEqual('200');
  });

  test('Transaction bundle with ifMatch version checking', async () => {
    // Create two patients
    const patient1Res = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', name: [{ family: 'Doe', given: ['Jane'] }] });
    expect(patient1Res).toHaveStatus(201);
    const patient1 = patient1Res.body as WithId<Patient>;

    const patient2Res = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', name: [{ family: 'Johnson', given: ['Bob'] }], active: true });
    expect(patient2Res).toHaveStatus(201);
    const patient2 = patient2Res.body as WithId<Patient>;

    // Read the current version of resources to get versionIds
    const readPatient1Res = await request(app)
      .get(`/fhir/R4/Patient/${patient1.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    const readPatient1 = readPatient1Res.body as WithId<Patient>;

    const readPatient2Res = await request(app)
      .get(`/fhir/R4/Patient/${patient2.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    const readPatient2 = readPatient2Res.body as WithId<Patient>;

    // Create a transaction bundle with version checking using ETag format W/"versionId"
    const transactionBundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          request: {
            method: 'PUT',
            url: `Patient/${patient1.id}`,
            // Bundle entries use ETag format: W/"versionId"
            ifMatch: readPatient1.meta?.versionId ? `W/"${readPatient1.meta.versionId}"` : undefined,
          },
          resource: {
            ...readPatient1,
            name: [{ family: 'Smith', given: ['John'] }],
          },
        },
        {
          request: {
            method: 'PUT',
            url: `Patient/${patient2.id}`,
            ifMatch: readPatient2.meta?.versionId ? `W/"${readPatient2.meta.versionId}"` : undefined,
          },
          resource: {
            ...readPatient2,
            active: false,
          },
        },
      ],
    };

    // Execute the transaction bundle
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transactionBundle);

    expect(res).toHaveStatus(200);
    const resultBundle = res.body as Bundle;
    expect(resultBundle.entry).toHaveLength(2);

    const result1 = resultBundle.entry?.[0]?.response as BundleEntryResponse;
    const result2 = resultBundle.entry?.[1]?.response as BundleEntryResponse;

    expect(result1?.status).toStrictEqual('200');
    expect(result2?.status).toStrictEqual('200');

    // Verify the updates were successful
    const updatedPatient1Res = await request(app)
      .get(`/fhir/R4/Patient/${patient1.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    const updatedPatient1 = updatedPatient1Res.body as WithId<Patient>;
    expect(updatedPatient1.name?.[0]?.family).toStrictEqual('Smith');
    expect(updatedPatient1.name?.[0]?.given?.[0]).toStrictEqual('John');

    const updatedPatient2Res = await request(app)
      .get(`/fhir/R4/Patient/${patient2.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    const updatedPatient2 = updatedPatient2Res.body as WithId<Patient>;
    expect(updatedPatient2.active).toStrictEqual(false);
  });

  test('Transaction bundle with ifMatch fails on version mismatch', async () => {
    // Create a patient
    const patientRes = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', name: [{ family: 'Doe', given: ['Jane'] }] });
    expect(patientRes).toHaveStatus(201);
    const patient = patientRes.body as WithId<Patient>;

    // Read the current version
    const readPatientRes = await request(app)
      .get(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    const readPatient = readPatientRes.body as WithId<Patient>;
    const originalVersionId = readPatient.meta?.versionId;

    // Update the patient to change its version
    await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...readPatient, name: [{ family: 'Changed', given: ['Other'] }] });

    // Create a transaction bundle with the old versionId - should fail
    const transactionBundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          request: {
            method: 'PUT',
            url: `Patient/${patient.id}`,
            // Use the old versionId - should fail with 412
            ifMatch: originalVersionId ? `W/"${originalVersionId}"` : undefined,
          },
          resource: {
            ...readPatient,
            name: [{ family: 'Smith', given: ['John'] }],
          },
        },
      ],
    };

    // Execute the transaction bundle - should fail
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transactionBundle);

    expect(res).toHaveStatus(412);
  });

  test('Batch FHIRPath PATCH with stale ifMatch fails and does not modify resource', async () => {
    const created = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', active: false });
    expect(created).toHaveStatus(201);
    const patient = created.body as WithId<Patient>;

    // Change the version so the captured versionId is stale
    const updated = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...patient, active: true });
    expect(updated).toHaveStatus(200);

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: {
            method: 'PATCH',
            url: 'Patient/' + patient.id,
            ifMatch: `W/"${patient.meta?.versionId}"`,
          },
          resource: {
            resourceType: 'Parameters',
            parameter: [
              {
                name: 'operation',
                part: [
                  { name: 'type', valueCode: 'add' },
                  { name: 'path', valueString: 'Patient' },
                  { name: 'name', valueString: 'gender' },
                  { name: 'value', valueCode: 'female' },
                ],
              },
            ],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('412');

    // The stale precondition must have prevented the patch from being applied
    const reread = await request(app)
      .get(`/fhir/R4/Patient/` + patient.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(reread).toHaveStatus(200);
    expect((reread.body as Patient).gender).toBeUndefined();
  });

  test('Batch DELETE with ifMatch', async () => {
    const created = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', active: false });
    expect(created).toHaveStatus(201);
    const patient = created.body as WithId<Patient>;

    const updated = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...patient, active: true });
    expect(updated).toHaveStatus(200);

    const deleteBatch = (versionId: string | undefined): Bundle => ({
      resourceType: 'Bundle',
      type: 'batch',
      entry: [{ request: { method: 'DELETE', url: 'Patient/' + patient.id, ifMatch: `W/"${versionId}"` } }],
    });

    // A stale version leaves the resource in place
    const res1 = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(deleteBatch(patient.meta?.versionId));
    expect(res1).toHaveStatus(200);
    expect((res1.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('412');
    const reread = await request(app)
      .get(`/fhir/R4/Patient/` + patient.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(reread).toHaveStatus(200);

    const res2 = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(deleteBatch((updated.body as Patient).meta?.versionId));
    expect(res2).toHaveStatus(200);
    expect((res2.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('200');
    const gone = await request(app)
      .get(`/fhir/R4/Patient/` + patient.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(gone).toHaveStatus(410);
  });

  test('Batch FHIRPath PATCH with current ifMatch succeeds and persists', async () => {
    const created = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', active: false });
    expect(created).toHaveStatus(201);
    const patient = created.body as WithId<Patient>;

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: {
            method: 'PATCH',
            url: 'Patient/' + patient.id,
            ifMatch: `W/"${patient.meta?.versionId}"`,
          },
          resource: {
            resourceType: 'Parameters',
            parameter: [
              {
                name: 'operation',
                part: [
                  { name: 'type', valueCode: 'add' },
                  { name: 'path', valueString: 'Patient' },
                  { name: 'name', valueString: 'gender' },
                  { name: 'value', valueCode: 'female' },
                ],
              },
            ],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('200');

    const reread = await request(app)
      .get(`/fhir/R4/Patient/` + patient.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect((reread.body as Patient).gender).toStrictEqual('female');
  });

  test('Transaction PATCH with stale ifMatch rolls back the whole transaction', async () => {
    const created = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient', active: false });
    expect(created).toHaveStatus(201);
    const patient = created.body as WithId<Patient>;

    // Bump the version so the captured versionId is stale
    const updated = await request(app)
      .put(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...patient, active: true });
    expect(updated).toHaveStatus(200);

    const orgIdentifier = randomUUID();
    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          // A create that must be rolled back when the later PATCH fails its precondition
          request: { method: 'POST', url: 'Organization' },
          resource: { resourceType: 'Organization', identifier: [{ value: orgIdentifier }] },
        },
        {
          request: {
            method: 'PATCH',
            url: 'Patient/' + patient.id,
            ifMatch: `W/"${patient.meta?.versionId}"`,
          },
          resource: {
            resourceType: 'Parameters',
            parameter: [
              {
                name: 'operation',
                part: [
                  { name: 'type', valueCode: 'add' },
                  { name: 'path', valueString: 'Patient' },
                  { name: 'name', valueString: 'gender' },
                  { name: 'value', valueCode: 'female' },
                ],
              },
            ],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(412);

    // The Organization created in the first entry must have been rolled back
    const search = await request(app)
      .get(`/fhir/R4/Organization?identifier=${orgIdentifier}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(search).toHaveStatus(200);
    expect((search.body as Bundle).entry?.length ?? 0).toStrictEqual(0);
  });

  test('Conditional update (create-as-update) in transaction', async () => {
    const careTeamIdentifier = randomUUID();
    const encounterIdentifier = randomUUID();
    const conditionIdentifier = randomUUID();
    const practitionerIdentifier = randomUUID();

    const createdPractitioner = await request(app)
      .post('/fhir/R4/Practitioner')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });
    expect(createdPractitioner).toHaveStatus(201);
    const practitionerReference = {
      reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier,
    };

    const createdPatient = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(createdPatient).toHaveStatus(201);
    const patient = createdPatient.body;
    const patientReference = createReference(patient);
    const careTeamCondition = 'CareTeam?subject=' + patientReference.reference;

    const tx: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: 'urn:uuid:' + careTeamIdentifier,
          request: {
            method: 'PUT',
            url: careTeamCondition,
          },
          resource: {
            resourceType: 'CareTeam',
            status: 'active',
            category: [
              {
                coding: [{ system: 'http://loinc.org', code: 'LA28865-6' }],
                text: 'Holistic Wellness Squad',
              },
            ],
            subject: patientReference,
            participant: [{ member: practitionerReference }],
          },
        },
        {
          fullUrl: 'urn:uuid:' + encounterIdentifier,
          request: {
            method: 'POST',
            url: 'Encounter',
          },
          resource: {
            resourceType: 'Encounter',
            status: 'finished',
            class: {
              system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
              code: 'AMB',
            },
            subject: patientReference,
            diagnosis: [{ condition: { reference: 'urn:uuid:' + conditionIdentifier } }],
          },
        },
        {
          fullUrl: 'urn:uuid:' + conditionIdentifier,
          request: {
            method: 'POST',
            url: 'Condition',
          },
          resource: {
            resourceType: 'Condition',
            verificationStatus: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }],
            },
            subject: patientReference,
            encounter: { reference: 'urn:uuid:' + encounterIdentifier },
            asserter: practitionerReference,
            code: {
              coding: [{ system: 'http://snomed.info/sct', code: '83157008' }],
              text: 'FFI',
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Observation',
          },
          resource: {
            resourceType: 'Observation',
            status: 'final',
            code: {
              coding: [{ system: 'http://loinc.org', code: '31989-7' }],
              text: 'Prion test',
            },
            subject: patientReference,
            valueCodeableConcept: {
              coding: [{ system: 'http://loinc.org', code: 'LA6576-8', display: 'Positive' }],
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Task',
          },
          resource: {
            resourceType: 'Task',
            status: 'requested',
            intent: 'plan',
            encounter: { reference: 'urn:uuid:' + encounterIdentifier },
            owner: { reference: 'urn:uuid:' + careTeamIdentifier },
            description: 'Follow up with B. Tables regarding prognosis',
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(tx);

    expect(res).toHaveStatus(200);
    const ccreateResult = res.body.entry[0].response as BundleEntryResponse;
    expect(ccreateResult.status).toStrictEqual('201');

    // Ensure that ID replacement was performed correctly
    const createdCareTeam = res.body.entry[0].resource as CareTeam;
    const createdTask = res.body.entry.at(-1).resource as Task;
    expect(createdTask.owner?.reference).toStrictEqual(getReferenceString(createdCareTeam));
  });

  test('Resolved intra-Bundle reference cycle with referential integrity validation', async () => {
    const identity1 = 'urn:uuid:c5db5c3b-bd41-4c39-aa8e-2d2a9a038167';
    const identity2 = 'urn:uuid:f897f22a-c8d0-4e47-911b-1bb82bfbdae6';
    const transaction: Bundle<Patient> = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: identity1,
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            link: [{ other: { reference: identity2 }, type: 'seealso' }],
          },
        },
        {
          fullUrl: identity2,
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            link: [{ other: { reference: identity1 }, type: 'seealso' }],
          },
        },
      ],
    };

    const accessToken = await initTestAuth({ project: { checkReferencesOnWrite: true } });
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');
  });

  test('Failed referential integrity check in transaction Bundle', async () => {
    const identity1 = 'urn:uuid:c5db5c3b-bd41-4c39-aa8e-2d2a9a038167';
    const identity2 = 'urn:uuid:f897f22a-c8d0-4e47-911b-1bb82bfbdae6';
    const transaction: Bundle<Patient> = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: identity1,
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: 'http://example.com/test-identity', value: identity1 }],
            link: [{ other: { reference: identity2 }, type: 'seealso' }],
          },
        },
        {
          fullUrl: identity2,
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            link: [
              { other: { reference: identity1 }, type: 'seealso' },
              { other: { reference: 'Patient/missing' }, type: 'replaced-by' },
            ],
          },
        },
      ],
    };

    const accessToken = await initTestAuth({
      project: { checkReferencesOnWrite: true, features: ['transaction-bundles'] },
    });
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(400);
    expect(res.body.resourceType).toStrictEqual('OperationOutcome');

    const res2 = await request(app)
      .get(`/fhir/R4/Patient?identifier=http://example.com/test-identity|${identity1}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send();
    expect(res2).toHaveStatus(200);
    expect(res2.body.entry).toBeUndefined();
  });

  test('Conditional reference resolution', async () => {
    const accessToken = await initTestAuth({ project: { checkReferencesOnWrite: true } });
    const practitionerIdentifier = randomUUID();

    const createdPractitioner = await request(app)
      .post('/fhir/R4/Practitioner')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });
    expect(createdPractitioner).toHaveStatus(201);
    const practitionerReference = {
      reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier,
    };

    const transaction: Bundle<Patient> = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            generalPractitioner: [practitionerReference],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const patient = (res.body as Bundle).entry?.[0]?.resource as WithId<Patient>;
    expect(patient.generalPractitioner?.[0].reference).toStrictEqual(getReferenceString(createdPractitioner.body));
  });

  test('Process batch create ifNoneExist invalid resource type', async () => {
    const identifier = randomUUID();

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'batch',
        entry: [
          {
            request: {
              method: 'POST',
              url: 'XXX',
              ifNoneExist: 'identifier=' + identifier,
            },
            resource: {
              resourceType: 'XXX',
            } as any,
          },
        ],
      });
    expect(res).toHaveStatus(200);
    const bundle = res.body as Bundle;
    expect(bundle.entry).toHaveLength(1);
    expect(bundle.entry?.[0]?.response?.status).toStrictEqual('400');
  });

  test('Batch create as update with client-assigned ID', async () => {
    const { accessToken } = await createTestProject({ withAccessToken: true, membership: { admin: true } });
    const id = randomUUID();

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'batch',
        entry: [{ request: { method: 'PUT', url: 'Patient' }, resource: { resourceType: 'Patient', id } }],
      });
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('400');

    const read = await request(app)
      .get(`/fhir/R4/Patient/${id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(read).toHaveStatus(404);
  });

  test('Repeated batch of related upserts', async () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          fullUrl: 'urn:uuid:889474c7-551f-49cb-88d9-548ab1fcdcac',
          request: { method: 'PUT', url: 'Patient?identifier=126229' },
          resource: {
            resourceType: 'Patient',
            identifier: [{ value: '126229' }],
            active: true,
            meta: {
              profile: [
                'https://medplum.com/profiles/integrations/health-gorilla/StructureDefinition/MedplumHealthGorillaPatient',
              ],
            },
          },
        },
        {
          fullUrl: 'urn:uuid:726c6c4f-4ca8-425e-870e-e43e569d0c4e',
          request: {
            method: 'PUT',
            url: 'RelatedPerson?patient.identifier=126229',
          },
          resource: {
            resourceType: 'RelatedPerson',
            relationship: [
              {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/subscriber-relationship',
                    code: 'spouse',
                    display: 'Spouse',
                  },
                ],
              },
            ],
            patient: { reference: 'urn:uuid:889474c7-551f-49cb-88d9-548ab1fcdcac' },
          },
        },
        {
          fullUrl: 'urn:uuid:f65055bc-5de2-45f5-9f59-ed6adbe77ae0',
          request: {
            method: 'PUT',
            url: 'Coverage?beneficiary.identifier=126229',
          },
          resource: {
            resourceType: 'Coverage',
            status: 'active',
            identifier: [{ value: '1' }],
            subscriberId: '1',
            subscriber: { reference: 'urn:uuid:726c6c4f-4ca8-425e-870e-e43e569d0c4e' },
            relationship: {
              coding: [
                {
                  system: 'http://terminology.hl7.org/CodeSystem/subscriber-relationship',
                  code: 'spouse',
                  display: 'Spouse',
                },
              ],
            },
            beneficiary: { reference: 'urn:uuid:889474c7-551f-49cb-88d9-548ab1fcdcac' },
            payor: [{ reference: 'Organization/091065a4-070b-4482-a863-76507b61e23a' }],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(bundle);
    expect(res).toHaveStatus(200);
    const result = res.body as Bundle;
    expect(result.entry).toHaveLength(3);
    expect(result.entry?.map((e) => e.response?.status)).toStrictEqual(['201', '201', '201']);

    const res2 = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(bundle);
    expect(res).toHaveStatus(200);
    const result2 = res2.body as Bundle;
    expect(result2.entry).toHaveLength(3);
    expect(result2.entry?.map((e) => e.response?.status)).toStrictEqual(['200', '200', '200']);
  });

  test('Async batch', async () => {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: {
            method: 'POST',
            url: 'Observation',
          },
          resource: {
            resourceType: 'Observation',
          } as Observation,
        },
      ],
    };

    const res = await request(app)
      .post(`/projects/${projectId}/fhir/R4/`)
      .set('Authorization', 'Bearer ' + projectScopedAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send(bundle);
    expect(res).toHaveStatus(202);
    const outcome = res.body as OperationOutcome;
    expect(outcome.issue[0].diagnostics).toMatch(`${baseUrl}projects/${projectId}/fhir/R4/job/`);

    // Manually push through BullMQ job. The bundle travels via object storage, not the job data (#9124).
    expect(queue.add).toHaveBeenCalledWith(
      'BatchJobData',
      expect.objectContaining<Partial<BatchJobData>>({ tracking: expect.anything() })
    );
    const enqueued = queue.add.mock.calls[0][1] as BatchJobData & { bundle?: unknown };
    expect(enqueued.bundle).toBeUndefined();

    const job = mockBatchJob(enqueued);
    queue.add.mockClear();

    await expect(execBatchJob(job)).resolves.toBe(undefined);

    const jobUrl = outcome.issue[0].diagnostics as string;
    const asyncJob = await waitForAsyncJob(jobUrl, app, projectScopedAccessToken);
    expect(asyncJob.output).toMatchObject<Parameters>({
      resourceType: 'Parameters',
      parameter: [{ name: 'results', valueReference: { reference: expect.stringMatching(/^Binary\//) } }],
    });

    const resultsReference = asyncJob.output?.parameter?.find((p) => p.name === 'results')?.valueReference?.reference;
    const res2 = await request(app)
      .get(`/fhir/R4/${resultsReference}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(res2).toHaveStatus(200);
    expect(res2.body).toMatchObject<Partial<Bundle>>({
      resourceType: 'Bundle',
      type: 'batch-response',
    });
  });

  test('Async batch does not retry on failure', async () => {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'pergola' as Bundle['type'], // Invalid batch type, with no entries -> error
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send(bundle);
    expect(res).toHaveStatus(202);
    const outcome = res.body as OperationOutcome;
    expect(outcome.issue[0].diagnostics).toMatch('http://');

    // Manually push through BullMQ job. The bundle travels via object storage, not the job data (#9124).
    expect(queue.add).toHaveBeenCalledWith(
      'BatchJobData',
      expect.objectContaining<Partial<BatchJobData>>({ tracking: expect.any(Object) })
    );
    const enqueued = queue.add.mock.calls[0][1] as BatchJobData & { bundle?: unknown };
    expect(enqueued.bundle).toBeUndefined();

    const job = mockBatchJob(enqueued);
    queue.add.mockClear();

    const stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await expect(execBatchJob(job)).resolves.toBe(undefined);
      expect(stdoutWriteSpy).toHaveBeenCalledWith(expect.stringContaining('Unrecognized bundle type: pergola'));
    } finally {
      stdoutWriteSpy.mockRestore();
    }

    const jobUrl = outcome.issue[0].diagnostics as string;
    const asyncJob = await waitForAsyncJob(jobUrl, app, accessToken);
    expect(asyncJob.output).toMatchObject<Parameters>({
      resourceType: 'Parameters',
      parameter: [
        {
          name: 'outcome',
          resource: expect.objectContaining({
            issue: [
              expect.objectContaining<OperationOutcomeIssue>({
                code: 'invalid',
                severity: 'error',
                details: { text: expect.stringContaining('pergola') },
              }),
            ],
          }),
        },
      ],
    });

    expect(queue.add).not.toHaveBeenCalled();
  });

  test('Async batch resumes after graceful shutdown', async () => {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [1, 2, 3, 4].map(() => ({
        request: { method: 'POST', url: 'Patient' },
        resource: { resourceType: 'Patient' },
      })),
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send(bundle);
    expect(res).toHaveStatus(202);
    const outcome = res.body as OperationOutcome;

    const job = mockBatchJob(queue.add.mock.calls[0][1] as BatchJobData);
    queue.add.mockClear();

    // Simulate the queue closing after the first two entries are processed. isClosing is checked
    // at the top of each loop iteration, so returning false twice lets two entries process before
    // the job detects shutdown and delays itself.
    let checks = 0;
    const closeAfterChecks = 2;
    const isClosingSpy = vi.spyOn(queueRegistry, 'isClosing').mockImplementation(() => checks++ >= closeAfterChecks);

    // The delayed job re-throws DelayedError so BullMQ can re-queue it.
    await expect(execBatchJob(job)).rejects.toBeInstanceOf(DelayedError);
    isClosingSpy.mockRestore();

    // Progress was checkpointed into the job data so a future worker can resume.
    expect(job.data.position).toStrictEqual(closeAfterChecks);

    // The AsyncJob must still be in progress (not failed/completed) after being delayed.
    // The status endpoint returns 202 while a job is not in a final state.
    const jobUrl = outcome.issue[0].diagnostics as string;
    const inProgress = await request(app)
      .get(new URL(jobUrl).pathname)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('X-Medplum', 'extended')
      .send();
    expect(inProgress).toHaveStatus(202);

    // Resume on a fresh worker: it rehydrates from durable state and finishes the batch.
    const resumeJob = mockBatchJob(job.data);
    await expect(execBatchJob(resumeJob)).resolves.toBe(undefined);

    const asyncJob = await waitForAsyncJob(jobUrl, app, accessToken);
    const resultsReference = asyncJob.output?.parameter?.find((p) => p.name === 'results')?.valueReference?.reference;
    expect(resultsReference).toMatch(/^Binary\//);

    const res2 = await request(app)
      .get(`/fhir/R4/${resultsReference}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(res2).toHaveStatus(200);
    const results = res2.body as Bundle;
    expect(results.type).toStrictEqual('batch-response');
    // All four entries are present exactly once, across the pre- and post-resume runs.
    expect(results.entry).toHaveLength(4);
    expect(results.entry?.map((e) => e.response?.status)).toStrictEqual(['201', '201', '201', '201']);
  });

  test('Async batch makes partial results available when cancelled', async () => {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [1, 2, 3, 4].map(() => ({
        request: { method: 'POST', url: 'Patient' },
        resource: { resourceType: 'Patient' },
      })),
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send(bundle);
    expect(res).toHaveStatus(202);
    const outcome = res.body as OperationOutcome;
    const jobUrl = outcome.issue[0].diagnostics as string;
    const asyncJobId = new URL(jobUrl).pathname.split('/').at(-2) as string;

    const job = mockBatchJob(queue.add.mock.calls[0][1] as BatchJobData);
    queue.add.mockClear();

    // Process two entries, then delay (simulating a shutdown) to leave durable partial state.
    let checks = 0;
    const isClosingSpy = vi.spyOn(queueRegistry, 'isClosing').mockImplementation(() => checks++ >= 2);
    await expect(execBatchJob(job)).rejects.toBeInstanceOf(DelayedError);
    isClosingSpy.mockRestore();
    const processedBeforeCancel = job.data.position as number;
    expect(processedBeforeCancel).toBeGreaterThan(0);

    // Cancel the AsyncJob out of band.
    const cancelRes = await request(app)
      .post(`/fhir/R4/AsyncJob/${asyncJobId}/$cancel`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(cancelRes).toHaveStatus(200);

    // Resuming a cancelled job must not process further entries; it publishes partial results.
    const resumeJob = mockBatchJob(job.data);
    await expect(execBatchJob(resumeJob)).resolves.toBe(undefined);

    const cancelled = await request(app)
      .get(new URL(jobUrl).pathname)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('X-Medplum', 'extended')
      .send();
    expect(cancelled).toHaveStatus(200);
    expect(cancelled.body.status).toStrictEqual('cancelled');
    const partialRef = cancelled.body.output?.parameter?.find((p: any) => p.name === 'partialResults')?.valueReference
      ?.reference;
    expect(partialRef).toMatch(/^Binary\//);

    const res2 = await request(app)
      .get(`/fhir/R4/${partialRef}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(res2).toHaveStatus(200);
    const partial = res2.body as Bundle;
    expect(partial.type).toStrictEqual('batch-response');
    // Only the entries processed before cancellation have results; the rest are absent.
    expect(partial.entry?.filter(Boolean)).toHaveLength(processedBeforeCancel);
  });

  test('Transaction bundle account propagation', async () => {
    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          fullUrl: 'urn:uuid:b27e3483-3048-4943-b67f-0ca3579078e3',
          request: {
            method: 'POST',
            url: 'Patient',
          },
          resource: {
            resourceType: 'Patient',
            name: [{ family: 'test', given: ['test'] }],
            meta: {
              accounts: [{ reference: 'Organization/4640af05-8f7b-4abb-905d-ee56b0aef229' }],
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'Coverage',
          },
          resource: {
            resourceType: 'Coverage',
            status: 'draft',
            beneficiary: { reference: 'urn:uuid:b27e3483-3048-4943-b67f-0ca3579078e3' },
            payor: [{ reference: 'Organization/7b05cee4-20cc-45b0-a56b-e0a731ec5b0f' }],
          },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send(transaction);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const response = res.body as Bundle;
    expect(response.entry?.[0].resource?.meta?.accounts).toStrictEqual([
      { reference: 'Organization/4640af05-8f7b-4abb-905d-ee56b0aef229' },
    ]);
    expect(response.entry?.[1].resource?.meta?.compartment).toContainEqual({
      reference: 'Organization/4640af05-8f7b-4abb-905d-ee56b0aef229',
    });
  });

  test('Nested transaction in batch', async () => {
    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: { method: 'POST', url: '/' },
          resource: {
            resourceType: 'Bundle',
            type: 'transaction',
            entry: [
              {
                fullUrl: 'urn:uuid:fd801e1f-0788-4920-9609-33ed84c7b39b',
                request: { method: 'POST', url: 'Organization' },
                resource: {
                  resourceType: 'Organization',
                  name: { failing: 'this aint valid' } as unknown as string,
                },
              },
              {
                fullUrl: 'urn:uuid:fd801e1f-0788-4920-9609-33ed84c7b39b',
                request: { method: 'POST', url: 'Organization' },
                resource: {
                  resourceType: 'Organization',
                  name: 'This is valid but the other isnt so this wont be created (except it does)',
                },
              },
            ],
          },
        },
      ],
    };
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send(batch);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const response = res.body as Bundle;
    expect(response).toStrictEqual({
      resourceType: 'Bundle',
      type: 'batch-response',
      entry: [
        {
          response: {
            outcome: {
              resourceType: 'OperationOutcome',
              issue: [
                {
                  severity: 'error',
                  code: 'structure',
                  details: {
                    text: 'Invalid additional property "failing"',
                  },
                  expression: ['Organization.name.failing'],
                },
              ],
            },
            status: '400',
          },
        },
      ],
    });
  });

  test('_include regression test', async () => {
    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          request: {
            method: 'POST',
            url: 'Observation',
          },
          resource: {
            resourceType: 'Observation',
            status: 'final',
            subject: { display: 'Mr. Patient' },
            code: { coding: [{ system: 'http://snomed.info/sct', code: '1234567890' }] },
          },
        },
      ],
    };
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);
    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toStrictEqual('Bundle');

    const results = res.body as Bundle;
    expect(results.entry).toHaveLength(1);
    expect(results.type).toStrictEqual('transaction-response');

    const query = await request(app)
      .get(`/fhir/R4/Observation?_id=${results.entry?.[0].resource?.id}&_include=Observation:subject`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send();

    expect(query).toHaveStatus(200);
    expect(query.body.entry).toHaveLength(1);
  });

  test('Charges FHIR quota once for the whole batch', async () => {
    const { accessToken, membership } = await createTestProject({ withAccessToken: true, withClient: true });
    const consumeSpy = vi.spyOn(RateLimiterRedis.prototype, 'consume');

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        { request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient' } },
        {
          request: { method: 'PUT', url: 'Patient?identifier=http://example.com/uuid|' + randomUUID() },
          resource: { resourceType: 'Patient' },
        },
        { request: { method: 'GET', url: 'Patient/' + randomUUID() } },
        { request: { method: 'GET', url: 'Patient?name=test' } },
        {
          request: {
            method: 'POST',
            url: 'Patient',
            ifNoneExist: 'identifier=http://example.com/uuid|' + randomUUID(),
          },
          resource: { resourceType: 'Patient' },
        },
        { request: { method: 'DELETE', url: 'Patient?identifier=http://example.com/uuid|' + randomUUID() } },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.map((e) => Number.parseInt(e.response?.status ?? '', 10))).toStrictEqual([
      201, 201, 404, 200, 201, 200,
    ]);

    // Create (100) + conditional update (100 + 2 × 20) + read (1) + search (20)
    // + conditional create (100 + 2 × 20) + conditional delete (100 + 2 × 20); unmatched conditional
    // entries search twice, and the up-front charge covers both, so nothing is charged as entries run
    expect(consumeSpy.mock.calls.filter(([key]) => key === membership.id)).toStrictEqual([[membership.id, 541]]);
    consumeSpy.mockRestore();
  });

  test('Charges batch operation work beyond its up-front cost', async () => {
    const { accessToken, membership } = await createTestProject({ withAccessToken: true, withClient: true });
    const consumeSpy = vi.spyOn(RateLimiterRedis.prototype, 'consume');

    // Six searches (6 × 20) exceed the operation's up-front charge of 100
    const query = `{ ${[1, 2, 3, 4, 5, 6].map((i) => `p${i}: PatientList(name: "${randomUUID()}") { id }`).join(' ')} }`;
    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      // A GraphQL entry's body is the GraphQL request, not a FHIR resource
      entry: [{ request: { method: 'POST', url: '$graphql' }, resource: { query } as unknown as Parameters }],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.[0]?.response?.status).toBe('200');

    expect(consumeSpy.mock.calls.filter(([key]) => key === membership.id)).toStrictEqual([
      [membership.id, 100],
      [membership.id, 20],
    ]);
    consumeSpy.mockRestore();
  });

  test('Does not charge FHIR quota up front for non-batch Bundle types', async () => {
    const { accessToken, membership } = await createTestProject({ withAccessToken: true, withClient: true });
    const consumeSpy = vi.spyOn(RateLimiterRedis.prototype, 'consume');

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'collection',
        entry: [{ request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient' } }],
      } satisfies Bundle);
    expect(res).toHaveStatus(400);
    expect(consumeSpy.mock.calls.filter(([key]) => key === membership.id)).toStrictEqual([]);
    consumeSpy.mockRestore();
  });

  test.each([
    ['non-array', { entry: {} }],
    ['null', { entry: [null] }],
  ])('Rejects batch with %s entry', async (_name, body) => {
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Bundle', type: 'batch', ...body });
    expect(res).toHaveStatus(400);
  });

  test('Rejects nested batch with non-array entry', async () => {
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'batch',
        entry: [
          { request: { method: 'POST', url: '/' }, resource: { resourceType: 'Bundle', type: 'batch', entry: {} } },
        ],
      });
    expect(res).toHaveStatus(200);
    expect((res.body as Bundle).entry?.[0]?.response?.status).toStrictEqual('400');
  });

  test('Rejects batch over remaining FHIR quota before processing entries', async () => {
    const { accessToken } = await createTestProject({
      withAccessToken: true,
      project: {
        systemSetting: [
          { name: 'userFhirQuota', valueInteger: 250 },
          { name: 'enableFhirQuota', valueBoolean: true },
        ],
      },
    });

    // Leaves 150 points, less than the batch's 200 but within the limit
    const first = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(first).toHaveStatus(201);

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
      ],
    };

    const createSpy = vi.spyOn(Repository.prototype, 'createResource');
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(batch);
    expect(res).toHaveStatus(429);
    expect(createSpy).not.toHaveBeenCalled();
    createSpy.mockRestore();
  });

  test('Async batch sleeps over rate limit', async () => {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const { accessToken, login, membership, project } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      project: {
        features: ['async-batch'],
        systemSetting: [
          { name: 'userFhirQuota', valueInteger: 200 },
          { name: 'enableFhirQuota', valueBoolean: true },
        ],
      },
    });

    const batch: Bundle = {
      resourceType: 'Bundle',
      type: 'batch',
      entry: [
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
        {
          request: { method: 'POST', url: 'Patient' },
          resource: { resourceType: 'Patient' },
        },
      ],
    };

    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .set('Prefer', 'respond-async')
      .send(batch);
    expect(res).toHaveStatus(202);
    const outcome = res.body as OperationOutcome;
    expect(outcome.issue[0].diagnostics).toMatch('http://');

    // Manually push through BullMQ job. The bundle travels via object storage, not the job data (#9124).
    expect(queue.add).toHaveBeenCalledWith(
      'BatchJobData',
      expect.objectContaining<Partial<BatchJobData>>({ tracking: expect.anything() })
    );
    const enqueued = queue.add.mock.calls[0][1] as BatchJobData & { bundle?: unknown };
    expect(enqueued.bundle).toBeUndefined();

    const job = mockBatchJob(enqueued);
    queue.add.mockClear();

    let count = 0;
    const consumeMock = vi.spyOn(RateLimiterRedis.prototype, 'consume').mockImplementation(async (key, _points) => {
      count = (count + 1) % 3;
      if (!key.toString().includes(membership.id)) {
        // allowed
        return {
          remainingPoints: 100,
          msBeforeNext: 100,
          consumedPoints: 100,
          isFirstInDuration: false,
        } as RateLimiterRes;
      }

      return {
        remainingPoints: 200 - count * 100, // Allow every third call
        msBeforeNext: 20,
        consumedPoints: 100,
        isFirstInDuration: false,
      } as RateLimiterRes;
    });

    const jobResult = runInAuthenticatedContext(
      { login, membership, project, userConfig: {} as unknown as UserConfiguration },
      undefined,
      undefined,
      { async: true },
      () => execBatchJobImpl(job)
    );

    await expect(jobResult).resolves.toBe(undefined);
    // In async context the rate limiter is bypassed entirely (the worker self-throttles via
    // Repository.recordFhirQuota instead), so RateLimiterRedis.consume must never be called.
    expect(consumeMock).toHaveBeenCalledTimes(0);

    const jobUrl = outcome.issue[0].diagnostics as string;
    const asyncJob = await waitForAsyncJob(jobUrl, app, accessToken);
    expect(asyncJob.meta?.project).toStrictEqual(project.id);

    expect(asyncJob.output).toMatchObject<Parameters>({
      resourceType: 'Parameters',
      parameter: [{ name: 'results', valueReference: { reference: expect.stringMatching(/^Binary\//) } }],
    });

    const resultsReference = asyncJob.output?.parameter?.find((p) => p.name === 'results')?.valueReference?.reference;
    const res2 = await request(app)
      .get(`/fhir/R4/${resultsReference}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send();
    expect(res2).toHaveStatus(200);
    expect(res2.body).toMatchObject<Partial<Bundle>>({ resourceType: 'Bundle', type: 'batch-response' });

    const results = res2.body as Bundle;
    expect(results.entry).toHaveLength(4);
    expect(results.type).toStrictEqual('batch-response');
    expect(results.entry?.map((e) => Number.parseInt(e.response?.status ?? '', 10))).toStrictEqual([
      201, 201, 201, 201,
    ]);
  });
});

describe('Transaction bundle SERIALIZABLE retry', () => {
  const app = express();
  let shardId: string;
  let projectId: string;
  let accessToken: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    const testProject = await createTestProject({
      project: { features: ['transaction-bundles'] },
      withAccessToken: true,
    });
    projectId = testProject.project.id;
    accessToken = testProject.accessToken;
    shardId = normalizeShardId(TODO_SHARD_ID); // get via the project returned from createTestProject
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('does not silently drop writes on serialization failure', async () => {
    // Background workers in this process share the writer pool, and they take jobs from test files
    // that run at the same time. Count and fail only the transactions of this test's own request.
    const isTestRequest = (): boolean => {
      const ctx = tryGetRequestContext();
      return ctx instanceof AuthenticatedRequestContext && ctx.project.id === projectId;
    };

    // Mock a one-time serialization failure on the batch's SERIALIZABLE transaction.
    // We wrap the writer pool so that the FIRST COMMIT on a connection that opened a SERIALIZABLE
    // transaction throws 40001 (leaving the real transaction open so withTransaction's rollback
    // path discards the attempt's writes, exactly as a real 40001 at COMMIT would).
    const writerPool = getDatabasePool(DatabaseMode.WRITER, shardId);
    const originalConnect = writerPool.connect.bind(writerPool);

    let serializableBegins = 0;
    let commitFailuresInjected = 0;

    // The pool hands the same client out again after release. Wrap each client once: a second
    // spy would call the first spy, which now runs the second implementation, without end.
    const wrappedClients = new WeakSet<PoolClient>();
    vi.spyOn(writerPool, 'connect').mockImplementation(async (...args: any[]) => {
      const client = (await (originalConnect as any)(...args)) as PoolClient;
      if (wrappedClients.has(client)) {
        return client;
      }
      wrappedClients.add(client);
      const originalQuery = client.query.bind(client);
      let clientOpenedSerializableTx = false;

      vi.spyOn(client, 'query').mockImplementation((text, values, callback) => {
        if (typeof text === 'string' && isTestRequest()) {
          if (text.startsWith('BEGIN')) {
            clientOpenedSerializableTx = text.startsWith('BEGIN ISOLATION LEVEL SERIALIZABLE');
            if (clientOpenedSerializableTx) {
              serializableBegins++;
            }
          } else if (text === 'COMMIT' && clientOpenedSerializableTx && commitFailuresInjected === 0) {
            commitFailuresInjected++;
            // Surface the serialization failure to the retry loop WITHOUT actually committing.
            // The real transaction stays open; withTransaction's catch will ROLLBACK it.
            return Promise.reject(
              Object.assign(new Error('could not serialize access due to read/write dependencies among transactions'), {
                code: PostgresError.SerializationFailure,
              })
            );
          }
        }
        return (originalQuery as any)(text, values, callback);
      });

      return client;
    });

    const identifier = randomUUID();
    const patientUrn = 'urn:uuid:' + randomUUID();
    const transaction: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          // Conditional update requires SERIALIZABLE transaction
          fullUrl: patientUrn,
          request: { method: 'PUT', url: `Patient?identifier=http://example.com/mrn|${identifier}` },
          resource: {
            resourceType: 'Patient',
            identifier: [{ system: 'http://example.com/mrn', value: identifier }],
          } satisfies Patient,
        },
        {
          request: { method: 'POST', url: 'Coverage' },
          resource: {
            resourceType: 'Coverage',
            status: 'active',
            beneficiary: { reference: patientUrn },
            payor: [{ display: 'Test Payor A' }],
          } satisfies Coverage,
        },
        {
          request: { method: 'POST', url: 'Coverage' },
          resource: {
            resourceType: 'Coverage',
            status: 'active',
            beneficiary: { reference: patientUrn },
            payor: [{ display: 'Test Payor B' }],
          } satisfies Coverage,
        },
      ],
    };

    const res = await request(app)
      .post('/fhir/R4/')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(transaction);

    // The failure was injected exactly once, and the transaction was retried (second BEGIN).
    // A real serialization failure against concurrent tests can add another attempt.
    expect(serializableBegins).toBeGreaterThanOrEqual(2);
    expect(commitFailuresInjected).toBe(1);

    // The server reports success to the client...
    expect(res).toHaveStatus(200);
    const responseBundle = res.body as Bundle;
    expect(responseBundle.type).toBe('transaction-response');
    expect(responseBundle.entry?.map((e) => e.response?.status)).toStrictEqual(['201', '201', '201']);

    const createdPatientRef = responseBundle.entry?.[0]?.response?.location as string;
    expect(createdPatientRef).toBeDefined();

    // ...so those resources MUST actually exist. Otherwise, the transaction retry committed
    // an empty transaction and these reads come back empty — silent data loss
    const patientSearch = await request(app)
      .get(`/fhir/R4/Patient?identifier=http://example.com/mrn|${identifier}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(patientSearch).toHaveStatus(200);
    expect((patientSearch.body as Bundle).entry).toHaveLength(1);

    const coverageSearch = await request(app)
      .get(`/fhir/R4/Coverage?beneficiary=${createdPatientRef}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(coverageSearch).toHaveStatus(200);
    expect((coverageSearch.body as Bundle).entry).toHaveLength(2);
  });
});

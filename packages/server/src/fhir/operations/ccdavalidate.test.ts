// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import type { AsyncJob, OperationOutcome } from '@medplum/fhirtypes';
import type { Job } from 'bullmq';
import { Worker } from 'bullmq';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { getConfig, loadTestConfig } from '../../config/loader';
import { initTestAuth, waitForAsyncJob } from '../../test.setup';
import type { CcdaValidateJobData } from '../../workers/ccda-validate';
import { getCcdaValidateQueue, initCcdaValidateWorker } from '../../workers/ccda-validate';

const VALID = `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <typeId root="2.16.840.1.113883.1.3" extension="POCD_HD000040"/>
  <id root="2.16.840.1.113883.19.5" extension="doc-1"/>
  <code code="34133-9" codeSystem="2.16.840.1.113883.6.1" displayName="Summary of episode note"/>
  <effectiveTime value="20240101120000-0500"/>
  <confidentialityCode code="N" codeSystem="2.16.840.1.113883.5.25"/>
  <recordTarget>
    <patientRole>
      <id root="2.16.840.1.113883.19.5" extension="patient-1"/>
      <addr use="HP WP"><city>Anywhere</city></addr>
      <patient><name><given>Alice</given><family>Smith</family></name></patient>
    </patientRole>
  </recordTarget>
  <author>
    <time value="20240101"/>
    <assignedAuthor><id root="2.16.840.1.113883.19.5" extension="author-1"/></assignedAuthor>
  </author>
  <custodian>
    <assignedCustodian>
      <representedCustodianOrganization><id root="2.16.840.1.113883.19.5"/></representedCustodianOrganization>
    </assignedCustodian>
  </custodian>
  <component>
    <structuredBody>
      <component>
        <section>
          <code code="8716-3" codeSystem="2.16.840.1.113883.6.1"/>
          <text><paragraph>Vital signs</paragraph></text>
          <entry>
            <observation classCode="OBS" moodCode="EVN">
              <code code="8867-4" codeSystem="2.16.840.1.113883.6.1"/>
              <effectiveTime value="20240101"/>
              <value xsi:type="PQ" value="72" unit="/min"/>
            </observation>
          </entry>
        </section>
      </component>
    </structuredBody>
  </component>
</ClinicalDocument>`;

describe('$ccda-validate', () => {
  const app = express();
  let accessToken: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    accessToken = await initTestAuth();
  });

  afterAll(async () => {
    await shutdownApp();
  });

  function validate(document?: string, token = accessToken, prefer = 'respond-async'): request.Test {
    return request(app)
      .post('/fhir/R4/$ccda-validate')
      .set('Authorization', 'Bearer ' + token)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', prefer)
      .send({
        resourceType: 'Parameters',
        parameter: document === undefined ? [] : [{ name: 'document', valueString: document }],
      });
  }

  // Starts a validation and returns the queued job and the AsyncJob location
  async function startValidation(document: string): Promise<{ job: Job<CcdaValidateJobData>; location: string }> {
    const queue = getCcdaValidateQueue() as any;
    queue.add.mockClear();
    const res = await validate(document);
    expect(res).toHaveStatus(202);
    const job = { id: 1, data: queue.add.mock.calls[0][1] } as unknown as Job<CcdaValidateJobData>;
    return { job, location: res.headers['content-location'] };
  }

  // Runs the queued job on the worker's processor and returns the OperationOutcome
  async function validateOnWorker(document: string): Promise<OperationOutcome> {
    const { job, location } = await startValidation(document);
    const processor = vi.mocked(Worker).mock.calls.findLast((c) => c[0] === 'CcdaValidateQueue')?.[1] as (
      job: Job
    ) => Promise<void>;
    await processor(job);
    const asyncJob = await waitForAsyncJob(location, app, accessToken);
    return asyncJob.output?.parameter?.find((p) => p.name === 'return')?.resource as OperationOutcome;
  }

  test('Valid document', async () => {
    const outcome = await validateOnWorker(VALID);
    expect(outcome).toMatchObject({ resourceType: 'OperationOutcome', issue: [{ severity: 'information' }] });
  });

  test('Invalid document', async () => {
    const outcome = await validateOnWorker(VALID.replace('<effectiveTime value="20240101120000-0500"/>', ''));
    expect(outcome.issue).toEqual([
      expect.objectContaining({
        severity: 'error',
        details: { text: 'Missing required property' },
        expression: ['ClinicalDocument.effectiveTime'],
      }),
    ]);
  });

  test('Failed jobs mark the AsyncJob as error', async () => {
    const { worker } = initCcdaValidateWorker(getConfig());
    const onCalls = vi.mocked(worker?.on as (...args: any[]) => unknown).mock.calls;
    const failedHandler = onCalls.findLast((c) => c[0] === 'failed')?.[1] as (job?: Job, err?: Error) => Promise<void>;
    const { job } = await startValidation(VALID);

    await failedHandler(undefined, new Error('No job'));
    await failedHandler(job, new Error('Validation failed'));
    const asyncJobId = job.data.tracking.asyncJobId;
    const res = await request(app)
      .get('/fhir/R4/AsyncJob/' + asyncJobId)
      .set('Authorization', 'Bearer ' + accessToken);
    expect((res.body as AsyncJob).status).toBe('error');
  });

  test('Requires respond-async', async () => {
    const res = await validate(VALID, accessToken, '');
    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue[0].details?.text).toBe('Operation requires "Prefer: respond-async"');
  });

  test('Missing document', async () => {
    const res = await validate();
    expect(res).toHaveStatus(400);
  });

  test('Rate limit', async () => {
    const config = getConfig();
    config.rateLimitsEnabled = true;
    try {
      const token = await initTestAuth();
      for (let i = 0; i < 10; i++) {
        expect(await validate(VALID, token)).toHaveStatus(202);
      }
      expect(await validate(VALID, token)).toHaveStatus(429);
    } finally {
      config.rateLimitsEnabled = false;
    }
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import type { Bundle, ProjectSetting } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from './app';
import { loadTestConfig } from './config/loader';
import { createTestProject } from './test.setup';
import type { BatchJobData } from './workers/batch';
import { getBatchQueue } from './workers/batch';

describe('Async batch handler', () => {
  const app = express();

  const bundle: Bundle = {
    resourceType: 'Bundle',
    type: 'batch',
    entry: [{ request: { method: 'POST', url: 'Patient' }, resource: { resourceType: 'Patient' } }],
  };

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  /**
   * Submits an async batch from a project with the given system settings and returns the enqueued
   * job data, whose shape determines which worker path will run it.
   * @param systemSetting - System settings for the submitting project.
   * @returns The job data enqueued on the batch queue.
   */
  async function submitAsyncBatch(systemSetting?: ProjectSetting[]): Promise<BatchJobData> {
    const queue = getBatchQueue() as any;
    queue.add.mockClear();

    const { accessToken } = await createTestProject({
      withAccessToken: true,
      project: { features: ['async-batch'], systemSetting },
    });

    const res = await request(app)
      .post('/fhir/R4/')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send(bundle);
    expect(res).toHaveStatus(202);
    expect(queue.add).toHaveBeenCalledTimes(1);
    return queue.add.mock.calls[0][1] as BatchJobData;
  }

  test('Submits an async batch job', async () => {
    const jobData = await submitAsyncBatch();
    expect(jobData).toMatchObject<Partial<BatchJobData>>({ tracking: expect.any(Object) });
  });

  test.each([
    ['operation', { request: { method: 'POST', url: 'EncryptedSecret/123/$get-value' } }],
    ['encoded with trailing slash', { request: { method: 'POST', url: 'EncryptedSecret/123/%24set-value/?x=1' } }],
    [
      'nested bundle',
      {
        request: { method: 'POST', url: '/' },
        resource: {
          resourceType: 'Bundle',
          type: 'batch',
          entry: [{ request: { method: 'POST', url: 'EncryptedSecret/123/$set-value' } }],
        },
      },
    ],
  ])('Rejects EncryptedSecret value operations: %s', async (_name, entry) => {
    const { accessToken } = await createTestProject({ withAccessToken: true, project: { features: ['async-batch'] } });
    const res = await request(app)
      .post('/fhir/R4/')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Prefer', 'respond-async')
      .send({ resourceType: 'Bundle', type: 'batch', entry: [entry] });
    expect(res).toHaveStatus(400);
  });
});

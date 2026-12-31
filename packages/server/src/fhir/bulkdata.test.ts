// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, getReferenceString } from '@medplum/core';
import type { AsyncJob, Binary, BulkDataExport } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { getBinaryStorage } from '../storage/loader';
import { createTestProject } from '../test.setup';
import type { Repository } from './repo';

const app = express();
let accessToken: string;
let repo: Repository;

describe('Binary', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);

    const testSetup = await createTestProject({ withAccessToken: true, withRepo: true });
    accessToken = testSetup.accessToken;
    repo = testSetup.repo;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Legacy resource translation', async () => {
    const exportResource = await repo.createResource<BulkDataExport>({
      resourceType: 'BulkDataExport',
      status: 'completed',
      request: 'foo',
      requestTime: new Date().toISOString(),
      output: [{ url: 'http://example.com/output', type: 'Patient' }],
      error: [{ url: 'http://example.com/error', type: 'Patient' }],
      deleted: [{ url: 'http://example.com/deleted', type: 'Patient' }],
    });

    const initRes = await request(app)
      .get('/fhir/R4/bulkdata/export/' + exportResource.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended');
    expect(initRes).toHaveStatus(200);
    expect(initRes.body).toMatchObject({
      request: exportResource.request,
      output: exportResource.output,
      error: exportResource.error,
      deleted: exportResource.deleted,
    });
  });

  test('Cancellation', async () => {
    const exportResource = await repo.createResource<BulkDataExport>({
      resourceType: 'BulkDataExport',
      status: 'completed',
      request: 'foo',
      requestTime: new Date().toISOString(),
      output: [{ url: 'http://example.com/output', type: 'Patient' }],
      error: [{ url: 'http://example.com/error', type: 'Patient' }],
      deleted: [{ url: 'http://example.com/deleted', type: 'Patient' }],
    });

    const cancelRes = await request(app)
      .delete('/fhir/R4/bulkdata/export/' + exportResource.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended');
    expect(cancelRes).toHaveStatus(202);

    const initRes = await request(app)
      .get('/fhir/R4/bulkdata/export/' + exportResource.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended');
    expect(initRes).toHaveStatus(404);
  });

  test('Deleting a completed export expunges its files', async () => {
    const job = await repo.createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'active',
      request: 'foo',
      requestTime: new Date().toISOString(),
    });
    const createBinary = (securityContext?: string): Promise<WithId<Binary>> =>
      repo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
        data: Buffer.from('export').toString('base64'),
        securityContext: securityContext ? { reference: securityContext } : undefined,
      });
    const exportFile = await createBinary(getReferenceString(job));
    // A manifest can name any Binary, but only the export's own files may be deleted
    const otherBinary = await createBinary();
    await repo.updateResource<AsyncJob>({
      ...job,
      status: 'completed',
      output: {
        resourceType: 'Parameters',
        parameter: [exportFile, otherBinary].map((binary) => ({
          name: 'output',
          part: [
            { name: 'type', valueCode: 'Patient' },
            { name: 'url', valueUri: getReferenceString(binary) },
          ],
        })),
      },
    });

    const deleteRes = await request(app)
      .delete('/fhir/R4/bulkdata/export/' + job.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(deleteRes).toHaveStatus(202);

    await expect(repo.readResource('Binary', exportFile.id)).rejects.toThrow('Not found');
    await expect(getBinaryStorage().readBinary(exportFile)).rejects.toThrow();
    await expect(repo.readResource('Binary', otherBinary.id)).resolves.toBeDefined();
    await expect(getBinaryStorage().readBinary(otherBinary)).resolves.toBeDefined();
  });

  test('Failed export returns 400 with OperationOutcome', async () => {
    const exportResource = await repo.createResource<BulkDataExport>({
      resourceType: 'BulkDataExport',
      status: 'error',
      request: 'foo',
      requestTime: new Date().toISOString(),
    });

    const res = await request(app)
      .get('/fhir/R4/bulkdata/export/' + exportResource.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended');
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', details: { text: 'Bulk export failed' } }],
    });
  });
});

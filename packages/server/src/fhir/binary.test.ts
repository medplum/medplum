// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType, Logger, createReference } from '@medplum/core';
import type { Binary, Bundle, DocumentReference, OperationOutcomeIssue } from '@medplum/fhirtypes';
import express from 'express';
import type { Duplex } from 'stream';
import { Readable } from 'stream';
import request from 'supertest';
import { vi } from 'vitest';
import zlib from 'zlib';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { getBinaryStorage } from '../storage/loader';
import {
  addTestClient,
  createTestProject,
  getSuperAdminAccessToken,
  initTestAuth,
  streamToString,
} from '../test.setup';
import { DEFAULT_ACCESS_POLICIES } from './default-access-policies';

const app = express();
let accessToken: string;

describe('Binary', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    accessToken = await initTestAuth();
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Create and read binary', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;
    // The presigned URL carries the project, which the response itself omits outside extended mode
    expect(new URL(binary.url).searchParams.get('Project')).toBeTruthy();
    expect(binary.meta.project).toBeUndefined();

    const res2 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.text).toStrictEqual('Hello world');

    // Read as FHIR JSON
    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Accept', ContentType.FHIR_JSON);
    expect(res3).toHaveStatus(200);
    expect(res3.body.resourceType).toBe('Binary');
  });

  test('Read binary not found', async () => {
    const res = await request(app)
      .get('/fhir/R4/Binary/2e9dfab6-a3af-4e5b-9324-483b4c333737')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
  });

  test('Read binary without stored content', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Binary', contentType: ContentType.TEXT });
    expect(res).toHaveStatus(201);

    const binary = res.body as Binary;
    const loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      const res2 = await request(app)
        .get('/fhir/R4/Binary/' + binary.id)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Accept', ContentType.JSON);
      expect(res2).toHaveStatus(404);
      expect(res2.headers['content-type']).toContain(ContentType.FHIR_JSON);
      expect(res2.headers.etag).toBeUndefined();
      expect(res2.headers['last-modified']).toBeUndefined();
      expect(res2.body.resourceType).toStrictEqual('OperationOutcome');
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Error reading Binary content',
        expect.objectContaining({
          binary: `Binary/${binary.id}`,
          err: expect.any(Error),
          versionId: binary.meta?.versionId,
        })
      );
    } finally {
      loggerErrorSpy.mockRestore();
    }
  });

  test('Update and read binary', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;
    const copySpy = vi.spyOn(getBinaryStorage(), 'copyBinary');
    const res2 = await request(app)
      .put('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world 2');
    expect(res2).toHaveStatus(200);
    expect(res2.body.meta.versionId).not.toBe(binary.meta.versionId);
    expect(copySpy).not.toHaveBeenCalled();
    copySpy.mockRestore();

    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.text).toStrictEqual('Hello world 2');

    const res4 = await request(app)
      .get(`/fhir/R4/Binary/${binary.id}/_history/${binary.meta.versionId}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res4).toHaveStatus(200);
    expect(res4.text).toStrictEqual('Hello world');
  });

  test('Raw update runs writeConstraint', async () => {
    const { project } = await createTestProject();
    const member = await addTestClient(project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          {
            resourceType: 'Binary',
            writeConstraint: [{ language: 'text/fhirpath', expression: '%before.exists().not()' }],
          },
        ],
      },
    });
    const auth = 'Bearer ' + member.accessToken;

    const createRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', auth)
      .set('Content-Type', ContentType.TEXT)
      .send('original');
    expect(createRes).toHaveStatus(201);
    const url = '/fhir/R4/Binary/' + createRes.body.id;

    const putRes = await request(app)
      .put(url)
      .set('Authorization', auth)
      .set('Content-Type', ContentType.TEXT)
      .send('replaced');
    expect(putRes).toHaveStatus(403);

    const readRes = await request(app).get(url).set('Authorization', auth);
    expect(readRes.text).toBe('original');
  });

  test('Raw update by a super admin keeps the project of the Binary', async () => {
    // `medplum package publish` streams releases into a separate catalog project this way
    const { project } = await createTestProject();
    const auth = 'Bearer ' + (await getSuperAdminAccessToken());
    const createRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', auth)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Binary', meta: { project: project.id }, contentType: ContentType.FHIR_JSON });
    expect(createRes).toHaveStatus(201);
    const url = '/fhir/R4/Binary/' + createRes.body.id;

    const content = '{"resourceType":"Bundle","type":"transaction"}';
    const putRes = await request(app)
      .put(url)
      .set('Authorization', auth)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(content);
    expect(putRes).toHaveStatus(200);

    const readRes = await request(app)
      .get(url)
      .set('Authorization', auth)
      .set('Accept', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended');
    expect(readRes.body.meta.project).toBe(project.id);
    const contentRes = await request(app).get(url).set('Authorization', auth);
    expect(contentRes.text).toBe(content);
  });

  test('Binary CORS', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('Origin', 'http://localhost:3000')
      .send('Hello world');
    expect(res).toHaveStatus(201);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
  });

  test('Unsupported content encoding', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('Content-Encoding', 'fake')
      .send('Hello world');
    expect(res).toHaveStatus(400);
  });

  test('Deflate', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('Content-Encoding', 'deflate')
      .send(await createBufferForStream('Hello world', zlib.createDeflate()));
    expect(res).toHaveStatus(201);

    const binary = res.body;
    const res2 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.text).toStrictEqual('Hello world');
  });

  test('GZIP', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('Content-Encoding', 'gzip')
      .send(await createBufferForStream('Hello world', zlib.createGzip()));
    expect(res).toHaveStatus(201);

    const binary = res.body;
    const res2 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.text).toStrictEqual('Hello world');
  });

  test('Update with GZIP', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;
    const res2 = await request(app)
      .put('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('Content-Encoding', 'gzip')
      .send(await createBufferForStream('Hello world 2', zlib.createGzip()));
    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.text).toStrictEqual('Hello world 2');
  });

  test('Upload binary in batch', async () => {
    const res = await request(app)
      .post(`/fhir/R4/`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            fullUrl: 'urn:uuid:a0010b42-02ea-411c-a314-9ec144f6c2b8',
            request: { method: 'POST', url: 'Binary' },
            resource: { resourceType: 'Binary', contentType: 'text/plain', data: 'SGVsbG8gV29ybGQh' },
          },
          {
            request: { method: 'POST', url: 'DocumentReference' },
            resource: {
              resourceType: 'DocumentReference',
              status: 'current',
              content: [
                { attachment: { contentType: 'text/plain', url: 'urn:uuid:a0010b42-02ea-411c-a314-9ec144f6c2b8' } },
              ],
            },
          },
        ],
      });
    expect(res).toHaveStatus(200);

    const result = res.body as Bundle;
    expect(result).toBeDefined();
    expect(result.entry).toHaveLength(2);

    const binary = result.entry?.[0]?.resource as Binary;
    const docref = result.entry?.[1]?.resource as DocumentReference;
    expect(docref.content?.[0]?.attachment?.url).toContain(binary.id);

    // Request the binary
    const storage = getBinaryStorage();
    const stream = await storage.readBinary(binary);
    expect(stream).toBeDefined();

    // Verify that the file matches the expected contents
    const content = await streamToString(stream);
    expect(content).toStrictEqual('Hello World!');
  });

  test('Update JSON', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;

    const res1 = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res1).toHaveStatus(201);

    const patient = res1.body;

    const res2 = await request(app)
      .put('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ ...binary, securityContext: createReference(patient) });
    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Accept', ContentType.FHIR_JSON);
    expect(res3).toHaveStatus(200);
    expect(res3.body.securityContext.reference).toStrictEqual(`Patient/${patient.id}`);
  });

  test('Invalid Binary JSON', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;
    const res2 = await request(app)
      .put('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        ...binary,
        data: 'Hello, world!', // Invalid: not encoded as base64Binary
      });
    expect(res2).toHaveStatus(400);

    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Accept', ContentType.FHIR_JSON);
    expect(res3).toHaveStatus(200);
    expect(res3.body.data).toBeUndefined();
  });

  test('Handle non-binary JSON', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res).toHaveStatus(201);

    const binary = res.body;

    // Send a non-binary JSON object
    const res2 = await request(app)
      .put('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .get('/fhir/R4/Binary/' + binary.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.text).toStrictEqual('{"resourceType":"Patient"}');
  });

  test('Error for disallowed file type', async () => {
    const res = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', 'application/x-msdownload')
      .send('Hello world');
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0]).toMatchObject<OperationOutcomeIssue>({ severity: 'error', code: 'invalid' });

    const res2 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', 'application/octet-stream')
      .query({ _filename: 'foo.exe' })
      .send('Hello world');
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0]).toMatchObject<OperationOutcomeIssue>({ severity: 'error', code: 'invalid' });
  });

  test('Default Practitioner policy can create Binaries but not replace or delete them', async () => {
    const { project } = await createTestProject();
    const member = await addTestClient(project, {
      accessPolicy: { resourceType: 'AccessPolicy', ...DEFAULT_ACCESS_POLICIES.Practitioner() },
    });
    const auth = 'Bearer ' + member.accessToken;

    const createRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', auth)
      .set('Content-Type', ContentType.TEXT)
      .send('original');
    expect(createRes).toHaveStatus(201);
    const url = '/fhir/R4/Binary/' + createRes.body.id;

    const readRes = await request(app).get(url).set('Authorization', auth);
    expect(readRes).toHaveStatus(200);
    expect(readRes.text).toBe('original');

    const putRes = await request(app)
      .put(url)
      .set('Authorization', auth)
      .set('Content-Type', ContentType.TEXT)
      .send('replaced');
    expect(putRes).toHaveStatus(403);
    const uploadRes = await request(app)
      .get(url + '/$presigned-url?upload=true')
      .set('Authorization', auth);
    expect(uploadRes).toHaveStatus(403);
    const deleteRes = await request(app).delete(url).set('Authorization', auth);
    expect(deleteRes).toHaveStatus(403);
  });
});

async function createBufferForStream(message: string, stream: Duplex): Promise<Buffer> {
  const input = new Readable();
  input.push(message);
  input.push(null);

  input.pipe(stream);

  return new Promise<Buffer>((resolve, reject) => {
    const _buf: any[] = [];
    stream.on('data', (chunk) => _buf.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(_buf)));
    stream.on('error', (err) => reject(new Error(`error converting stream - ${err}`)));
  });
}

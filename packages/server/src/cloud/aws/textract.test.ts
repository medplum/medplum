// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ComprehendMedicalClient, DetectEntitiesV2Command } from '@aws-sdk/client-comprehendmedical';
import { S3Client } from '@aws-sdk/client-s3';
import {
  GetDocumentAnalysisCommand,
  GetDocumentTextDetectionCommand,
  StartDocumentAnalysisCommand,
  StartDocumentTextDetectionCommand,
  TextractClient,
} from '@aws-sdk/client-textract';
import { ContentType } from '@medplum/core';
import type { Binary, DocumentReference, Media } from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { getConfig, loadTestConfig } from '../../config/loader';
import { Repository } from '../../fhir/repo';
import { createTestProject, initTestAuth } from '../../test.setup';

describe('AWS Textract', () => {
  const app = express();
  let mockS3Client: AwsClientStub<S3Client>;
  let mockTextractClient: AwsClientStub<TextractClient>;
  let mockComprehendClient: AwsClientStub<ComprehendMedicalClient>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.binaryStorage = 's3:textract-test';
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    mockS3Client = mockClient(S3Client);

    mockTextractClient = mockClient(TextractClient);

    mockTextractClient.on(StartDocumentTextDetectionCommand).resolves({
      JobId: 'job-1',
    });

    mockTextractClient
      .on(GetDocumentTextDetectionCommand)
      .resolvesOnce({ JobStatus: 'IN_PROGRESS' })
      .resolvesOnce({ JobStatus: 'SUCCEEDED', Blocks: [{ BlockType: 'PAGE' }] });

    mockComprehendClient = mockClient(ComprehendMedicalClient);
    mockComprehendClient.on(DetectEntitiesV2Command).resolvesOnce({});
  });

  afterEach(() => {
    mockS3Client.restore();
    mockTextractClient.restore();
    mockComprehendClient.restore();
    vi.restoreAllMocks();
  });

  /**
   * Returns the output Media of a source, matched by partOf rather than by _lastUpdated order,
   * which is not stable for resources written in the same millisecond.
   * @param accessToken - The access token.
   * @param source - The source reference string, e.g. `DocumentReference/123`.
   * @returns The output Media whose partOf references the source.
   */
  async function getOutputMedia(accessToken: string, source: string): Promise<Media[]> {
    const searchRes = await request(app)
      .get('/fhir/R4/Media?_count=100')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(searchRes).toHaveStatus(200);
    const media: Media[] = (searchRes.body.entry ?? []).map((e: { resource: Media }) => e.resource);
    return media.filter((m) => m.partOf?.some((r) => r.reference === source));
  }

  async function getDocumentReference(accessToken: string, id: string): Promise<DocumentReference> {
    const res = await request(app)
      .get(`/fhir/R4/DocumentReference/${id}`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    return res.body as DocumentReference;
  }

  async function getOutputBinary(accessToken: string, source: string): Promise<Binary> {
    const outputs = await getOutputMedia(accessToken, source);
    expect(outputs).toHaveLength(1);
    const [output] = outputs;
    // content.url is a presigned storage URL of the form /storage/<id>/<versionId>
    const binaryId = new URL(output.content.url as string).pathname.split('/').filter(Boolean)[1];
    const binaryRes = await request(app)
      .get(`/fhir/R4/Binary/${binaryId}`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Accept', ContentType.FHIR_JSON);
    expect(binaryRes).toHaveStatus(200);
    return binaryRes.body as Binary;
  }

  async function createMedia(accessToken: string): Promise<string> {
    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);
    const mediaRes = await request(app)
      .post('/fhir/R4/Media')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Media',
        status: 'completed',
        content: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id },
      });
    expect(mediaRes).toHaveStatus(201);
    return mediaRes.body.id;
  }

  test('Happy path', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    const patientRes = await request(app)
      .post('/fhir/R4/Patient')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Patient' });
    expect(patientRes).toHaveStatus(201);
    const patientRef = 'Patient/' + patientRes.body.id;

    // Step 1: Create a PDF Binary
    const res1 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .set('X-Security-Context', patientRef)
      .send('Hello world');
    expect(res1).toHaveStatus(201);

    // Step 2: Create a Media
    const res2 = await request(app)
      .post('/fhir/R4/Media')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Media',
        status: 'completed',
        content: {
          contentType: 'application/pdf',
          url: 'Binary/' + res1.body.id,
        },
      });
    expect(res2).toHaveStatus(201);

    // Step 3: Submit the Media to Textract
    const res3 = await request(app)
      .post(`/fhir/R4/Media/${res2.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.body.Blocks).toBeDefined();
    expect(mockTextractClient.commandCalls(StartDocumentTextDetectionCommand)).toHaveLength(1);
    expect(mockTextractClient.commandCalls(StartDocumentAnalysisCommand)).toHaveLength(0);

    const output = await getOutputBinary(accessToken, 'Media/' + res2.body.id);
    expect(output.securityContext?.reference).toStrictEqual(patientRef);

    const [media] = await getOutputMedia(accessToken, 'Media/' + res2.body.id);
    expect(media.partOf?.map((r) => r.reference)).toStrictEqual(['Media/' + res2.body.id]);
    expect(media.content.title).toBe('textract.json');
  });

  test('Queries', async () => {
    mockTextractClient.on(StartDocumentAnalysisCommand).resolves({ JobId: 'job-2' });
    mockTextractClient
      .on(GetDocumentAnalysisCommand)
      .resolvesOnce({
        JobStatus: 'SUCCEEDED',
        NextToken: 'page-2',
        Blocks: [{ BlockType: 'LINE', Text: 'DOB: 01/02/1980' }],
      })
      .resolvesOnce({
        JobStatus: 'SUCCEEDED',
        Blocks: [{ BlockType: 'QUERY_RESULT', Text: '01/02/1980', Confidence: 97.5 }],
      });

    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });
    const mediaId = await createMedia(accessToken);

    const res = await request(app)
      .post(`/fhir/R4/Media/${mediaId}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        comprehend: true,
        queries: [{ text: 'What is the patient date of birth?', alias: 'dob', pages: ['*'] }],
      });
    expect(res).toHaveStatus(200);

    expect(mockTextractClient.commandCalls(StartDocumentTextDetectionCommand)).toHaveLength(0);
    const startCalls = mockTextractClient.commandCalls(StartDocumentAnalysisCommand);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].args[0].input.FeatureTypes).toStrictEqual(['QUERIES']);
    expect(startCalls[0].args[0].input.QueriesConfig).toStrictEqual({
      Queries: [{ Text: 'What is the patient date of birth?', Alias: 'dob', Pages: ['*'] }],
    });

    expect(res.body.Blocks.map((b: { Text?: string }) => b.Text)).toStrictEqual(['DOB: 01/02/1980', '01/02/1980']);
    expect(res.body.NextToken).toBeUndefined();

    const comprehendCalls = mockComprehendClient.commandCalls(DetectEntitiesV2Command);
    expect(comprehendCalls).toHaveLength(1);
    expect(comprehendCalls[0].args[0].input.Text).toBe('DOB: 01/02/1980');
  });

  test.each([[[]], [[{ alias: 'dob' }]]])('Invalid queries %j', async (queries) => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });
    const mediaId = await createMedia(accessToken);

    const res = await request(app)
      .post(`/fhir/R4/Media/${mediaId}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ queries });
    expect(res).toHaveStatus(400);
    expect(mockTextractClient.commandCalls(StartDocumentAnalysisCommand)).toHaveLength(0);
  });

  test('Paginated results', async () => {
    // Override the shared single-page mock with a two-page (NextToken) sequence
    mockTextractClient.reset();
    mockTextractClient.on(StartDocumentTextDetectionCommand).resolves({ JobId: 'job-1' });
    mockTextractClient
      .on(GetDocumentTextDetectionCommand)
      .resolvesOnce({ JobStatus: 'SUCCEEDED', NextToken: 'page-2', Blocks: [{ BlockType: 'LINE', Text: 'page one' }] })
      .resolvesOnce({ JobStatus: 'SUCCEEDED', Blocks: [{ BlockType: 'LINE', Text: 'page two' }] });

    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Step 1: Create a PDF Binary
    const res1 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res1).toHaveStatus(201);

    // Step 2: Create a Media
    const res2 = await request(app)
      .post('/fhir/R4/Media')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Media',
        status: 'completed',
        content: { contentType: 'application/pdf', url: 'Binary/' + res1.body.id },
      });
    expect(res2).toHaveStatus(201);

    // Step 3: Submit the Media to Textract
    const res3 = await request(app)
      .post(`/fhir/R4/Media/${res2.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);

    // All pages of Blocks should be present (fails on buggy code: only "page one" returned)
    const texts = res3.body.Blocks.map((b: { Text?: string }) => b.Text);
    expect(texts).toContain('page one');
    expect(texts).toContain('page two');

    // The reported symptom: the merged result should no longer carry a NextToken
    expect(res3.body.NextToken).toBeUndefined();
  });

  test('Comprehend', async () => {
    // Textract returns PAGE, LINE, and WORD blocks; only LINE text should be sent to Comprehend
    mockTextractClient.reset();
    mockTextractClient.on(StartDocumentTextDetectionCommand).resolves({ JobId: 'job-1' });
    mockTextractClient.on(GetDocumentTextDetectionCommand).resolves({
      JobStatus: 'SUCCEEDED',
      Blocks: [
        { BlockType: 'PAGE' },
        { BlockType: 'LINE', Text: 'Patient: Jane Doe' },
        { BlockType: 'WORD', Text: 'Patient:' },
        { BlockType: 'WORD', Text: 'Jane' },
        { BlockType: 'WORD', Text: 'Doe' },
        { BlockType: 'LINE', Text: 'Metformin 500 mg' },
        { BlockType: 'WORD', Text: 'Metformin' },
        { BlockType: 'WORD', Text: '500' },
        { BlockType: 'WORD', Text: 'mg' },
      ],
    });

    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Step 1: Create a PDF Binary
    const res1 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(res1).toHaveStatus(201);

    // Step 2: Create a Media
    const res2 = await request(app)
      .post('/fhir/R4/Media')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Media',
        status: 'completed',
        content: {
          contentType: 'application/pdf',
          url: 'Binary/' + res1.body.id,
        },
      });
    expect(res2).toHaveStatus(201);

    // Step 3: Submit the Media to Textract
    const res3 = await request(app)
      .post(`/fhir/R4/Media/${res2.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ comprehend: true });
    expect(res3).toHaveStatus(200);
    expect(res3.body.Blocks).toBeDefined();

    const comprehendCalls = mockComprehendClient.commandCalls(DetectEntitiesV2Command);
    expect(comprehendCalls).toHaveLength(1);
    expect(comprehendCalls[0].args[0].input.Text).toBe('Patient: Jane Doe\nMetformin 500 mg');
  });

  test('DocumentReference happy path', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Step 1: Create a PDF Binary
    const res1 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world from DocumentReference');
    expect(res1).toHaveStatus(201);

    // Step 2: Create a DocumentReference
    const res2 = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [
          {
            attachment: {
              contentType: 'application/pdf',
              url: 'Binary/' + res1.body.id,
              title: 'Test Document',
            },
          },
        ],
        subject: {
          reference: 'Patient/test-patient',
        },
      });
    expect(res2).toHaveStatus(201);

    // Step 3: Submit the DocumentReference to Textract. A non-boolean linkResults does not enable linking.
    const res3 = await request(app)
      .post(`/fhir/R4/DocumentReference/${res2.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: 'true' });
    expect(res3).toHaveStatus(200);
    expect(res3.body.Blocks).toBeDefined();

    const output = await getOutputBinary(accessToken, 'DocumentReference/' + res2.body.id);
    expect(output.securityContext?.reference).toStrictEqual('DocumentReference/' + res2.body.id);

    const [media] = await getOutputMedia(accessToken, 'DocumentReference/' + res2.body.id);
    expect(media.partOf?.map((r) => r.reference)).toStrictEqual(['DocumentReference/' + res2.body.id]);
    expect(media.content.title).toBe('textract.json');

    // Without linkResults: true, the source document is not modified
    const doc = await getDocumentReference(accessToken, res2.body.id);
    expect(doc.meta?.versionId).toBe(res2.body.meta.versionId);
    expect(doc.context).toBeUndefined();
  });

  test('DocumentReference with Comprehend', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Step 1: Create a PDF Binary
    const res1 = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world from DocumentReference with Comprehend');
    expect(res1).toHaveStatus(201);

    // Step 2: Create a DocumentReference
    const res2 = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [
          {
            attachment: {
              contentType: 'application/pdf',
              url: 'Binary/' + res1.body.id,
              title: 'Test Document with Comprehend',
            },
          },
        ],
        subject: {
          reference: 'Patient/test-patient',
        },
      });
    expect(res2).toHaveStatus(201);

    // Step 3: Submit the DocumentReference to Textract with Comprehend, linking the results
    const res3 = await request(app)
      .post(`/fhir/R4/DocumentReference/${res2.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ comprehend: true, linkResults: true });
    expect(res3).toHaveStatus(200);
    expect(res3.body.Blocks).toBeDefined();

    const outputs = await getOutputMedia(accessToken, 'DocumentReference/' + res2.body.id);
    expect(outputs).toHaveLength(2);
    expect(outputs.map((m) => m.content.title).sort()).toStrictEqual(['comprehend.json', 'textract.json']);
    for (const media of outputs) {
      expect(media.partOf?.map((r) => r.reference)).toStrictEqual(['DocumentReference/' + res2.body.id]);
    }

    const doc = await getDocumentReference(accessToken, res2.body.id);
    expect(doc.context?.related?.map((r) => r.reference).sort()).toStrictEqual(
      outputs.map((m) => 'Media/' + m.id).sort()
    );
  });

  test('DocumentReference with no attachment URL', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Create a DocumentReference with content but no attachment URL
    const res1 = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [
          {
            attachment: {
              contentType: 'application/pdf',
              title: 'Test Document without URL',
            },
          },
        ],
        subject: {
          reference: 'Patient/test-patient',
        },
      });
    expect(res1).toHaveStatus(201);

    // Try to submit the DocumentReference to Textract
    const res2 = await request(app)
      .post(`/fhir/R4/DocumentReference/${res1.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0].details.text).toBe('DocumentReference attachment has no URL');
  });

  test('DocumentReference keeps existing context and appends on each run', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    // Answer every poll, since this test runs Textract twice
    mockTextractClient.reset();
    mockTextractClient.on(StartDocumentTextDetectionCommand).resolves({ JobId: 'job-1' });
    mockTextractClient
      .on(GetDocumentTextDetectionCommand)
      .resolves({ JobStatus: 'SUCCEEDED', Blocks: [{ BlockType: 'PAGE' }] });

    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);

    // context exists but has no related entries yet
    const period = { start: '2026-01-01T00:00:00Z' };
    const docRes = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id } }],
        context: { period },
      });
    expect(docRes).toHaveStatus(201);
    const docId = docRes.body.id;

    const run1 = await request(app)
      .post(`/fhir/R4/DocumentReference/${docId}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(run1).toHaveStatus(200);
    const [first] = await getOutputMedia(accessToken, 'DocumentReference/' + docId);

    const run2 = await request(app)
      .post(`/fhir/R4/DocumentReference/${docId}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(run2).toHaveStatus(200);
    const outputs = await getOutputMedia(accessToken, 'DocumentReference/' + docId);
    expect(outputs).toHaveLength(2);
    const second = outputs.find((m) => m.id !== first.id) as Media;

    const doc = await getDocumentReference(accessToken, docId);
    expect(doc.context?.period).toStrictEqual(period);
    expect(doc.context?.related?.map((r) => r.reference)).toStrictEqual(['Media/' + first.id, 'Media/' + second.id]);
  });

  test('DocumentReference link failure still returns the OCR result', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);

    const docRes = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id } }],
      });
    expect(docRes).toHaveStatus(201);

    const patchSpy = vi.spyOn(Repository.prototype, 'patchResource').mockRejectedValueOnce(new Error('Patch rejected'));

    const res = await request(app)
      .post(`/fhir/R4/DocumentReference/${docRes.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(res).toHaveStatus(200);
    expect(res.body.Blocks).toBeDefined();
    expect(patchSpy).toHaveBeenCalledTimes(1);
    patchSpy.mockRestore();

    // The output is saved and points at its source; only the document link is missing
    const outputs = await getOutputMedia(accessToken, 'DocumentReference/' + docRes.body.id);
    expect(outputs).toHaveLength(1);
    const doc = await getDocumentReference(accessToken, docRes.body.id);
    expect(doc.context?.related).toBeUndefined();
  });

  test('DocumentReference linkResults without update access returns 403 before Textract runs', async () => {
    const { project, accessToken, repo } = await createTestProject({
      project: { features: ['aws-textract'] },
      accessPolicy: {
        resource: [
          { resourceType: 'Binary' },
          { resourceType: 'Media' },
          { resourceType: 'DocumentReference', readonly: true },
        ],
      },
      withAccessToken: true,
      withRepo: true,
    });

    // The caller can read but not update the document, so create the inputs as the system
    const systemRepo = repo.getSystemRepo();
    const binary = await systemRepo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'application/pdf',
      meta: { project: project.id },
    });
    const doc = await systemRepo.createResource<DocumentReference>({
      resourceType: 'DocumentReference',
      status: 'current',
      meta: { project: project.id },
      content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binary.id } }],
    });

    const res = await request(app)
      .post(`/fhir/R4/DocumentReference/${doc.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(res).toHaveStatus(403);
    expect(mockTextractClient.commandCalls(StartDocumentTextDetectionCommand)).toHaveLength(0);
    expect(await getOutputMedia(accessToken, 'DocumentReference/' + doc.id)).toHaveLength(0);

    // Without linkResults, the same caller can still run Textract
    const unlinkedRes = await request(app)
      .post(`/fhir/R4/DocumentReference/${doc.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(unlinkedRes).toHaveStatus(200);
    expect(unlinkedRes.body.Blocks).toBeDefined();
  });

  test('DocumentReference link retries when the document changes first', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);

    const docRes = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id } }],
      });
    expect(docRes).toHaveStatus(201);

    // A separate request adds context.period after the link transaction reads the document but before it
    // patches. The transaction must fail and retry; otherwise `add /context` would replace context and
    // drop the period.
    const docId = docRes.body.id;
    const period = { start: '2026-01-01T00:00:00Z' };
    const originalPatch = Repository.prototype.patchResource;
    const patchSpy = vi.spyOn(Repository.prototype, 'patchResource').mockImplementationOnce(async function (
      this: Repository,
      ...args: Parameters<Repository['patchResource']>
    ) {
      const concurrentRes = await request(app)
        .put(`/fhir/R4/DocumentReference/${docId}`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ ...docRes.body, context: { period } });
      expect(concurrentRes).toHaveStatus(200);
      return originalPatch.apply(this, args);
    });

    const res = await request(app)
      .post(`/fhir/R4/DocumentReference/${docId}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(res).toHaveStatus(200);
    expect(patchSpy).toHaveBeenCalledTimes(2);
    patchSpy.mockRestore();

    const [media] = await getOutputMedia(accessToken, 'DocumentReference/' + docId);
    const doc = await getDocumentReference(accessToken, docId);
    expect(doc.context?.period).toStrictEqual(period);
    expect(doc.context?.related?.map((r) => r.reference)).toStrictEqual(['Media/' + media.id]);
  });

  test('DocumentReference link gives up after repeated transaction conflicts', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);

    const docRes = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id } }],
      });
    expect(docRes).toHaveStatus(201);

    // Pin the retry limit so the expected call count follows the config, not the server default
    const config = getConfig();
    const originalAttempts = config.transactionAttempts;
    config.transactionAttempts = 2;

    // A Postgres serialization failure, which withTransaction retries
    const patchSpy = vi
      .spyOn(Repository.prototype, 'patchResource')
      .mockRejectedValue(Object.assign(new Error('could not serialize access'), { code: '40001' }));

    try {
      const res = await request(app)
        .post(`/fhir/R4/DocumentReference/${docRes.body.id}/$aws-textract`)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ linkResults: true });
      expect(res).toHaveStatus(200);
      expect(res.body.Blocks).toBeDefined();
      expect(patchSpy).toHaveBeenCalledTimes(config.transactionAttempts);
    } finally {
      patchSpy.mockRestore();
      config.transactionAttempts = originalAttempts;
    }

    const doc = await getDocumentReference(accessToken, docRes.body.id);
    expect(doc.context?.related).toBeUndefined();
  });

  test('DocumentReference is not linked when Textract fails', async () => {
    const accessToken = await initTestAuth({ project: { features: ['aws-textract'] } });

    mockTextractClient.reset();
    mockTextractClient.on(StartDocumentTextDetectionCommand).resolves({ JobId: 'job-1' });
    mockTextractClient.on(GetDocumentTextDetectionCommand).resolves({ JobStatus: 'FAILED' });

    const binaryRes = await request(app)
      .post('/fhir/R4/Binary')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('Hello world');
    expect(binaryRes).toHaveStatus(201);

    const docRes = await request(app)
      .post('/fhir/R4/DocumentReference')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'application/pdf', url: 'Binary/' + binaryRes.body.id } }],
      });
    expect(docRes).toHaveStatus(201);

    const patchSpy = vi.spyOn(Repository.prototype, 'patchResource');
    const res = await request(app)
      .post(`/fhir/R4/DocumentReference/${docRes.body.id}/$aws-textract`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ linkResults: true });
    expect(res).toHaveStatus(200);
    expect(patchSpy).not.toHaveBeenCalled();

    const doc = await getDocumentReference(accessToken, docRes.body.id);
    expect(doc.context).toBeUndefined();
  });
});

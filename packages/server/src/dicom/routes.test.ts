// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SearchRequest, WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, Logger, Operator } from '@medplum/core';
import type { Binary, DicomInstance, DicomSeries, DicomStudy, Project, Reference } from '@medplum/fhirtypes';
import dcmjs from 'dcmjs';
import type { Request, Response } from 'express';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Response as SuperAgentResponse } from 'superagent';
import request from 'supertest';
import type { MockInstance } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { Repository } from '../fhir/repo';
import { generateAccessToken } from '../oauth/keys';
import { getBinaryStorage } from '../storage/loader';
import { addTestClient, createTestProject } from '../test.setup';
import { findAndExecDicomJobs } from '../workers/test-utils';
import { handleSearchSeries } from './qido-rs';
import { handleRetrieveInstanceFrame, handleRetrieveInstanceMetadata, handleRetrieveSeriesMetadata } from './wado-rs';

const { data } = dcmjs;
const { DicomDict, DicomMetaDictionary } = data;

describe('DICOM Routes', () => {
  const app = express();
  let accessToken: string;
  let projectId: string;
  let issuer: string;
  let repo: Repository;
  let project: WithId<Project>;
  let getProjectScopedAccessToken: (projectId: string) => Promise<string>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    issuer = config.issuer;

    const testProject = await createTestProject({
      withAccessToken: true,
      withClient: true,
      withRepo: true,
    });

    repo = testProject.repo;
    project = testProject.project;

    const binary = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'image/jpeg',
    });
    await getBinaryStorage().writeBinary(binary, 'frame.jpg', 'image/jpeg', Readable.from(Buffer.from('frame-1')));
    const unwrittenBinary = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'image/jpeg',
    });

    const study = await repo.createResource<DicomStudy>({
      resourceType: 'DicomStudy',
      studyInstanceUid: '123',
      patientName: 'TEST^DICOM',
      patientId: 'P123',
      studyDate: '2024-01-02',
      studyTime: '03:04:05',
    });

    const series = await repo.createResource<DicomSeries>({
      resourceType: 'DicomSeries',
      seriesInstanceUid: '456',
      study: createReference(study),
      seriesNumber: '7',
      modality: 'CT',
    });

    await repo.createResource<DicomInstance>({
      resourceType: 'DicomInstance',
      sopInstanceUid: '789',
      sopClassUid: '1.2.3',
      study: createReference(study),
      series: createReference(series),
      raw: createReference(binary),
      metadata: JSON.stringify({
        '00080016': { vr: 'UI', Value: ['1.2.3'] },
        '00080018': { vr: 'UI', Value: ['789'] },
      }),
      pixelData: [createReference(binary)],
    });

    await repo.createResource<DicomInstance>({
      resourceType: 'DicomInstance',
      sopInstanceUid: '790',
      sopClassUid: '1.2.3',
      study: createReference(study),
      series: createReference(series),
      raw: createReference(binary),
      metadata: '{}',
    });

    await repo.createResource<DicomInstance>({
      resourceType: 'DicomInstance',
      sopInstanceUid: '791',
      sopClassUid: '1.2.3',
      study: createReference(study),
      series: createReference(series),
      raw: createReference(binary),
      metadata: '{}',
      pixelData: [createReference(unwrittenBinary)],
    });

    accessToken = testProject.accessToken;
    projectId = testProject.project.id;

    const { client, login } = testProject;
    getProjectScopedAccessToken = (scopedProjectId: string) =>
      generateAccessToken(
        {
          login_id: login.id,
          sub: client.id,
          username: client.id,
          client_id: client.id,
          profile: `${client.resourceType}/${client.id}`,
          scope: login.scope as string,
        },
        { issuer: `${issuer}projects/${scopedProjectId}/` }
      );
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Get studies', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
  });

  test('Get studies with /api prefix', async () => {
    const res = await request(app)
      .get(`/api/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
  });

  test('Get studies with project-scoped URL', async () => {
    const scopedAccessToken = await getProjectScopedAccessToken(projectId);
    for (const prefix of [`/projects/${projectId}`, `/api/projects/${projectId}`]) {
      const res = await request(app)
        .get(`${prefix}/dicomweb/studies`)
        .set('Authorization', 'Bearer ' + scopedAccessToken);
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
    }
  });

  test('Cannot use another project scope', async () => {
    const otherProjectId = randomUUID();
    const res = await request(app)
      .get(`/projects/${otherProjectId}/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + (await getProjectScopedAccessToken(otherProjectId)));
    expect(res).toHaveStatus(403);
  });

  test('Create study wrong content-type', async () => {
    const res = await request(app)
      .post(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(res).toHaveStatus(415);
  });

  test.skip('Update study', async () => {
    const res = await request(app)
      .post(`/dicomweb/studies/123`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.JSON)
      .send({});
    expect(res).toHaveStatus(200);
  });

  test('Get rendered study', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/rendered`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Get all series', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
  });

  test('Get all series with unknown study', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/unknown/series`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Study not found' });
  });

  test('Get rendered series', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/rendered`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Get series metadata', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
    expect(res.body).toContainEqual({
      '00080016': { vr: 'UI', Value: ['1.2.3'] },
      '00080018': { vr: 'UI', Value: ['789'] },
    });
  });

  test('Get series metadata with unknown study', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/unknown/series/456/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Study not found' });
  });

  test('Get series metadata with unknown series', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/unknown/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Series not found' });
  });

  test('Get series instances', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Get rendered instance', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/789/rendered`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Get study metadata', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
    expect(res.body).toHaveLength(3);
    expect(res.body).toContainEqual({
      '00080016': { vr: 'UI', Value: ['1.2.3'] },
      '00080018': { vr: 'UI', Value: ['789'] },
    });
  });

  test('Get study metadata with unknown study', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/unknown/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Study not found' });
  });

  test('Get study metadata with no instances', async () => {
    const study = await repo.createResource<DicomStudy>({ resourceType: 'DicomStudy', studyInstanceUid: randomUUID() });
    const res = await request(app)
      .get(`/dicomweb/studies/${study.studyInstanceUid}/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.body).toEqual([]);
  });

  test('Study metadata reads every page once and skips invalid metadata', async () => {
    const study = await repo.createResource<DicomStudy>({ resourceType: 'DicomStudy', studyInstanceUid: randomUUID() });
    const raw = createReference(
      await repo.createResource<Binary>({ resourceType: 'Binary', contentType: 'application/dicom' })
    );
    const instances: WithId<DicomInstance>[] = [];
    for (let i = 0; i < 45; i++) {
      instances.push(
        await repo.createResource<DicomInstance>({
          resourceType: 'DicomInstance',
          sopInstanceUid: String(i),
          sopClassUid: '1.2.3',
          study: createReference(study),
          raw,
          metadata: i === 0 ? 'not json' : JSON.stringify({ '00080018': { vr: 'UI', Value: [String(i)] } }),
        })
      );
    }

    const searchSpy = mockSmallPages(() => repo.updateResource({ ...instances[1], sopClassUid: '1.2.4' }));

    try {
      const res = await request(app)
        .get(`/dicomweb/studies/${study.studyInstanceUid}/metadata`)
        .set('Authorization', 'Bearer ' + accessToken);
      expect(res).toHaveStatus(200);
      const expected = [];
      for (let i = 1; i < instances.length; i++) {
        expected.push(JSON.parse(instances[i].metadata));
      }
      expect(res.body).toEqual(expected);
    } finally {
      searchSpy.mockRestore();
    }

    // A search that fails after the response has started aborts the response
    const search = Repository.prototype.search;
    let instanceSearches = 0;
    const failingSpy = vi.spyOn(Repository.prototype, 'search').mockImplementation(async function (
      this: Repository,
      searchRequest: SearchRequest
    ) {
      if (searchRequest.resourceType === 'DicomInstance' && ++instanceSearches > 1) {
        throw new Error('search failed');
      }
      return search.call(this, { ...searchRequest, count: 20 });
    });
    const errorSpy = vi.spyOn(Logger.prototype, 'error');
    try {
      await expect(
        request(app)
          .get(`/dicomweb/studies/${study.studyInstanceUid}/metadata`)
          .set('Authorization', 'Bearer ' + accessToken)
      ).rejects.toThrow();
      expect(errorSpy).toHaveBeenCalledWith('Error streaming DICOM metadata', expect.anything());
    } finally {
      failingSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('Get instance metadata', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/789/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain(ContentType.DICOM_JSON);
    expect(res.body).toEqual([
      {
        '00080016': { vr: 'UI', Value: ['1.2.3'] },
        '00080018': { vr: 'UI', Value: ['789'] },
      },
    ]);
  });

  test('Get instance metadata with unknown instance', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/unknown/metadata`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Instance not found' });
  });

  test('Get frame', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/789/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken)
      .buffer(true)
      .parse(binaryParser);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toContain('multipart/related');
    const body = Buffer.from(res.body).toString();
    expect(body).toContain('Content-Type: image/jpeg');
    expect(body).toContain('frame-1');
  });

  test('Get frame with invalid frame number', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/789/frames/0`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({ error: 'Invalid frame number' });
  });

  test('Get frame with unknown instance', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/unknown/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Instance not found' });
  });

  test('Get frame with unknown study', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/unknown/series/456/instances/789/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Study not found' });
  });

  test('Get frame with mismatched series', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/unknown/instances/789/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Series not found' });
  });

  test('Get frame past available frames', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/789/frames/2`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(416);
    expect(res.body).toMatchObject({ error: 'Requested frame number exceeds total frames available' });
  });

  test('Get frame without pixel data', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/790/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(404);
    expect(res.body).toMatchObject({ error: 'Pixel data not found for instance' });
  });

  test('Get frame when pixel data storage is missing', async () => {
    const res = await request(app)
      .get(`/dicomweb/studies/123/series/456/instances/791/frames/1`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(500);
    expect(res.body).toMatchObject({ error: 'Error reading pixel data' });
  });

  test('Get bulk metadata', async () => {
    const res = await request(app)
      .get(`/dicomweb/bulkdataUriReference`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
  });

  test('Create study invalid multipart content-type', async () => {
    const res = await request(app)
      .post(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', 'multipart/related')
      .send('bad multipart body');
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Error processing DICOM upload');
  });

  test('Create study success', async () => {
    const boundary = `medplum-${Date.now()}`;
    const contentType = `multipart/related; type=application/dicom; boundary=${boundary}`;
    const dicom = createDicomBuffer();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
      dicom,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await request(app)
      .post(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', contentType)
      .send(body);
    expect(res).toHaveStatus(200);
    await processUploads(['1.2.826.0.1.3680043.10.543.1']);
    expect(JSON.stringify(res.body)).toContain('1.2.840.10008.5.1.4.1.1.7');
    expect(JSON.stringify(res.body)).toContain('1.2.826.0.1.3680043.10.543.1');

    // The uploaded instance carries no ModalitiesInStudy (0008,0061), so the value below can only
    // come from reconciling the study against its stored series.
    const studies = await request(app)
      .get(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(studies).toHaveStatus(200);
    const stored = (studies.body as Record<string, { Value?: unknown[] }>[]).find(
      (study) => study['0020000D']?.Value?.[0] === '1.2.826.0.1.3680043.10.543.2'
    );
    expect(stored?.['00080061'].Value).toStrictEqual(['OT']);
    // Both counts have VR IS, which dcmjs denaturalizes to a string.
    expect(stored?.['00201206'].Value).toStrictEqual(['1']);
    expect(stored?.['00201208'].Value).toStrictEqual(['1']);

    const series = await request(app)
      .get(`/dicomweb/studies/1.2.826.0.1.3680043.10.543.2/series`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(series).toHaveStatus(200);
    // NumberOfSeriesRelatedInstances (0020,1209), also computed rather than sent.
    expect((series.body as Record<string, { Value?: unknown[] }>[])[0]['00201209'].Value).toStrictEqual(['1']);

    // The stored file and the instance reference each other
    const instance = await repo.searchOne<DicomInstance>({
      resourceType: 'DicomInstance',
      filters: [{ code: 'sop-instance-uid', operator: Operator.EXACT, value: '1.2.826.0.1.3680043.10.543.1' }],
    });
    const raw = await repo.readReference<Binary>(instance?.raw as Reference<Binary>);
    expect(raw.securityContext?.reference).toStrictEqual(getReferenceString(instance as DicomInstance));
    expect(instance?.transferSyntaxUid).toBe('1.2.840.10008.1.2.1');
  });

  test('Create study with multiple instances in one request', async () => {
    // The instances must be written one at a time: `conditionalCreate` opens a serializable
    // transaction on the connection they share, and overlapping them throws "Repository is in an
    // active transaction".
    const studyInstanceUid = '1.2.826.0.1.3680043.10.543.20';
    const seriesInstanceUid = '1.2.826.0.1.3680043.10.543.21';
    const sopInstanceUids = ['.22', '.23', '.24'].map((suffix) => `1.2.826.0.1.3680043.10.543${suffix}`);

    const boundary = `medplum-${Date.now()}`;
    const contentType = `multipart/related; type=application/dicom; boundary=${boundary}`;
    const body = Buffer.concat([
      ...sopInstanceUids.flatMap((sopInstanceUid, index) => [
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
        createDicomBuffer({ sopInstanceUid, studyInstanceUid, seriesInstanceUid, instanceNumber: index + 1 }),
        Buffer.from('\r\n'),
      ]),
      Buffer.from(`--${boundary}--\r\n`),
    ]);

    const res = await request(app)
      .post(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', contentType)
      .send(body);
    expect(res).toHaveStatus(200);

    // Every instance is acknowledged, once each, in the order the request listed them
    const referenced = (res.body as Record<string, { Value?: { '00081155': { Value: string[] } }[] }>)[
      '00081199'
    ].Value?.map((item) => item['00081155'].Value[0]);
    expect(referenced).toStrictEqual(sopInstanceUids);
    await processUploads(sopInstanceUids);

    // A single study and series absorbed all three, rather than one being created per instance
    const studies = await request(app)
      .get(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(studies).toHaveStatus(200);
    const stored = (studies.body as Record<string, { Value?: unknown[] }>[]).filter(
      (study) => study['0020000D']?.Value?.[0] === studyInstanceUid
    );
    expect(stored).toHaveLength(1);
    // Counts have VR IS, which dcmjs denaturalizes to a string.
    expect(stored[0]['00201206'].Value).toStrictEqual(['1']);
    expect(stored[0]['00201208'].Value).toStrictEqual(['3']);

    const series = await request(app)
      .get(`/dicomweb/studies/${studyInstanceUid}/series`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(series).toHaveStatus(200);
    const storedSeries = series.body as Record<string, { Value?: unknown[] }>[];
    expect(storedSeries).toHaveLength(1);
    expect(storedSeries[0]['00201209'].Value).toStrictEqual(['3']);
  });

  test('Re-uploading an instance does not create a duplicate', async () => {
    const studyInstanceUid = '1.2.826.0.1.3680043.10.543.30';
    const seriesInstanceUid = '1.2.826.0.1.3680043.10.543.31';
    const sopInstanceUid = '1.2.826.0.1.3680043.10.543.32';

    async function upload(): Promise<SuperAgentResponse> {
      const boundary = `medplum-${Date.now()}`;
      const contentType = `multipart/related; type=application/dicom; boundary=${boundary}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
        createDicomBuffer({ sopInstanceUid, studyInstanceUid, seriesInstanceUid }),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return request(app)
        .post(`/dicomweb/studies`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', contentType)
        .send(body);
    }

    // Store the same SOP instance twice, in two separate requests
    expect(await upload()).toHaveStatus(200);
    expect(await upload()).toHaveStatus(200);
    await processUploads([sopInstanceUid]);

    // The conditional create resolved the existing instance the second time, so the study and series
    // still count a single instance rather than two. NumberOfStudyRelatedInstances (0020,1208) and
    // NumberOfSeriesRelatedInstances (0020,1209) are recomputed from the stored DicomInstance rows,
    // so a duplicate would show here as '2'.
    const studies = await request(app)
      .get(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(studies).toHaveStatus(200);
    const stored = (studies.body as Record<string, { Value?: unknown[] }>[]).filter(
      (study) => study['0020000D']?.Value?.[0] === studyInstanceUid
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]['00201208'].Value).toStrictEqual(['1']);

    const series = await request(app)
      .get(`/dicomweb/studies/${studyInstanceUid}/series`)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(series).toHaveStatus(200);
    const storedSeries = series.body as Record<string, { Value?: unknown[] }>[];
    expect(storedSeries).toHaveLength(1);
    expect(storedSeries[0]['00201209'].Value).toStrictEqual(['1']);
  });

  test('Retrieve study, series and instance', async () => {
    const studyUid = '1.2.826.0.1.3680043.10.543.100';
    const first = createDicomBuffer({
      studyInstanceUid: studyUid,
      seriesInstanceUid: '1.2.826.0.1.3680043.10.543.101',
      sopInstanceUid: '1.2.826.0.1.3680043.10.543.102',
    });
    const second = createDicomBuffer({
      studyInstanceUid: studyUid,
      seriesInstanceUid: '1.2.826.0.1.3680043.10.543.103',
      sopInstanceUid: '1.2.826.0.1.3680043.10.543.104',
    });
    expect(await stow([first, second])).toHaveStatus(200);
    await processUploads(['1.2.826.0.1.3680043.10.543.102', '1.2.826.0.1.3680043.10.543.104']);

    const study = await retrieve(`/dicomweb/studies/${studyUid}`);
    expect(study.status).toBe(200);
    expect(study.headers['content-type']).toMatch(/^multipart\/related; type="application\/dicom"; boundary=/);
    const parts = parseMultipart(study);
    expect(parts.map((p) => p.contentType)).toStrictEqual([
      'application/dicom; transfer-syntax=1.2.840.10008.1.2.1',
      'application/dicom; transfer-syntax=1.2.840.10008.1.2.1',
    ]);
    expect(parts.map((p) => p.body).sort(Buffer.compare)).toStrictEqual([first, second].sort(Buffer.compare));

    const series = await retrieve(`/dicomweb/studies/${studyUid}/series/1.2.826.0.1.3680043.10.543.103`);
    expect(parseMultipart(series).map((p) => p.body)).toStrictEqual([second]);

    const instance = await retrieve(
      `/dicomweb/studies/${studyUid}/series/1.2.826.0.1.3680043.10.543.101/instances/1.2.826.0.1.3680043.10.543.102`
    );
    expect(parseMultipart(instance).map((p) => p.body)).toStrictEqual([first]);

    const unknown = await retrieve(
      `/dicomweb/studies/${studyUid}/series/1.2.826.0.1.3680043.10.543.101/instances/unknown`
    );
    expect(unknown.status).toBe(404);

    const jpeg = await retrieve(
      `/dicomweb/studies/${studyUid}`,
      'multipart/related; type="application/dicom"; transfer-syntax=1.2.840.10008.1.2.4.50'
    );
    expect(jpeg.status).toBe(406);

    const json = await retrieve(`/dicomweb/studies/${studyUid}`, 'application/json');
    expect(json.status).toBe(406);
  });

  test('Retrieve study reads every page once', async () => {
    const study = await repo.createResource<DicomStudy>({ resourceType: 'DicomStudy', studyInstanceUid: randomUUID() });
    const instances: WithId<DicomInstance>[] = [];
    for (let i = 0; i < 45; i++) {
      const raw = await repo.createResource<Binary>({ resourceType: 'Binary', contentType: 'application/dicom' });
      await getBinaryStorage().writeBinary(
        raw,
        undefined,
        'application/dicom',
        Readable.from(Buffer.from(`file-${i}`))
      );
      instances.push(
        await repo.createResource<DicomInstance>({
          resourceType: 'DicomInstance',
          sopInstanceUid: String(i),
          sopClassUid: '1.2.3',
          transferSyntaxUid: '1.2.840.10008.1.2.1',
          study: createReference(study),
          raw: createReference(raw),
          metadata: '{}',
        })
      );
    }

    const searchSpy = mockSmallPages(() => repo.updateResource({ ...instances[1], sopClassUid: '1.2.4' }));
    try {
      const res = await retrieve(`/dicomweb/studies/${study.studyInstanceUid}`);
      expect(res.status).toBe(200);
      expect(parseMultipart(res).map((p) => p.body.toString())).toStrictEqual(instances.map((_, i) => `file-${i}`));
    } finally {
      searchSpy.mockRestore();
    }
  });

  test('An instance stored in Implicit VR Little Endian is stored but not retrievable', async () => {
    const studyUid = '1.2.826.0.1.3680043.10.543.200';
    const sopInstanceUid = '1.2.826.0.1.3680043.10.543.202';
    const file = createDicomBuffer({
      studyInstanceUid: studyUid,
      seriesInstanceUid: '1.2.826.0.1.3680043.10.543.201',
      sopInstanceUid,
      transferSyntaxUid: '1.2.840.10008.1.2',
    });
    expect(await stow([file])).toHaveStatus(200);
    await processUploads([sopInstanceUid]);

    const instance = await repo.searchOne<DicomInstance>({
      resourceType: 'DicomInstance',
      filters: [{ code: 'sop-instance-uid', operator: Operator.EXACT, value: sopInstanceUid }],
    });
    expect(instance?.transferSyntaxUid).toBe('1.2.840.10008.1.2');

    // DICOMweb does not allow Implicit VR, and without transcoding there is nothing else to serve
    for (const accept of [
      'multipart/related; type="application/dicom"',
      'multipart/related; type="application/dicom"; transfer-syntax=*',
    ]) {
      expect((await retrieve(`/dicomweb/studies/${studyUid}`, accept)).status).toBe(406);
    }
  });

  test('ImagingStudy scope grants WADO-RS retrieval', async () => {
    const studyUid = '1.2.826.0.1.3680043.10.543.300';
    const sopInstanceUid = '1.2.826.0.1.3680043.10.543.302';
    const file = createDicomBuffer({
      studyInstanceUid: studyUid,
      seriesInstanceUid: '1.2.826.0.1.3680043.10.543.301',
      sopInstanceUid,
    });
    expect(await stow([file])).toHaveStatus(200);
    await processUploads([sopInstanceUid]);
    const stored = await repo.searchOne<DicomInstance>({
      resourceType: 'DicomInstance',
      filters: [{ code: 'sop-instance-uid', operator: Operator.EXACT, value: sopInstanceUid }],
    });

    const imaging = await addTestClient(project, { scope: 'system/ImagingStudy.rs' });
    const allowed = await retrieve(`/dicomweb/studies/${studyUid}`, undefined, imaging.accessToken);
    expect(allowed.status).toBe(200);
    expect(parseMultipart(allowed).map((p) => p.body)).toStrictEqual([file]);

    // Frames are served the same way
    const frame = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType: 'image/jpeg',
      securityContext: createReference(stored as WithId<DicomInstance>),
    });
    await getBinaryStorage().writeBinary(frame, 'frame.jpg', 'image/jpeg', Readable.from(Buffer.from('frame-1')));
    await repo.updateResource<DicomInstance>({
      ...(stored as WithId<DicomInstance>),
      pixelData: [createReference(frame)],
    });
    const framePath = `/dicomweb/studies/${studyUid}/series/1.2.826.0.1.3680043.10.543.301/instances/${sopInstanceUid}/frames/1`;
    const frameRes = await retrieve(framePath, undefined, imaging.accessToken);
    expect(frameRes.status).toBe(200);
    expect(frameRes.body.toString()).toContain('frame-1');

    // A scope restores only Binary read the access policy grants
    const noBinary = await addTestClient(project, {
      accessPolicy: {
        resource: [
          { resourceType: 'ImagingStudy' },
          { resourceType: 'DicomStudy' },
          { resourceType: 'DicomSeries' },
          { resourceType: 'DicomInstance' },
        ],
      },
      scope: 'system/ImagingStudy.rs',
    });
    expect((await retrieve(`/dicomweb/studies/${studyUid}`, undefined, noBinary.accessToken)).status).toBe(404);

    // Without ImagingStudy read, files still need Binary read
    const dicomOnly = await addTestClient(project, {
      accessPolicy: {
        resource: [{ resourceType: 'DicomStudy' }, { resourceType: 'DicomSeries' }, { resourceType: 'DicomInstance' }],
      },
    });
    expect((await retrieve(`/dicomweb/studies/${studyUid}`, undefined, dicomOnly.accessToken)).status).toBe(404);

    const other = await addTestClient(project, { scope: 'system/Observation.rs' });
    expect((await retrieve(`/dicomweb/studies/${studyUid}`, undefined, other.accessToken)).status).toBe(403);

    // A file is only served without Binary access through the instance its securityContext names
    const otherStudyUid = '1.2.826.0.1.3680043.10.543.310';
    const otherStudy = await repo.createResource<DicomStudy>({
      resourceType: 'DicomStudy',
      studyInstanceUid: otherStudyUid,
    });
    const otherSeries = await repo.createResource<DicomSeries>({
      resourceType: 'DicomSeries',
      study: createReference(otherStudy),
      seriesInstanceUid: '1.2.826.0.1.3680043.10.543.311',
    });
    await repo.createResource<DicomInstance>({
      resourceType: 'DicomInstance',
      study: createReference(otherStudy),
      series: createReference(otherSeries),
      sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
      sopInstanceUid: '1.2.826.0.1.3680043.10.543.312',
      transferSyntaxUid: '1.2.840.10008.1.2.1',
      metadata: '{}',
      raw: stored?.raw as Reference<Binary>,
    });
    expect((await retrieve(`/dicomweb/studies/${otherStudyUid}`, undefined, imaging.accessToken)).status).toBe(404);
    // A caller with Binary access is served as before
    expect((await retrieve(`/dicomweb/studies/${otherStudyUid}`)).status).toBe(200);
  });

  /**
   * Makes searches use the smallest cursor page size.
   * @param afterFirstPage - Called once after the first page of instances is read, to update one as the DICOM worker can.
   * @returns The spy to restore.
   */
  function mockSmallPages(afterFirstPage: () => Promise<unknown>): MockInstance {
    const search = Repository.prototype.search;
    let updated = false;
    return vi.spyOn(Repository.prototype, 'search').mockImplementation(async function (
      this: Repository,
      searchRequest: SearchRequest
    ) {
      const result = await search.call(this, { ...searchRequest, count: 20 });
      if (searchRequest.resourceType === 'DicomInstance' && !updated) {
        updated = true;
        await afterFirstPage();
      }
      return result;
    });
  }

  /**
   * Runs the worker jobs that link uploaded instances to their study and series and compute its
   * aggregates, which STOW-RS leaves to the DICOM worker.
   * @param sopInstanceUids - The SOP Instance UIDs of the uploaded instances.
   */
  async function processUploads(sopInstanceUids: string[]): Promise<void> {
    for (const sopInstanceUid of sopInstanceUids) {
      const instance = await repo.searchOne<DicomInstance>({
        resourceType: 'DicomInstance',
        filters: [{ code: 'sop-instance-uid', operator: Operator.EXACT, value: sopInstanceUid }],
      });
      await findAndExecDicomJobs(instance as WithId<DicomInstance>);
    }
  }

  async function stow(files: Buffer[]): Promise<SuperAgentResponse> {
    const boundary = `medplum-${randomUUID()}`;
    const body = Buffer.concat([
      ...files.flatMap((file) => [
        Buffer.from(`--${boundary}\r\nContent-Type: application/dicom\r\n\r\n`),
        file,
        Buffer.from('\r\n'),
      ]),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    return request(app)
      .post(`/dicomweb/studies`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', `multipart/related; type=application/dicom; boundary=${boundary}`)
      .send(body);
  }

  async function retrieve(path: string, accept?: string, token = accessToken): Promise<SuperAgentResponse> {
    const req = request(app)
      .get(path)
      .set('Authorization', 'Bearer ' + token)
      .buffer(true)
      .parse(binaryParser);
    return accept ? req.set('Accept', accept) : req;
  }

  test('Direct handler validation errors', async () => {
    await handleSearchSeries({ params: {} } as Request, createMockResponse(400, { error: 'Invalid study UID' }));
    await handleRetrieveSeriesMetadata(
      { params: { seriesUid: '456' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid study UID' })
    );
    await handleRetrieveSeriesMetadata(
      { params: { studyUid: '123' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid series UID' })
    );
    await handleRetrieveInstanceMetadata(
      { params: { seriesUid: '456', instanceUid: '789' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid study UID' })
    );
    await handleRetrieveInstanceMetadata(
      { params: { studyUid: '123', seriesUid: '456' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid instance UID' })
    );
    await handleRetrieveInstanceFrame(
      { params: { seriesUid: '456', instanceUid: '789', frame: '1' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid study UID' })
    );
    await handleRetrieveInstanceFrame(
      { params: { studyUid: '123', instanceUid: '789', frame: '1' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid series UID' })
    );
    await handleRetrieveInstanceFrame(
      { params: { studyUid: '123', seriesUid: '456', frame: '1' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid instance UID' })
    );
    await handleRetrieveInstanceFrame(
      { params: { studyUid: '123', seriesUid: '456', instanceUid: '789' } } as unknown as Request,
      createMockResponse(400, { error: 'Invalid frame number' })
    );
  });
  describe('QIDO-RS matching', () => {
    let qidoToken: string;

    beforeAll(async () => {
      const qidoProject = await createTestProject({ withAccessToken: true, withRepo: true });
      qidoToken = qidoProject.accessToken;
      const studies = [
        ['1.2.840.1', 'PAT1', 'ACC1', '2024-01-02', 'DOE^JANE', ['CT']],
        ['1.2.840.2', 'PAT2', 'ACC2', '2024-06-15', 'DOE^JOHN', ['MR']],
        ['1.2.840.10', 'PAT1', 'ACC3', '2025-01-01', 'ROE^RICHARD', ['CT', 'SR']],
      ] as const;
      for (const [studyInstanceUid, patientId, accessionNumber, studyDate, patientName, modalities] of studies) {
        const study = await qidoProject.repo.createResource<DicomStudy>({
          resourceType: 'DicomStudy',
          studyInstanceUid,
          patientId,
          accessionNumber,
          studyDate,
          patientName,
          modalitiesInStudy: [...modalities],
        });
        if (studyInstanceUid === '1.2.840.1') {
          for (const seriesNumber of ['1', '2']) {
            await qidoProject.repo.createResource<DicomSeries>({
              resourceType: 'DicomSeries',
              study: createReference(study),
              seriesInstanceUid: `1.2.840.1.${seriesNumber}`,
              seriesNumber,
              modality: 'CT',
            });
          }
        }
      }
    });

    async function query(
      path: string,
      params: Record<string, string>
    ): Promise<{ uids: string[]; res: SuperAgentResponse }> {
      const res = await request(app)
        .get(path)
        .query(params)
        .set('Authorization', 'Bearer ' + qidoToken);
      const tag = path.endsWith('/series') ? '0020000E' : '0020000D';
      const uids = Array.isArray(res.body)
        ? (res.body as Record<string, { Value: string[] }>[]).map((d) => d[tag].Value[0]).sort()
        : [];
      return { uids, res };
    }

    test.each<[Record<string, string>, string[]]>([
      [{ StudyInstanceUID: '1.2.840.1' }, ['1.2.840.1']],
      [{ StudyInstanceUID: '1.2.840.1\\1.2.840.2' }, ['1.2.840.1', '1.2.840.2']],
      [{ StudyInstanceUID: '1.2.840.1,1.2.840.10' }, ['1.2.840.1', '1.2.840.10']],
      [{ '0020000d': '1.2.840.2' }, ['1.2.840.2']],
      [{ PatientID: 'PAT' }, []],
      [{ PatientID: '' }, ['1.2.840.1', '1.2.840.10', '1.2.840.2']],
      [{ StudyInstanceUID: '\\' }, ['1.2.840.1', '1.2.840.10', '1.2.840.2']],
      [{ ModalitiesInStudy: ',' }, ['1.2.840.1', '1.2.840.10', '1.2.840.2']],
      [{ PatientName: '**' }, ['1.2.840.1', '1.2.840.10', '1.2.840.2']],
      [{ PatientName: 'DOE*' }, ['1.2.840.1', '1.2.840.2']],
      [{ PatientName: '*john*' }, ['1.2.840.2']],
      [{ '00100020': '*AT1*' }, ['1.2.840.1', '1.2.840.10']],
      [{ ModalitiesInStudy: 'MR\\SR' }, ['1.2.840.10', '1.2.840.2']],
      [{ StudyDate: '20240102' }, ['1.2.840.1']],
      [{ StudyDate: '20240601-' }, ['1.2.840.10', '1.2.840.2']],
      [{ StudyDate: '-20240601' }, ['1.2.840.1']],
      [{ PatientID: 'PAT1', StudyDate: '20240101-20241231', limit: '101' }, ['1.2.840.1']],
    ])('Search studies %j', async (params, expected) => {
      const { uids, res } = await query('/dicomweb/studies', params);
      expect(res).toHaveStatus(200);
      expect(uids).toEqual(expected);
      expect(res.headers['warning']).toBeUndefined();
    });

    test('Unsupported matching is ignored with a warning', async () => {
      const { uids, res } = await query('/dicomweb/studies', {
        PatientName: 'D?E*',
        AccessionNumber: '*1',
        fuzzymatching: 'true',
        'Bad"Key': 'x',
        includefield: '00081030',
      });
      expect(res).toHaveStatus(200);
      expect(uids).toEqual(['1.2.840.1', '1.2.840.10', '1.2.840.2']);
      expect(res.headers['warning']).toBe(
        '299 - "The following query parameters were not applied: PatientName, AccessionNumber, fuzzymatching, Bad?Key"'
      );
    });

    test.each(['2024-01-02', '20240102-2025', '20241399', '20240230', '20230229'])(
      'Malformed StudyDate %s is rejected',
      async (StudyDate) => {
        const { res } = await query('/dicomweb/studies', { StudyDate });
        expect(res).toHaveStatus(400);
      }
    );

    test.each<[Record<string, string>, string[]]>([
      [{ SeriesInstanceUID: '1.2.840.1.2' }, ['1.2.840.1.2']],
      [{ SeriesNumber: '1' }, ['1.2.840.1.1']],
    ])('Search series %j', async (params, expected) => {
      const { uids, res } = await query('/dicomweb/studies/1.2.840.1/series', params);
      expect(res).toHaveStatus(200);
      expect(uids).toEqual(expected);
    });
  });
});

function createDicomBuffer(overrides?: {
  sopInstanceUid?: string;
  studyInstanceUid?: string;
  seriesInstanceUid?: string;
  instanceNumber?: number;
  transferSyntaxUid?: string;
}): Buffer {
  const sopInstanceUid = overrides?.sopInstanceUid ?? '1.2.826.0.1.3680043.10.543.1';
  const elements = {
    _meta: {
      FileMetaInformationVersion: new Uint8Array([0, 1]).buffer,
      MediaStorageSOPClassUID: '1.2.840.10008.5.1.4.1.1.7',
      MediaStorageSOPInstanceUID: sopInstanceUid,
      TransferSyntaxUID: overrides?.transferSyntaxUid ?? '1.2.840.10008.1.2.1',
      ImplementationClassUID: '1.2.826.0.1.3680043.10.543',
      ImplementationVersionName: 'MEDPLUM',
    },
    SOPClassUID: '1.2.840.10008.5.1.4.1.1.7',
    SOPInstanceUID: sopInstanceUid,
    StudyInstanceUID: overrides?.studyInstanceUid ?? '1.2.826.0.1.3680043.10.543.2',
    SeriesInstanceUID: overrides?.seriesInstanceUid ?? '1.2.826.0.1.3680043.10.543.3',
    StudyID: 'STOW',
    StudyDate: '20240102',
    StudyTime: '030405',
    AccessionNumber: 'A123',
    Modality: 'OT',
    PatientName: [{ Alphabetic: 'STOW^TEST' }],
    PatientID: 'P-STOW',
    PatientBirthDate: '20000101',
    PatientSex: 'O',
    SeriesNumber: 1,
    // Routinely sent by CT and MR scanners, and stored in elements typed as FHIR date and time,
    // so a STOW request only succeeds if these are reformatted out of their DICOM DA and TM forms
    PerformedProcedureStepStartDate: '20240102',
    PerformedProcedureStepStartTime: '030405.000000',
    InstanceNumber: overrides?.instanceNumber ?? 1,
    Rows: 1,
    Columns: 1,
    BitsAllocated: 8,
    NumberOfFrames: 1,
  };
  const dicomDict = new DicomDict(DicomMetaDictionary.denaturalizeDataset(elements._meta));
  dicomDict.dict = DicomMetaDictionary.denaturalizeDataset(elements);
  return Buffer.from(dicomDict.write());
}

function parseMultipart(res: SuperAgentResponse): { contentType: string; body: Buffer }[] {
  const boundary = /boundary=([^;]+)/.exec(res.headers['content-type'])?.[1] as string;
  const body = res.body as Buffer;
  const parts: { contentType: string; body: Buffer }[] = [];
  let start = body.indexOf(`--${boundary}\r\n`);
  while (start >= 0) {
    const headerEnd = body.indexOf('\r\n\r\n', start);
    const next = body.indexOf(`\r\n--${boundary}`, headerEnd);
    const headers = body.toString('latin1', start, headerEnd);
    parts.push({
      contentType: /Content-Type: (.*)/.exec(headers)?.[1] as string,
      body: body.subarray(headerEnd + 4, next),
    });
    start = body.indexOf(`--${boundary}\r\n`, next);
  }
  return parts;
}

function binaryParser(res: SuperAgentResponse, callback: (err: Error | null, body: Buffer) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', callback);
}

function createMockResponse(expectedStatus: number, expectedBody: unknown): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  res.json.mockImplementation((body: unknown) => {
    expect(res.status).toHaveBeenCalledWith(expectedStatus);
    expect(body).toEqual(expectedBody);
    return res;
  });
  return res as unknown as Response;
}

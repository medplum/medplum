// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type { Binary, Parameters } from '@medplum/fhirtypes';
import express from 'express';
import type { Server } from 'node:http';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { ServerConfig } from '../../config/utils';
import { addTestClient, addTestUser, createTestProject, initTestAuth } from '../../test.setup';
import { getProjectSystemRepo, Repository } from '../repo';

const app = express();

describe('Binary/$presigned-url', () => {
  let accessToken: string;
  let config: ServerConfig;
  let server: Server;

  beforeAll(async () => {
    config = await loadTestConfig();
    await initApp(app, config);

    // Manually bind the server to a port so it uses a consistent one for all requests
    server = app.listen();
  });

  beforeEach(async () => {
    accessToken = await initTestAuth();
    expect(accessToken).toBeDefined();
  });

  afterAll(async () => {
    await shutdownApp();

    // Manually close server so test can exit
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  test('Full write-read cycle', async () => {
    // Use same instance to ensure the same server hostname between multiple requests
    const testAgent = request(server);

    // Set the storage base URL to the same mock server base URL
    const baseUrl = testAgent.get('/').url;
    config.storageBaseUrl = baseUrl + 'storage/';

    const binRes = await testAgent
      .post('/fhir/R4/Binary')
      .auth(accessToken, { type: 'bearer' })
      .set('Content-Type', 'application/fhir+json')
      .send({
        resourceType: 'Binary',
        contentType: 'text/plain',
      } satisfies Binary);
    expect(binRes).toHaveStatus(201);
    const binary = binRes.body as WithId<Binary>;

    const writeUrlRes = await testAgent
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
      .auth(accessToken, { type: 'bearer' })
      .send();
    expect(writeUrlRes).toHaveStatus(200);
    const writeResult = writeUrlRes.body as Parameters;
    const writeUrl = new URL(writeResult.parameter?.[0]?.valueUri as string);

    const uploadRes = await testAgent
      .put(writeUrl.pathname + writeUrl.search)
      .set('Content-Type', 'text/plain')
      .send('foo bar baz quux');
    expect(uploadRes).toHaveStatus(200);
  });

  test('Requires update permission to generate upload link', async () => {
    const { accessToken } = await createTestProject({
      withAccessToken: true,
      accessPolicy: {
        resource: [{ resourceType: 'Binary', interaction: ['create', 'read'] }],
      },
    });
    const binRes = await request(server)
      .post('/fhir/R4/Binary')
      .auth(accessToken, { type: 'bearer' })
      .set('Content-Type', 'application/fhir+json')
      .send({
        resourceType: 'Binary',
        contentType: 'text/plain',
      } satisfies Binary);
    expect(binRes).toHaveStatus(201);
    const binary = binRes.body as WithId<Binary>;

    // Read URL should still be available
    const readUrlRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url`)
      .auth(accessToken, { type: 'bearer' })
      .send();
    expect(readUrlRes).toHaveStatus(200);

    // Write URL not permitted
    const writeUrlRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
      .auth(accessToken, { type: 'bearer' })
      .send();
    expect(writeUrlRes).toHaveStatus(403);
  });

  test('Upload link writes a new version and runs writeConstraint', async () => {
    const testAgent = request(server);
    config.storageBaseUrl = testAgent.get('/').url + 'storage/';

    const createRes = await testAgent
      .post('/fhir/R4/Binary')
      .auth(accessToken, { type: 'bearer' })
      .set('Content-Type', 'text/plain')
      .send('original');
    expect(createRes).toHaveStatus(201);
    const binary = createRes.body as WithId<Binary>;

    const writeUrlRes = await testAgent
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
      .auth(accessToken, { type: 'bearer' });
    expect(writeUrlRes).toHaveStatus(200);
    const writeUrl = new URL((writeUrlRes.body as Parameters).parameter?.[0]?.valueUri as string);
    expect(writeUrl.pathname).not.toContain(binary.meta?.versionId as string);
    const beforeUploadRes = await testAgent.get(`/fhir/R4/Binary/${binary.id}`).auth(accessToken, { type: 'bearer' });
    expect(beforeUploadRes.text).toBe('original');

    const uploadRes = await testAgent
      .put(writeUrl.pathname + writeUrl.search)
      .set('Content-Type', 'text/plain')
      .send('replaced');
    expect(uploadRes).toHaveStatus(200);

    const historyRes = await testAgent
      .get(`/fhir/R4/Binary/${binary.id}/_history/${binary.meta?.versionId}`)
      .auth(accessToken, { type: 'bearer' });
    expect(historyRes.text).toBe('original');
    const updatedRes = await testAgent.get(`/fhir/R4/Binary/${binary.id}`).auth(accessToken, { type: 'bearer' });
    expect(updatedRes.text).toBe('replaced');

    const { project } = await createTestProject();
    const member = await addTestUser(project, {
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
    const memberBinaryRes = await testAgent
      .post('/fhir/R4/Binary')
      .auth(member.accessToken, { type: 'bearer' })
      .set('Content-Type', 'text/plain')
      .send('original');
    expect(memberBinaryRes).toHaveStatus(201);
    const constrainedRes = await testAgent
      .get(`/fhir/R4/Binary/${memberBinaryRes.body.id}/$presigned-url?upload=true`)
      .auth(member.accessToken, { type: 'bearer' });
    expect(constrainedRes).toHaveStatus(403);
  });

  test('Upload link does not revert a concurrent update', async () => {
    const createRes = await request(server)
      .post('/fhir/R4/Binary')
      .auth(accessToken, { type: 'bearer' })
      .set('Content-Type', 'text/plain')
      .send('original');
    expect(createRes).toHaveStatus(201);
    const binary = createRes.body as WithId<Binary>;

    // Commit another update right after the operation reads the Binary
    let armed = true;
    const readResource = Repository.prototype.readResource;
    const readSpy = vi.spyOn(Repository.prototype, 'readResource').mockImplementation(async function (
      this: Repository,
      ...args
    ) {
      const result = await readResource.apply(this, args);
      if (armed && args[0] === 'Binary' && args[1] === binary.id) {
        armed = false;
        const systemRepo = await getProjectSystemRepo(result.meta?.project as string);
        await systemRepo.updateResource<Binary>({ ...(result as Binary), contentType: 'application/json' });
      }
      return result;
    });
    try {
      const res = await request(server)
        .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
        .auth(accessToken, { type: 'bearer' });
      expect(res).toHaveStatus(412);
    } finally {
      readSpy.mockRestore();
    }
    expect(armed).toBe(false);

    const currentRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}`)
      .auth(accessToken, { type: 'bearer' })
      .set('Accept', 'application/fhir+json');
    expect((currentRes.body as Binary).contentType).toBe('application/json');
  });

  test('Linked project cannot generate upload link', async () => {
    const owner = await createTestProject({
      withAccessToken: true,
      project: { exportedResourceType: ['Binary'] },
    });
    const linked = await createTestProject({
      withAccessToken: true,
      project: { link: [{ project: createReference(owner.project) }] },
    });

    const binRes = await request(server)
      .post('/fhir/R4/Binary')
      .auth(owner.accessToken, { type: 'bearer' })
      .set('Content-Type', 'application/fhir+json')
      .send({
        resourceType: 'Binary',
        contentType: 'text/plain',
      } satisfies Binary);
    expect(binRes).toHaveStatus(201);
    const binary = binRes.body as WithId<Binary>;

    // Owning project can upload
    const ownerWriteUrlRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
      .auth(owner.accessToken, { type: 'bearer' })
      .send();
    expect(ownerWriteUrlRes).toHaveStatus(200);

    // Linked project can read
    const linkedReadUrlRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url`)
      .auth(linked.accessToken, { type: 'bearer' })
      .send();
    expect(linkedReadUrlRes).toHaveStatus(200);

    // Linked project cannot upload
    const linkedWriteUrlRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url?upload=true`)
      .auth(linked.accessToken, { type: 'bearer' })
      .send();
    expect(linkedWriteUrlRes).toHaveStatus(403);
  });

  test('Requires securityContext read access to generate presigned URL', async () => {
    const testProject = await createTestProject({ withAccessToken: true });

    const patientRes = await request(server)
      .post('/fhir/R4/Patient')
      .auth(testProject.accessToken, { type: 'bearer' })
      .send({ resourceType: 'Patient' });
    expect(patientRes).toHaveStatus(201);

    const binaryRes = await request(server)
      .post('/fhir/R4/Binary')
      .auth(testProject.accessToken, { type: 'bearer' })
      .set('Content-Type', 'text/plain')
      .set('X-Security-Context', `Patient/${patientRes.body.id}`)
      .send('sensitive binary');
    expect(binaryRes).toHaveStatus(201);
    const binary = binaryRes.body as WithId<Binary>;

    // Restricted user: can read Binary, but not Patient (the securityContext target)
    const restrictedUser = await addTestClient(testProject.project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Binary', interaction: ['read'] }],
      },
    });

    // Permitted user: can read Binary and Patient
    const permittedUser = await addTestClient(testProject.project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'Binary', interaction: ['read'] },
          { resourceType: 'Patient', interaction: ['read'] },
        ],
      },
    });

    // Confirm the restricted user cannot read the Patient
    const patientReadRes = await request(server)
      .get(`/fhir/R4/Patient/${patientRes.body.id}`)
      .auth(restrictedUser.accessToken, { type: 'bearer' });
    expect(patientReadRes).toHaveStatus(403);

    // Restricted user should be blocked from getting a presigned URL
    const restrictedPresignRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url`)
      .auth(restrictedUser.accessToken, { type: 'bearer' })
      .send();
    expect(restrictedPresignRes).toHaveStatus(403);

    // Permitted user with read access should succeed
    const permittedPresignRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url`)
      .auth(permittedUser.accessToken, { type: 'bearer' })
      .send();
    expect(permittedPresignRes).toHaveStatus(200);

    // Admin user with full access should succeed
    const authorizedPresignRes = await request(server)
      .get(`/fhir/R4/Binary/${binary.id}/$presigned-url`)
      .auth(testProject.accessToken, { type: 'bearer' })
      .send();
    expect(authorizedPresignRes).toHaveStatus(200);
  });
});

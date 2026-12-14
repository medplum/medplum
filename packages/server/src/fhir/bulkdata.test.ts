// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, forbidden, getReferenceString } from '@medplum/core';
import type { AccessPolicy, AsyncJob, BulkDataExport, Organization } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { addTestUser, createTestProject } from '../test.setup';
import type { Repository } from './repo';
import { getProjectSystemRepo } from './repo';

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

  describe('Cancellation with an access policy compartment', () => {
    let project: Awaited<ReturnType<typeof createTestProject>>['project'];
    let orgA: WithId<Organization>;
    let memberA: Awaited<ReturnType<typeof addTestUser>>;
    let readOnlyMemberA: Awaited<ReturnType<typeof addTestUser>>;
    let memberB: Awaited<ReturnType<typeof addTestUser>>;

    function orgPolicy(org: WithId<Organization>, readonly?: boolean): AccessPolicy {
      return {
        resourceType: 'AccessPolicy',
        compartment: createReference(org),
        resource: [
          { resourceType: 'AsyncJob', criteria: `AsyncJob?_compartment=${getReferenceString(org)}`, readonly },
        ],
      };
    }

    beforeAll(async () => {
      ({ project } = await createTestProject({ membership: { admin: true } }));
      const systemRepo = await getProjectSystemRepo(project);
      orgA = await systemRepo.createResource<Organization>({
        resourceType: 'Organization',
        meta: { project: project.id },
      });
      const orgB = await systemRepo.createResource<Organization>({
        resourceType: 'Organization',
        meta: { project: project.id },
      });
      memberA = await addTestUser(project, { accessPolicy: orgPolicy(orgA) });
      readOnlyMemberA = await addTestUser(project, { accessPolicy: orgPolicy(orgA, true) });
      memberB = await addTestUser(project, { accessPolicy: orgPolicy(orgB) });
    });

    // An export started by a member of org A lands in org A's compartment through its policy
    async function createOrgAJob(): Promise<WithId<AsyncJob>> {
      return (await getProjectSystemRepo(project)).createResource<AsyncJob>({
        resourceType: 'AsyncJob',
        meta: { project: project.id, accounts: [createReference(orgA)] },
        status: 'accepted',
        requestTime: new Date().toISOString(),
        request: 'http://example.com/fhir/R4/Group/123/$export',
      });
    }

    function cancel(token: string, job: WithId<AsyncJob>): request.Test {
      return request(app)
        .delete('/fhir/R4/bulkdata/export/' + job.id)
        .set('Authorization', 'Bearer ' + token);
    }

    async function readStored(job: WithId<AsyncJob>): Promise<WithId<AsyncJob>> {
      return (await getProjectSystemRepo(project)).readResource<AsyncJob>('AsyncJob', job.id);
    }

    test('A member limited to the compartment cancels, and the job stays in the compartment', async () => {
      const job = await createOrgAJob();
      const res = await cancel(memberA.accessToken, job);
      expect(res).toHaveStatus(202);

      const stored = await readStored(job);
      expect(stored.status).toStrictEqual('cancelled');
      expect(stored.meta?.accounts).toStrictEqual([createReference(orgA)]);

      const pollRes = await request(app)
        .get('/fhir/R4/bulkdata/export/' + job.id)
        .set('Authorization', 'Bearer ' + memberA.accessToken);
      expect(pollRes).toHaveStatus(404);
    });

    test('Forbidden with read-only AsyncJob access', async () => {
      const job = await createOrgAJob();
      const res = await cancel(readOnlyMemberA.accessToken, job);
      expect(res).toHaveStatus(403);
      expect(res.body).toMatchObject(forbidden);
      expect((await readStored(job)).status).toStrictEqual('accepted');
    });

    test('Forbidden for a member of another compartment', async () => {
      const job = await createOrgAJob();
      const res = await cancel(memberB.accessToken, job);
      expect(res).toHaveStatus(403);
      expect((await readStored(job)).status).toStrictEqual('accepted');
    });
  });
});

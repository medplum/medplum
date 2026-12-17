// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, Logger } from '@medplum/core';
import type {
  AccessPolicy,
  OperationOutcome,
  OperationOutcomeIssue,
  Patient,
  Practitioner,
  ProjectMembership,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { getAuthenticatedContext, runInAuthenticatedContext } from '../context';
import {
  addTestClient,
  addTestUser,
  createTestProject,
  getSuperAdminTestProject,
  withTestContext,
} from '../test.setup';
import { getDefaultAccessPolicy } from './default-access-policies';
import { AsyncJobExecutor } from './operations/utils/asyncjobexecutor';
import { getProjectSystemRepo } from './repo';

describe('On Behalf Of', () => {
  const app = express();

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Set meta onBehalfOf with basic auth', () =>
    withTestContext(async () => {
      // Create a single project and single admin client
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client, project } = adminAccount;

      // Setup basic auth for the admin client
      // This client will be the "primary" user for all HTTP requests
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');

      // Create two test accounts
      // These represent 2 "normal" users
      // They will be the "onBehalfOf" users for all HTTP requests

      const org1 = 'Organization/' + randomUUID();
      const testAccount1 = await addTestUser(project, {
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: org1 },
          resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=' + org1 }],
        },
      });

      const org2 = 'Organization/' + randomUUID();
      const testAccount2 = await addTestUser(project, {
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: org2 },
          resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=' + org2 }],
        },
      });

      // Create a patient on behalf of test account 1
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(201);
      expect(res1.body.resourceType).toStrictEqual('Patient');
      expect(res1.headers.location).toContain('Patient');
      expect(res1.headers.location).toContain(res1.body.id);

      const patient1 = res1.body;
      expect(patient1.resourceType).toBe('Patient');
      expect(patient1.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient1.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount1.profile));

      // Read the patient on behalf of test account 1
      const res2 = await request(app)
        .get(`/fhir/R4/Patient/` + patient1.id)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile));
      expect(res2).toHaveStatus(200);

      const patient2 = res2.body;
      expect(patient2.resourceType).toBe('Patient');
      expect(patient2.id).toBe(patient1.id);
      expect(patient2.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient2.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount1.profile));

      // Create a patient on behalf of test account 2
      const res3 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res3).toHaveStatus(201);
      expect(res3.body.resourceType).toStrictEqual('Patient');
      expect(res3.headers.location).toContain('Patient');
      expect(res3.headers.location).toContain(res3.body.id);

      const patient3 = res3.body;
      expect(patient3.resourceType).toBe('Patient');
      expect(patient3.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient3.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount2.profile));

      // Read the patient on behalf of test account 2
      const res4 = await request(app)
        .get(`/fhir/R4/Patient/` + patient3.id)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile));
      expect(res4).toHaveStatus(200);

      const patient4 = res4.body;
      expect(patient4.resourceType).toBe('Patient');
      expect(patient4.id).toBe(patient3.id);
      expect(patient4.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient4.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount2.profile));

      // Try to read the first patient on behalf of test account 2
      // This should fail because the patient was created on behalf of test account 1
      const res5 = await request(app)
        .get(`/fhir/R4/Patient/` + patient1.id)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile));
      expect(res5).toHaveStatus(404);

      // Try to read the second patient on behalf of test account 1
      // This should fail because the patient was created on behalf of test account 2
      const res6 = await request(app)
        .get(`/fhir/R4/Patient/` + patient3.id)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile));
      expect(res6).toHaveStatus(404);
    }));

  test('Set meta onBehalfOf with client credentials', () =>
    withTestContext(async () => {
      // Create a single project and single admin client
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { accessToken, project } = adminAccount;

      // Create two test accounts
      // These represent 2 "normal" users
      // They will be the "onBehalfOf" users for all HTTP requests

      const org1 = 'Organization/' + randomUUID();
      const testAccount1 = await addTestUser(project, {
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: org1 },
          resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=' + org1 }],
        },
      });

      const org2 = 'Organization/' + randomUUID();
      const testAccount2 = await addTestUser(project, {
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: org2 },
          resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=' + org2 }],
        },
      });

      // Create a patient on behalf of test account 1
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(201);
      expect(res1.body.resourceType).toStrictEqual('Patient');
      expect(res1.headers.location).toContain('Patient');
      expect(res1.headers.location).toContain(res1.body.id);

      const patient1 = res1.body;
      expect(patient1.resourceType).toBe('Patient');
      expect(patient1.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient1.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount1.profile));

      // Read the patient on behalf of test account 1
      const res2 = await request(app)
        .get(`/fhir/R4/Patient/` + patient1.id)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile));
      expect(res2).toHaveStatus(200);

      const patient2 = res2.body;
      expect(patient2.resourceType).toBe('Patient');
      expect(patient2.id).toBe(patient1.id);
      expect(patient2.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient2.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount1.profile));

      // Create a patient on behalf of test account 2
      const res3 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res3).toHaveStatus(201);
      expect(res3.body.resourceType).toStrictEqual('Patient');
      expect(res3.headers.location).toContain('Patient');
      expect(res3.headers.location).toContain(res3.body.id);

      const patient3 = res3.body;
      expect(patient3.resourceType).toBe('Patient');
      expect(patient3.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient3.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount2.profile));

      // Read the patient on behalf of test account 2
      const res4 = await request(app)
        .get(`/fhir/R4/Patient/` + patient3.id)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile));
      expect(res4).toHaveStatus(200);

      const patient4 = res4.body;
      expect(patient4.resourceType).toBe('Patient');
      expect(patient4.id).toBe(patient3.id);
      expect(patient4.meta.author.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient4.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount2.profile));

      // Try to read the first patient on behalf of test account 2
      // This should fail because the patient was created on behalf of test account 1
      const res5 = await request(app)
        .get(`/fhir/R4/Patient/` + patient1.id)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.profile));
      expect(res5).toHaveStatus(404);

      // Try to read the second patient on behalf of test account 1
      // This should fail because the patient was created on behalf of test account 2
      const res6 = await request(app)
        .get(`/fhir/R4/Patient/` + patient3.id)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount1.profile));
      expect(res6).toHaveStatus(404);
    }));

  test('Forbidden for non-admin', () =>
    withTestContext(async () => {
      // Create a project with a non-admin user
      const testAccount1 = await createTestProject({
        withClient: true,
        withAccessToken: true,
      });

      const { client, project } = testAccount1;
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
      const testAccount2 = await addTestClient(project);

      // Try to use onBehalfOf without admin rights
      // This should fail
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount2.client))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(400);
      expect(res1.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          expect.objectContaining<OperationOutcomeIssue>({
            severity: 'error',
            code: 'invalid',
            details: { text: 'Authentication error' },
            diagnostics: expect.stringContaining('Forbidden'),
          }),
        ],
      });
    }));

  test('Forbidden for cross project', () =>
    withTestContext(async () => {
      const adminAccount1 = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const adminAccount2 = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client } = adminAccount1;
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');

      // Try to use onBehalfOf for a different project
      // This should fail
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(adminAccount2.client))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(400);
      expect(res1.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          expect.objectContaining<OperationOutcomeIssue>({
            severity: 'error',
            code: 'invalid',
            details: { text: 'Authentication error' },
            diagnostics: expect.stringContaining('Forbidden'),
          }),
        ],
      });
    }));

  test('Allowed by ProjectMembership reference', () =>
    withTestContext(async () => {
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client, project } = adminAccount;
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
      const testAccount = await addTestUser(project);

      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.membership))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(201);
      expect(res1.body.meta.onBehalfOf.reference).toStrictEqual(getReferenceString(testAccount.profile));
    }));

  test('Forbidden for cross project by ProjectMembership reference', () =>
    withTestContext(async () => {
      const adminAccount1 = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const adminAccount2 = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client } = adminAccount1;
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');

      // The membership exists, but belongs to another project
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(adminAccount2.membership))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(400);
      expect(res1.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          expect.objectContaining<OperationOutcomeIssue>({
            severity: 'error',
            code: 'invalid',
            details: { text: 'Authentication error' },
            diagnostics: expect.stringContaining('Forbidden'),
          }),
        ],
      });
    }));

  test('Forbidden for ProjectMembership with profile in another project', () =>
    withTestContext(async () => {
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });
      const { membership } = await addTestClient(adminAccount.project);
      const otherAccount = await createTestProject({ withRepo: true });
      const otherPatient = await otherAccount.repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Other'], family: 'Patient' }],
      });

      // Project admins cannot point a membership at a profile in another project, so set it with the system repository
      const projectRepo = await getProjectSystemRepo(adminAccount.project);
      await projectRepo.updateResource<ProjectMembership>({ ...membership, profile: createReference(otherPatient) });

      for (const onBehalfOf of [getReferenceString(membership), getReferenceString(otherPatient)]) {
        const res2 = await request(app)
          .post(`/fhir/R4/Basic`)
          .set('Authorization', 'Bearer ' + adminAccount.accessToken)
          .set('X-Medplum-On-Behalf-Of', onBehalfOf)
          .set('Content-Type', ContentType.FHIR_JSON)
          .send({ resourceType: 'Basic', code: { text: 'test' } });
        expect(res2).toHaveStatus(400);
        expect(res2.body.issue[0].diagnostics).toContain('Forbidden');
      }
    }));

  test('Forbidden for unknown ProjectMembership reference', () =>
    withTestContext(async () => {
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client } = adminAccount;
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', `ProjectMembership/${randomUUID()}`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(400);
      expect(res1.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          expect.objectContaining<OperationOutcomeIssue>({
            severity: 'error',
            code: 'invalid',
            details: { text: 'Authentication error' },
            diagnostics: expect.stringContaining('Forbidden'),
          }),
        ],
      });
    }));

  test('Forbidden for inactive ProjectMembership', () =>
    withTestContext(async () => {
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client, project } = adminAccount;
      const { membership } = await addTestClient(project);

      const repo = await getProjectSystemRepo(project);
      await repo.patchResource('ProjectMembership', membership.id, [{ op: 'add', path: '/active', value: false }]);

      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64'))
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(membership))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(400);
      expect(res1.body).toMatchObject<OperationOutcome>({
        resourceType: 'OperationOutcome',
        issue: [
          expect.objectContaining<OperationOutcomeIssue>({
            severity: 'error',
            code: 'invalid',
            details: { text: 'Authentication error' },
            diagnostics: expect.stringContaining('Forbidden'),
          }),
        ],
      });
    }));

  test('Forbidden for a super admin on behalf of a member of an inactive project', () =>
    withTestContext(async () => {
      const { accessToken } = await getSuperAdminTestProject();
      const { project } = await createTestProject({ project: { active: false } });
      const projectRepo = await getProjectSystemRepo(project);
      const profile = await projectRepo.createResource<Practitioner>({ resourceType: 'Practitioner' });
      const membership = await projectRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        accessPolicy: getDefaultAccessPolicy(project, 'Admin'),
        project: createReference(project),
        user: { reference: `User/${randomUUID()}` },
        profile: createReference(profile),
      });

      const res1 = await request(app)
        .get(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('X-Medplum-On-Behalf-Of', getReferenceString(membership))
        .set('Content-Type', ContentType.FHIR_JSON);
      expect(res1).toHaveStatus(400);
      expect(res1.body.issue[0].diagnostics).toContain('Forbidden');
    }));

  test('Consistent meta.account behavior', () =>
    withTestContext(async () => {
      // Create a single project and single admin client
      const adminAccount = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });

      const { client, project } = adminAccount;

      // Setup basic auth for the admin client
      // This client will be the "primary" user for all HTTP requests
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');

      // Create non-admin test account
      // They will be the "onBehalfOf" users for all HTTP requests
      const account = 'Organization/' + randomUUID();
      const testAccount = await addTestUser(project, {
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: account },
          resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=' + account }],
        },
      });

      // Create a patient on behalf of test account 1
      const res1 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Patient' });
      expect(res1).toHaveStatus(201);
      expect(res1.body.resourceType).toStrictEqual('Patient');

      const patient1 = res1.body as Patient;
      expect(patient1.resourceType).toBe('Patient');
      expect(patient1.meta?.author?.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient1.meta?.onBehalfOf?.reference).toStrictEqual(getReferenceString(testAccount.profile));
      expect(patient1.meta?.account?.reference).toStrictEqual(account);
      expect(patient1.meta?.accounts?.length).toStrictEqual(1);
      expect(patient1.meta?.accounts?.[0]?.reference).toStrictEqual(account);

      // Pass in empty meta.
      // This should be ignored, because the on-behalf-of user is not a project admin
      const res2 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Patient',
          meta: {},
        });
      expect(res2).toHaveStatus(201);
      expect(res2.body.resourceType).toStrictEqual('Patient');

      const patient2 = res2.body as Patient;
      expect(patient2.resourceType).toBe('Patient');
      expect(patient2.id).not.toBe(patient1.id);
      expect(patient2.meta?.author?.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient2.meta?.onBehalfOf?.reference).toStrictEqual(getReferenceString(testAccount.profile));
      expect(patient2.meta?.account?.reference).toStrictEqual(account);
      expect(patient2.meta?.accounts?.length).toStrictEqual(1);
      expect(patient2.meta?.accounts?.[0]?.reference).toStrictEqual(account);

      // Try to manually set the meta.account
      // This should be ignored, because the on-behalf-of user is not a project admin
      const res3 = await request(app)
        .post(`/fhir/R4/Patient`)
        .set('Authorization', basicAuth)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.profile))
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Patient',
          meta: {
            account: { reference: 'Organization/' + randomUUID() },
          },
        });
      expect(res3).toHaveStatus(201);
      expect(res3.body.resourceType).toStrictEqual('Patient');

      const patient3 = res3.body as Patient;
      expect(patient3.resourceType).toBe('Patient');
      expect(patient3.id).not.toBe(patient1.id);
      expect(patient3.meta?.author?.reference).toStrictEqual(getReferenceString(adminAccount.client));
      expect(patient3.meta?.onBehalfOf?.reference).toStrictEqual(getReferenceString(testAccount.profile));
      expect(patient3.meta?.account?.reference).toStrictEqual(account);
      expect(patient3.meta?.accounts?.length).toStrictEqual(1);
      expect(patient3.meta?.accounts?.[0]?.reference).toStrictEqual(account);
    }));

  test('AsyncJob requester is the user the client acted on behalf of', () =>
    withTestContext(async () => {
      const { client, project, login, membership } = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
      const accessPolicy: AccessPolicy = { resourceType: 'AccessPolicy', resource: [{ resourceType: 'AsyncJob' }] };
      const user1 = await addTestUser(project, { accessPolicy });
      const user2 = await addTestUser(project, { accessPolicy });
      const onBehalfOf = (profile: WithId<ProfileResource>): Record<string, string> => ({
        Authorization: basicAuth,
        'X-Medplum-On-Behalf-Of': getReferenceString(profile),
      });

      const authState = {
        login,
        project,
        membership,
        onBehalfOf: user1.profile,
        onBehalfOfMembership: user1.membership,
        userConfig: { resourceType: 'UserConfiguration' },
      } as const;
      const job = await runInAuthenticatedContext(authState, undefined, undefined, undefined, () =>
        new AsyncJobExecutor(getAuthenticatedContext().repo).init('https://example.com/')
      );
      expect(job.requester?.reference).toStrictEqual(getReferenceString(user1.profile));

      const warnSpy = vi.spyOn(Logger.prototype, 'warn');
      try {
        for (const headers of [
          onBehalfOf(user1.profile),
          { Authorization: 'Bearer ' + user1.accessToken },
          // The admin client itself is a project admin
          { Authorization: basicAuth },
          onBehalfOf(user2.profile),
        ]) {
          const res = await request(app).get(`/fhir/R4/job/${job.id}/status`).set(headers);
          expect(res).toHaveStatus(202);
        }
        const calls = warnSpy.mock.calls.filter(([msg]) => msg === 'AsyncJob accessed by another user');
        expect(calls).toStrictEqual([
          [expect.any(String), expect.objectContaining({ reader: getReferenceString(user2.profile) })],
        ]);
      } finally {
        warnSpy.mockRestore();
      }
    }));
});

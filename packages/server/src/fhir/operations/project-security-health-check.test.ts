// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, DEFAULT_MAX_SEARCH_COUNT, Operator } from '@medplum/core';
import type {
  AccessPolicy,
  AsyncJob,
  Binary,
  DocumentReference,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  User,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getBinaryStorage } from '../../storage/loader';
import { addTestUser, createTestProject, waitForAsyncJob, withTestContext } from '../../test.setup';
import { readStreamToString } from '../../util/streams';
import { getProjectSystemRepo, Repository } from '../repo';
import type { SecurityReport } from './utils/security-health-check';
import { SECRET_MAX_AGE_DAYS } from './utils/security-health-check';

const app = express();

async function runCheck(projectId: string, accessToken: string): Promise<AsyncJob> {
  const res = await request(app)
    .post(`/fhir/R4/Project/${projectId}/$security-health-check`)
    .set('Authorization', `Bearer ${accessToken}`);
  expect(res.status).toBe(202);
  return waitForAsyncJob(res.headers['content-location'], app, accessToken);
}

async function readSavedBinary(projectId: string, job: AsyncJob): Promise<WithId<Binary>> {
  expect(job.output?.parameter).toHaveLength(1);
  const reference = job.output?.parameter?.find((p) => p.name === 'report')?.valueReference?.reference;
  const systemRepo = await getProjectSystemRepo(projectId);
  const doc = await systemRepo.readReference<DocumentReference>({ reference });
  const binary = await systemRepo.readReference<Binary>({ reference: doc.content[0].attachment.url });
  expect(doc.meta?.project).toBe(projectId);
  expect(binary.meta?.project).toBe(projectId);
  return binary;
}

async function readSavedReport(projectId: string, job: AsyncJob): Promise<SecurityReport> {
  const binary = await readSavedBinary(projectId, job);
  return JSON.parse(await readStreamToString(await getBinaryStorage().readBinary(binary))) as SecurityReport;
}

async function getBinaryStatus(binary: WithId<Binary>, accessToken: string): Promise<number> {
  const res = await request(app).get(`/fhir/R4/Binary/${binary.id}`).set('Authorization', `Bearer ${accessToken}`);
  return res.status;
}

describe('Project $security-health-check', () => {
  let project: WithId<Project>;
  let adminToken: string;
  let adminMembership: ProjectMembership;
  let ownerMembership: ProjectMembership;
  let patientMembership: ProjectMembership;
  let wildcardPatientMembership: ProjectMembership;
  let unresolvedPatientMembership: ProjectMembership;
  let partlyUnresolvedPatientMembership: ProjectMembership;
  let patientAdminMembership: ProjectMembership;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);

    await withTestContext(async () => {
      const result = await createTestProject({
        withClient: true,
        withAccessToken: true,
        membership: { admin: true },
      });
      project = result.project;
      adminToken = result.accessToken;
      adminMembership = result.membership;

      const systemRepo = await getProjectSystemRepo(project);

      const owner = await systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Olive',
        lastName: 'Owner',
        email: `${randomUUID()}@gmail.com`,
      });
      const practitioner = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      ownerMembership = await systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(owner),
        profile: createReference(practitioner),
        admin: true,
      });
      project = await systemRepo.updateResource<Project>({ ...project, owner: createReference(owner) });

      const wildcard = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: '*' }],
      });

      const createPatientMembership = async (rest: Partial<ProjectMembership>): Promise<ProjectMembership> => {
        const patient = await systemRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: { project: project.id },
          name: [{ given: ['Paula'], family: 'Patient' }],
        });
        return systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(project),
          user: { reference: `User/${randomUUID()}` },
          profile: { ...createReference(patient), display: 'Stale Name' },
          ...rest,
        });
      };
      patientMembership = await createPatientMembership({});
      await createPatientMembership({ active: false });
      wildcardPatientMembership = await createPatientMembership({
        active: true,
        accessPolicy: createReference(wildcard),
      });
      unresolvedPatientMembership = await createPatientMembership({
        accessPolicy: { reference: `AccessPolicy/${randomUUID()}` },
      });
      const scoped = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=%patient' }],
      });
      partlyUnresolvedPatientMembership = await createPatientMembership({
        accessPolicy: createReference(scoped),
        access: [{ policy: { reference: `AccessPolicy/${randomUUID()}` } }],
      });
      patientAdminMembership = await createPatientMembership({ admin: true, active: false });
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Reports findings, admins and clients', async () => {
    const job = await runCheck(project.id, adminToken);
    expect(job.status).toBe('completed');
    const report = await readSavedReport(project.id, job);
    expect(report.secretMaxAgeDays).toBe(SECRET_MAX_AGE_DAYS);

    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'client-admin', severity: 'critical' }),
        expect.objectContaining({ code: 'staff-public-email', severity: 'medium' }),
        expect.objectContaining({
          code: 'patient-no-policy',
          membership: { reference: `ProjectMembership/${patientMembership.id}` },
          title: 'Patient "Paula Patient" has no access policy',
        }),
        expect.objectContaining({
          code: 'patient-wildcard-policy',
          membership: { reference: `ProjectMembership/${wildcardPatientMembership.id}` },
        }),
        expect.objectContaining({
          code: 'patient-policy-unresolved',
          membership: { reference: `ProjectMembership/${unresolvedPatientMembership.id}` },
        }),
        expect.objectContaining({
          code: 'patient-policy-unresolved',
          membership: { reference: `ProjectMembership/${partlyUnresolvedPatientMembership.id}` },
        }),
      ])
    );
    expect(report.findings.filter((f) => f.code === 'patient-no-policy')).toHaveLength(1);

    expect(report.admins[0]).toMatchObject({
      membership: { reference: `ProjectMembership/${ownerMembership.id}` },
      name: 'Olive Owner',
      owner: true,
    });
    expect(
      report.admins.find((a) => a.membership.reference === `ProjectMembership/${patientAdminMembership.id}`)?.name
    ).toBe('Paula Patient');

    expect(report.clients).toHaveLength(1);
    expect(report.clients[0]).toMatchObject({ name: 'Test Client Application', hasPolicy: false, secretAgeDays: 0 });
  });

  test('Report attachment is readable by the project admins only', async () => {
    const job = await runCheck(project.id, adminToken);
    expect(job.status).toBe('completed');
    const binary = await readSavedBinary(project.id, job);
    expect(binary.securityContext?.reference).toBe(`ProjectMembership/${adminMembership.id}`);
    expect(await getBinaryStatus(binary, adminToken)).toBe(200);

    const other = await withTestContext(() =>
      createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { link: [{ project: createReference(project) }] },
      })
    );
    expect(await getBinaryStatus(binary, other.accessToken)).toBe(404);
  });

  test('Report attachment started by a super admin is readable by the project admins', async () => {
    const superAdmin = await withTestContext(() =>
      createTestProject({ superAdmin: true, withAccessToken: true, membership: { admin: true } })
    );
    const job = await runCheck(project.id, superAdmin.accessToken);
    expect(job.status).toBe('completed');
    const binary = await readSavedBinary(project.id, job);
    expect(binary.securityContext?.reference).toBe(`ProjectMembership/${adminMembership.id}`);
    expect(await getBinaryStatus(binary, adminToken)).toBe(200);
  });

  test('Scans for unresolved patient policies in full-size pages', async () => {
    const search = vi.spyOn(Repository.prototype, 'search');
    try {
      const job = await runCheck(project.id, adminToken);
      expect(job.status).toBe('completed');
      const unresolvedSearch = search.mock.calls
        .map(([searchRequest]) => searchRequest)
        .find((r) =>
          r.filters?.some((f) => f.code === 'access-policy' && f.operator === Operator.MISSING && f.value === 'false')
        );
      expect(unresolvedSearch?.count).toBe(DEFAULT_MAX_SEARCH_COUNT);
    } finally {
      search.mockRestore();
    }
  });

  test('Names profiles only from the project and its linked projects', async () => {
    const { unlinkedMembership, linkedMembership } = await withTestContext(async () => {
      const systemRepo = await getProjectSystemRepo(project);
      const unlinked = await createTestProject();
      const linked = await createTestProject();
      project = await systemRepo.updateResource<Project>({
        ...project,
        link: [{ project: createReference(linked.project) }],
      });
      const createMembership = async (profileProject: WithId<Project>, family: string): Promise<ProjectMembership> => {
        const patient = await systemRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: { project: profileProject.id },
          name: [{ given: ['Lee'], family }],
        });
        return systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(project),
          user: { reference: `User/${randomUUID()}` },
          profile: createReference(patient),
        });
      };
      return {
        unlinkedMembership: await createMembership(unlinked.project, 'Unlinked'),
        linkedMembership: await createMembership(linked.project, 'Linked'),
      };
    });

    const job = await runCheck(project.id, adminToken);
    expect(job.status).toBe('completed');
    const report = await readSavedReport(project.id, job);
    const titleOf = (membership: ProjectMembership): string | undefined =>
      report.findings.find((f) => f.membership?.reference === `ProjectMembership/${membership.id}`)?.title;
    expect(titleOf(unlinkedMembership)).toBe(`Patient "${unlinkedMembership.profile.reference}" has no access policy`);
    expect(titleOf(linkedMembership)).toBe('Patient "Lee Linked" has no access policy');
  });

  test('Forbidden for non-admins', async () => {
    const { accessToken } = await withTestContext(() => addTestUser(project));
    const res = await request(app)
      .post(`/fhir/R4/Project/${project.id}/$security-health-check`)
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(403);
  });

  test('Forbidden for admins with SMART resource scopes', async () => {
    const { accessToken, membership } = await withTestContext(() =>
      addTestUser(project, { scope: 'openid user/Observation.rs' })
    );
    const systemRepo = await getProjectSystemRepo(project);
    await systemRepo.updateResource<ProjectMembership>({ ...membership, admin: true });
    const res = await request(app)
      .post(`/fhir/R4/Project/${project.id}/$security-health-check`)
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(403);
  });

  test('Forbidden for another project', async () => {
    const other = await withTestContext(() => createTestProject());
    const res = await request(app)
      .post(`/fhir/R4/Project/${other.project.id}/$security-health-check`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(403);
  });
});

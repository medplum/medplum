// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type {
  AccessPolicy,
  AsyncJob,
  Binary,
  DocumentReference,
  Parameters,
  ParametersParameter,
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
import { getProjectSystemRepo } from '../repo';
import { SECURITY_REPORT_IDENTIFIER_SYSTEM } from './project-security-health-check';

const app = express();

function getPart(param: ParametersParameter, name: string): ParametersParameter | undefined {
  return param.part?.find((p) => p.name === name);
}

function getFindings(body: Parameters): { code?: string; severity?: string; title?: string; membership?: string }[] {
  return (body.parameter ?? [])
    .filter((p) => p.name === 'finding')
    .map((p) => ({
      code: getPart(p, 'code')?.valueCode,
      severity: getPart(p, 'severity')?.valueCode,
      title: getPart(p, 'title')?.valueString,
      membership: getPart(p, 'membership')?.valueReference?.reference,
    }));
}

async function runCheck(projectId: string, accessToken: string): Promise<AsyncJob> {
  const res = await request(app)
    .post(`/fhir/R4/Project/${projectId}/$security-health-check`)
    .set('Authorization', `Bearer ${accessToken}`);
  expect(res.status).toBe(202);
  return waitForAsyncJob(res.headers['content-location'], app, accessToken);
}

async function readSavedReport(projectId: string, job: AsyncJob): Promise<Parameters> {
  const reference = job.output?.parameter?.find((p) => p.name === 'report')?.valueReference?.reference;
  const systemRepo = await getProjectSystemRepo(projectId);
  const doc = await systemRepo.readReference<DocumentReference>({ reference });
  expect(doc.identifier?.[0].system).toBe(SECURITY_REPORT_IDENTIFIER_SYSTEM);
  const binary = await systemRepo.readReference<Binary>({ reference: doc.content[0].attachment.url });
  return JSON.parse(await readStreamToString(await getBinaryStorage().readBinary(binary))) as Parameters;
}

describe('Project $security-health-check', () => {
  let project: WithId<Project>;
  let adminToken: string;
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
        withAccessToken: true,
        membership: { admin: true },
      });
      project = result.project;
      adminToken = result.accessToken;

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
    const body = await readSavedReport(project.id, job);

    const findings = getFindings(body);
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'client-admin', severity: 'critical' }),
        expect.objectContaining({ code: 'staff-public-email', severity: 'medium' }),
        expect.objectContaining({
          code: 'patient-no-policy',
          membership: `ProjectMembership/${patientMembership.id}`,
          title: 'Patient "Paula Patient" has no access policy',
        }),
        expect.objectContaining({
          code: 'patient-wildcard-policy',
          membership: `ProjectMembership/${wildcardPatientMembership.id}`,
        }),
        expect.objectContaining({
          code: 'policy-unresolved',
          membership: `ProjectMembership/${unresolvedPatientMembership.id}`,
        }),
        expect.objectContaining({
          code: 'policy-unresolved',
          membership: `ProjectMembership/${partlyUnresolvedPatientMembership.id}`,
        }),
      ])
    );
    expect(findings.filter((f) => f.code === 'patient-no-policy')).toHaveLength(1);

    const admins = (body.parameter ?? []).filter((p) => p.name === 'admin');
    expect(getPart(admins[0], 'membership')?.valueReference?.reference).toBe(`ProjectMembership/${ownerMembership.id}`);
    expect(getPart(admins[0], 'name')?.valueString).toBe('Olive Owner');
    const patientAdmin = admins.find(
      (a) => getPart(a, 'membership')?.valueReference?.reference === `ProjectMembership/${patientAdminMembership.id}`
    );
    expect(patientAdmin && getPart(patientAdmin, 'name')?.valueString).toBe('Paula Patient');
    expect(getPart(admins[0], 'owner')?.valueBoolean).toBe(true);

    const clients = (body.parameter ?? []).filter((p) => p.name === 'client');
    expect(clients).toHaveLength(1);
    expect(getPart(clients[0], 'name')?.valueString).toBe('Test Client Application');
    expect(getPart(clients[0], 'hasPolicy')?.valueBoolean).toBe(false);
    expect(getPart(clients[0], 'secretAgeDays')?.valueInteger).toBe(0);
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

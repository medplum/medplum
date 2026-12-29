// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, DEFAULT_MAX_SEARCH_COUNT, Operator } from '@medplum/core';
import type {
  AccessPolicy,
  AsyncJob,
  Binary,
  ClientApplication,
  DocumentReference,
  Parameters,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Reference,
  User,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import type { Test } from 'supertest';
import request from 'supertest';
import { inviteUserForTestsOnly } from '../../admin/invite';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getBinaryStorage } from '../../storage/loader';
import { addTestUser, createTestProject, waitForAsyncJob, withTestContext } from '../../test.setup';
import { readStreamToString } from '../../util/streams';
import { getProjectSystemRepo, Repository } from '../repo';
import { MAX_FILTERED_SEARCH_PAGES, SECURITY_REPORT_TYPE } from './project-security-health-check';
import type { SecurityReport } from './utils/security-health-check';
import { SECRET_MAX_AGE_DAYS } from './utils/security-health-check';

type TestUserOptions = { accessPolicy?: AccessPolicy; scope?: string };

const app = express();

function postCheck(projectId: string, accessToken: string): Test {
  return request(app)
    .post(`/fhir/R4/Project/${projectId}/$security-health-check`)
    .set('Authorization', `Bearer ${accessToken}`);
}

async function runCheck(projectId: string, accessToken: string): Promise<AsyncJob> {
  const res = await postCheck(projectId, accessToken);
  expect(res.status).toBe(202);
  const job = await waitForAsyncJob(res.headers['content-location'], app, accessToken);
  expect(job.status).toBe('completed');
  return job;
}

async function addAdmin(project: WithId<Project>, options?: TestUserOptions): Promise<string> {
  const { accessToken, membership } = await withTestContext(() => addTestUser(project, options));
  const systemRepo = await getProjectSystemRepo(project);
  await systemRepo.updateResource<ProjectMembership>({ ...membership, admin: true });
  return accessToken;
}

async function createMember(
  project: WithId<Project>,
  profileType: 'Patient' | 'Practitioner',
  rest: Partial<ProjectMembership>
): Promise<WithId<ProjectMembership>> {
  const systemRepo = await getProjectSystemRepo(project);
  const profile = await systemRepo.createResource<Patient | Practitioner>({
    resourceType: profileType,
    meta: { project: project.id },
  });
  return systemRepo.createResource<ProjectMembership>({
    resourceType: 'ProjectMembership',
    project: createReference(project),
    user: { reference: `User/${randomUUID()}` },
    profile: createReference(profile),
    ...rest,
  });
}

async function readSavedBinary(projectId: string, job: AsyncJob): Promise<WithId<Binary>> {
  expect(job.output?.parameter).toHaveLength(1);
  const reference = job.output?.parameter?.find((p) => p.name === 'report')?.valueReference?.reference;
  const systemRepo = await getProjectSystemRepo(projectId);
  const doc = await systemRepo.readReference<DocumentReference>({ reference });
  const binary = await systemRepo.readReference<Binary>({ reference: doc.content[0].attachment.url });
  expect(doc.meta?.project).toBe(projectId);
  expect(doc.type).toEqual(SECURITY_REPORT_TYPE);
  expect(doc.meta?.author?.reference).toBe('system');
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
        meta: { project: project.id },
        project: createReference(project),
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
    expect(report.findings.filter((f) => f.code === 'partial-coverage')).toHaveLength(0);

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
    const binary = await readSavedBinary(project.id, job);
    expect(binary.securityContext?.reference).toBe(`ProjectMembership/${adminMembership.id}`);

    const reference = job.output?.parameter?.[0]?.valueReference?.reference;
    const readAttachmentUrl = async (accessToken: string): Promise<string | undefined> => {
      const res = await request(app).get(`/fhir/R4/${reference}`).set('Authorization', `Bearer ${accessToken}`);
      expect(res.status).toBe(200);
      return (res.body as DocumentReference).content[0].attachment.url;
    };

    const url = new URL((await readAttachmentUrl(adminToken)) as string);
    const downloadRes = await request(app)
      .get(url.pathname + url.search)
      .set('Host', url.host);
    expect(downloadRes.status).toBe(200);
    expect((JSON.parse(downloadRes.text) as SecurityReport).findings.length).toBeGreaterThan(0);

    const other = await withTestContext(async () => {
      const systemRepo = await getProjectSystemRepo(project);
      project = await systemRepo.updateResource<Project>({
        ...project,
        exportedResourceType: ['DocumentReference', 'Binary'],
      });
      return createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { link: [{ project: createReference(project) }] },
      });
    });
    expect(await readAttachmentUrl(other.accessToken)).toBe(`Binary/${binary.id}`);
    expect(await getBinaryStatus(binary, other.accessToken)).toBe(404);
  });

  test('Report started by a super admin covers the project and is not readable by its admins', async () => {
    const superAdmin = await withTestContext(() =>
      createTestProject({ superAdmin: true, withAccessToken: true, membership: { admin: true } })
    );
    const job = await runCheck(project.id, superAdmin.accessToken);
    const report = await readSavedReport(project.id, job);
    expect(report.clients).toHaveLength(1);
    expect(report.findings.filter((f) => f.code === 'partial-coverage')).toHaveLength(0);
    const binary = await readSavedBinary(project.id, job);
    expect(await getBinaryStatus(binary, superAdmin.accessToken)).toBe(200);
    expect(await getBinaryStatus(binary, adminToken)).toBe(404);
  });

  test('Report covers only what the caller can read, and says which areas were not checked', async () => {
    const accessToken = await addAdmin(project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'AsyncJob' },
          { resourceType: 'DocumentReference' },
          { resourceType: 'Binary' },
          { resourceType: 'Practitioner' },
        ],
      },
    });

    const job = await runCheck(project.id, accessToken);
    const report = await readSavedReport(project.id, job);
    const text = JSON.stringify(report);
    expect(report.clients[0].name).toBe(report.clients[0].profile.reference);
    expect(text).not.toContain('Paula');
    expect(report.findings.at(-1)).toMatchObject({
      code: 'partial-coverage',
      severity: 'low',
      title: 'This check did not cover the whole project',
      description: expect.stringMatching(/Not fully checked: client applications\.$/),
    });
    expect(await getBinaryStatus(await readSavedBinary(project.id, job), accessToken)).toBe(200);
  });

  test('Checks the email addresses of invited staff', async () => {
    const email = `${randomUUID()}@gmail.com`;
    const checked = await withTestContext(async () => {
      const result = await createTestProject();
      const { user } = await inviteUserForTestsOnly({
        project: result.project,
        email,
        resourceType: 'Practitioner',
        firstName: 'Ina',
        lastName: 'Invited',
        sendEmail: false,
      });
      expect(user.project).toBeUndefined();
      return result;
    });
    const job = await runCheck(checked.project.id, await addAdmin(checked.project));
    const report = await readSavedReport(checked.project.id, job);
    expect(report.findings.find((f) => f.code === 'staff-public-email')?.description).toContain(email);
    expect(report.findings.filter((f) => f.code === 'partial-coverage')).toHaveLength(0);
  });

  test('Reports unknown staff emails as not checked', async () => {
    const checked = await withTestContext(async () => {
      const result = await createTestProject();
      await createMember(result.project, 'Practitioner', {});
      return result;
    });
    const job = await runCheck(checked.project.id, await addAdmin(checked.project));
    const report = await readSavedReport(checked.project.id, job);
    expect(report.findings.at(-1)?.description).toMatch(/Not fully checked: staff email addresses\.$/);
  });

  test.each<['Practitioner' | 'Patient']>([['Practitioner'], ['Patient']])(
    'Reports linked access policies of a %s as not checked',
    async (profileType) => {
      const { checked, unresolved } = await withTestContext(async () => {
        const linked = await createTestProject({ project: { exportedResourceType: ['AccessPolicy'] } });
        const notExported = await createTestProject({ project: { exportedResourceType: ['ValueSet'] } });
        const result = await createTestProject({
          project: {
            link: [{ project: createReference(linked.project) }, { project: createReference(notExported.project) }],
          },
        });
        const createPolicy = async (owner: WithId<Project>): Promise<Reference<AccessPolicy>> => {
          const systemRepo = await getProjectSystemRepo(owner);
          return createReference(
            await systemRepo.createResource<AccessPolicy>({
              resourceType: 'AccessPolicy',
              meta: { project: owner.id },
              resource: [{ resourceType: 'Patient' }],
            })
          );
        };
        const user = { reference: `User/${randomUUID()}`, display: 'member@example.com' };
        await createMember(result.project, profileType, {
          user,
          access: [{ policy: await createPolicy(linked.project) }],
        });
        const members = [
          await createMember(result.project, profileType, {
            user,
            accessPolicy: { reference: `AccessPolicy/${randomUUID()}` },
          }),
          await createMember(result.project, profileType, {
            user,
            accessPolicy: await createPolicy(notExported.project),
          }),
        ];
        return { checked: result, unresolved: members.map((m) => `ProjectMembership/${m.id}`) };
      });
      const job = await runCheck(checked.project.id, await addAdmin(checked.project));
      const report = await readSavedReport(checked.project.id, job);
      const reported = report.findings
        .filter((f) => f.code.endsWith('policy-unresolved'))
        .map((f) => f.membership?.reference);
      expect(new Set(reported)).toEqual(new Set(unresolved));
      expect(reported).toHaveLength(2);
      expect(report.findings.at(-1)?.description).toMatch(/Not fully checked: access policies\.$/);
    }
  );

  test('Reports client secrets hidden from the caller as not checked', async () => {
    const accessToken = await addAdmin(project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'ClientApplication', hiddenFields: ['secret'], interaction: ['read', 'search'] },
          { resourceType: '*' },
        ],
      },
    });
    const job = await runCheck(project.id, accessToken);
    const report = await readSavedReport(project.id, job);
    expect(report.clients[0].secretAgeDays).toBeUndefined();
    expect(report.findings.at(-1)?.description).toContain('client secret ages');
  });

  test('Reports a minimum secret age when the caller cannot read client history', async () => {
    const accessToken = await addAdmin(project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'ClientApplication', interaction: ['read', 'search'] },
          { resourceType: 'AsyncJob' },
          { resourceType: 'DocumentReference' },
          { resourceType: 'Binary' },
        ],
      },
    });
    const job = await runCheck(project.id, accessToken);
    const report = await readSavedReport(project.id, job);
    expect(report.clients[0]).toMatchObject({ secretAgeDays: 0, secretAgeIsLowerBound: true });
    expect(report.findings.at(-1)?.description).toContain('client secret ages');
  });

  test('Names profiles only from the project and its linked projects', async () => {
    const { unlinkedMembership, linkedMembership } = await withTestContext(async () => {
      const systemRepo = await getProjectSystemRepo(project);
      const unlinked = await createTestProject();
      const linked = await createTestProject({ project: { exportedResourceType: ['Patient'] } });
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
    const report = await readSavedReport(project.id, job);
    const titleOf = (membership: ProjectMembership): string | undefined =>
      report.findings.find((f) => f.membership?.reference === `ProjectMembership/${membership.id}`)?.title;
    expect(titleOf(unlinkedMembership)).toBe(`Patient "${unlinkedMembership.profile.reference}" has no access policy`);
    expect(titleOf(linkedMembership)).toBe('Patient "Lee Linked" has no access policy');
  });

  test('Counts secret age from the last rotation', async () => {
    const day = 24 * 60 * 60 * 1000;
    const start = new Date('2026-01-01T00:00:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      const checked = await withTestContext(() => createTestProject({ withClient: true, membership: { admin: true } }));

      vi.setSystemTime(start + 200 * day);
      const rotateRes = await request(app)
        .post(`/fhir/R4/ClientApplication/${checked.client.id}/$rotate-secret`)
        .set('Authorization', `Bearer ${await addAdmin(checked.project)}`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Parameters',
          parameter: [{ name: 'secret', valueString: checked.client.secret }],
        } satisfies Parameters);
      expect(rotateRes.status).toBe(200);
      expect((rotateRes.body as ClientApplication).meta?.lastUpdated).toBe(new Date(start + 200 * day).toISOString());

      vi.setSystemTime(start + 210 * day);
      const job = await runCheck(checked.project.id, await addAdmin(checked.project));
      const report = await readSavedReport(checked.project.id, job);
      expect(report.clients).toEqual([expect.objectContaining({ secretAgeDays: 10 })]);
      expect(report.findings.filter((f) => f.code === 'client-secret-age')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('Scans for unresolved patient policies in full-size pages and reports an incomplete scan', async () => {
    const original = Repository.prototype.search;
    const pageSizes: (number | undefined)[] = [];
    const search = vi.spyOn(Repository.prototype, 'search').mockImplementation(async function (
      this: Repository,
      searchRequest
    ) {
      const isFilteredScan = searchRequest.filters?.some(
        (f) => f.code === 'access-policy' && f.operator === Operator.MISSING && f.value === 'false'
      );
      if (!isFilteredScan) {
        return original.call(this, searchRequest);
      }
      pageSizes.push(searchRequest.count);
      return {
        resourceType: 'Bundle',
        type: 'searchset',
        entry: [],
        link: [{ relation: 'next', url: 'https://example.com/fhir/R4/ProjectMembership?access-policy:missing=false' }],
      };
    });
    try {
      const job = await runCheck(project.id, adminToken);
      expect(pageSizes).toHaveLength(MAX_FILTERED_SEARCH_PAGES);
      expect(pageSizes[0]).toBe(DEFAULT_MAX_SEARCH_COUNT);
      const report = await readSavedReport(project.id, job);
      expect(report.findings.filter((f) => f.code === 'patient-policy-unresolved')).toEqual([
        expect.objectContaining({ title: 'Not every patient access policy was evaluated', severity: 'medium' }),
      ]);
    } finally {
      search.mockRestore();
    }
  });

  test('Forbidden for non-admins', async () => {
    const { accessToken } = await withTestContext(() => addTestUser(project));
    expect((await postCheck(project.id, accessToken)).status).toBe(403);
  });

  test.each<[string, TestUserOptions]>([
    [
      'who cannot read saved reports',
      { accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: 'AsyncJob' }] } },
    ],
    ['with SMART resource scopes', { scope: 'openid user/AsyncJob.cruds user/DocumentReference.rs user/Binary.rs' }],
  ])('Forbidden for admins %s', async (_name, options) => {
    expect((await postCheck(project.id, await addAdmin(project, options))).status).toBe(403);
  });

  test('Forbidden for another project', async () => {
    const other = await withTestContext(() => createTestProject());
    const res = await postCheck(other.project.id, adminToken);
    expect(res.status).toBe(403);
  });
});

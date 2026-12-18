// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString, sortStringArray } from '@medplum/core';
import type {
  Login,
  Patient,
  PatientLink,
  Project,
  ProjectMembership,
  ProjectMembershipAccess,
  Reference,
  ServiceRequest,
  UserConfiguration,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { initAppServices, shutdownApp } from '../app';
import { registerNew } from '../auth/register';
import { loadTestConfig } from '../config/loader';
import type { AuthState } from '../oauth/middleware';
import { createTestProject, withTestContext } from '../test.setup';
import { getRepoForLogin } from './accesspolicy';
import type { ReferenceTableRow } from './lookups/reference';
import { ReferenceTable } from './lookups/reference';
import { validateResourceReferences } from './references';
import type { Repository } from './repo';
import { getGlobalSystemRepo, getProjectSystemRepo } from './repo';
import { loadStructureDefinitions } from './structure';

describe('Reference checks', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Check references on write', () =>
    withTestContext(async () => {
      const { membership, project } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      const systemRepo = await getProjectSystemRepo(project);
      const updatedProject = await systemRepo.updateResource({
        ...project,
        checkReferencesOnWrite: true,
      });

      const authState: AuthState = {
        login: {} as Login,
        membership,
        project: updatedProject,
        userConfig: {} as UserConfiguration,
      };

      const repo = await getRepoForLogin(authState, true);

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        birthDate: '1970-01-01',
      });
      expect(patient).toBeDefined();

      // Create a valid ServiceRequest
      // This should succeed
      const sr1 = await repo.createResource<ServiceRequest>({
        resourceType: 'ServiceRequest',
        meta: {
          lastUpdated: new Date().toISOString(),
        },
        status: 'active',
        intent: 'order',
        code: { text: 'test' },

        // Strong reference to patient
        // This will be enforced
        subject: createReference(patient),

        // Expected not to choke on keys without values
        replaces: undefined,
      });
      expect(sr1).toBeDefined();

      // Create a ServiceRequest with a bad reference
      // This should fail
      await expect(
        repo.createResource<ServiceRequest>({
          resourceType: 'ServiceRequest',
          status: 'active',
          intent: 'order',
          code: { text: 'test' },
          subject: { reference: 'Patient/' + randomUUID() },
        })
      ).rejects.toThrow('Invalid reference');
    }));

  test('References to resources in linked Project', () =>
    withTestContext(async () => {
      const { membership, project } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });

      const globalSystemRepo = getGlobalSystemRepo();
      const { membership: membership2, project: originalProject2 } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      const project2 = await globalSystemRepo.updateResource({
        ...originalProject2,
        exportedResourceType: ['Patient'],
      });
      const updatedProject = await globalSystemRepo.updateResource({
        ...project,
        checkReferencesOnWrite: true,
        link: [{ project: createReference(project2) }],
      });

      const repo2 = await getRepoForLogin({
        login: {} as Login,
        membership: membership2,
        project: project2,
        userConfig: {} as UserConfiguration,
      });
      const patient2 = await repo2.createResource({
        resourceType: 'Patient',
      });

      // Reference available into linked Project
      let repo = await getRepoForLogin({
        login: {} as Login,
        membership,
        project: updatedProject,
        userConfig: {} as UserConfiguration,
      });
      const patient = await repo.createResource({
        resourceType: 'Patient',
        link: [{ type: 'seealso', other: createReference(patient2) }],
      });
      expect(patient.link?.[0]?.other).toStrictEqual(createReference(patient2));

      // Unlink Project and verify that access is revoked
      const unlinkedProject = await globalSystemRepo.updateResource({
        ...updatedProject,
        link: undefined,
      });
      repo = await getRepoForLogin({
        login: {} as Login,
        membership,
        project: unlinkedProject,
        userConfig: {} as UserConfiguration,
      });
      await expect(
        repo.createResource({
          resourceType: 'Patient',
          link: [{ type: 'seealso', other: createReference(patient2) }],
        })
      ).rejects.toBeDefined();
    }));

  test('Project reference validation', () =>
    withTestContext(async () => {
      const { membership, project: project1 } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });

      const { membership: _membership2, project: project2 } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      project1.checkReferencesOnWrite = true;
      project1.link = [{ project: createReference(project2) }];
      await getGlobalSystemRepo().updateResource(project1);

      const repo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: project1,
        userConfig: {} as UserConfiguration,
      });
      let project = await repo.readResource<Project>('Project', project1.id);

      // Checking the name change is ancillary; mostly confirming that the update
      // doesn't throw due to reference validation failure
      expect(project.name).not.toStrictEqual('new name');
      project.name = 'new name';
      project = await repo.updateResource(project);
      expect(project.name).toStrictEqual('new name');
    }));

  test('ProjectMembership reference validation', () =>
    withTestContext(async () => {
      // User is server-scoped admin of other project
      const { user } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });
      let { membership, project } = await registerNew({
        firstName: randomUUID(),
        lastName: randomUUID(),
        projectName: randomUUID(),
        email: randomUUID() + '@example.com',
        password: randomUUID(),
      });

      const systemRepo = await getProjectSystemRepo(project);
      project = await systemRepo.updateResource({ ...project, checkReferencesOnWrite: true });

      const repo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project,
        userConfig: {} as UserConfiguration,
      });

      // User reference should validate
      membership = await repo.updateResource({ ...membership, invitedBy: createReference(user) });
      expect(membership.invitedBy?.reference).toStrictEqual(getReferenceString(user));

      // Only validated for super admins
      const missing = { reference: 'User/' + randomUUID() };
      membership = await repo.updateResource({ ...membership, invitedBy: missing });
      expect(membership.invitedBy).toStrictEqual(missing);

      const superAdminRepo = await getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership,
        project: { ...project, superAdmin: true },
        userConfig: {} as UserConfiguration,
      });
      await expect(superAdminRepo.updateResource(membership)).rejects.toThrow('Invalid reference (Not found)');
    }));

  test.each<[string, Reference]>([
    ['non-literal reference', { display: 'J. Smith' }],
    ['placeholder', { reference: '%patient' }],
    ['internal reference', { reference: '#template' }],
    ['absolute http URL', { reference: 'http://example.com/fhir/Patient/' + randomUUID() }],
    ['absolute https URL', { reference: 'https://example.com/fhir/Patient/' + randomUUID() }],
  ])('Check references skips %s', (_name, other) =>
    withTestContext(async () => {
      const { repo } = await createTestProject({
        project: { checkReferencesOnWrite: true },
        withRepo: true,
        accessPolicy: {
          resourceType: 'AccessPolicy',
          compartment: { reference: '%patient' },
          resource: [{ resourceType: '*' }],
        },
      });

      const patient: Patient = {
        resourceType: 'Patient',
        link: [{ type: 'refer', other: other as PatientLink['other'] }],
        // Local references must resolve to a contained resource
        contained: other.reference === '#template' ? [{ resourceType: 'Patient', id: 'template' }] : undefined,
      };

      await expect(repo.createResource(patient)).resolves.toBeDefined();
    })
  );

  test('Resources with identical references', () => {
    const table = new ReferenceTable();

    const orgId = randomUUID();
    const r1: WithId<Patient> = {
      resourceType: 'Patient',
      id: '1',
      managingOrganization: { reference: `Organization/${orgId}` },
      name: [{ given: ['Alice'], family: 'Smith' }],
    };

    const r2: WithId<Patient> = {
      resourceType: 'Patient',
      id: '2',
      managingOrganization: { reference: `Organization/${orgId}` },
      name: [{ given: ['Bob'], family: 'Smith' }],
    };

    const result: ReferenceTableRow[] = [];
    table.extractValues(result, r1);
    table.extractValues(result, r2);

    expect(result).toStrictEqual([
      {
        code: 'organization',
        resourceId: '1',
        targetId: orgId,
      },
      {
        code: 'organization',
        resourceId: '2',
        targetId: orgId,
      },
    ]);
  });
});

describe('validateResourceReferences with an existing version', () => {
  beforeAll(() => {
    loadStructureDefinitions();
  });

  // Returns the references a non-super-admin write would read to check them
  async function getCheckedReferences(resource: ProjectMembership, previous: ProjectMembership): Promise<string[]> {
    const checked: string[] = [];
    const repo = {
      isSuperAdmin: () => false,
      getSystemRepo: () => repo,
      readReferences: async (references: Reference[]) =>
        references.map((r) => {
          checked.push(r.reference ?? '');
          return {};
        }),
    };
    await validateResourceReferences(repo as unknown as Repository, resource, previous);
    return sortStringArray(checked);
  }

  const teamParam = { name: 'team', valueReference: { reference: 'CareTeam/a', display: 'Team A' } };
  const orgParam = { name: 'org', valueReference: { reference: 'Organization/a' } };
  const a: ProjectMembershipAccess = { policy: { reference: 'AccessPolicy/a' }, parameter: [teamParam, orgParam] };
  const b: ProjectMembershipAccess = { policy: { reference: 'AccessPolicy/b' } };
  const c: ProjectMembershipAccess = { policy: { reference: 'AccessPolicy/c' } };
  const profile = { reference: 'Practitioner/a', display: 'Dr. A' };
  const existing: ProjectMembership = {
    resourceType: 'ProjectMembership',
    project: { reference: 'Project/a' },
    user: { reference: 'User/a' },
    profile,
    access: [a, b, c],
  };

  test.each<[string, Partial<ProjectMembership>, string[]]>([
    ['nothing changed', {}, []],
    ['keys of an entry reordered', { access: [{ parameter: a.parameter, policy: a.policy }, b, c] }, []],
    [
      'keys nested in an entry reordered',
      {
        access: [
          {
            policy: a.policy,
            parameter: [{ valueReference: { display: 'Team A', reference: 'CareTeam/a' }, name: 'team' }, orgParam],
          },
          b,
          c,
        ],
      },
      [],
    ],
    [
      'empty values added to an entry',
      {
        access: [
          {
            ...a,
            parameter: [teamParam, { ...orgParam, valueReference: { ...orgParam.valueReference, display: '' } }],
          },
          { ...b, parameter: [] },
          c,
        ],
      },
      [],
    ],
    ['keys of a single element reordered', { profile: { display: 'Dr. A', reference: 'Practitioner/a' } }, []],
    ['earlier entry removed', { access: [b, c] }, []],
    ['entries reordered', { access: [c, a, b] }, []],
    ['existing entry duplicated', { access: [a, b, c, b] }, []],
    ['entry appended', { access: [a, b, c, { policy: { reference: 'AccessPolicy/d' } }] }, ['AccessPolicy/d']],
    [
      'reference in an entry changed',
      {
        access: [{ ...a, parameter: [{ ...teamParam, valueReference: { reference: 'CareTeam/x' } }, orgParam] }, b, c],
      },
      ['AccessPolicy/a', 'CareTeam/x', 'Organization/a'],
    ],
    [
      'array order within an entry changed',
      { access: [{ ...a, parameter: [orgParam, teamParam] }, b, c] },
      ['AccessPolicy/a', 'CareTeam/a', 'Organization/a'],
    ],
    ['single element changed', { profile: { reference: 'Practitioner/x' } }, ['Practitioner/x']],
  ])('%s', async (_name, changes, expected) => {
    expect(await getCheckedReferences({ ...existing, ...changes }, existing)).toStrictEqual(expected);
  });

  test('every reference is checked when the element was absent', async () => {
    expect(await getCheckedReferences(existing, { ...existing, access: undefined })).toStrictEqual([
      'AccessPolicy/a',
      'AccessPolicy/b',
      'AccessPolicy/c',
      'CareTeam/a',
      'Organization/a',
    ]);
  });
});

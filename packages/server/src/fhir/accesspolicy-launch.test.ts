// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type {
  AccessPolicy,
  Login,
  Observation,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Reference,
  Resource,
  SmartAppLaunch,
  UserConfiguration,
} from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { createTestProject, withTestContext } from '../test.setup';
import { buildAccessPolicy, getRepoForLogin, LAUNCH_PATIENT_VARIABLE, LAUNCH_USER_EXTENSION } from './accesspolicy';
import type { SystemRepository } from './repo';
import { getProjectSystemRepo, Repository } from './repo';

describe('AccessPolicy %launch.patient', () => {
  let project: WithId<Project>;
  let systemRepo: SystemRepository;
  let practitioner: WithId<Practitioner>;
  let patientA: WithId<Patient>;
  let patientB: WithId<Patient>;
  let obsA: WithId<Observation>;
  let obsB: WithId<Observation>;
  let membership: WithId<ProjectMembership>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() =>
    withTestContext(async () => {
      project = (await createTestProject()).project;
      systemRepo = await getProjectSystemRepo(project);
      practitioner = await systemRepo.createResource<Practitioner>(inProject({ resourceType: 'Practitioner' }));
      patientA = await systemRepo.createResource<Patient>(inProject({ resourceType: 'Patient' }));
      patientB = await systemRepo.createResource<Patient>(inProject({ resourceType: 'Patient' }));
      obsA = await createObservation(patientA);
      obsB = await createObservation(patientB);
      membership = await createMembership(launchPatientPolicy());
    })
  );

  // The system repo stores no project of its own, so each resource names the test project
  function inProject<T extends Resource>(resource: T, projectId = project.id): T {
    return { ...resource, meta: { ...resource.meta, project: projectId } };
  }

  function launchPatientPolicy(): AccessPolicy {
    return {
      resourceType: 'AccessPolicy',
      resource: [
        { resourceType: 'Patient', criteria: `Patient?_compartment=${LAUNCH_PATIENT_VARIABLE}` },
        { resourceType: 'Observation', criteria: `Observation?_compartment=${LAUNCH_PATIENT_VARIABLE}` },
        { resourceType: 'Practitioner', readonly: true },
      ],
    };
  }

  async function createObservation(patient: WithId<Patient>): Promise<WithId<Observation>> {
    return systemRepo.createResource<Observation>(
      inProject({
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'test' },
        subject: createReference(patient),
      })
    );
  }

  async function createMembership(
    policy: AccessPolicy,
    parameter?: ProjectMembership['access']
  ): Promise<WithId<ProjectMembership>> {
    const accessPolicy = await systemRepo.createResource<AccessPolicy>(inProject(policy));
    return systemRepo.createResource<ProjectMembership>({
      resourceType: 'ProjectMembership',
      user: { reference: 'User/' + randomUUID() },
      project: createReference(project),
      profile: createReference(practitioner),
      accessPolicy: parameter ? undefined : createReference(accessPolicy),
      access: parameter?.map((entry) => ({ ...entry, policy: createReference(accessPolicy) })),
    });
  }

  // meta.author and meta.onBehalfOf are set by the server, so the launch is created through a repository
  // with that author (the practitioner by default, as when the EHR creates it for its signed-in user)
  async function createLaunch(
    patient: SmartAppLaunch['patient'],
    projectId = project.id,
    by?: { author: Reference; onBehalfOf?: Reference; extension?: SmartAppLaunch['extension'] }
  ): Promise<WithId<SmartAppLaunch>> {
    const repo = new Repository({
      ...systemRepo.getConfig(),
      author: by?.author ?? createReference(practitioner),
      onBehalfOf: by?.onBehalfOf,
    });
    return repo.createResource<SmartAppLaunch>(
      inProject({ resourceType: 'SmartAppLaunch', patient, extension: by?.extension }, projectId)
    );
  }

  // The EHR's client creates the launch as itself and names the user it is for
  function byClientFor(...users: Reference[]): { author: Reference; extension: SmartAppLaunch['extension'] } {
    return {
      author: { reference: 'ClientApplication/' + randomUUID() },
      extension: users.map((user) => ({ url: LAUNCH_USER_EXTENSION, valueReference: user })),
    };
  }

  function inMemoryLaunch(reference: string): WithId<SmartAppLaunch> {
    return {
      resourceType: 'SmartAppLaunch',
      id: randomUUID(),
      meta: { project: project.id, author: createReference(practitioner) },
      patient: { reference },
    };
  }

  async function repoFor(
    launch: WithId<SmartAppLaunch> | undefined,
    options?: { scope?: string; loginLaunch?: WithId<SmartAppLaunch>; member?: WithId<ProjectMembership> }
  ): Promise<Repository> {
    const loginLaunch = options?.loginLaunch ?? launch;
    return getRepoForLogin({
      login: {
        resourceType: 'Login',
        launch: loginLaunch && createReference(loginLaunch),
        scope: options?.scope,
      } as Login,
      smartAppLaunch: launch,
      membership: options?.member ?? membership,
      project,
      userConfig: {} as UserConfiguration,
    });
  }

  async function expectReadsOnly(repo: Repository, patient: WithId<Patient>, obs: WithId<Observation>): Promise<void> {
    const [otherPatient, otherObs] = patient.id === patientA.id ? [patientB, obsB] : [patientA, obsA];
    await expect(repo.readResource('Patient', patient.id)).resolves.toBeDefined();
    await expect(repo.readResource('Observation', obs.id)).resolves.toBeDefined();
    await expect(repo.readResource('Patient', otherPatient.id)).rejects.toThrow('Not found');
    await expect(repo.readResource('Observation', otherObs.id)).rejects.toThrow('Not found');
    const found = await repo.searchResources<Observation>({ resourceType: 'Observation' });
    expect(found.map((o) => o.id)).toEqual([obs.id]);
  }

  test('Resolves to the launch patient', () =>
    withTestContext(async () => {
      const repo = await repoFor(await createLaunch(createReference(patientA)));
      await expectReadsOnly(repo, patientA, obsA);
    }));

  test('Holds user/ scopes to the launch patient, and the user still reads their own profile', () =>
    withTestContext(async () => {
      const repo = await repoFor(await createLaunch(createReference(patientA)), {
        scope: 'openid fhirUser launch user/*.rs',
      });
      await expectReadsOnly(repo, patientA, obsA);
      await expect(repo.readResource('Practitioner', practitioner.id)).resolves.toBeDefined();
    }));

  test('Two launches by the same user are independent', () =>
    withTestContext(async () => {
      const repoA = await repoFor(await createLaunch(createReference(patientA)));
      const repoB = await repoFor(await createLaunch(createReference(patientB)));
      await expectReadsOnly(repoA, patientA, obsA);
      await expectReadsOnly(repoB, patientB, obsB);
      await expectReadsOnly(repoA, patientA, obsA);
    }));

  test('Without a launch, the rules that use it grant nothing and the others still apply', () =>
    withTestContext(async () => {
      const repo = await repoFor(undefined);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
      await expect(repo.readResource('Observation', obsA.id)).rejects.toThrow('Forbidden');
      await expect(repo.readResource('Practitioner', practitioner.id)).resolves.toBeDefined();
    }));

  test('Ignores a launch from another project', () =>
    withTestContext(async () => {
      const otherProject = (await createTestProject()).project;
      const launch = await createLaunch(createReference(patientA), otherProject.id);
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test("Ignores a launch that is not the login's own", () =>
    withTestContext(async () => {
      const launchA = await createLaunch(createReference(patientA));
      const launchB = await createLaunch(createReference(patientB));
      const repo = await repoFor(launchA, { loginLaunch: launchB });
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
      await expect(repo.readResource('Patient', patientB.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores a launch made for another user', () =>
    withTestContext(async () => {
      const other = await systemRepo.createResource<Practitioner>(inProject({ resourceType: 'Practitioner' }));
      const launch = await createLaunch(createReference(patientA), project.id, { author: createReference(other) });
      expect(launch.meta?.author?.reference).toBe(`Practitioner/${other.id}`);
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Uses a launch a client made on behalf of the user', () =>
    withTestContext(async () => {
      const launch = await createLaunch(createReference(patientA), project.id, {
        author: { reference: 'ClientApplication/' + randomUUID() },
        onBehalfOf: createReference(practitioner),
      });
      expect(launch.meta?.onBehalfOf?.reference).toBe(`Practitioner/${practitioner.id}`);
      await expectReadsOnly(await repoFor(launch), patientA, obsA);
    }));

  test('Ignores a launch a client made without naming the user', () =>
    withTestContext(async () => {
      const launch = await createLaunch(createReference(patientA), project.id, {
        author: { reference: 'ClientApplication/' + randomUUID() },
      });
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test("A launch made on behalf of another user is not its author's", () =>
    withTestContext(async () => {
      const other = await systemRepo.createResource<Practitioner>(inProject({ resourceType: 'Practitioner' }));
      const launch = await createLaunch(createReference(patientA), project.id, {
        author: createReference(practitioner),
        onBehalfOf: createReference(other),
      });
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Uses a launch the EHR client made as itself, naming the user', () =>
    withTestContext(async () => {
      const launch = await createLaunch(
        createReference(patientA),
        project.id,
        byClientFor(createReference(practitioner))
      );
      await expectReadsOnly(await repoFor(launch), patientA, obsA);
    }));

  test('Ignores a launch naming another user, even when the user made it', () =>
    withTestContext(async () => {
      const other = await systemRepo.createResource<Practitioner>(inProject({ resourceType: 'Practitioner' }));
      const launch = await createLaunch(createReference(patientA), project.id, {
        author: createReference(practitioner),
        extension: [{ url: LAUNCH_USER_EXTENSION, valueReference: createReference(other) }],
      });
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores a launch naming more than one user', () =>
    withTestContext(async () => {
      const other = await systemRepo.createResource<Practitioner>(inProject({ resourceType: 'Practitioner' }));
      const launch = await createLaunch(
        createReference(patientA),
        project.id,
        byClientFor(createReference(practitioner), createReference(other))
      );
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores a launch whose user extension has no reference', () =>
    withTestContext(async () => {
      const launch = await createLaunch(createReference(patientA), project.id, {
        author: createReference(practitioner),
        extension: [{ url: LAUNCH_USER_EXTENSION, valueString: `Practitioner/${practitioner.id}` }],
      });
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores an in-memory launch with no author', () =>
    withTestContext(async () => {
      const launch = inMemoryLaunch(`Patient/${patientA.id}`);
      delete launch.meta?.author;
      const repo = await repoFor(launch);
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores a launch patient given by identifier only', () =>
    withTestContext(async () => {
      const repo = await repoFor(await createLaunch({ identifier: { value: patientA.id } }));
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
    }));

  test('Ignores a launch patient reference that is not exactly Patient/<id>', () =>
    withTestContext(async () => {
      for (const reference of [
        `Patient/${patientA.id}","resourceType":"*`,
        `Patient/${patientA.id}?_id=${patientB.id}`,
        `Group/${patientA.id}`,
        'Patient/',
      ]) {
        // Built in memory, so that a reference the server would refuse to store still reaches the check
        const repo = await repoFor(inMemoryLaunch(reference));
        await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Forbidden');
        await expect(repo.readResource('Patient', patientB.id)).rejects.toThrow('Forbidden');
      }
      // Control: the same in-memory shape with a valid reference is used
      await expectReadsOnly(await repoFor(inMemoryLaunch(`Patient/${patientA.id}`)), patientA, obsA);
    }));

  test('Does not change %patient for a practitioner', () =>
    withTestContext(async () => {
      const member = await createMembership({
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Patient', criteria: 'Patient?_compartment=%patient' }],
      });
      const repo = await repoFor(await createLaunch(createReference(patientA)), { member });
      await expect(repo.readResource('Patient', patientA.id)).rejects.toThrow('Not found');
    }));

  test('A membership parameter named launch does not rewrite it', () =>
    withTestContext(async () => {
      const member = await createMembership(launchPatientPolicy(), [
        { policy: { reference: 'AccessPolicy/placeholder' }, parameter: [{ name: 'launch', valueString: 'x' }] },
      ]);
      const repo = await repoFor(await createLaunch(createReference(patientA)), { member });
      await expectReadsOnly(repo, patientA, obsA);
    }));

  test('A policy built without a login (e.g. for subscriptions) drops the rules and the compartment', () =>
    withTestContext(async () => {
      const member = await createMembership({
        ...launchPatientPolicy(),
        compartment: { reference: LAUNCH_PATIENT_VARIABLE },
      });
      const policy = await buildAccessPolicy(member);
      expect(policy.compartment).toBeUndefined();
      expect(policy.resource.map((r) => r.resourceType)).not.toContain('Observation');
      expect(policy.resource.map((r) => r.resourceType)).toContain('Practitioner');
      expect(JSON.stringify(policy)).not.toContain(LAUNCH_PATIENT_VARIABLE);
    }));
});

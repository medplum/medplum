// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, normalizeErrorString } from '@medplum/core';
import type {
  AccessPolicy,
  Bot,
  ClientApplication,
  Login,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Resource,
  User,
  UserSecurityRequest,
} from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from './app';
import { loadTestConfig } from './config/loader';
import { getDefaultAccessPolicy } from './fhir/default-access-policies';
import type { SystemRepository } from './fhir/repo';
import { getProjectSystemRepo } from './fhir/repo';
import { addTestClient, addTestUser, createTestProject, setupRecaptchaMock, withTestContext } from './test.setup';

type Attacker = { project: WithId<Project>; accessToken: string; userAccessToken: string; onBehalfOf: string };

type Endpoint = {
  name: string;
  create: (systemRepo: SystemRepository, project: WithId<Project>) => Promise<WithId<Resource>>;
  send: (agent: request.Agent, id: string, attacker: Attacker) => PromiseLike<request.Response>;
  /** Expected answer for every ID; defaults to 404 */
  status?: number;
  text?: string;
};

const invite = (agent: request.Agent, attacker: Attacker, body: Record<string, unknown>): request.Test =>
  agent.post(`/admin/projects/${attacker.project.id}/invite`).send({
    firstName: 'Carol',
    lastName: 'Brown',
    externalId: randomUUID(),
    sendEmail: false,
    ...body,
  });

const endpoints: Endpoint[] = [
  {
    name: '$set-accounts',
    create: (systemRepo, project) =>
      systemRepo.createResource<Patient>({ resourceType: 'Patient', meta: { project: project.id } }),
    send: (agent, id) => agent.post(`/fhir/R4/Patient/${id}/$set-accounts`).send({ resourceType: 'Parameters' }),
  },
  {
    name: 'Bot/$deploy',
    create: (systemRepo, project) =>
      systemRepo.createResource<Bot>({ resourceType: 'Bot', name: 'Test Bot', meta: { project: project.id } }),
    send: (agent, id) => agent.post(`/fhir/R4/Bot/${id}/$deploy`).send({ code: 'exports.handler = () => {};' }),
  },
  {
    name: 'ClientApplication/$rotate-secret',
    create: (systemRepo, project) =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: randomUUID(),
        meta: { project: project.id },
      }),
    send: (agent, id) =>
      agent
        .post(`/fhir/R4/ClientApplication/${id}/$rotate-secret`)
        .send({ resourceType: 'Parameters', parameter: [{ name: 'secret', valueString: randomUUID() }] }),
  },
  ...(['get', 'put', 'patch', 'delete'] as const).map((method): Endpoint => ({
    name: `SCIM ${method.toUpperCase()} /Users/:id`,
    create: async (systemRepo, project) => {
      const { client } = await createTestProject({ withClient: true });
      return systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(project),
        user: createReference(client),
        profile: createReference(client),
        accessPolicy: getDefaultAccessPolicy(project, 'Admin'),
      });
    },
    send: (agent, id) =>
      agent[method](`/scim/v2/Users/${id}`)
        .set('Content-Type', ContentType.SCIM_JSON)
        .send(
          method === 'patch'
            ? { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [] }
            : { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], id, userType: 'Practitioner' }
        ),
  })),
  {
    name: 'User/$update-email',
    create: (systemRepo, project) =>
      systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Victim',
        lastName: 'User',
        email: `victim${randomUUID()}@example.com`,
        project: createReference(project),
      }),
    send: (agent, id) =>
      agent.post(`/fhir/R4/User/${id}/$update-email`).send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: `attacker${randomUUID()}@example.com` },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      }),
  },
  {
    name: 'invite with membership.profile',
    create: (systemRepo, project) =>
      systemRepo.createResource<Practitioner>({ resourceType: 'Practitioner', meta: { project: project.id } }),
    send: (agent, id, attacker) =>
      invite(agent, attacker, {
        resourceType: 'Practitioner',
        membership: { profile: { reference: `Practitioner/${id}` } },
      }),
  },
  {
    name: 'invite RelatedPerson with patient',
    create: (systemRepo, project) =>
      systemRepo.createResource<Patient>({ resourceType: 'Patient', meta: { project: project.id } }),
    send: (agent, id, attacker) =>
      invite(agent, attacker, { resourceType: 'RelatedPerson', patient: { reference: `Patient/${id}` } }),
    status: 400,
    text: 'does not exist',
  },
  {
    name: 'invite with accessPolicy',
    create: (systemRepo, project) =>
      systemRepo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy', meta: { project: project.id } }),
    send: (agent, id, attacker) =>
      invite(agent, attacker, { resourceType: 'Practitioner', accessPolicy: { reference: `AccessPolicy/${id}` } }),
    status: 400,
    text: 'does not exist',
  },
  {
    name: '/auth/preauthorize',
    create: (systemRepo, project) =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: randomUUID(),
        meta: { project: project.id },
      }),
    send: (agent, id, attacker) =>
      agent.post('/auth/preauthorize').set('X-Medplum-On-Behalf-Of', attacker.onBehalfOf).send({ clientId: id }),
  },
  {
    name: '/webhook/:id with another Project Bot',
    create: (systemRepo, project) =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'Victim Bot',
        publicWebhook: true,
        meta: { project: project.id },
      }),
    send: (agent, id, attacker) =>
      withTestContext(async () => {
        const attackerRepo = await getProjectSystemRepo(attacker.project);
        const policy = await attackerRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: attacker.project.id },
        });
        const membership = await attackerRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(attacker.project),
          user: { reference: 'Bot/' + id },
          profile: { reference: 'Bot/' + id },
          accessPolicy: createReference(policy),
        });
        return agent.post(`/webhook/${membership.id}`).set('Content-Type', ContentType.TEXT).send('hello');
      }),
  },
  {
    name: '/auth/revoke',
    create: (systemRepo) =>
      systemRepo.createResource<Login>({
        resourceType: 'Login',
        user: { reference: 'User/' + randomUUID() },
        authMethod: 'password',
        authTime: new Date().toISOString(),
      }),
    send: (agent, id, attacker) =>
      agent
        .post('/auth/revoke')
        .set('Authorization', 'Bearer ' + attacker.userAccessToken)
        .send({ loginId: id }),
  },
  ...(
    [
      ['setpassword', 'reset', false],
      ['setpassword', 'reset', true],
      ['verifyemail', 'verify-email', false],
      ['verifyemail', 'invite', false],
    ] as const
  ).map(([route, type, used]): Endpoint => ({
    name: `/auth/${route} with ${used ? 'a used' : 'an unused'} ${type} request and the wrong secret`,
    create: (systemRepo) =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type,
        used,
        user: { reference: 'User/' + randomUUID() },
        secret: randomUUID(),
      }),
    send: (agent, id) => agent.post(`/auth/${route}`).send({ id, secret: randomUUID(), password: randomUUID() }),
    status: 400,
    text: 'Incorrect secret',
  })),
  {
    name: '/auth/newuser with clientId',
    create: (systemRepo, project) =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: randomUUID(),
        meta: { project: project.id },
      }),
    send: (agent, id, attacker) =>
      agent.post('/auth/newuser').send({
        firstName: 'Mallory',
        lastName: 'Test',
        email: `mallory${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        clientId: id,
        projectId: attacker.project.id,
      }),
    status: 400,
    text: 'Invalid client',
  },
  {
    name: '/auth/newuser with projectId',
    create: (systemRepo) => systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Victim' }),
    send: (agent, id) =>
      agent.post('/auth/newuser').send({
        firstName: 'Mallory',
        lastName: 'Test',
        email: `mallory${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        projectId: id,
      }),
    status: 400,
    text: 'Project does not allow open registration',
  },
];

describe('Resource IDs of other Projects', () => {
  const app = express();
  let attacker: Attacker;

  beforeAll(async () => {
    await initApp(app, await loadTestConfig());
    const { project, accessToken } = await createTestProject({ withAccessToken: true, membership: { admin: true } });
    const { profile, accessToken: userAccessToken } = await withTestContext(() => addTestUser(project));
    attacker = { project, accessToken, userAccessToken, onBehalfOf: getReferenceString(profile) };
  });

  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch');
    setupRecaptchaMock(true);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test.each(endpoints)(
    '$name answers live, deleted, and unknown IDs alike',
    async ({ create, send, status = 404, text }) => {
      const victim = await createTestProject();
      const victimRepo = await getProjectSystemRepo(victim.project);
      const live = await create(victimRepo, victim.project);
      const deleted = await create(victimRepo, victim.project);
      await victimRepo.deleteResource(deleted.resourceType, deleted.id);
      await expect(victimRepo.readResource(deleted.resourceType, deleted.id)).rejects.toThrow('Gone');

      const agent = request.agent(app).set('Authorization', 'Bearer ' + attacker.accessToken);
      for (const id of [live.id, deleted.id, randomUUID()]) {
        const res = await send(agent, id, attacker);
        expect(res).toHaveStatus(status);
        if (text) {
          expect(normalizeErrorString(res.body)).toContain(text);
        }
      }
    }
  );

  test("A deleted resource of the caller's own Project is still reported as deleted", async () => {
    const attackerRepo = await getProjectSystemRepo(attacker.project);
    const patient = await attackerRepo.createResource<Patient>({
      resourceType: 'Patient',
      meta: { project: attacker.project.id },
    });
    const client = await attackerRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secret: randomUUID(),
      meta: { project: attacker.project.id },
    });
    await attackerRepo.deleteResource('Patient', patient.id);
    await attackerRepo.deleteResource('ClientApplication', client.id);

    const agent = request.agent(app).set('Authorization', 'Bearer ' + attacker.accessToken);
    const setAccounts = await agent
      .post(`/fhir/R4/Patient/${patient.id}/$set-accounts`)
      .send({ resourceType: 'Parameters' });
    expect(setAccounts).toHaveStatus(410);

    const rotateSecret = await agent
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .send({ resourceType: 'Parameters', parameter: [{ name: 'secret', valueString: randomUUID() }] });
    expect(rotateSecret).toHaveStatus(410);
  });

  test('A login whose profile was deleted fails authentication', async () => {
    const { client, accessToken } = await withTestContext(() => addTestClient(attacker.project));
    const agent = request.agent(app).set('Authorization', 'Bearer ' + accessToken);
    expect(await agent.get('/fhir/R4/Patient?_count=1')).toHaveStatus(200);

    await withTestContext(async () => {
      const attackerRepo = await getProjectSystemRepo(attacker.project);
      await attackerRepo.deleteResource(client.resourceType, client.id);
    });

    const res = await agent.get('/fhir/R4/Patient?_count=1');
    expect(res).toHaveStatus(400);
    expect(normalizeErrorString(res.body)).toContain('Authentication error');
  });
});

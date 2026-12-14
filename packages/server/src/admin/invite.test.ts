// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import type { WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  ContentType,
  createReference,
  getReferenceString,
  Logger,
  normalizeErrorString,
} from '@medplum/core';
import type {
  AccessPolicy,
  BundleEntry,
  DomainConfiguration,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Reference,
  RelatedPerson,
  User,
} from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import { randomUUID } from 'crypto';
import express from 'express';
import { simpleParser } from 'mailparser';
import { authenticator } from 'otplib';
import type { Pool } from 'pg';
import { Readable } from 'stream';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { registerNew } from '../auth/register';
import { getConfig, loadTestConfig } from '../config/loader';
import { DatabaseMode, getDatabasePool } from '../database';
import { getGlobalSystemRepo, getProjectSystemRepo } from '../fhir/repo';
import { GLOBAL_SHARD_ID } from '../fhir/sharding';
import { SelectQuery } from '../fhir/sql';
import {
  addTestUser,
  createTestProject,
  getSuperAdminAccessToken,
  setupRecaptchaMock,
  withTestContext,
} from '../test.setup';
import { inviteUser } from './invite';

const { mockCreateTransport } = vi.hoisted(() => {
  const mockSendMail = vi.fn().mockResolvedValue(undefined);
  const mockCreateTransport = vi.fn(() => ({ sendMail: mockSendMail }));
  return { mockCreateTransport };
});

vi.mock('nodemailer', () => ({
  createTransport: mockCreateTransport,
  default: { createTransport: mockCreateTransport },
}));

const fetchMock = vi.spyOn(globalThis, 'fetch');
const app = express();

async function addAllowedEmailDomain(project: WithId<Project>, domain: string): Promise<WithId<Project>> {
  const systemRepo = await getProjectSystemRepo(project);
  return withTestContext(() =>
    systemRepo.updateResource<Project>({
      ...project,
      setting: [...(project.setting ?? []), { name: 'allowedPractitionerEmailDomain', valueString: domain }],
    })
  );
}

describe('Admin Invite', () => {
  let mockSESv2Client: AwsClientStub<SESv2Client>;
  let globalPool: Pool;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.emailProvider = 'awsses';
    await withTestContext(() => initApp(app, config));
    globalPool = getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    mockSESv2Client = mockClient(SESv2Client);
    mockSESv2Client.on(SendEmailCommand).resolves({ MessageId: 'ID_TEST_123' });

    fetchMock.mockClear();
    setupRecaptchaMock(true);
    getConfig().blockedEmailDomains = undefined;
  });

  afterEach(() => {
    mockSESv2Client.restore();
  });

  test('New user to project', async () => {
    // First, Alice creates a project
    const {
      project,
      accessToken,
      user: aliceUser,
    } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });

    expect(res2).toHaveStatus(200);
    expect(res2.body.invitedBy).toMatchObject(createReference(aliceUser));
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const inputArgs = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;

    expect(inputArgs?.Destination?.ToAddresses?.[0] ?? '').toBe(bobEmail);
    const parsed = await simpleParser(Readable.from(inputArgs?.Content?.Raw?.Data ?? ''));

    expect(parsed.subject).toBe('Welcome to Medplum');
    const rows = await new SelectQuery('User').column('content').where('email', '=', bobEmail).execute(globalPool);
    const user = JSON.parse(rows[0].content) as User;
    expect(user.meta?.project).toStrictEqual(undefined);
  });

  test('New user on external auth domain gets no set-password link', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const domain = randomUUID() + '.example.com';
    await withTestContext(() =>
      getGlobalSystemRepo().createResource<DomainConfiguration>({
        resourceType: 'DomainConfiguration',
        domain,
        identityProvider: {
          authorizeUrl: 'https://example.com/oauth2/authorize',
          tokenUrl: 'https://example.com/oauth2/token',
          userInfoUrl: 'https://example.com/oauth2/userinfo',
          clientId: '123',
          clientSecret: '456',
        },
      })
    );

    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'Practitioner', firstName: 'Bob', lastName: 'Jones', email: `bob@${domain}` });
    expect(res).toHaveStatus(200);

    const inputArgs = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    const parsed = await simpleParser(Readable.from(inputArgs?.Content?.Raw?.Data ?? ''));
    expect(parsed.subject).toBe('Medplum: Welcome to Alice Project');
    expect(parsed.text).not.toContain('setpassword');
  });

  test('Existing user to project', async () => {
    // First, Alice creates a project
    const aliceRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Bob creates a project
    const bobEmail = `bob${randomUUID()}@example.com`;
    await withTestContext(() =>
      registerNew({
        firstName: 'Bob',
        lastName: 'Jones',
        projectName: 'Bob Project',
        email: bobEmail,
        password: 'password!@#',
      })
    );

    // Third, Alice invites Bob to the project
    // Because Bob already has an account, no emails should be sent
    const res3 = await request(app)
      .post('/admin/projects/' + aliceRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + aliceRegistration.accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });

    expect(res3).toHaveStatus(200);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const inputArgs = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;

    expect(inputArgs?.Destination?.ToAddresses?.[0] ?? '').toBe(bobEmail);

    const parsed = await simpleParser(Readable.from(inputArgs?.Content?.Raw?.Data ?? ''));
    expect(parsed.subject).toBe('Medplum: Welcome to Alice Project');

    const rows = await new SelectQuery('User').column('content').where('email', '=', bobEmail).execute(globalPool);
    const user = JSON.parse(rows[0].content) as User;
    expect(user.meta?.project).toStrictEqual(undefined);
  });

  test('Logs a membership granted to an existing user with an unverified email', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const unverifiedEmail = `bob${randomUUID()}@example.com`;
    const verifiedEmail = `carol${randomUUID()}@example.com`;
    const unverifiedUser = await withTestContext(() =>
      systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Bob',
        lastName: 'Jones',
        email: unverifiedEmail,
      })
    );
    await withTestContext(() =>
      systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Carol',
        lastName: 'Jones',
        email: verifiedEmail,
        emailVerified: true,
      })
    );

    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const invite = (firstName: string, email: string): request.Test =>
      request(app)
        .post('/admin/projects/' + project.id + '/invite')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ resourceType: 'Practitioner', firstName, lastName: 'Jones', email, sendEmail: false });

    const res1 = await invite('Bob', unverifiedEmail);
    expect(res1).toHaveStatus(200);
    expect(res1.body.user.reference).toBe(getReferenceString(unverifiedUser));
    expect(await invite('Carol', verifiedEmail)).toHaveStatus(200);
    expect(await invite('Dave', `dave${randomUUID()}@example.com`)).toHaveStatus(200);

    const message = 'Membership granted to existing user with unverified email';
    expect(warnSpy.mock.calls.filter(([msg]) => msg === message)).toStrictEqual([
      [
        message,
        expect.objectContaining({
          source: 'invite',
          userId: unverifiedUser.id,
          projectId: project.id,
          membershipId: res1.body.id,
        }),
      ],
    ]);
    warnSpy.mockRestore();
  });

  test('Existing practitioner to project', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice creates a Practitioner resource
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/fhir/R4/Practitioner')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        resourceType: 'Practitioner',
        name: [{ given: ['Bob'], family: 'Jones' }],
        telecom: [{ system: 'email', value: bobEmail }],
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.id).toBeDefined();

    // Third, Alice invites Bob to the project
    // Because there is already a practitioner with the same email,
    // we should reuse the existing Practitioner resource
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });

    expect(res3).toHaveStatus(200);
    expect(res3.body.profile.reference).toStrictEqual(getReferenceString(res2.body));

    const rows = await new SelectQuery('User').column('content').where('email', '=', bobEmail).execute(globalPool);
    const user = JSON.parse(rows[0].content) as User;
    expect(user.meta?.project).toStrictEqual(undefined);
  });

  test('Invite patient by email with existing member', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const email = `bob${randomUUID()}@example.com`;
    const existing = await withTestContext(async () => {
      const member = await addTestUser(project, { resourceType: 'Patient' });
      const systemRepo = await getProjectSystemRepo(project);
      return systemRepo.updateResource({
        ...member.profile,
        telecom: [...(member.profile.telecom ?? []), { system: 'email', value: email }],
      });
    });

    const bobInvite = {
      resourceType: 'Patient',
      firstName: 'Bob',
      lastName: 'Jones',
      email: email,
      sendEmail: false,
    };
    const res1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send(bobInvite);
    expect(res1).toHaveStatus(200);
    expect(res1.body.profile.reference).not.toStrictEqual(getReferenceString(existing));
    expect(res1.body.profile.display).toStrictEqual('Bob Jones');

    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ ...bobInvite, upsert: true });
    expect(res2).toHaveStatus(200);
    expect(res2.body.id).toStrictEqual(res1.body.id);
    expect(res2.body.profile.reference).toStrictEqual(res1.body.profile.reference);
  });

  test('Invite patient by email with inactive existing member', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const email = `bob${randomUUID()}@example.com`;
      const member = await addTestUser(project, { resourceType: 'Patient' });
      const systemRepo = await getProjectSystemRepo(project);
      const existing = await systemRepo.updateResource({
        ...member.profile,
        telecom: [...(member.profile.telecom ?? []), { system: 'email', value: email }],
      });
      await getGlobalSystemRepo().updateResource({ ...member.membership, active: false });

      const { profile } = await inviteUser({
        project,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email,
        sendEmail: false,
      });
      expect(profile.id).not.toStrictEqual(existing.id);
    }));

  test('Specified practitioner to project', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice creates a Practitioner resource
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/fhir/R4/Practitioner')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        resourceType: 'Practitioner',
        name: [{ given: ['Bob'], family: 'Jones' }],
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.id).toBeDefined();

    // Third, Alice invites Bob to the project
    // Alice specifies the practitioner in the membership.
    // This should work, even though the practitioner does not have an email.
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        membership: {
          profile: createReference(res2.body as Practitioner),
        },
      });

    expect(res3).toHaveStatus(200);
    expect(res3.body.profile.reference).toStrictEqual(getReferenceString(res2.body));

    const rows = await new SelectQuery('User').column('content').where('email', '=', bobEmail).execute(globalPool);
    const user = JSON.parse(rows[0].content) as User;
    expect(user.meta?.project).toStrictEqual(undefined);
  });

  test('Access denied', async () => {
    // First, Alice creates a project
    const aliceRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to project
    const bobRegistration = await addTestUser(aliceRegistration.project);

    // Third, Bob tries to invite Carol to Alice's project
    // In this example, Bob is not an admin of Alice's project
    // So access is denied
    const res3 = await request(app)
      .post('/admin/projects/' + aliceRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + bobRegistration.accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Carol',
        lastName: 'Brown',
        email: `carol${randomUUID()}@example.com`,
      });

    expect(res3).toHaveStatus(403);
    expect(mockSESv2Client.send.callCount).toBe(0);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  test('Input validation', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    // But she forgets his email address
    // So the request should fail
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: '',
      });

    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(mockSESv2Client.send.callCount).toBe(0);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  test('Do not send email', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });

    expect(res2).toHaveStatus(200);
    expect(mockSESv2Client.send.callCount).toBe(0);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  test.each([
    ['server', false],
    ['project', true],
  ])('Invite email for %s-scoped user uses project SMTP: %s', async (scope, useProjectSmtp) => {
    mockCreateTransport.mockClear();
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const secretsRes = await request(app)
      .post('/admin/projects/' + project.id + '/secrets')
      .set('Authorization', 'Bearer ' + accessToken)
      .send([
        { name: 'smtpHost', valueString: 'smtp.project.example.com' },
        { name: 'smtpPort', valueInteger: 587 },
        { name: 'smtpUsername', valueString: 'projectuser' },
        { name: 'smtpPassword', valueString: 'projectpass' },
        { name: 'smtpFromAddress', valueString: 'support@project.example.com' },
      ]);
    expect(secretsRes).toHaveStatus(200);

    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        scope,
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@example.com`,
      });
    expect(res).toHaveStatus(200);

    expect(mockCreateTransport).toHaveBeenCalledTimes(useProjectSmtp ? 1 : 0);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(useProjectSmtp ? 0 : 1);
  });

  test('Invite by externalId', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobSub = randomUUID();
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
        externalId: bobSub,
      });

    expect(res2).toHaveStatus(200);
    expect(res2.body.profile.reference).toContain('Patient/');
    expect(res2.body.admin).toBe(undefined);
    expect(mockSESv2Client.send.callCount).toBe(0);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);

    const rows = await new SelectQuery('User').column('projectId').where('email', '=', bobEmail).execute(globalPool);
    expect(rows[0].projectId).toStrictEqual(project.id);
  });

  test('Duplicate externalId', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobSub = randomUUID();
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: bobSub,
      });

    expect(res2).toHaveStatus(200);

    // Third, Alice tries to invite Carol to the project with the same externalId
    // This should fail
    const carolSub = bobSub;
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Carol',
        lastName: 'White',
        externalId: carolSub,
      });

    expect(res3).toHaveStatus(409);
    expect(res3.body.issue[0].details.text).toMatch(/already exists/);
  });

  test('Reuse deleted externalId', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Alice invites Bob to the project
    const bobSub = randomUUID();
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: bobSub,
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.profile.reference).toContain('Patient/');

    // Delete the ProjectMembership
    // ProjectMembership.externalId has a unique constraint
    // That column must be cleared
    const res3 = await request(app)
      .delete('/fhir/R4/ProjectMembership/' + res2.body.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res3).toHaveStatus(200);

    // Alice invites Bob to the project again
    // Make sure that we can reuse the same externalId
    const res4 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: bobSub,
      });
    expect(res4).toHaveStatus(200);
    expect(res4.body.profile.reference).toContain('Patient/');
  });

  test('Invite as client', async () => {
    // First, Alice creates a project
    const { project, accessToken, client } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Get the client membership
    const res2 = await request(app)
      .get('/fhir/R4/ProjectMembership?profile=' + getReferenceString(client))
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);

    const clientMembership = res2.body.entry.find(
      (e: BundleEntry<ProjectMembership>) => e.resource?.profile?.reference === getReferenceString(client)
    )?.resource;
    expect(clientMembership).toBeDefined();

    // Get the client membership details
    const res4 = await request(app)
      .get('/admin/projects/' + project.id + '/members/' + clientMembership.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res4).toHaveStatus(200);

    // Promote the client to admin
    const res7 = await request(app)
      .post('/admin/projects/' + project.id + '/members/' + clientMembership.id)
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        ...res4.body,
        admin: true,
      });
    expect(res7).toHaveStatus(200);

    // Call the invite endpoint as the client
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res8 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64'))
      .set('Content-Type', ContentType.JSON)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res8).toHaveStatus(200);
    expect(res8.body.profile.reference).toContain('Patient/');
  });

  test('Invite user as admin', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        admin: true,
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.admin).toBe(true);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const rows = await new SelectQuery('User').column('projectId').where('email', '=', bobEmail).execute(globalPool);
    expect(rows[0].projectId).toStrictEqual(project.id);
  });

  test('Invite user with admin flag as false', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        admin: false,
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.admin).toBe(false);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);
  });

  test('Email sending error due to SES not being set up', async () => {
    mockSESv2Client.rejects('error');

    // First, Alice creates a project
    const aliceRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const bobEmail = `bob${randomUUID()}@example.com`;

    // Alice invites Bob. Under normal circumstances the email would be sent
    const res2 = await request(app)
      .post('/admin/projects/' + aliceRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + aliceRegistration.accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res2).toHaveStatus(200);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(res2.body.issue?.[0].details.text).toBe('Could not send email. Make sure you have AWS SES set up.');
    expect(res2.body.issue?.[0].diagnostics).toBeUndefined();
  });

  test('Super admin invite to different project', async () => {
    // First, Alice creates a project
    const aliceRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // As a super admin, invite Bob to Alice's project
    const superAdminAccessToken = await getSuperAdminAccessToken();
    const res = await request(app)
      .post('/admin/projects/' + aliceRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + superAdminAccessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@example.com`,
        sendEmail: false,
      });
    expect(res).toHaveStatus(200);
    expect((res.body as ProjectMembership).project?.reference).toBe(getReferenceString(aliceRegistration.project));
  });

  test('Convert capitalized email to lower case', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const upperBobEmail = `BOB${randomUUID()}@example.com`;
    const lowerBobEmail = upperBobEmail.toLowerCase();
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: upperBobEmail,
      });

    expect(res2).toHaveStatus(200);
    expect(res2.body.user.display).toBe(lowerBobEmail);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const inputArgs = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;

    expect(inputArgs?.Destination?.ToAddresses?.[0] ?? '').toBe(lowerBobEmail);

    const parsed = await simpleParser(Readable.from(inputArgs?.Content?.Raw?.Data ?? ''));
    expect(parsed.subject).toBe('Welcome to Medplum');
  });

  test('Invite user with existing membership', async () => {
    const { project, accessToken, profile } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Invite Bob first time - should succeed
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('ProjectMembership');

    // Invite Bob second time - should fail
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res3).toHaveStatus(409);
    expect(normalizeErrorString(res3.body)).toStrictEqual('User is already a member of this project');

    // Invite Bob third time with "upsert = true" - should succeed
    const res4 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        upsert: true,
      });
    expect(res4).toHaveStatus(200);
    expect(res4.body.resourceType).toBe('ProjectMembership');
    expect(res4.body.id).toStrictEqual(res2.body.id);
    expect(res4.body.invitedBy).toBeDefined();

    // Invite Bob again with different profiile - should fail
    const res5 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        upsert: true,
        membership: { profile: createReference(profile) },
      });
    expect(res5).toHaveStatus(409);
    expect(normalizeErrorString(res5.body)).toStrictEqual(
      'User is already a member of this project with a different profile'
    );

    // Invite Bob third time with "forceNewMembership = true" - should succeed
    const res6 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        forceNewMembership: true,
      });
    expect(res6).toHaveStatus(200);
    expect(res6.body.resourceType).toBe('ProjectMembership');
    expect(res6.body.id).not.toStrictEqual(res2.body.id);
  });

  test('Invite user with membership search criteria', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const email = `bob${randomUUID()}@example.com`;
      const identifierSystem = 'https://example.com/memberships';

      const firstInvite = await inviteUser({
        project,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email,
        forceNewMembership: true,
        membership: {
          identifier: [{ system: identifierSystem, value: 'admin' }],
        },
        sendEmail: false,
      });

      const secondInvite = await inviteUser({
        project,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email,
        forceNewMembership: true,
        membership: {
          identifier: [{ system: identifierSystem, value: 'practitioner' }],
        },
        sendEmail: false,
      });

      const targetedInvite = await inviteUser({
        project,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email,
        upsert: true,
        membershipSearchCriteria: {
          identifier: `${identifierSystem}|admin`,
        },
        membership: { admin: true },
        sendEmail: false,
      });

      expect(targetedInvite.membership.id).toBe(firstInvite.membership.id);
      expect(targetedInvite.membership.admin).toBe(true);

      const systemRepo = await getProjectSystemRepo(project);
      const secondMembership = await systemRepo.readResource<ProjectMembership>(
        'ProjectMembership',
        secondInvite.membership.id
      );
      expect(secondMembership.admin).not.toBe(true);

      await expect(
        inviteUser({
          project,
          resourceType: 'Practitioner',
          firstName: 'Bob',
          lastName: 'Jones',
          email,
          upsert: true,
          sendEmail: false,
        })
      ).rejects.toThrow('Multiple resources found matching condition');
    }));

  test('Inviting a project-scoped user when there is already a server-scoped user who is a member with the same email address', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Invite Bob first time as server-scoped user - should succeed
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('ProjectMembership');

    // Invite Bob second time as project scoped user - should fail
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'project',
      });
    expect(res3).toHaveStatus(409);
    expect(normalizeErrorString(res3.body)).toStrictEqual('User is already a member of this project');
  });

  test('Inviting a server-scoped user when there is already a project-scoped user who is a member with the same email address', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Invite Bob first time as project-scoped user - should succeed
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'project',
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('ProjectMembership');

    // Invite Bob second time as server-scoped user - should fail
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(res3).toHaveStatus(409);
    expect(normalizeErrorString(res3.body)).toStrictEqual('User is already a member of this project');
  });

  test('Invite user with forceNewMembership in different cases', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Invite Bob two time as a patient
    const bobEmail = `bob${randomUUID()}@example.com`;
    const resBob1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
      });
    expect(resBob1).toHaveStatus(200);
    expect(resBob1.body.resourceType).toBe('ProjectMembership');

    const resBob2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob 2',
        lastName: 'Jones 2',
        email: bobEmail,
        forceNewMembership: true,
      });
    expect(resBob2).toHaveStatus(200);
    expect(resBob2.body.resourceType).toBe('ProjectMembership');
    expect(resBob2.body.id).not.toStrictEqual(resBob1.body.id);

    // Invite Jack as a server scoped practitioner two times
    const jackEmail = `jack${randomUUID()}@example.com`;
    const resJack1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Jack',
        lastName: 'Jones',
        email: jackEmail,
      });
    expect(resJack1).toHaveStatus(200);
    expect(resJack1.body.resourceType).toBe('ProjectMembership');

    const resJack2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Jack 2',
        lastName: 'Jones 2',
        email: jackEmail,
        forceNewMembership: true,
      });
    expect(resJack2).toHaveStatus(200);
    expect(resJack2.body.resourceType).toBe('ProjectMembership');
    expect(resJack2.body.id).not.toStrictEqual(resJack1.body.id);

    // Invite Jill as a project scoped practitioner two times
    const jillEmail = `jill${randomUUID()}@example.com`;
    const resJill1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Jill',
        lastName: 'Jones',
        email: jillEmail,
        scope: 'project',
      });
    expect(resJill1).toHaveStatus(200);
    expect(resJill1.body.resourceType).toBe('ProjectMembership');

    const resJill2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Jill 2',
        lastName: 'Jones 2',
        email: jillEmail,
        scope: 'project',
        forceNewMembership: true,
      });
    expect(resJill2).toHaveStatus(200);
    expect(resJill2.body.resourceType).toBe('ProjectMembership');
    expect(resJill2.body.id).not.toStrictEqual(resJill1.body.id);

    // Invite Cam as a patient and then as a project scoped practitioner
    const camEmail = `cam${randomUUID()}@example.com`;
    const resCam1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Cam',
        lastName: 'Jones',
        email: camEmail,
      });
    expect(resCam1).toHaveStatus(200);
    expect(resCam1.body.resourceType).toBe('ProjectMembership');

    const resCam2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Cam 2',
        lastName: 'Jones 2',
        email: camEmail,
        scope: 'project',
        forceNewMembership: true,
      });
    expect(resCam2).toHaveStatus(200);
    expect(resCam2.body.resourceType).toBe('ProjectMembership');
    expect(resCam2.body.id).not.toStrictEqual(resCam1.body.id);

    // Invite Tom as a scoped practitioner and then as a patient
    const tomEmail = `tom${randomUUID()}@example.com`;
    const resTom1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Tom',
        lastName: 'Jones',
        email: tomEmail,
      });
    expect(resTom1).toHaveStatus(200);
    expect(resTom1.body.resourceType).toBe('ProjectMembership');

    const resTom2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Tom 2',
        lastName: 'Jones 2',
        email: tomEmail,
        scope: 'project',
        forceNewMembership: true,
      });
    expect(resTom2).toHaveStatus(200);
    expect(resTom2.body.resourceType).toBe('ProjectMembership');
    expect(resTom2.body.id).not.toStrictEqual(resTom1.body.id);
  });

  test('Invite project scoped user', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'project',
      });

    expect(res).toHaveStatus(200);
    const res2 = await request(app)
      .get('/fhir/R4/User?email=' + bobEmail)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    const user = res2.body.entry[0].resource;
    expect(user.resourceType).toBe('User');
    expect(user.project.reference).toBe(getReferenceString(project));
  });

  test('Invite server scoped User, and check that the User is not accessible from the project', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'server',
      });

    expect(res).toHaveStatus(200);
    const res2 = await request(app)
      .get('/fhir/R4/User?email=' + bobEmail)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('Bundle');
    expect(res2.body.entry).toBeUndefined();
  });

  test('End-to-end invite and require MFA', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Second, Alice invites Bob to the project
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        mfaRequired: true,
      });

    expect(res1).toHaveStatus(200);
    expect(mockSESv2Client.send.callCount).toBe(1);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const inputArgs = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    expect(inputArgs?.Destination?.ToAddresses?.[0] ?? '').toBe(bobEmail);

    const parsed = await simpleParser(Readable.from(inputArgs?.Content?.Raw?.Data ?? ''));
    expect(parsed.subject).toBe('Welcome to Medplum');

    const setPasswordUrl = parsed.text?.match(/http[s]?:\/\/[^\s]+/)?.[0];
    expect(setPasswordUrl).toBeDefined();

    const setPasswordUrlParts = setPasswordUrl?.split('/') as string[];
    const setPasswordId = setPasswordUrlParts.at(-2)?.trim();
    const setPasswordSecret = setPasswordUrlParts.at(-1)?.trim();
    expect(setPasswordId).toBeTruthy();
    expect(setPasswordSecret).toBeTruthy();

    // Set the password
    const bobPassword = randomUUID();
    const res2 = await request(app).post('/auth/setpassword').type('json').send({
      id: setPasswordId,
      secret: setPasswordSecret,
      password: bobPassword,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body).toMatchObject(allOk);

    // Start new login
    const res3 = await request(app).post('/auth/login').type('json').send({
      email: bobEmail,
      password: bobPassword,
      scope: 'openid',
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.login).toBeDefined();
    expect(res3.body.mfaEnrollRequired).toBe(true);
    expect(res3.body.enrollUri).toBeDefined();

    const enrollUri = new URL(res3.body.enrollUri);
    const secret = enrollUri.searchParams.get('secret') as string;

    // Try to enroll MFA with invalid token, should fail
    const res4 = await request(app)
      .post('/auth/mfa/login-enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res3.body.login, token: 'invalid' });
    expect(res4).toHaveStatus(400);
    expect(res4.body.issue[0].details.text).toBe('Invalid MFA token');

    // Enroll with actual token, should succeed
    const res5 = await request(app)
      .post('/auth/mfa/login-enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res3.body.login, token: authenticator.generate(secret) });
    expect(res5).toHaveStatus(200);
    expect(res5.body.login).toBeDefined();
    expect(res5.body.code).toBeDefined();

    // Try to enroll again with the same token, should fail
    const res6 = await request(app)
      .post('/auth/mfa/login-enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res3.body.login, token: authenticator.generate(secret) });
    expect(res6).toHaveStatus(400);
    expect(res6.body.issue[0].details.text).toBe('Already enrolled');
  });

  test('Invite with valid access policy', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Create an access policy in the project
    const accessPolicyRes = await request(app)
      .post('/fhir/R4/AccessPolicy')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Patient' }],
      });
    expect(accessPolicyRes).toHaveStatus(201);
    const accessPolicy = accessPolicyRes.body;

    // Invite Bob with the valid access policy
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        accessPolicy: createReference(accessPolicy),
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('ProjectMembership');
    expect(res.body.accessPolicy?.reference).toBe(getReferenceString(accessPolicy));
  });

  test('Invite with invalid access policy (does not exist)', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Try to invite Bob with a non-existent access policy
    const bobEmail = `bob${randomUUID()}@example.com`;
    const fakeAccessPolicyId = randomUUID();
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        accessPolicy: { reference: 'AccessPolicy/' + fakeAccessPolicyId },
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(normalizeErrorString(res.body)).toContain('Access policy');
    expect(normalizeErrorString(res.body)).toContain('does not exist');
  });

  test('Invite with access policy from different project', async () => {
    // Create first project with Alice
    const aliceRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Create access policy in Alice's project
    const accessPolicyRes = await request(app)
      .post('/fhir/R4/AccessPolicy')
      .set('Authorization', 'Bearer ' + aliceRegistration.accessToken)
      .type('json')
      .send({
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Patient' }],
      });
    expect(accessPolicyRes).toHaveStatus(201);
    const accessPolicy = accessPolicyRes.body;

    // Create second project with Bob
    const bobRegistration = await withTestContext(() =>
      registerNew({
        firstName: 'Bob',
        lastName: 'Jones',
        projectName: 'Bob Project',
        email: `bob${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Try to invite Carol to Bob's project using Alice's access policy
    const carolEmail = `carol${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + bobRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + bobRegistration.accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Carol',
        lastName: 'Brown',
        email: carolEmail,
        accessPolicy: createReference(accessPolicy),
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(normalizeErrorString(res.body)).toContain('Access policy');
    expect(normalizeErrorString(res.body)).toContain('does not belong to this project');

    const res2 = await request(app)
      .post('/admin/projects/' + bobRegistration.project.id + '/invite')
      .set('Authorization', 'Bearer ' + bobRegistration.accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Carol',
        lastName: 'Brown',
        email: carolEmail,
        membership: { accessPolicy: createReference(accessPolicy) },
        sendEmail: false,
      });

    expect(res2).toHaveStatus(400);
    expect(normalizeErrorString(res2.body)).toContain('does not belong to this project');
  });

  test('Invite with access policy from linked project', async () => {
    const { project: sharingProject } = await createTestProject({
      project: { exportedResourceType: ['AccessPolicy'] },
    });
    const { project, accessToken } = await createTestProject({
      withAccessToken: true,
      project: { link: [{ project: createReference(sharingProject) }] },
      membership: { admin: true },
    });
    const systemRepo = await getProjectSystemRepo(project);
    const accessPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      meta: { project: sharingProject.id },
    });
    const projectlessPolicy = await systemRepo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy' });

    const invite = (policy: AccessPolicy): Promise<request.Response> =>
      request(app)
        .post('/admin/projects/' + project.id + '/invite')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          resourceType: 'Practitioner',
          firstName: 'Carol',
          lastName: 'Brown',
          email: `carol${randomUUID()}@example.com`,
          accessPolicy: createReference(policy),
          sendEmail: false,
        });

    expect(await invite(accessPolicy)).toHaveStatus(200);
    const res = await invite(projectlessPolicy);
    expect(res).toHaveStatus(400);
    expect(normalizeErrorString(res.body)).toContain('does not belong to this project');
  });

  test('Invite without access policy (backwards compatibility)', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Invite Bob without specifying an access policy
    // This should succeed for backwards compatibility
    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('ProjectMembership');
  });

  test('Invite with access array containing invalid policy', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Create a valid access policy
    const accessPolicyRes = await request(app)
      .post('/fhir/R4/AccessPolicy')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Patient' }],
      });
    expect(accessPolicyRes).toHaveStatus(201);
    const validAccessPolicy = accessPolicyRes.body;

    // Try to invite with access array containing both valid and invalid policies
    const bobEmail = `bob${randomUUID()}@example.com`;
    const fakeAccessPolicyId = randomUUID();
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        access: [
          { policy: createReference(validAccessPolicy) },
          { policy: { reference: 'AccessPolicy/' + fakeAccessPolicyId } },
        ],
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(normalizeErrorString(res.body)).toContain('Access policy');
    expect(normalizeErrorString(res.body)).toContain('does not exist');
  });

  test('Invite with membership.access array containing invalid policy', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Try to invite with membership.access array containing invalid policy
    const bobEmail = `bob${randomUUID()}@example.com`;
    const fakeAccessPolicyId = randomUUID();
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        membership: {
          access: [{ policy: { reference: 'AccessPolicy/' + fakeAccessPolicyId } }],
        },
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(normalizeErrorString(res.body)).toContain('Access policy');
    expect(normalizeErrorString(res.body)).toContain('does not exist');
  });

  test('Invite Patient with scope: server creates server-scoped user', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'server',
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('ProjectMembership');

    // Server-scoped user should NOT be visible from the project context
    const res2 = await request(app)
      .get('/fhir/R4/User?email=' + bobEmail)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('Bundle');
    expect(res2.body.entry).toBeUndefined();
  });

  test('Invite Patient without scope defaults to project-scoped', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const bobEmail = `bob${randomUUID()}@example.com`;
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);

    // Project-scoped user should be visible from the project context
    const res2 = await request(app)
      .get('/fhir/R4/User?email=' + bobEmail)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    const user = res2.body.entry[0].resource;
    expect(user.resourceType).toBe('User');
    expect(user.project?.reference).toBe(getReferenceString(project));
  });

  test('Invite Patient with scope: server - conflict with existing project-scoped Patient', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const bobEmail = `bob${randomUUID()}@example.com`;

    // Invite Bob first as project-scoped Patient
    const res1 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });
    expect(res1).toHaveStatus(200);

    // Invite Bob again as server-scoped Patient - should fail (different scope, same project)
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        scope: 'server',
        sendEmail: false,
      });
    expect(res2).toHaveStatus(409);
    expect(normalizeErrorString(res2.body)).toStrictEqual('User is already a member of this project');
  });

  test('Invite Patient applies defaultPatientAccessPolicy when no explicit policy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const defaultAccessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(defaultAccessPolicy),
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(defaultAccessPolicy));
    }));

  test('Invite Patient uses explicit access policy over defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const defaultAccessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const explicitAccessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Explicit Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(defaultAccessPolicy),
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        accessPolicy: createReference(explicitAccessPolicy),
        sendEmail: false,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(explicitAccessPolicy));
    }));

  test('Invite Patient without explicit policy and no defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();

      const { membership } = await inviteUser({
        project,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy).toBeUndefined();
    }));

  test('Invite Practitioner does not apply defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const defaultAccessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(defaultAccessPolicy),
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy).toBeUndefined();
    }));

  test('Invite RelatedPerson does not apply defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const defaultAccessPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      const relatedPerson = await systemRepo.createResource<RelatedPerson>({
        resourceType: 'RelatedPerson',
        meta: { project: project.id },
        patient: createReference(patient),
        name: [{ given: ['Bob'], family: 'Jones' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(defaultAccessPolicy),
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
        membership: {
          profile: createReference(relatedPerson),
        },
      });

      expect(membership.accessPolicy).toBeUndefined();
    }));

  test('Invite RelatedPerson provisions profile with patient', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const { profile } = await inviteUser({
        project,
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
        patient: createReference(patient),
      });

      expect(profile.resourceType).toStrictEqual('RelatedPerson');
      expect((profile as RelatedPerson).patient).toMatchObject(createReference(patient));
    }));

  test('Invite RelatedPerson without patient throws', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();

      await expect(
        inviteUser({
          project,
          resourceType: 'RelatedPerson',
          firstName: 'Bob',
          lastName: 'Jones',
          externalId: randomUUID(),
          sendEmail: false,
        })
      ).rejects.toThrow('Patient is required to create a RelatedPerson');
    }));

  test('Invite RelatedPerson with non-existent patient throws badRequest', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const patientReference = { reference: `Patient/${randomUUID()}` } as Reference<Patient>;

      await expect(
        inviteUser({
          project,
          resourceType: 'RelatedPerson',
          firstName: 'Bob',
          lastName: 'Jones',
          externalId: randomUUID(),
          sendEmail: false,
          patient: patientReference,
        })
      ).rejects.toThrow(`Patient ${patientReference.reference} does not exist`);
    }));

  test('Invite existing RelatedPerson by email does not require patient', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const bobEmail = `bob${randomUUID()}@example.com`;

    // Pre-create a Patient and a RelatedPerson with a matching email in the project.
    const relatedPerson = await withTestContext(async () => {
      const systemRepo = await getProjectSystemRepo(project);
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Carol'], family: 'Patient' }],
      });
      return systemRepo.createResource<RelatedPerson>({
        resourceType: 'RelatedPerson',
        meta: { project: project.id },
        patient: createReference(patient),
        name: [{ given: ['Bob'], family: 'Jones' }],
        telecom: [{ system: 'email', use: 'work', value: bobEmail }],
      });
    });

    // Invite by email with NO patient param. The existing RelatedPerson matches
    // by project + email, so it should be reused rather than requiring a patient.
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
    expect(res.body.profile).toMatchObject(createReference(relatedPerson));
  });

  test('Invite RelatedPerson by email with existing member', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Carol'], family: 'Patient' }],
      });

      const bobEmail = `bob${randomUUID()}@example.com`;
      const dave = await inviteUser({
        project,
        resourceType: 'RelatedPerson',
        firstName: 'Dave',
        lastName: 'Smith',
        email: `dave${randomUUID()}@example.com`,
        patient: createReference(patient),
        sendEmail: false,
      });
      await systemRepo.updateResource({
        ...dave.profile,
        telecom: [...(dave.profile.telecom ?? []), { system: 'email', value: bobEmail }],
      });

      await expect(
        inviteUser({
          project,
          resourceType: 'RelatedPerson',
          firstName: 'Bob',
          lastName: 'Jones',
          email: bobEmail,
          sendEmail: false,
        })
      ).rejects.toThrow('Patient is required to create a RelatedPerson');
    }));

  test('Invite RelatedPerson by email with patient', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const carol = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Carol'], family: 'Patient' }],
      });
      const dave = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Dave'], family: 'Patient' }],
      });

      const bobEmail = `bob${randomUUID()}@example.com`;
      const existing = await systemRepo.createResource<RelatedPerson>({
        resourceType: 'RelatedPerson',
        meta: { project: project.id },
        patient: createReference(dave),
        name: [{ given: ['Bob'], family: 'Jones' }],
        telecom: [{ system: 'email', use: 'work', value: bobEmail }],
      });

      const { profile } = await inviteUser({
        project,
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        patient: createReference(carol),
        sendEmail: false,
      });
      expect(profile.id).not.toStrictEqual(existing.id);
      expect((profile as RelatedPerson).patient.reference).toStrictEqual(getReferenceString(carol));
    }));

  test('Invite RelatedPerson by email with duplicate matches throws', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const bobEmail = `bob${randomUUID()}@example.com`;

    // Pre-create two RelatedPersons sharing the same email in the project.
    await withTestContext(async () => {
      const systemRepo = await getProjectSystemRepo(project);
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Carol'], family: 'Patient' }],
      });
      for (let i = 0; i < 2; i++) {
        await systemRepo.createResource<RelatedPerson>({
          resourceType: 'RelatedPerson',
          meta: { project: project.id },
          patient: createReference(patient),
          name: [{ given: ['Bob'], family: 'Jones' }],
          telecom: [{ system: 'email', use: 'work', value: bobEmail }],
        });
      }
    });

    // Inviting by email with no patient must fail deterministically rather than
    // arbitrarily picking one of the duplicate RelatedPersons.
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        email: bobEmail,
        sendEmail: false,
      });

    expect(res).toHaveStatus(412);
    expect(res.body.issue?.[0]?.code).toStrictEqual('multiple-matches');
  });

  test('Invite RelatedPerson with patient from another project throws', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const { project: otherProject } = await createTestProject();
      const otherSystemRepo = await getProjectSystemRepo(otherProject);
      const otherPatient = await otherSystemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: otherProject.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await expect(
        inviteUser({
          project,
          resourceType: 'RelatedPerson',
          firstName: 'Bob',
          lastName: 'Jones',
          externalId: randomUUID(),
          sendEmail: false,
          patient: createReference(otherPatient),
        })
      ).rejects.toThrow('Patient does not belong to project');
    }));

  test('Invite Practitioner without patient does not error', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();

      const { profile } = await inviteUser({
        project,
        resourceType: 'Practitioner',
        firstName: 'Carol',
        lastName: 'Davis',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(profile.resourceType).toStrictEqual('Practitioner');
    }));

  test('Invite Patient prefers defaultAccessPolicies over legacy defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const legacyPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Legacy Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const newPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'New Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const projectWithBoth = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(legacyPolicy),
        defaultAccessPolicies: [{ profileType: 'Patient', accessPolicy: createReference(newPolicy) }],
      });

      const { membership } = await inviteUser({
        project: projectWithBoth,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(newPolicy));
    }));

  test('Invite Patient falls back to legacy defaultPatientAccessPolicy when not in defaultAccessPolicies', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const legacyPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Legacy Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const projectWithLegacyOnly = await systemRepo.updateResource({
        ...project,
        defaultPatientAccessPolicy: createReference(legacyPolicy),
        defaultAccessPolicies: [
          {
            profileType: 'RelatedPerson',
            accessPolicy: createReference(legacyPolicy),
          },
        ],
      });

      const { membership } = await inviteUser({
        project: projectWithLegacyOnly,
        resourceType: 'Patient',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(legacyPolicy));
    }));

  test('Invite RelatedPerson applies defaultAccessPolicies with patient parameter', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const relatedPersonPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default RelatedPerson Policy',
        resource: [{ resourceType: 'RelatedPerson', criteria: 'RelatedPerson?patient=%patient' }],
      });
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultAccessPolicies: [{ profileType: 'RelatedPerson', accessPolicy: createReference(relatedPersonPolicy) }],
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'RelatedPerson',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
        patient: createReference(patient),
      });

      expect(membership.access).toHaveLength(1);
      expect(membership.access?.[0].policy?.reference).toBe(getReferenceString(relatedPersonPolicy));
      expect(membership.access?.[0].parameter).toHaveLength(1);
      expect(membership.access?.[0].parameter?.[0].name).toBe('patient');
      expect(membership.access?.[0].parameter?.[0].valueReference?.reference).toBe(getReferenceString(patient));
    }));

  test('Invite admin Practitioner applies Admin defaultAccessPolicies', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const adminPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default Admin Policy',
        resource: [{ resourceType: '*' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultAccessPolicies: [{ profileType: 'Admin', accessPolicy: createReference(adminPolicy) }],
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
        admin: true,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(adminPolicy));
    }));

  test('Invite non-admin Practitioner applies Practitioner defaultAccessPolicies (not Admin)', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      const adminPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default Admin Policy',
        resource: [{ resourceType: '*' }],
      });
      const practitionerPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default Practitioner Policy',
        resource: [{ resourceType: '*', readonly: true }, { resourceType: 'Patient' }],
      });
      const projectWithDefault = await systemRepo.updateResource({
        ...project,
        defaultAccessPolicies: [
          { profileType: 'Admin', accessPolicy: createReference(adminPolicy) },
          { profileType: 'Practitioner', accessPolicy: createReference(practitionerPolicy) },
        ],
      });

      const { membership } = await inviteUser({
        project: projectWithDefault,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy?.reference).toBe(getReferenceString(practitionerPolicy));
    }));

  test('Invite admin Practitioner applies no policy when there is no Admin default', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      // A project with some defaults, including a Practitioner default, but none for the Admin role.
      // The Practitioner default must NOT be selected for an admin invite.
      const patientPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const practitionerPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default Practitioner Policy',
        resource: [{ resourceType: '*', readonly: true }, { resourceType: 'Patient' }],
      });
      const projectWithoutAdminDefault = await systemRepo.updateResource({
        ...project,
        defaultAccessPolicies: [
          { profileType: 'Patient', accessPolicy: createReference(patientPolicy) },
          { profileType: 'Practitioner', accessPolicy: createReference(practitionerPolicy) },
        ],
      });

      const { membership } = await inviteUser({
        project: projectWithoutAdminDefault,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
        admin: true,
      });

      expect(membership.accessPolicy).toBeUndefined();
    }));

  test('Invite non-admin Practitioner applies no policy when there is no Practitioner default', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const systemRepo = await getProjectSystemRepo(project);
      // A project with some defaults, including an Admin default, but none for the Practitioner role.
      // The Admin default must NOT be selected for a non-admin Practitioner invite.
      const patientPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: project.id },
        name: 'Default Patient Policy',
        resource: [{ resourceType: 'Patient' }],
      });
      const adminPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        name: 'Default Admin Policy',
        resource: [{ resourceType: '*' }],
      });
      const projectWithoutPractitionerDefault = await systemRepo.updateResource({
        ...project,
        defaultAccessPolicies: [
          { profileType: 'Patient', accessPolicy: createReference(patientPolicy) },
          { profileType: 'Admin', accessPolicy: createReference(adminPolicy) },
        ],
      });

      const { membership } = await inviteUser({
        project: projectWithoutPractitionerDefault,
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

      expect(membership.accessPolicy).toBeUndefined();
    }));

  test('Invite with allowed email domain succeeds', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'allowed.example.com');

    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@allowed.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
  });

  test('Invite with disallowed email domain is rejected', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'allowed.example.com');

    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@other.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Email domain is not allowed for this project', 'email'));
  });

  test('Email with comma does not match a user outside the allowed domains', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'allowed.example.com');

    const bobEmail = `bob${randomUUID()}@other.example.com`;
    const { user: bob } = await withTestContext(() =>
      registerNew({
        firstName: 'Bob',
        lastName: 'Jones',
        projectName: 'Bob Project',
        email: bobEmail,
        password: 'password!@#',
      })
    );

    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `"x,${bobEmail},y"@allowed.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
    expect(res.body.user.reference).not.toBe(getReferenceString(bob));
  });

  test('Invite by externalId is unaffected by allowed domain restrictions', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'allowed.example.com');

    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        externalId: randomUUID(),
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
  });

  test('Super admin invite bypasses allowed domain restriction', async () => {
    const { project } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'allowed.example.com');

    const superAdminAccessToken = await getSuperAdminAccessToken();
    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + superAdminAccessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@other.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(200);
  });

  test('Invite with blocked email domain is rejected even without project restrictions', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    getConfig().blockedEmailDomains = ['blocked.example.com'];

    const res = await request(app)
      .post('/admin/projects/' + project.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@blocked.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Email domain is not allowed for this project', 'email'));
  });

  test('Invite with blocked email domain takes precedence over an allowed domain setting', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const restricted = await addAllowedEmailDomain(project, 'blocked.example.com');
    getConfig().blockedEmailDomains = ['blocked.example.com'];

    const res = await request(app)
      .post('/admin/projects/' + restricted.id + '/invite')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Practitioner',
        firstName: 'Bob',
        lastName: 'Jones',
        email: `bob${randomUUID()}@blocked.example.com`,
        sendEmail: false,
      });

    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Email domain is not allowed for this project', 'email'));
  });
});

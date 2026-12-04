// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, OperationOutcomeError, Operator } from '@medplum/core';
import type {
  ContactPoint,
  Login,
  Parameters,
  Practitioner,
  Project,
  User,
  UserSecurityRequest,
} from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { inviteUser } from '../../admin/invite';
import { initApp, shutdownApp } from '../../app';
import { resetPassword } from '../../auth/resetpassword';
import { verifyEmail } from '../../auth/verifyemail';
import { loadTestConfig } from '../../config/loader';
import { getAuthTokens, tryLogin } from '../../oauth/utils';
import { createTestProject, getSuperAdminTestProject } from '../../test.setup';
import { mockFetchJson } from '../../test.setup.fetch';
import { getGlobalSystemRepo, Repository } from '../repo';

describe('User/$update-email', () => {
  const app = express();
  let repo: Repository;
  let project: WithId<Project>;
  let accessToken: string;
  let mockSESv2Client: AwsClientStub<SESv2Client>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.emailProvider = 'awsses';
    await initApp(app, config);

    ({ project, accessToken, repo } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
      withRepo: true,
    }));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    mockSESv2Client = mockClient(SESv2Client);
    mockSESv2Client.on(SendEmailCommand).resolves({ MessageId: 'ID_TEST_123' });
  });

  afterEach(() => {
    mockSESv2Client.restore();
  });

  async function inviteTestUser(): Promise<WithId<User>> {
    const { user } = await inviteUser({
      project,
      email: `user+${randomUUID()}@example.com`,
      password: randomUUID(),
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'project',
    });
    return user;
  }

  async function findSecurityRequest(
    user: WithId<User>,
    type: UserSecurityRequest['type']
  ): Promise<UserSecurityRequest | undefined> {
    const requests = await repo.searchResources<UserSecurityRequest>({
      resourceType: 'UserSecurityRequest',
      filters: [{ code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) }],
    });
    return requests.find((r) => r.type === type);
  }

  test('Updates user email and profile email', async () => {
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user } = await inviteUser({
      project,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'project',
    });

    const newEmail = `user+${randomUUID()}@example.com`;
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: newEmail.toUpperCase() },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    const updated = res.body as User;
    expect(updated.email).toStrictEqual(newEmail);
  });

  test('Updates profile email if flag set', async () => {
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user, profile } = await inviteUser({
      project,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'project',
    });

    const newEmail = `user+${randomUUID()}@example.com`;
    // Repeating the same email leaves the profile as it was after the first call
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post(`/fhir/R4/User/${user.id}/$update-email`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('X-Medplum', 'extended')
        .send({
          resourceType: 'Parameters',
          parameter: [
            { name: 'email', valueString: newEmail },
            { name: 'updateProfileTelecom', valueBoolean: true },
            { name: 'skipEmailVerification', valueBoolean: true },
          ],
        } satisfies Parameters);
      expect(res).toHaveStatus(200);
      expect((res.body as User).email).toStrictEqual(newEmail);
    }

    const practitioner = await repo.readResource<Practitioner>('Practitioner', profile.id);
    expect(practitioner.telecom).toStrictEqual(
      expect.arrayContaining<ContactPoint>([
        { use: 'old', system: 'email', value: email },
        { use: 'work', system: 'email', value: newEmail },
      ])
    );
  });

  test('Requires admin privileges', async () => {
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user, profile } = await inviteUser({
      project,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'project',
    });

    // Log in as non-admin user
    const login = await tryLogin({
      email,
      password,
      projectId: project.id,
      authMethod: 'password',
      scope: 'openid *.*',
      nonce: randomUUID(),
    });
    const { accessToken } = await getAuthTokens(user, login, createReference(profile));

    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: `user+${randomUUID()}@example.com` },
          { name: 'updateProfileTelecom', valueBoolean: true },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
  });

  test('Requires Project-scoped user', async () => {
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user } = await inviteUser({
      project,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'server',
    });

    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: `user+${randomUUID()}@example.com` },
          { name: 'updateProfileTelecom', valueBoolean: true },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
  });

  test('Cannot alter user from other Project', async () => {
    const { project: otherProject } = await createTestProject();
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user } = await inviteUser({
      project: otherProject,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Other',
      lastName: 'User',
      scope: 'project',
    });

    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: `user+${randomUUID()}@example.com` },
          { name: 'updateProfileTelecom', valueBoolean: true },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(403);
  });

  test('Permitted for Super Admin', async () => {
    const email = `user+${randomUUID()}@example.com`;
    const password = randomUUID();
    const { user, profile } = await inviteUser({
      project,
      email,
      password,
      sendEmail: false,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      scope: 'project',
    });

    // User Super Admin to call operation
    const { accessToken: superAdminToken } = await getSuperAdminTestProject();

    const newEmail = `user+${randomUUID()}@example.com`;
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + superAdminToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('X-Medplum', 'extended')
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: newEmail },
          { name: 'updateProfileTelecom', valueBoolean: true },
          { name: 'skipEmailVerification', valueBoolean: true },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    const updated = res.body as User;

    expect(updated.email).toStrictEqual(newEmail);

    const practitioner = await repo.readResource<Practitioner>('Practitioner', profile.id);
    expect(practitioner.telecom).toStrictEqual(
      expect.arrayContaining<ContactPoint>([
        { use: 'old', system: 'email', value: email },
        { use: 'work', system: 'email', value: newEmail },
      ])
    );
  });

  test('Sends verification email by default', async () => {
    const user = await inviteTestUser();
    const login = await repo.getSystemRepo().createResource<Login>({
      resourceType: 'Login',
      user: createReference(user),
      authMethod: 'password',
      authTime: new Date().toISOString(),
    });
    const newEmail = `user+${randomUUID()}@example.com`;
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'email', valueString: newEmail }],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    expect((res.body as User).emailVerified).toBe(false);

    const securityRequest = await findSecurityRequest(user, 'verify-email');
    expect(securityRequest).toBeDefined();
    expect(securityRequest?.used).toBeFalsy();
    expect((await findSecurityRequest(user, 'invite'))?.used).toBe(true);
    expect((await repo.getSystemRepo().readResource<Login>('Login', login.id)).revoked).toBe(true);

    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);
    const input = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    expect(input.Destination?.ToAddresses).toStrictEqual([newEmail]);
  });

  test('Reports a send failure after the email is updated', async () => {
    mockSESv2Client.on(SendEmailCommand).rejects(new Error('SES unavailable'));
    const user = await inviteTestUser();
    const newEmail = `user+${randomUUID()}@example.com`;
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'email', valueString: newEmail }],
      } satisfies Parameters);
    expect(res).toHaveStatus(500);
    expect(res.body.issue[0].details.text).toBe('Email updated, but the verification email could not be sent');

    expect((await repo.readResource<User>('User', user.id)).email).toBe(newEmail);
    expect((await findSecurityRequest(user, 'verify-email'))?.used).toBeFalsy();
  });

  test('Creates verification request without sending email when sendEmail is false', async () => {
    const user = await inviteTestUser();
    const newEmail = `user+${randomUUID()}@example.com`;
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: newEmail },
          { name: 'sendEmail', valueBoolean: false },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    expect((res.body as User).emailVerified).toBe(false);

    const securityRequest = await findSecurityRequest(user, 'verify-email');
    expect(securityRequest).toBeDefined();
    expect(securityRequest?.used).toBeFalsy();

    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  test('Skips verification request entirely when skipEmailVerification is true', async () => {
    const user = await inviteTestUser();
    const res = await request(app)
      .post(`/fhir/R4/User/${user.id}/$update-email`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'email', valueString: `user+${randomUUID()}@example.com` },
          { name: 'skipEmailVerification', valueBoolean: true },
          { name: 'sendEmail', valueBoolean: false },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);

    expect(await findSecurityRequest(user, 'verify-email')).toBeUndefined();
    expect((await findSecurityRequest(user, 'invite'))?.used).toBe(true);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
  });

  describe('Security requests and an email change', () => {
    async function updateEmail(user: WithId<User>): Promise<request.Response> {
      return request(app)
        .post(`/fhir/R4/User/${user.id}/$update-email`)
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Parameters',
          parameter: [
            { name: 'email', valueString: `user+${randomUUID()}@example.com` },
            { name: 'skipEmailVerification', valueBoolean: true },
          ],
        } satisfies Parameters);
    }

    async function expectNoOpenRequests(user: WithId<User>): Promise<void> {
      const requests = await getGlobalSystemRepo().searchResources<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        filters: [{ code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) }],
      });
      expect(requests.every((r) => r.used)).toBe(true);
    }

    test('No request from a copy of the User read before the change', async () => {
      const user = await inviteTestUser();
      expect(await updateEmail(user)).toHaveStatus(200);

      // This copy still has the previous address
      await expect(resetPassword(getGlobalSystemRepo(), user, 'reset')).rejects.toThrow('User changed');
      await expect(verifyEmail(getGlobalSystemRepo(), user)).rejects.toThrow('User changed');
      await expectNoOpenRequests(user);
    });

    test('Public reset route answers as for an unknown address', async () => {
      const user = await inviteTestUser();
      expect(await updateEmail(user)).toHaveStatus(200);

      // The route's lookup returns the copy read before the change
      const searchOneSpy = vi.spyOn(Repository.prototype, 'searchOne').mockResolvedValueOnce(user);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => mockFetchJson({ success: true }));
      try {
        const res = await request(app)
          .post('/auth/resetpassword')
          .type('json')
          .send({ email: user.email, projectId: project.id, recaptchaToken: 'xyz' });
        expect(res).toHaveStatus(200);
        expect(searchOneSpy).toHaveBeenCalled();
      } finally {
        searchOneSpy.mockRestore();
        fetchSpy.mockRestore();
      }
      await expectNoOpenRequests(user);
      expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
    });

    test('Concurrent email change and password reset', async () => {
      // The two run concurrently, so a single round does not always interleave them
      for (let i = 0; i < 5; i++) {
        const user = await inviteTestUser();
        const [updateRes, resetResult] = await Promise.allSettled([
          updateEmail(user),
          resetPassword(getGlobalSystemRepo(), user, 'reset'),
        ]);
        expect(updateRes.status === 'fulfilled' && updateRes.value.status).toBe(200);
        // Either the link was created first and retired by the change, or it was refused
        if (resetResult.status === 'rejected') {
          expect(resetResult.reason).toBeInstanceOf(OperationOutcomeError);
        }
        await expectNoOpenRequests(user);
      }
    });
  });
});

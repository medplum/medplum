// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import type { WithId } from '@medplum/core';
import { allOk, badRequest, createReference, getReferenceString, OAuthGrantType } from '@medplum/core';
import type { ClientApplication, Login, Project, ProjectMembership, Reference, User } from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import { randomUUID } from 'crypto';
import express from 'express';
import type { ParsedMail } from 'mailparser';
import { simpleParser } from 'mailparser';
import { setTimeout as sleep } from 'node:timers/promises';
import { authenticator } from 'otplib';
import request from 'supertest';
import { inviteUser } from '../admin/invite';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { MFA_LOGIN_ATTEMPT_LIMIT, MFA_LOGIN_EXPIRATION_MS, MFA_USER_ATTEMPT_LIMIT } from '../constants';
import { getDefaultAccessPolicy } from '../fhir/default-access-policies';
import { getGlobalSystemRepo } from '../fhir/repo';
import { rotateLoginRefreshSecret } from '../oauth/token';
import { getRateLimitRedis } from '../redis';
import { addTestUser, createTestProject, withTestContext } from '../test.setup';
import { verifyConnectedFactor } from './mfa';
import { registerNew } from './register';
import {
  bcryptHashPassword,
  clearMfaEmailCode,
  clearTotpEnrollmentSecret,
  getEnrolledMfaMethods,
  sendMfaEmailCode,
} from './utils';

const { mockCreateTransport } = vi.hoisted(() => ({
  mockCreateTransport: vi.fn(() => ({ sendMail: vi.fn().mockResolvedValue({ messageId: '123' }) })),
}));

vi.mock('nodemailer', () => ({
  createTransport: mockCreateTransport,
  default: { createTransport: mockCreateTransport },
}));

const app = express();

let mockSESv2Client: AwsClientStub<SESv2Client>;

/**
 * Sets a string entry in `Project.setting`, replacing any existing entry of the same name.
 * @param project - The project to update.
 * @param name - The setting name.
 * @param valueString - The setting value.
 */
async function setProjectSetting(project: WithId<Project>, name: string, valueString: string): Promise<void> {
  const systemRepo = getGlobalSystemRepo();
  await withTestContext(async () => {
    // Read the current project so successive calls compose rather than clobber.
    const current = await systemRepo.readResource<Project>('Project', project.id);
    await systemRepo.updateResource<Project>({
      ...current,
      setting: [...(current.setting?.filter((s) => s.name !== name) ?? []), { name, valueString }],
    });
  });
}

/**
 * Sets the `allowedMfaMethods` project setting so email-based MFA enrollment is offered.
 * @param project - The project to update.
 * @param value - The comma-delimited list of allowed methods.
 */
async function setAllowedMfaMethods(project: WithId<Project>, value: string): Promise<void> {
  await setProjectSetting(project, 'allowedMfaMethods', value);
}

/**
 * Configures the project to send its email through its own SMTP relay.
 * @param project - The project to update.
 */
async function setProjectSmtp(project: WithId<Project>): Promise<void> {
  await withTestContext(async () => {
    const systemRepo = getGlobalSystemRepo();
    const current = await systemRepo.readResource<Project>('Project', project.id);
    await systemRepo.updateResource<Project>({
      ...current,
      secret: [
        { name: 'smtpHost', valueString: 'smtp.project.example.com' },
        { name: 'smtpPort', valueInteger: 587 },
        { name: 'smtpUsername', valueString: 'projectuser' },
        { name: 'smtpPassword', valueString: 'projectpass' },
        { name: 'smtpFromAddress', valueString: 'support@project.example.com' },
      ],
    });
  });
}

/**
 * Parses the most recently sent email.
 * @returns The parsed message.
 */
async function getLastEmail(): Promise<ParsedMail> {
  const calls = mockSESv2Client.commandCalls(SendEmailCommand);
  const args = calls[calls.length - 1].args[0].input;
  return simpleParser(args.Content?.Raw?.Data as Buffer);
}

/**
 * Extracts the 6-digit verification code from the most recent MFA email.
 * @returns The verification code emailed to the user.
 */
async function getCodeFromEmail(): Promise<string> {
  const parsed = await getLastEmail();
  const match = /\b(\d{6})\b/.exec(parsed.text as string);
  if (!match) {
    throw new Error('No verification code found in email: ' + parsed.text);
  }
  return match[1];
}

/**
 * Reads the issuer and account label that an authenticator app would display for
 * an enrollment URI. otplib formats the label as `<issuer>:<accountName>`.
 * @param enrollUri - The `otpauth://` enrollment URI.
 * @returns The issuer and account label.
 */
function parseEnrollUriLabels(enrollUri: string): { issuer: string | null; label: string } {
  const url = new URL(enrollUri);
  return { issuer: url.searchParams.get('issuer'), label: decodeURIComponent(url.pathname).replace(/^\//, '') };
}

/**
 * Emails a verification code to the authenticated user via `/send-email-challenge`.
 * @param accessToken - The user's access token.
 * @returns The emailed code.
 */
async function requestEmailCode(accessToken: string): Promise<string> {
  const challenge = await request(app)
    .post('/auth/mfa/send-email-challenge')
    .set('Authorization', `Bearer ${accessToken}`)
    .type('json')
    .send({});
  if (challenge.status !== 200) {
    throw new Error('Failed to send verification email: ' + JSON.stringify(challenge.body));
  }
  return getCodeFromEmail();
}

/**
 * Enrolls the authenticated user in email-based MFA via the reverification flow:
 * requests an emailed code, reads it, and submits it to `/enroll`. Mirrors how
 * the Security page enrolls email MFA, where the user must prove control of
 * their email before the factor is added.
 * @param accessToken - The user's access token.
 * @param enrolledFactorToken - A code from an enrolled method, required when the user already has MFA.
 */
async function enrollEmailMfa(accessToken: string, enrolledFactorToken?: string): Promise<void> {
  const code = await requestEmailCode(accessToken);
  const res = await request(app)
    .post('/auth/mfa/enroll')
    .set('Authorization', `Bearer ${accessToken}`)
    .type('json')
    .send({ method: 'email', token: code, enrolledFactorToken });
  if (res.status !== 200) {
    throw new Error('Failed to enroll in email MFA: ' + JSON.stringify(res.body));
  }
}

/**
 * Returns an authenticator code for the previous time step. The default window still accepts it,
 * and spending it leaves the current code free for a later step of the test.
 * The code leaves the window when the next step starts, so near the end of a step this waits for
 * the next one, leaving the caller time to use the code.
 * @param secret - The authenticator secret.
 * @returns The authenticator code.
 */
async function previousTotpCode(secret: string): Promise<string> {
  const remainingMs = 30_000 - (Date.now() % 30_000);
  if (remainingMs < 2_000) {
    await sleep(remainingMs);
  }
  return authenticator.clone({ epoch: Date.now() - 30_000 }).generate(secret);
}

/**
 * Enrolls the authenticated user in TOTP MFA.
 * @param accessToken - The user's access token.
 * @returns The TOTP secret.
 */
async function enrollTotpMfa(accessToken: string): Promise<string> {
  const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
  const secret = new URL(status.body.enrollUri).searchParams.get('secret') as string;
  await request(app)
    .post('/auth/mfa/enroll')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ token: authenticator.generate(secret) })
    .expect(200);
  return secret;
}

describe('MFA', () => {
  beforeAll(async () => {
    mockSESv2Client = mockClient(SESv2Client);
    mockSESv2Client.on(SendEmailCommand).resolves({ MessageId: 'ID_TEST_123' });

    const config = await loadTestConfig();
    config.emailProvider = 'awsses';
    await initApp(app, config);
  });

  afterAll(async () => {
    mockSESv2Client.restore();
    await shutdownApp();
  });

  beforeEach(() => {
    mockSESv2Client.reset();
    mockSESv2Client.on(SendEmailCommand).resolves({ MessageId: 'ID_TEST_123' });
  });

  describe('Requires a user login', () => {
    let client: WithId<ClientApplication>;
    let profileReference: string;
    let membership: WithId<ProjectMembership>;

    beforeAll(async () => {
      const testProject = await withTestContext(() =>
        createTestProject({ withClient: true, membership: { admin: true } })
      );
      client = testProject.client;
      profileReference = getReferenceString((await withTestContext(() => addTestUser(testProject.project))).profile);

      // A project member who also has their own project
      const email = `user${randomUUID()}@example.com`;
      ({ membership } = await withTestContext(async () => {
        await registerNew({
          firstName: 'Other',
          lastName: 'User',
          projectName: 'Other Project',
          email,
          password: randomUUID(),
        });
        return inviteUser({
          project: testProject.project,
          resourceType: 'Practitioner',
          firstName: 'Other',
          lastName: 'User',
          email,
          sendEmail: false,
        });
      }));
    });

    test.each([
      ['GET', '/auth/mfa/status', {}, 403],
      ['POST', '/auth/mfa/enroll', {}, 403],
      ['POST', '/auth/mfa/send-email-challenge', {}, 403],
      ['POST', '/auth/mfa/disable', {}, 403],
      ['POST', '/auth/changepassword', { oldPassword: 'old-password', newPassword: 'new-password-123' }, 403],
      ['POST', '/auth/revoke', { loginId: randomUUID() }, 404],
    ])('%s %s requires a user login', async (method, url, body, issuedTokenStatus) => {
      const basicAuth = 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64');
      const send = (): request.Test =>
        method === 'GET' ? request(app).get(url) : request(app).post(url).type('json').send(body);

      const res1 = await send().set('Authorization', basicAuth).set('X-Medplum-On-Behalf-Of', profileReference);
      expect(res1).toHaveStatus(403);

      // Token issued by the project for a user who also has their own project
      const res2 = await request(app)
        .post('/auth/preauthorize')
        .set('Authorization', basicAuth)
        .set('X-Medplum-On-Behalf-Of', getReferenceString(membership))
        .type('json')
        .send({ clientId: client.id });
      expect(res2).toHaveStatus(200);
      const res3 = await request(app).post('/oauth2/token').type('form').send({
        grant_type: OAuthGrantType.PreAuthorizedCode,
        client_id: client.id,
        'pre-authorized_code': res2.body.preAuthorizedCode,
      });
      expect(res3).toHaveStatus(200);

      const res4 = await send().set('Authorization', `Bearer ${res3.body.access_token}`);
      expect(res4).toHaveStatus(issuedTokenStatus);
      expect(res4.body.enrollUri).toBeUndefined();
    });
  });

  test('Status requires a login in the project that owns the user', async () => {
    const { project: ownerProject, client: ownerClient } = await withTestContext(() =>
      createTestProject({ withClient: true, membership: { admin: true } })
    );
    const { user, membership: ownerMembership } = await withTestContext(() =>
      inviteUser({
        project: ownerProject,
        resourceType: 'Patient',
        firstName: 'Scoped',
        lastName: 'User',
        email: `user${randomUUID()}@example.com`,
        sendEmail: false,
      })
    );
    expect(user.project?.reference).toBe(getReferenceString(ownerProject));

    const { project, client } = await withTestContext(() =>
      createTestProject({ withClient: true, membership: { admin: true } })
    );
    const { profile } = await withTestContext(() => addTestUser(project));
    const membership = await withTestContext(() =>
      getGlobalSystemRepo().createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        accessPolicy: getDefaultAccessPolicy(project, 'Admin'),
        project: createReference(project),
        user: createReference(user),
        profile: createReference(profile),
      })
    );

    const getMfaStatus = async (
      issuer: WithId<ClientApplication>,
      target: WithId<ProjectMembership>
    ): Promise<request.Response> => {
      const res1 = await request(app)
        .post('/auth/preauthorize')
        .set('Authorization', 'Basic ' + Buffer.from(issuer.id + ':' + issuer.secret).toString('base64'))
        .set('X-Medplum-On-Behalf-Of', getReferenceString(target))
        .type('json')
        .send({ clientId: issuer.id });
      expect(res1).toHaveStatus(200);
      const res2 = await request(app).post('/oauth2/token').type('form').send({
        grant_type: OAuthGrantType.PreAuthorizedCode,
        client_id: issuer.id,
        'pre-authorized_code': res1.body.preAuthorizedCode,
      });
      expect(res2).toHaveStatus(200);
      return request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${res2.body.access_token}`);
    };

    const res1 = await getMfaStatus(client, membership);
    expect(res1).toHaveStatus(403);
    expect(res1.body.email).toBeUndefined();

    const res2 = await getMfaStatus(ownerClient, ownerMembership);
    expect(res2).toHaveStatus(200);
  });

  test('Status requires the membership user to match the login user', async () => {
    const { project } = await withTestContext(() => createTestProject());
    const { accessToken, membership } = await withTestContext(() => addTestUser(project));
    const { user: other } = await withTestContext(() =>
      inviteUser({
        project,
        resourceType: 'Practitioner',
        firstName: 'Other',
        lastName: 'User',
        email: `other${randomUUID()}@example.com`,
        sendEmail: false,
      })
    );
    await withTestContext(() =>
      getGlobalSystemRepo().updateResource<ProjectMembership>({ ...membership, user: createReference(other) })
    );

    const res = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res).toHaveStatus(403);
    expect(res.body.email).toBeUndefined();
  });

  test('Login with SMART resource scopes cannot read status', async () => {
    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Smart',
        lastName: 'Scoped',
        projectName: 'Smart Scoped Project',
        email: `smart${randomUUID()}@example.com`,
        password: 'password!@#',
        scope: 'openid user/Observation.rs',
      })
    );

    const res = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res).toHaveStatus(403);
    expect(res.body.enrollUri).toBeUndefined();
  });

  test('Login without SMART resource scopes can read status', async () => {
    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Smart',
        lastName: 'Unscoped',
        projectName: 'Smart Unscoped Project',
        email: `smart${randomUUID()}@example.com`,
        password: 'password!@#',
        scope: 'openid profile email fhirUser launch/patient offline_access',
      })
    );

    const res = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res).toHaveStatus(200);
    expect(res.body.enrollUri).toBeDefined();
  });

  test('SMART app login cannot read MFA status', async () => {
    const email = `smart${randomUUID()}@example.com`;
    const password = 'password!@#';

    // User enrolls in TOTP from their own session
    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Smart',
        lastName: 'Scoped',
        projectName: 'Smart Project',
        email,
        password,
      })
    );
    const secret = await enrollTotpMfa(accessToken);

    // The user is also a member of a project with a SMART app
    const { project: smartAppProject, client } = await withTestContext(() => createTestProject({ withClient: true }));
    await withTestContext(() =>
      inviteUser({
        project: smartAppProject,
        email,
        resourceType: 'Practitioner',
        firstName: 'Smart',
        lastName: 'Scoped',
        sendEmail: false,
      })
    );

    // User signs in to the SMART app with a narrow resource scope
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid user/Observation.rs',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.mfaRequired).toBe(true);

    const res2 = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: res1.body.login, token: authenticator.generate(secret) });
    expect(res2).toHaveStatus(200);
    expect(res2.body.code).toBeDefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: client.id,
      code: res2.body.code,
      code_verifier: 'xyz',
    });
    expect(res3).toHaveStatus(200);
    const scopedToken = res3.body.access_token as string;

    // The scoped token works for the granted FHIR resources
    const res4 = await request(app).get('/fhir/R4/Observation').set('Authorization', `Bearer ${scopedToken}`);
    expect(res4).toHaveStatus(200);

    // The scoped token cannot read MFA status
    const res5 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${scopedToken}`);
    expect(res5).toHaveStatus(403);
    expect(res5.body.enrollUri).toBeUndefined();

    // The scoped token does not see account security details
    const res6 = await request(app).get('/auth/me').set('Authorization', `Bearer ${scopedToken}`);
    expect(res6).toHaveStatus(200);
    expect(res6.body.profile).toBeDefined();
    expect(res6.body.security).toBeUndefined();

    // The user's own session can still read MFA status
    const res7 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res7).toHaveStatus(200);
    expect(res7.body.enrolled).toBe(true);
  });

  test('Enroll end-to-end', async () => {
    const email = `alex${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        projectName: 'Hamilton Project',
        email,
        password,
        remoteAddress: '5.5.5.5',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/107.0.0.0',
      })
    );

    // Try to enroll before ever getting status, should fail
    const res1 = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: authenticator.generate('1234567890') });
    expect(res1).toHaveStatus(400);
    expect(res1.body.issue[0].details.text).toBe('Secret not found');

    // Start new login
    const res2 = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      scope: 'openid',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.login).toBeDefined();

    // Try to verify before enrolling, should fail
    const res3 = await request(app)
      .post('/auth/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res2.body.login, token: authenticator.generate('1234567890') });
    expect(res3).toHaveStatus(400);
    expect(res3.body.issue[0].details.text).toBe('User not enrolled in MFA');

    // Get MFA status, should be disabled
    const res4 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res4).toHaveStatus(200);
    expect(res4.body).toBeDefined();
    expect(res4.body.enrolled).toBe(false);
    expect(res4.body.enrollUri).toBeDefined();

    const secret = new URL(res4.body.enrollUri).searchParams.get('secret') as string;

    // Get MFA status again, should be the same enroll URI
    const res5 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res5).toHaveStatus(200);
    expect(res5.body).toBeDefined();
    expect(res5.body.enrollUri).toBe(res4.body.enrollUri);

    // Try to enroll with invalid token, should fail
    const res6 = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: '1234567890' });
    expect(res6).toHaveStatus(400);
    expect(res6.body.issue[0].details.text).toBe('Invalid token');

    // Enroll MFA
    const res7 = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: authenticator.generate(secret) });
    expect(res7).toHaveStatus(200);

    // Try to enroll again, should fail
    const res8 = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: authenticator.generate(secret) });
    expect(res8).toHaveStatus(400);
    expect(res8.body.issue[0].details.text).toBe('Already enrolled');

    // Get MFA status, should be enrolled
    const res9 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res9).toHaveStatus(200);
    expect(res9.body).toBeDefined();
    expect(res9.body.enrolled).toBe(true);

    // Start new login
    const res10 = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      scope: 'openid',
    });
    expect(res10).toHaveStatus(200);
    expect(res10.body.login).toBeDefined();
    expect(res10.body.code).not.toBeDefined();

    // Verify without token, should fail
    const res11 = await request(app)
      .post('/auth/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res10.body.login, token: '' });
    expect(res11).toHaveStatus(400);
    expect(res11.body.issue[0].details.text).toBe('Missing token');

    // Verify with invalid token, should fail
    const res12 = await request(app)
      .post('/auth/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res10.body.login, token: '1234567890' });
    expect(res12).toHaveStatus(400);
    expect(res12.body.issue[0].details.text).toBe('Invalid MFA token');

    // Verify MFA success
    const res13 = await request(app)
      .post('/auth/mfa/verify')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ login: res10.body.login, token: authenticator.generate(secret) });
    expect(res13).toHaveStatus(200);
    expect(res13.body.login).toBeDefined();
    expect(res13.body.code).toBeDefined();
  });

  test('Authenticator code is single-use', async () => {
    const email = `replay-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken, user } = await withTestContext(() =>
      registerNew({ firstName: 'Replay', lastName: 'MFA', projectName: `Replay ${randomUUID()}`, email, password })
    );
    const secret = await enrollTotpMfa(accessToken);

    // Codes for this time step and the next, both accepted by the default window of 1 step
    const now = Date.now();
    const token = authenticator.clone({ epoch: now }).generate(secret);
    const nextToken = authenticator.clone({ epoch: now + 30_000 }).generate(secret);

    const login1 = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login1).toHaveStatus(200);
    const verify1 = await request(app).post('/auth/mfa/verify').type('json').send({ login: login1.body.login, token });
    expect(verify1).toHaveStatus(200);
    expect(verify1.body.code).toBeDefined();

    const login2 = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login2).toHaveStatus(200);
    const verify2 = await request(app).post('/auth/mfa/verify').type('json').send({ login: login2.body.login, token });
    expect(verify2).toHaveStatus(400);
    expect(verify2.body).toMatchObject(badRequest('Invalid MFA token'));

    // Remembered for longer than the 3 steps the default window accepts it, to allow for clock skew
    const ttl = await getRateLimitRedis().pttl(`medplum:mfa:{${user.id}}:totp:${token}`);
    expect(ttl).toBeGreaterThan(3 * 30_000);
    expect(ttl).toBeLessThanOrEqual(4 * 30_000);

    const disable = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token });
    expect(disable).toHaveStatus(400);
    expect(disable.body).toMatchObject(badRequest('Invalid token'));

    const verify3 = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: login2.body.login, token: nextToken });
    expect(verify3).toHaveStatus(200);
    expect(verify3.body.code).toBeDefined();
  });

  test('Rejects an expired MFA login', async () => {
    const email = `expired-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken } = await withTestContext(() =>
      registerNew({ firstName: 'Expired', lastName: 'MFA', projectName: `Expired ${randomUUID()}`, email, password })
    );
    const secret = await enrollTotpMfa(accessToken);

    const loginRes = await request(app).post('/auth/login').send({ email, password, scope: 'openid' });
    await withTestContext(async () => {
      const systemRepo = getGlobalSystemRepo();
      const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);
      await systemRepo.updateResource<Login>({
        ...login,
        authTime: new Date(Date.now() - MFA_LOGIN_EXPIRATION_MS).toISOString(),
      });
    });

    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .send({ login: loginRes.body.login, token: authenticator.generate(secret) });
    expect(verifyRes).toHaveStatus(400);
    expect(verifyRes.body).toMatchObject(badRequest('Login expired'));
  });

  test('Revokes a login after five failed MFA attempts', async () => {
    const email = `limited-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken } = await withTestContext(() =>
      registerNew({ firstName: 'Limited', lastName: 'MFA', projectName: `Limited ${randomUUID()}`, email, password })
    );
    await enrollTotpMfa(accessToken);
    const loginRes = await request(app).post('/auth/login').send({ email, password, scope: 'openid' });

    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/auth/mfa/verify')
        .send({ login: loginRes.body.login, token: 'INVALID_TOKEN' });
      expect(res).toHaveStatus(400);
    }

    const login = await getGlobalSystemRepo().readResource<Login>('Login', loginRes.body.login);
    expect(login.revoked).toBe(true);
  });

  test("Limits MFA failures across a user's logins", async () => {
    const email = `user-limited-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'User Limited',
        lastName: 'MFA',
        projectName: `User Limited ${randomUUID()}`,
        email,
        password,
      })
    );
    await enrollTotpMfa(accessToken);

    for (let i = 0; i < MFA_USER_ATTEMPT_LIMIT; i++) {
      const loginRes = await request(app).post('/auth/login').send({ email, password, scope: 'openid' });
      const res = await request(app)
        .post('/auth/mfa/verify')
        .send({ login: loginRes.body.login, token: 'INVALID_TOKEN' });
      expect(res).toHaveStatus(400);
    }

    const loginRes = await request(app).post('/auth/login').send({ email, password, scope: 'openid' });
    const blocked = await request(app)
      .post('/auth/mfa/verify')
      .send({ login: loginRes.body.login, token: 'INVALID_TOKEN' });
    expect(blocked).toHaveStatus(429);
  });

  test('Disable end-to-end', async () => {
    const email = `alex${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alexander',
        lastName: 'The Great',
        projectName: 'Macedonian Project',
        email,
        password,
        remoteAddress: '5.5.5.5',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/107.0.0.0',
      })
    );

    // Call disable while not enrolled yet and before status, should error
    const res1 = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({
        token: '123',
      });
    expect(res1).toHaveStatus(400);
    expect(res1.body).toMatchObject(badRequest('User not enrolled in MFA'));

    // Get status; should not be enrolled and should get a secret
    const res2 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res2).toHaveStatus(200);
    expect(res2.body.enrolled).toBe(false);
    expect(res2.body).toBeDefined();
    expect(res2.body.enrollUri).toBeDefined();

    // Start new login
    const res3 = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      scope: 'openid',
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.login).toBeDefined();

    // Get MFA status, should be disabled
    const res4 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res4).toHaveStatus(200);
    expect(res4.body).toBeDefined();
    expect(res4.body.enrolled).toBe(false);
    expect(res4.body.enrollUri).toBeDefined();

    const secret = new URL(res4.body.enrollUri).searchParams.get('secret') as string;

    // Enroll MFA
    const res5 = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: authenticator.generate(secret) });
    expect(res5).toHaveStatus(200);

    // Call disable without token, should fail
    const res6 = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json');
    expect(res6).toHaveStatus(400);
    expect(res6.body).toMatchObject(badRequest('Missing token'));

    // Call disable with invalid token, should fail
    const res7 = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: 'invalid' });
    expect(res7).toHaveStatus(400);
    expect(res7.body).toMatchObject(badRequest('Invalid token'));

    // Call disable with token, should succeed
    const res8 = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: authenticator.generate(secret) });
    expect(res8).toHaveStatus(200);
    expect(res8.body).toMatchObject(allOk);

    // Get status should not be enrolled and should have a new secret
    const res9 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(res9).toHaveStatus(200);
    expect(res9.body.enrolled).toBe(false);
    expect(res9.body).toBeDefined();
    expect(res9.body.enrollUri).not.toBe(res4.body.enrollUri);

    const secret2 = new URL(res9.body.enrollUri).searchParams.get('secret') as string;

    // Call disable while no longer enrolled, should error
    const res10 = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({
        token: authenticator.generate(secret2),
      });
    expect(res10).toHaveStatus(400);
    expect(res10.body).toMatchObject(badRequest('User not enrolled in MFA'));
  });

  test('Email MFA not allowed by project', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Disabled',
        projectName: `Email MFA Disabled ${randomUUID()}`,
        email,
        password,
      })
    );

    // Project has no allowedMfaMethods setting, so only TOTP is allowed
    const res = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email' });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('MFA method not allowed'));
  });

  test('Email MFA enroll and login end-to-end', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'User',
        projectName: `Email MFA Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');

    // Status should advertise email as an allowed (but not yet enrolled) method
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(statusRes).toHaveStatus(200);
    expect(statusRes.body.enrolled).toBe(false);
    expect(statusRes.body.allowedMethods).toEqual(expect.arrayContaining(['totp', 'email']));

    // Enroll in email-based MFA (requires reverifying the email via a code)
    await enrollEmailMfa(accessToken);

    // Status should now report email enrollment
    const status2 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status2).toHaveStatus(200);
    expect(status2.body.enrolled).toBe(true);
    expect(status2.body.enrolledMethods).toEqual(['email']);

    // Logging in should require MFA and email a verification code automatically
    mockSESv2Client.resetHistory();
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes).toHaveStatus(200);
    expect(loginRes.body.login).toBeDefined();
    expect(loginRes.body.code).not.toBeDefined();
    expect(loginRes.body.mfaRequired).toBe(true);
    expect(loginRes.body.mfaMethods).toEqual(['email']);
    expect(loginRes.body.email).toBe(email);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const code = await getCodeFromEmail();
    expect(code).toMatch(/^\d{6}$/);

    // A wrong code should fail
    const badVerify = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: '000000' === code ? '111111' : '000000' });
    expect(badVerify).toHaveStatus(400);

    // Verifying with the emailed code completes the login
    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: code });
    expect(verifyRes).toHaveStatus(200);
    expect(verifyRes.body.code).toBeDefined();
  });

  test('Enrolling in email MFA requires reverifying the email', async () => {
    const email = `email-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Reverify',
        projectName: `Email Reverify Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');

    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const current = await systemRepo.readResource<User>('User', user.id);
      await systemRepo.updateResource<User>({ ...current, emailVerified: false });
    });

    // Enrolling without a code is rejected
    const noToken = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email' });
    expect(noToken).toHaveStatus(400);
    expect(noToken.body).toMatchObject(badRequest('Missing token'));

    // Request the verification code, but try to enroll with the wrong one
    const challengeRes = await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(challengeRes).toHaveStatus(200);
    const code = await getCodeFromEmail();

    const wrongToken = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: '000000' === code ? '111111' : '000000' });
    expect(wrongToken).toHaveStatus(400);
    expect(wrongToken.body).toMatchObject(badRequest('Invalid token'));

    // The user is still not enrolled or email-verified
    const status1 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status1.body.enrolled).toBe(false);
    const userBefore = await systemRepo.readResource<User>('User', user.id);
    expect(userBefore.emailVerified).toBeFalsy();

    // The correct emailed code enrolls the user and reverifies their email
    const enrollRes = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: code });
    expect(enrollRes).toHaveStatus(200);
    expect(enrollRes.body).toMatchObject(allOk);

    const status2 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status2.body.enrolled).toBe(true);
    expect(status2.body.enrolledMethods).toEqual(['email']);

    const userAfter = await systemRepo.readResource<User>('User', user.id);
    expect(userAfter.emailVerified).toBe(true);

    // A second enrollment attempt is rejected because email is now enrolled
    const reuse = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: code });
    expect(reuse).toHaveStatus(400);
    expect(reuse.body).toMatchObject(badRequest('Already enrolled'));
  });

  // Regression: the email-MFA challenge code is stored on `Login.emailMfa`, set
  // by `/send-email-challenge` and read by `/enroll`. While the user reads the
  // email and types the code, the client's access token can be refreshed, which
  // rotates the login's refresh secret. A refresh whose read predated the
  // challenge used to write back a stale `{ ...login }` and drop `emailMfa`,
  // making the later `/enroll` fail with a spurious "Invalid token". The
  // rotation must re-read the login so a concurrent challenge code survives.
  test('Email MFA enrollment survives a concurrent refresh-secret rotation', async () => {
    const email = `email-rotate${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project, login } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Rotate',
        projectName: `Email Rotate Project ${randomUUID()}`,
        email,
        password,
      })
    );
    await setAllowedMfaMethods(project, 'totp,email');

    // `login` is the session login as it existed before any challenge — exactly
    // the stale snapshot an in-flight token refresh would have read.
    const staleLogin = login;

    // User clicks "Add email-based MFA": the challenge code lands on the login.
    const challengeRes = await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(challengeRes).toHaveStatus(200);
    const code = await getCodeFromEmail();

    // ...meanwhile the access token refreshes, rotating the refresh secret from
    // the stale snapshot. The rotation must not clobber the freshly-set code.
    const rotated = await withTestContext(() =>
      rotateLoginRefreshSecret(staleLogin, staleLogin.refreshSecret as string, {
        remoteAddress: '5.5.5.5',
        userAgent: 'vitest',
      })
    );
    expect(rotated?.refreshSecret).toBeDefined();
    expect(rotated?.refreshSecret).not.toBe(staleLogin.refreshSecret);
    expect(rotated?.emailMfa).toBeDefined();

    // The user submits the emailed code and enrollment completes.
    const enrollRes = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: code });
    expect(enrollRes).toHaveStatus(200);
    expect(enrollRes.body).toMatchObject(allOk);
  });

  // The reverse of the test above: the email-MFA writes must not write back a
  // stale login either, which would restore a superseded refresh secret and
  // make the client's next refresh look like token reuse.
  test('Email MFA writes do not revert a concurrent refresh-secret rotation', async () => {
    const { user, project, login } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Stale',
        projectName: `Email Stale Project ${randomUUID()}`,
        email: `email-stale${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const systemRepo = getGlobalSystemRepo();

    // Sending a code from a snapshot that predates a rotation keeps the rotated secret
    const rotated = await withTestContext(() => rotateLoginRefreshSecret(login, login.refreshSecret as string));
    expect(rotated?.refreshSecret).toBeDefined();
    await withTestContext(() => sendMfaEmailCode(login, user, project));

    const afterSend = await systemRepo.readResource<Login>('Login', login.id);
    expect(afterSend.emailMfa).toBeDefined();
    expect(afterSend.refreshSecret).toStrictEqual(rotated?.refreshSecret);

    // Clearing the code from a snapshot that predates a rotation keeps the rotated secret
    const rotatedAgain = await withTestContext(() =>
      rotateLoginRefreshSecret(afterSend, afterSend.refreshSecret as string)
    );
    await withTestContext(() => clearMfaEmailCode(afterSend));

    const afterClear = await systemRepo.readResource<Login>('Login', login.id);
    expect(afterClear.emailMfa).toBeUndefined();
    expect(afterClear.refreshSecret).toStrictEqual(rotatedAgain?.refreshSecret);
    expect(afterClear.previousRefreshSecret).toStrictEqual(rotated?.refreshSecret);
  });

  test('Verifying email code marks the user emailVerified', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Verified',
        projectName: `Email Verified Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'email');
    await enrollEmailMfa(accessToken);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const systemRepo = getGlobalSystemRepo();
    const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);

    // Enrolling already reverified the email, so clear the flag to isolate the
    // login-verify path: entering the emailed code at sign-in must (re)set it.
    await withTestContext(async () => {
      const current = await systemRepo.readReference<User>(login.user as Reference<User>);
      await systemRepo.updateResource<User>({ ...current, emailVerified: false });
    });
    const userBefore = await systemRepo.readReference<User>(login.user as Reference<User>);
    expect(userBefore.emailVerified).toBeFalsy();

    const code = await getCodeFromEmail();
    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: code });
    expect(verifyRes).toHaveStatus(200);
    expect(verifyRes.body.code).toBeDefined();

    // Entering the emailed code proves the user controls the email address
    const userAfter = await systemRepo.readReference<User>(login.user as Reference<User>);
    expect(userAfter.emailVerified).toBe(true);
  });

  test('Expired email code is rejected', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Expired',
        projectName: `Email Expired Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'email');
    await enrollEmailMfa(accessToken);

    // Login emails a verification code automatically
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);
    const code = await getCodeFromEmail();

    // Force the code to be expired
    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);
      await systemRepo.updateResource<Login>({
        ...login,
        emailMfa: { ...login.emailMfa, expiresAt: new Date(Date.now() - 1000).toISOString() } as Login['emailMfa'],
      });
    });

    // Even the correct code is rejected once expired
    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: code });
    expect(verifyRes).toHaveStatus(400);
    expect(verifyRes.body).toMatchObject(badRequest('MFA code expired'));
  });

  test('Enroll in both TOTP and email; login defaults to TOTP with email fallback', async () => {
    const email = `both-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Both',
        lastName: 'Methods',
        projectName: `Both MFA Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');

    // Get a TOTP secret, then enroll in TOTP
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const totpSecret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;

    const enrollTotp = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(totpSecret) });
    expect(enrollTotp).toHaveStatus(200);

    // Add email as a second method (reverifying the email via a code)
    await enrollEmailMfa(accessToken, await previousTotpCode(totpSecret));

    const status2 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status2.body.enrolledMethods).toEqual(expect.arrayContaining(['totp', 'email']));

    // Login should require MFA and report both methods, WITHOUT auto-sending an email
    mockSESv2Client.resetHistory();
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes).toHaveStatus(200);
    expect(loginRes.body.mfaRequired).toBe(true);
    expect(loginRes.body.mfaMethods).toEqual(expect.arrayContaining(['totp', 'email']));
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);

    // The user can verify with their TOTP code
    const totpVerify = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: authenticator.generate(totpSecret) });
    expect(totpVerify).toHaveStatus(200);
    expect(totpVerify.body.code).toBeDefined();
  });

  test('Switch to email code via send-email endpoint', async () => {
    const email = `both-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Switch',
        lastName: 'Methods',
        projectName: `Switch MFA Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');

    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const totpSecret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(totpSecret) });
    await enrollEmailMfa(accessToken, await previousTotpCode(totpSecret));

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    // Request a verification code to use email instead of TOTP
    mockSESv2Client.resetHistory();
    const sendRes = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(sendRes).toHaveStatus(200);
    expect(sendRes.body).toMatchObject(allOk);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const code = await getCodeFromEmail();

    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: code });
    expect(verifyRes).toHaveStatus(200);
    expect(verifyRes.body.code).toBeDefined();
  });

  test('send-email requires a login', async () => {
    const res = await request(app).post('/auth/mfa/send-email').type('json').send({});
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Missing login');
  });

  test('send-email rejects a revoked login', async () => {
    const email = `both-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Revoked',
        lastName: 'Login',
        projectName: `Revoked Login Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await enrollBothMethods(accessToken);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);
      await systemRepo.updateResource<Login>({ ...login, revoked: true });
    });

    const res = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Login revoked'));
  });

  test('send-email rejects a granted login', async () => {
    const email = `both-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Granted',
        lastName: 'Login',
        projectName: `Granted Login Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await enrollBothMethods(accessToken);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);
      await systemRepo.updateResource<Login>({ ...login, granted: true });
    });

    const res = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Login granted'));
  });

  test('send-email rejects an already-verified login', async () => {
    const email = `both-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Verified',
        lastName: 'Login',
        projectName: `Verified Login Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await enrollBothMethods(accessToken);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const login = await systemRepo.readResource<Login>('Login', loginRes.body.login);
      await systemRepo.updateResource<Login>({ ...login, mfaVerified: true });
    });

    const res = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Login already verified'));
  });

  test('send-email requires email enrollment', async () => {
    const email = `totp-only${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Totp',
        lastName: 'Only',
        projectName: `Totp Only Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Enroll in TOTP only, so the user has MFA but not the email method
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const res = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('User not enrolled in email MFA'));
  });

  test('Disable email-only MFA requires an emailed code', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Disable',
        projectName: `Email Disable Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');

    await enrollEmailMfa(accessToken);

    // Disabling now requires proving control of a connected factor
    const noToken = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(noToken).toHaveStatus(400);
    expect(noToken.body).toMatchObject(badRequest('Missing token'));

    // Request an emailed verification code
    const challengeRes = await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(challengeRes).toHaveStatus(200);
    const code = await getCodeFromEmail();

    // A wrong code is rejected
    const wrongCode = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: '000000' });
    expect(wrongCode).toHaveStatus(400);
    expect(wrongCode.body).toMatchObject(badRequest('Invalid token'));

    // The emailed code disables MFA
    const disableRes = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: code });
    expect(disableRes).toHaveStatus(200);
    expect(disableRes.body).toMatchObject(allOk);

    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(false);
  });

  test('send-email-challenge requires email to be enrolled or allowed', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'NoEmailMfa',
        projectName: `No Email MFA Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Enroll in TOTP only. The project does not allow email MFA, and the user
    // is not enrolled in it, so no email code can be requested.
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    const res = await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Email MFA not available'));
  });

  test('send-email-challenge uses the server relay for a server-scoped user', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'Relay',
        projectName: `Project SMTP ${randomUUID()}`,
        email,
        password: 'password!@#',
      })
    );
    await setAllowedMfaMethods(project, 'totp,email');
    await setProjectSmtp(project);
    mockCreateTransport.mockClear();
    mockSESv2Client.resetHistory();

    const res = await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    expect(res).toHaveStatus(200);

    expect(mockCreateTransport).not.toHaveBeenCalled();
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);
    const parsed = await getLastEmail();
    expect(parsed.to).toMatchObject({ text: email });
    expect(parsed.from?.text).not.toContain('support@project.example.com');
  });

  test('Sign-in codes for a server-scoped user use the server relay, not the project SMTP relay', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken, project: homeProject } = await withTestContext(() =>
      registerNew({ firstName: 'Email', lastName: 'Home', projectName: `Home ${randomUUID()}`, email, password })
    );
    await setAllowedMfaMethods(homeProject, 'totp,email');
    await enrollEmailMfa(accessToken);

    // The same server-scoped user also belongs to a project that sends through its own SMTP relay
    const { project: smtpProject } = await withTestContext(() =>
      registerNew({ firstName: 'Email', lastName: 'Other', projectName: `Other ${randomUUID()}`, email, password })
    );
    await setProjectSmtp(smtpProject);
    mockCreateTransport.mockClear();
    mockSESv2Client.resetHistory();

    // Email is the only factor, so signing in to that project sends a code right away
    const loginRes = await request(app)
      .post('/auth/login')
      .type('json')
      .send({ email, password, scope: 'openid', projectId: smtpProject.id });
    expect(loginRes).toHaveStatus(200);
    expect(loginRes.body.mfaRequired).toBe(true);

    // Resending goes the same way
    const resendRes = await request(app).post('/auth/mfa/send-email').type('json').send({ login: loginRes.body.login });
    expect(resendRes).toHaveStatus(200);

    expect(mockCreateTransport).not.toHaveBeenCalled();
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(2);
    const parsed = await getLastEmail();
    expect(parsed.to).toMatchObject({ text: email });
    expect(parsed.from?.text).not.toContain('support@project.example.com');
  });

  test('MFA codes use the project SMTP relay only for users of that project', async () => {
    const { project: created } = await createTestProject();
    await setProjectSmtp(created);
    const systemRepo = getGlobalSystemRepo();
    const project = await systemRepo.readResource<Project>('Project', created.id);

    for (const [userProject, expectProjectSmtp] of [
      [createReference(project), true],
      [undefined, false],
    ] as const) {
      const user = await withTestContext(() =>
        systemRepo.createResource<User>({
          resourceType: 'User',
          firstName: 'Email',
          lastName: 'Scope',
          email: `email-scope${randomUUID()}@example.com`,
          project: userProject,
        })
      );
      const login = await withTestContext(() =>
        systemRepo.createResource<Login>({
          resourceType: 'Login',
          user: createReference(user),
          project: createReference(project),
          authMethod: 'password',
          authTime: new Date().toISOString(),
        })
      );
      mockCreateTransport.mockClear();
      mockSESv2Client.resetHistory();
      await withTestContext(() => sendMfaEmailCode(login, user, project));
      expect(mockCreateTransport).toHaveBeenCalledTimes(expectProjectSmtp ? 1 : 0);
      expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(expectProjectSmtp ? 0 : 1);
    }
  });

  /**
   * Enrolls the user (identified by `accessToken`) in both TOTP and email MFA.
   * @param accessToken - The user's access token.
   * @returns The authenticator secret, for generating TOTP tokens.
   */
  async function enrollBothMethods(accessToken: string): Promise<string> {
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;

    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    await enrollEmailMfa(accessToken, await previousTotpCode(secret));

    return secret;
  }

  test('Remove a single factor keeps the others', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveOne',
        projectName: `Remove One Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    const secret = await enrollBothMethods(accessToken);

    // Both methods are enrolled
    const status1 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status1.body.enrolled).toBe(true);
    expect(status1.body.enrolledMethods).toEqual(expect.arrayContaining(['totp', 'email']));

    // Removing a factor requires proving control of a connected factor
    const noToken = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email' });
    expect(noToken).toHaveStatus(400);
    expect(noToken.body).toMatchObject(badRequest('Missing token'));

    // Remove the email factor
    const removeRes = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: authenticator.generate(secret) });
    expect(removeRes).toHaveStatus(200);
    expect(removeRes.body).toMatchObject(allOk);

    // Still enrolled, but only in TOTP now
    const status2 = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status2.body.enrolled).toBe(true);
    expect(status2.body.enrolledMethods).toEqual(['totp']);
  });

  test('Removing TOTP regenerates the secret and keeps email', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveTotp',
        projectName: `Remove Totp Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    const secret = await enrollBothMethods(accessToken);

    const removeRes = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });
    expect(removeRes).toHaveStatus(200);

    // Still enrolled in email; the authenticator secret was rotated
    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(true);
    expect(status.body.enrolledMethods).toEqual(['email']);
    expect(new URL(status.body.enrollUri).searchParams.get('secret')).not.toBe(secret);
  });

  test('Removing the last factor disables MFA', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveLast',
        projectName: `Remove Last Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await enrollEmailMfa(accessToken);

    // Email is the only connected factor, so verify with an emailed code
    await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    const code = await getCodeFromEmail();

    const removeRes = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: code });
    expect(removeRes).toHaveStatus(200);

    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(false);
    expect(status.body.enrolledMethods).toEqual([]);
  });

  test('A connected factor can be removed using the emailed code', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveViaEmail',
        projectName: `Remove Via Email Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await enrollBothMethods(accessToken);

    // Verify with the emailed code instead of the authenticator, then remove TOTP
    await request(app)
      .post('/auth/mfa/send-email-challenge')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({});
    const code = await getCodeFromEmail();

    const removeRes = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: code });
    expect(removeRes).toHaveStatus(200);

    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(true);
    expect(status.body.enrolledMethods).toEqual(['email']);

    // The emailed code is single-use; a second disable attempt with it fails
    const reuse = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: code });
    expect(reuse).toHaveStatus(400);
    expect(reuse.body).toMatchObject(badRequest('Invalid token'));
  });

  test('Removing an invalid method fails', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveInvalid',
        projectName: `Remove Invalid Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    const secret = await enrollBothMethods(accessToken);

    const badMethod = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'sms', token: authenticator.generate(secret) });
    expect(badMethod).toHaveStatus(400);
    expect(badMethod.body).toMatchObject(badRequest('Invalid method'));
  });

  /**
   * Registers a user in a project that allows both MFA methods.
   * @returns The user's access token and a helper that POSTs JSON with it.
   */
  async function registerWithBothMethodsAllowed(): Promise<{
    accessToken: string;
    post: (path: string, body: object) => request.Test;
  }> {
    const { accessToken, project } = await withTestContext(() =>
      registerNew({
        firstName: 'Add',
        lastName: 'Method',
        projectName: `Add Method Project ${randomUUID()}`,
        email: `add-method${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    await setAllowedMfaMethods(project, 'totp,email');
    const post = (path: string, body: object): request.Test =>
      request(app).post(path).set('Authorization', `Bearer ${accessToken}`).type('json').send(body);
    return { accessToken, post };
  }

  async function getEnrolledMethods(accessToken: string): Promise<string[]> {
    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    return status.body.enrolledMethods;
  }

  test('Adding TOTP to email MFA requires an emailed code', async () => {
    const { accessToken, post } = await registerWithBothMethodsAllowed();
    await enrollEmailMfa(accessToken);

    // The secret offered by /status confirms the new authenticator, but cannot add it on its own
    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(status.body.enrollUri).searchParams.get('secret') as string;
    const token = authenticator.generate(secret);
    const missing = await post('/auth/mfa/enroll', { method: 'totp', token });
    expect(missing).toHaveStatus(400);
    expect(missing.body).toMatchObject(badRequest('Missing enrolled factor token'));
    const ownCode = await post('/auth/mfa/enroll', { method: 'totp', token, enrolledFactorToken: token });
    expect(ownCode).toHaveStatus(400);
    expect(ownCode.body).toMatchObject(badRequest('Invalid enrolled factor token'));

    // Nor can its codes remove the email method
    for (const body of [{ token }, { method: 'email', token }]) {
      const disable = await post('/auth/mfa/disable', body);
      expect(disable).toHaveStatus(400);
      expect(disable.body).toMatchObject(badRequest('Invalid token'));
    }
    expect(await getEnrolledMethods(accessToken)).toEqual(['email']);

    const code = await requestEmailCode(accessToken);
    const enroll = await post('/auth/mfa/enroll', { method: 'totp', token, enrolledFactorToken: code });
    expect(enroll).toHaveStatus(200);
    expect(await getEnrolledMethods(accessToken)).toEqual(['email', 'totp']);

    // The emailed code is spent
    const reuse = await post('/auth/mfa/disable', { method: 'totp', token: code });
    expect(reuse).toHaveStatus(400);
    expect(reuse.body).toMatchObject(badRequest('Invalid token'));
  });

  test('Adding email to TOTP MFA requires an authenticator code', async () => {
    const { accessToken, post } = await registerWithBothMethodsAllowed();
    const secret = await enrollTotpMfa(accessToken);

    const code = await requestEmailCode(accessToken);
    const missing = await post('/auth/mfa/enroll', { method: 'email', token: code });
    expect(missing).toHaveStatus(400);
    expect(missing.body).toMatchObject(badRequest('Missing enrolled factor token'));
    const ownCode = await post('/auth/mfa/enroll', { method: 'email', token: code, enrolledFactorToken: code });
    expect(ownCode).toHaveStatus(400);
    expect(ownCode.body).toMatchObject(badRequest('Invalid enrolled factor token'));
    expect(await getEnrolledMethods(accessToken)).toEqual(['totp']);

    // The authenticator code is checked last, so a wrong emailed code does not spend it
    const totpCode = authenticator.generate(secret);
    const wrongCode = await post('/auth/mfa/enroll', {
      method: 'email',
      token: code === '000000' ? '111111' : '000000',
      enrolledFactorToken: totpCode,
    });
    expect(wrongCode).toHaveStatus(400);
    expect(wrongCode.body).toMatchObject(badRequest('Invalid token'));

    const enroll = await post('/auth/mfa/enroll', { method: 'email', token: code, enrolledFactorToken: totpCode });
    expect(enroll).toHaveStatus(200);
    expect(await getEnrolledMethods(accessToken)).toEqual(['totp', 'email']);

    // The authenticator code is spent
    const reuse = await post('/auth/mfa/disable', { method: 'email', token: totpCode });
    expect(reuse).toHaveStatus(400);
    expect(reuse.body).toMatchObject(badRequest('Invalid token'));
  });

  test('Codes for an enrolled method are attempt limited', async () => {
    const { accessToken, post } = await registerWithBothMethodsAllowed();
    const secret = await enrollTotpMfa(accessToken);
    const code = await requestEmailCode(accessToken);

    for (let i = 0; i < MFA_LOGIN_ATTEMPT_LIMIT; i++) {
      const res = await post('/auth/mfa/enroll', { method: 'email', token: code, enrolledFactorToken: 'INVALID' });
      expect(res).toHaveStatus(400);
      expect(res.body).toMatchObject(badRequest('Invalid enrolled factor token'));
    }

    // Even a valid code is refused now, here and at /disable, which shares the limit
    const totpCode = authenticator.generate(secret);
    const enroll = await post('/auth/mfa/enroll', { method: 'email', token: code, enrolledFactorToken: totpCode });
    expect(enroll).toHaveStatus(429);
    const disable = await post('/auth/mfa/disable', { token: totpCode });
    expect(disable).toHaveStatus(429);
    expect(await getEnrolledMethods(accessToken)).toEqual(['totp']);
  });

  /**
   * Flags the user as requiring MFA enrollment so that the next password login
   * returns `mfaEnrollRequired` and the `/login-enroll` flow becomes active.
   * Re-reads the user first so earlier changes to it are kept.
   * @param user - The user to update.
   */
  async function setMfaRequired(user: WithId<User>): Promise<void> {
    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const current = await systemRepo.readResource<User>('User', user.id);
      await systemRepo.updateResource<User>({ ...current, mfaRequired: true });
    });
  }

  /**
   * Sets (or clears) the project-level `mfaRequired` setting, which forces MFA
   * for all users in the project.
   * @param project - The project to update.
   * @param value - The value for the `mfaRequired` setting.
   */
  async function setProjectMfaRequired(project: WithId<Project>, value: boolean): Promise<void> {
    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const current = await systemRepo.readResource<Project>('Project', project.id);
      await systemRepo.updateResource<Project>({
        ...current,
        setting: [
          ...(current.setting?.filter((s) => s.name !== 'mfaRequired') ?? []),
          { name: 'mfaRequired', valueBoolean: value },
        ],
      });
    });
  }

  /**
   * Explicitly sets `User.mfaRequired` to a given value, used to opt a user out
   * of a project-wide MFA requirement.
   * @param user - The user to update.
   * @param value - The value for `User.mfaRequired`.
   */
  async function setUserMfaRequired(user: WithId<User>, value: boolean): Promise<void> {
    const systemRepo = getGlobalSystemRepo();
    await withTestContext(async () => {
      const current = await systemRepo.readResource<User>('User', user.id);
      await systemRepo.updateResource<User>({ ...current, mfaRequired: value });
    });
  }

  test('project mfaRequired setting forces MFA enrollment at login', async () => {
    const email = `project-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { project, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Project',
        lastName: 'MfaRequired',
        projectName: `Project Mfa Required ${randomUUID()}`,
        email,
        password,
      })
    );

    // Without any requirement, login succeeds without MFA.
    const before = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(before.body.mfaEnrollRequired).toBeUndefined();
    expect(before.body.code).toBeDefined();

    // Enabling the project setting forces MFA enrollment for the user, even
    // though `User.mfaRequired` is unset.
    await setProjectMfaRequired(project, true);
    const after = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(after.body.mfaEnrollRequired).toBe(true);

    // The project requirement is enforced even when the user has explicitly set
    // `User.mfaRequired` to false; the project setting can only tighten.
    await setUserMfaRequired(user, false);
    const optedOut = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(optedOut.body.mfaEnrollRequired).toBe(true);
    expect(optedOut.body.code).toBeUndefined();
  });

  test('login-enroll rejects an MFA method the project does not allow', async () => {
    const email = `login-enroll-method${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { project } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'EnrollMethod',
        projectName: `Login Enroll Method ${randomUUID()}`,
        email,
        password,
      })
    );

    // No allowedMfaMethods setting, so only TOTP is allowed.
    await setProjectMfaRequired(project, true);
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaEnrollRequired).toBe(true);
    expect(loginRes.body.allowedMfaMethods).toStrictEqual(['totp']);

    const res = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: loginRes.body.login, method: 'email' });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('MFA method not allowed'));
  });

  test('project mfaRequired setting only tightens, never relaxes a user requirement', async () => {
    const email = `project-mfa-tighten${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { project, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Project',
        lastName: 'MfaTighten',
        projectName: `Project Mfa Tighten ${randomUUID()}`,
        email,
        password,
      })
    );

    // The user individually requires MFA.
    await setMfaRequired(user);

    // A project setting of `false` must NOT relax the user's own requirement.
    await setProjectMfaRequired(project, false);
    const res = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(res.body.mfaEnrollRequired).toBe(true);
  });

  // The pure decision logic lives in `isMfaRequired` (unit-tested in
  // utils.test.ts). These integration tests drive the full login flow so the
  // setting is read from a real Project resource and applied at the right step.
  // For a user with a single membership, the login is pinned to that project at
  // `/auth/login`, so the enrollment gate fires there.
  const SINGLE_PROJECT_MATRIX: { name: string; userMfa?: boolean; projectMfa?: boolean; enroll: boolean }[] = [
    { name: 'user unset + project unset → not required', enroll: false },
    { name: 'user unset + project true → required', projectMfa: true, enroll: true },
    { name: 'user unset + project false → not required', projectMfa: false, enroll: false },
    { name: 'user true + project unset → required', userMfa: true, enroll: true },
    { name: 'user true + project true → required', userMfa: true, projectMfa: true, enroll: true },
    { name: 'user true + project false → required (tightens only)', userMfa: true, projectMfa: false, enroll: true },
    { name: 'user false + project unset → not required', userMfa: false, enroll: false },
    { name: 'user false + project true → required (project tightens)', userMfa: false, projectMfa: true, enroll: true },
    { name: 'user false + project false → not required', userMfa: false, projectMfa: false, enroll: false },
  ];

  test.each(SINGLE_PROJECT_MATRIX)('Single-project matrix: $name', async ({ userMfa, projectMfa, enroll }) => {
    const email = `matrix${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { project, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Matrix',
        lastName: 'User',
        projectName: `Matrix Project ${randomUUID()}`,
        email,
        password,
      })
    );

    if (userMfa !== undefined) {
      await setUserMfaRequired(user, userMfa);
    }
    if (projectMfa !== undefined) {
      await setProjectMfaRequired(project, projectMfa);
    }

    const res = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(res).toHaveStatus(200);
    if (enroll) {
      expect(res.body.mfaEnrollRequired).toBe(true);
      expect(res.body.code).toBeUndefined();
    } else {
      expect(res.body.mfaEnrollRequired).toBeUndefined();
      expect(res.body.code).toBeDefined();
    }
  });

  /**
   * Registers the same user into two separate projects, producing a user with
   * two memberships. Because `registerNew` reuses a user that has no
   * `User.project`, the user is a global user who must pick a membership at
   * `/auth/profile` after `/auth/login`.
   * @returns The shared credentials, the user, and both projects.
   */
  async function registerMultiProjectUser(): Promise<{
    email: string;
    password: string;
    user: WithId<User>;
    projectA: WithId<Project>;
    projectB: WithId<Project>;
  }> {
    const email = `multi-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';
    const a = await withTestContext(() =>
      registerNew({ firstName: 'Multi', lastName: 'ProjectA', projectName: `Multi A ${randomUUID()}`, email, password })
    );
    const b = await withTestContext(() =>
      registerNew({ firstName: 'Multi', lastName: 'ProjectB', projectName: `Multi B ${randomUUID()}`, email, password })
    );
    return { email, password, user: a.user, projectA: a.project, projectB: b.project };
  }

  test('Multi-project: a project requirement does not leak when logging into another project', async () => {
    const { email, password, projectA, projectB } = await registerMultiProjectUser();

    // Only project A requires MFA; the user has no individual requirement.
    await setProjectMfaRequired(projectA, true);

    // The password step has no concrete project yet, so it is not gated; the
    // user is asked to pick a membership.
    const login = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login).toHaveStatus(200);
    expect(login.body.code).toBeUndefined();
    expect(login.body.mfaEnrollRequired).toBeUndefined();
    expect(login.body.memberships).toHaveLength(2);

    // Selecting project B (no requirement) completes the login without MFA,
    // even though the user also belongs to the MFA-required project A.
    const membershipB = login.body.memberships.find((m: any) => m.project.reference === getReferenceString(projectB));
    expect(membershipB).toBeDefined();
    const profileRes = await request(app)
      .post('/auth/profile')
      .type('json')
      .send({ login: login.body.login, profile: membershipB.id });
    expect(profileRes).toHaveStatus(200);
    expect(profileRes.body.code).toBeDefined();
    expect(profileRes.body.mfaEnrollRequired).toBeUndefined();
  });

  test('Multi-project: logging into the MFA-required project is gated at profile selection', async () => {
    const { email, password, projectA } = await registerMultiProjectUser();
    await setProjectMfaRequired(projectA, true);

    const login = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login.body.memberships).toHaveLength(2);

    // Selecting project A pins the login to a project that requires MFA, so the
    // enrollment gate fires now (rather than at the password step).
    const membershipA = login.body.memberships.find((m: any) => m.project.reference === getReferenceString(projectA));
    expect(membershipA).toBeDefined();
    const profileRes = await request(app)
      .post('/auth/profile')
      .type('json')
      .send({ login: login.body.login, profile: membershipA.id });
    expect(profileRes).toHaveStatus(200);
    expect(profileRes.body.mfaEnrollRequired).toBe(true);
    expect(profileRes.body.code).toBeUndefined();
  });

  test('Multi-project: a user-level requirement gates at the password step regardless of project', async () => {
    const { email, password, user } = await registerMultiProjectUser();

    // The requirement is on the user, not a project, so it applies before the
    // user has selected which project to log in to.
    await setUserMfaRequired(user, true);

    const login = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login).toHaveStatus(200);
    expect(login.body.mfaEnrollRequired).toBe(true);
    expect(login.body.code).toBeUndefined();
    // Gated before the membership list is offered.
    expect(login.body.memberships).toBeUndefined();
  });

  test('Multi-project: a project requirement is enforced even when the user has opted out', async () => {
    const { email, password, user, projectA } = await registerMultiProjectUser();
    await setProjectMfaRequired(projectA, true);
    await setUserMfaRequired(user, false);

    const login = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(login.body.memberships).toHaveLength(2);

    // Selecting the MFA-required project gates enrollment despite the user's
    // `mfaRequired: false`; the project setting can only tighten.
    const membershipA = login.body.memberships.find((m: any) => m.project.reference === getReferenceString(projectA));
    const profileRes = await request(app)
      .post('/auth/profile')
      .type('json')
      .send({ login: login.body.login, profile: membershipA.id });
    expect(profileRes).toHaveStatus(200);
    expect(profileRes.body.mfaEnrollRequired).toBe(true);
    expect(profileRes.body.code).toBeUndefined();
  });

  test('enroll requires a token for TOTP', async () => {
    const email = `enroll-no-token${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Enroll',
        lastName: 'NoToken',
        projectName: `Enroll No Token Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Visit status so the user has an authenticator secret, then enroll in TOTP
    // without supplying a token.
    await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);

    const res = await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp' });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Missing token'));
  });

  test('disable rejects a non-string token', async () => {
    const email = `disable-bad-token${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Disable',
        lastName: 'BadToken',
        projectName: `Disable Bad Token Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Enroll in TOTP so the request passes the not-enrolled guard and reaches
    // the express-validator check.
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    // A non-string token fails the `isString()` validator
    const res = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ token: 123 });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
  });

  test('verifyConnectedFactor returns false without a token', async () => {
    // The /disable endpoint guards against a missing token before calling this
    // helper, so exercise the defensive `!token` branch directly.
    const user = { resourceType: 'User', id: randomUUID(), mfaMethod: ['totp'], mfaSecret: 'ABC' } as WithId<User>;
    const login = { resourceType: 'Login' } as Login;
    expect(await verifyConnectedFactor(user, login, undefined)).toBe(false);
    expect(await verifyConnectedFactor(user, login, '')).toBe(false);
  });

  test('login-enroll requires a login', async () => {
    const res = await request(app).post('/auth/mfa/login-enroll').type('json').send({});
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Missing login');
  });

  test('login-enroll enrolls in email-based MFA', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, project, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'EnrollEmail',
        projectName: `Login Enroll Email Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setAllowedMfaMethods(project, 'totp,email');
    await setMfaRequired(user);

    // The password login should require MFA enrollment
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes).toHaveStatus(200);
    expect(loginRes.body.mfaEnrollRequired).toBe(true);

    // Enroll in email-based MFA via login-enroll. No token is supplied here;
    // because email becomes the only factor, the response requires MFA and a
    // verification code is emailed automatically, forcing email reverification
    // before the login can be granted.
    mockSESv2Client.resetHistory();
    const enrollRes = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: loginRes.body.login, method: 'email' });
    expect(enrollRes).toHaveStatus(200);
    expect(enrollRes.body.mfaRequired).toBe(true);
    expect(enrollRes.body.mfaMethods).toEqual(['email']);
    expect(enrollRes.body.code).not.toBeDefined();
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    // The user is enrolled in email MFA but the login is not yet granted
    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(true);
    expect(status.body.enrolledMethods).toEqual(['email']);

    // Entering the emailed code reverifies the email and completes the login
    const code = await getCodeFromEmail();
    const verifyRes = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: code });
    expect(verifyRes).toHaveStatus(200);
    expect(verifyRes.body.code).toBeDefined();

    const systemRepo = getGlobalSystemRepo();
    const verifiedUser = await systemRepo.readResource<User>('User', user.id);
    expect(verifiedUser.emailVerified).toBe(true);
  });

  test('login-enroll rejects an already-enrolled user', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'AlreadyEnrolled',
        projectName: `Login Already Enrolled Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Enroll in TOTP first
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    // A normal login (already enrolled) requires verification, not enrollment
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaRequired).toBe(true);

    const res = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: loginRes.body.login, method: 'email' });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Already enrolled'));
  });

  test('login-enroll generates a secret for a user who does not have one', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { user } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'NoSecret',
        projectName: `Login No Secret Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setMfaRequired(user);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaEnrollRequired).toBe(true);

    // The offered QR code must carry a real secret, not an empty one
    const secret = new URL(loginRes.body.enrollUri).searchParams.get('secret') as string;
    expect(secret).toMatch(/^[A-Z2-7]+$/);

    // ...and the user can enroll with a code derived from it
    const res = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: loginRes.body.login, token: authenticator.generate(secret) });
    expect(res).toHaveStatus(200);
    expect(res.body.code).toBeDefined();

    const updated = await getGlobalSystemRepo().readResource<User>('User', user.id);
    expect(updated.mfaEnrolled).toBe(true);
    expect(updated.mfaMethod).toEqual(['totp']);
  });

  test('login-enroll rejects TOTP enrollment once the offered secret has expired', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { user } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'SecretRemoved',
        projectName: `Login Secret Removed Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setMfaRequired(user);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaEnrollRequired).toBe(true);

    // End the offer after the QR code was issued but before it is used
    await clearTotpEnrollmentSecret(
      await getGlobalSystemRepo().readResource<Login>('Login', loginRes.body.login),
      user
    );

    const res = await request(app).post('/auth/mfa/login-enroll').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Secret not found'));
  });

  test('login-enroll requires a token for TOTP enrollment', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'NoToken',
        projectName: `Login No Token Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Visit status to ensure the user has an authenticator secret, then require MFA
    await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    await setMfaRequired(user);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaEnrollRequired).toBe(true);

    const res = await request(app).post('/auth/mfa/login-enroll').type('json').send({ login: loginRes.body.login });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Missing token'));
  });

  test('login-enroll enrolls in TOTP with a valid token', async () => {
    const email = `login-enroll${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, user } = await withTestContext(() =>
      registerNew({
        firstName: 'Login',
        lastName: 'EnrollTotp',
        projectName: `Login Enroll Totp Project ${randomUUID()}`,
        email,
        password,
      })
    );

    await setMfaRequired(user);

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes.body.mfaEnrollRequired).toBe(true);
    const secret = new URL(loginRes.body.enrollUri).searchParams.get('secret') as string;

    const res = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: loginRes.body.login, token: authenticator.generate(secret) });
    expect(res).toHaveStatus(200);

    // The user should now be enrolled in TOTP and the login granted a code
    expect(res.body.code).toBeDefined();
    const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(status.body.enrolled).toBe(true);
    expect(status.body.enrolledMethods).toEqual(['totp']);
  });

  test('verify with a code for the login offer enrolls the user', async () => {
    const email = `totp-verify-offer${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { user } = await withTestContext(() =>
      registerNew({
        firstName: 'Totp',
        lastName: 'Verify',
        projectName: `Totp Verify ${randomUUID()}`,
        email,
        password,
      })
    );
    await setMfaRequired(user);

    const login = (await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' })).body;
    expect(login.mfaEnrollRequired).toBe(true);
    const secret = new URL(login.enrollUri).searchParams.get('secret') as string;

    const res = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: login.login, token: authenticator.generate(secret) });
    expect(res).toHaveStatus(200);
    expect(res.body.code).toBeDefined();
    const stored = await getGlobalSystemRepo().readResource<User>('User', user.id);
    expect(stored).toMatchObject({ mfaEnrolled: true, mfaMethod: ['totp'], mfaSecret: secret });
  });

  test('An emailed code does not confirm an authenticator enrollment', async () => {
    const email = `totp-email-code${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { user } = await withTestContext(() =>
      registerNew({ firstName: 'Totp', lastName: 'Email', projectName: `Totp Email ${randomUUID()}`, email, password })
    );
    await setMfaRequired(user);

    const login = (await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' })).body;
    const emailMfa = {
      codeHash: await bcryptHashPassword('123456'),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await getGlobalSystemRepo().patchResource<Login>('Login', login.login, [
      { op: 'add', path: '/emailMfa', value: emailMfa },
    ]);

    for (const path of ['/auth/mfa/login-enroll', '/auth/mfa/verify']) {
      const res = await request(app).post(path).type('json').send({ login: login.login, token: '123456' });
      expect(res.body).toMatchObject(badRequest('Invalid MFA token'));
    }
    expect((await getGlobalSystemRepo().readResource<User>('User', user.id)).mfaEnrolled).toBeFalsy();
  });

  test('Only one of two logins enrolling at once stores its secret', async () => {
    const email = `totp-two-logins${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { user } = await withTestContext(() =>
      registerNew({ firstName: 'Totp', lastName: 'Two', projectName: `Totp Two ${randomUUID()}`, email, password })
    );
    await setMfaRequired(user);

    const startLogin = async (): Promise<any> =>
      (await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' })).body;
    const logins = [await startLogin(), await startLogin()];
    const secrets = logins.map((l) => new URL(l.enrollUri).searchParams.get('secret') as string);
    const results = await Promise.all(
      logins.map((l, i) =>
        request(app)
          .post('/auth/mfa/login-enroll')
          .type('json')
          .send({ login: l.login, token: authenticator.generate(secrets[i]) })
      )
    );

    const succeeded = results.map((r) => r.status === 200);
    expect(succeeded.filter(Boolean)).toHaveLength(1);
    expect(results[succeeded.indexOf(false)].body).toMatchObject(badRequest('Already enrolled'));
    const stored = await getGlobalSystemRepo().readResource<User>('User', user.id);
    expect(stored.mfaSecret).toBe(secrets[succeeded.indexOf(true)]);
    const loser = await getGlobalSystemRepo().readResource<Login>('Login', logins[succeeded.indexOf(false)].login);
    expect(loser.mfaVerified).toBeFalsy();
  });

  test('An offered TOTP secret is only stored when its own login confirms it', async () => {
    const email = `totp-offer${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { accessToken, user } = await withTestContext(() =>
      registerNew({ firstName: 'Totp', lastName: 'Offer', projectName: `Totp Offer ${randomUUID()}`, email, password })
    );
    await setMfaRequired(user);

    const getSecret = (body: { enrollUri: string }): string =>
      new URL(body.enrollUri).searchParams.get('secret') as string;
    const startLogin = async (): Promise<any> =>
      (await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' })).body;
    const getMfaStatus = async (): Promise<any> =>
      (await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`)).body;

    // Each login and session is offered its own secret, stable across repeated reads
    const otherLogin = await startLogin();
    const sessionSecret = getSecret(await getMfaStatus());
    expect(getSecret(await getMfaStatus())).toBe(sessionSecret);
    const login = await startLogin();
    const secret = getSecret(login);
    expect(getSecret((await request(app).get(`/auth/login/${login.login}`)).body)).toBe(secret);
    const otherSecrets = [getSecret(otherLogin), sessionSecret];
    expect(otherSecrets).not.toContain(secret);

    const wrongOffer = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: login.login, token: authenticator.generate(otherSecrets[0]) });
    expect(wrongOffer.body).toMatchObject(badRequest('Invalid MFA token'));

    const enrollToken = authenticator.generate(secret);
    const enroll = await request(app)
      .post('/auth/mfa/login-enroll')
      .type('json')
      .send({ login: login.login, token: enrollToken });
    expect(enroll).toHaveStatus(200);
    expect((await getGlobalSystemRepo().readResource<User>('User', user.id)).mfaSecret).toBe(secret);

    for (const otherSecret of otherSecrets) {
      const res = await request(app)
        .post('/auth/mfa/verify')
        .type('json')
        .send({ login: (await startLogin()).login, token: authenticator.generate(otherSecret) });
      expect(res.body).toMatchObject(badRequest('Invalid MFA token'));
    }
    // The code that confirmed the enrollment also signed in, so it is spent
    const replay = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: (await startLogin()).login, token: enrollToken });
    expect(replay.body).toMatchObject(badRequest('Invalid MFA token'));
    const verify = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({
        login: (await startLogin()).login,
        token: authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret),
      });
    expect(verify).toHaveStatus(200);
    expect(verify.body.code).toBeDefined();
  });

  test.each([
    ['not enrolled', { mfaRequired: true }],
    ['enrolled in email only', { mfaEnrolled: true, mfaMethod: ['email'] }],
  ] as [string, Partial<User>][])('verify ignores the stored TOTP secret of a user %s', async (_label, fields) => {
    const email = `totp-unenrolled${randomUUID()}@example.com`;
    const password = 'password!@#';
    const { user } = await withTestContext(() =>
      registerNew({
        firstName: 'Totp',
        lastName: 'Unenrolled',
        projectName: `Unenrolled ${randomUUID()}`,
        email,
        password,
      })
    );
    const mfaSecret = authenticator.generateSecret();
    await withTestContext(() => getGlobalSystemRepo().updateResource<User>({ ...user, ...fields, mfaSecret }));

    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    const res = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: authenticator.generate(mfaSecret) });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Invalid MFA token'));
  });

  test('Removing a method the user is not enrolled in fails', async () => {
    const email = `email-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Email',
        lastName: 'RemoveUnenrolled',
        projectName: `Remove Unenrolled Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Enroll in TOTP only
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    const res = await request(app)
      .post('/auth/mfa/disable')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'email', token: authenticator.generate(secret) });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('User not enrolled in MFA method'));
  });

  // ===========================================================================
  // MFA-required accounts must always keep at least one factor.
  //
  // When `User.mfaRequired` is true, `/disable` must refuse to remove the user's
  // only remaining factor — otherwise a required account would be left with no
  // second factor at all. The block depends only on `mfaRequired` and the number
  // of enrolled factors, NOT on the project's `allowedMfaMethods` setting, so the
  // matrix below pins that down across both the default (TOTP-only) project and a
  // project that has opted into both factors.
  //
  // (Voluntarily-enrolled users — `mfaRequired` falsy — can still remove their
  // last factor; that is covered by 'Removing the last factor disables MFA'.)
  // ===========================================================================
  describe('MFA-required accounts cannot remove their last factor', () => {
    /**
     * Puts the user into a known single-factor, MFA-required state by writing the
     * enrollment directly, bypassing the `/enroll` endpoint so the setup does not
     * depend on the project's `allowedMfaMethods` setting. The TOTP secret is
     * taken from the offer returned by `/status`.
     * @param accessToken - The user's access token.
     * @param user - The user to mutate.
     * @param method - The single factor to enroll in.
     * @returns The base32 TOTP secret, for generating valid authenticator codes.
     */
    async function enrollSingleFactorRequired(
      accessToken: string,
      user: WithId<User>,
      method: 'totp' | 'email'
    ): Promise<string> {
      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;

      await withTestContext(async () => {
        const systemRepo = getGlobalSystemRepo();
        const current = await systemRepo.readResource<User>('User', user.id);
        await systemRepo.updateResource<User>({
          ...current,
          mfaSecret: secret,
          mfaEnrolled: true,
          mfaMethod: [method],
          mfaRequired: true,
        });
      });

      return secret;
    }

    /**
     * Returns a valid token proving control of the user's enrolled factor, so the
     * `/disable` request is rejected for being the last factor rather than for a
     * missing or invalid token.
     * @param accessToken - The user's access token.
     * @param method - The enrolled factor.
     * @param secret - The TOTP secret (used only for the `totp` method).
     * @returns A valid connected-factor token.
     */
    async function connectedToken(accessToken: string, method: 'totp' | 'email', secret: string): Promise<string> {
      if (method === 'totp') {
        return authenticator.generate(secret);
      }
      await request(app)
        .post('/auth/mfa/send-email-challenge')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({});
      return getCodeFromEmail();
    }

    const factors: ('totp' | 'email')[] = ['email', 'totp'];
    const allowedConfigs: { label: string; value?: string }[] = [
      { label: 'allowedMfaMethods not configured' },
      { label: 'allowedMfaMethods configured with totp,email', value: 'totp,email' },
    ];

    for (const factor of factors) {
      for (const allowed of allowedConfigs) {
        test(`blocks removing ${factor} when it is the only factor (${allowed.label})`, async () => {
          const email = `last-factor-${factor}-${randomUUID()}@example.com`;
          const password = 'password!@#';

          const { accessToken, project, user } = await withTestContext(() =>
            registerNew({
              firstName: 'Last',
              lastName: 'Factor',
              projectName: `Last Factor Project ${randomUUID()}`,
              email,
              password,
            })
          );

          if (allowed.value) {
            await setAllowedMfaMethods(project, allowed.value);
          }

          const secret = await enrollSingleFactorRequired(accessToken, user, factor);
          const token = await connectedToken(accessToken, factor, secret);

          // Even with a valid connected-factor token, removing the only factor is
          // rejected because the account requires MFA.
          const res = await request(app)
            .post('/auth/mfa/disable')
            .set('Authorization', `Bearer ${accessToken}`)
            .type('json')
            .send({ method: factor, token });
          expect(res).toHaveStatus(400);
          expect(res.body).toMatchObject(badRequest('Cannot remove the last MFA factor because MFA is required'));

          // The factor is still enrolled — the rejection left the user untouched.
          const persisted = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
          expect(persisted.mfaEnrolled).toBe(true);
          expect(getEnrolledMfaMethods(persisted)).toEqual([factor]);

          // The status endpoint surfaces mfaRequired so the UI can hide "Disable MFA".
          const status = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
          expect(status.body.mfaRequired).toBe(true);
        });
      }
    }
  });

  // An enrolled user is always challenged for MFA at login, even when their
  // account does not *require* MFA (i.e. they opted in voluntarily).
  test('enrolled user is prompted for MFA at login even when mfaRequired is false', async () => {
    const email = `opt-in-mfa${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { accessToken, user } = await withTestContext(() =>
      registerNew({
        firstName: 'OptIn',
        lastName: 'Mfa',
        projectName: `Opt In MFA Project ${randomUUID()}`,
        email,
        password,
      })
    );

    // Voluntarily enroll in TOTP. `mfaRequired` is never set.
    const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;
    await request(app)
      .post('/auth/mfa/enroll')
      .set('Authorization', `Bearer ${accessToken}`)
      .type('json')
      .send({ method: 'totp', token: authenticator.generate(secret) });

    // The account is enrolled but does NOT require MFA.
    const persisted = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
    expect(persisted.mfaEnrolled).toBe(true);
    expect(persisted.mfaRequired).toBeFalsy();
    const statusAfter = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
    expect(statusAfter.body.mfaRequired).toBe(false);

    // A password login is still challenged for MFA verification and is not yet
    // granted an authorization code.
    const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
    expect(loginRes).toHaveStatus(200);
    expect(loginRes.body.mfaRequired).toBe(true);
    expect(loginRes.body.mfaMethods).toEqual(['totp']);
    expect(loginRes.body.code).toBeUndefined();

    // Completing the challenge with a valid TOTP token grants the login.
    const verify = await request(app)
      .post('/auth/mfa/verify')
      .type('json')
      .send({ login: loginRes.body.login, token: authenticator.generate(secret) });
    expect(verify).toHaveStatus(200);
    expect(verify.body.code).toBeDefined();
  });

  // ===========================================================================
  // Backward-compatibility regression tests.
  //
  // These intentionally reproduce the state and the request shapes that existed
  // BEFORE email-based MFA (and the `User.mfaMethod` field) were introduced, and
  // assert that the current code reproduces the historical behavior exactly:
  //
  //   1. Users who enrolled under the old codebase — rows with
  //      `mfaEnrolled: true` and a `mfaSecret` but NO `mfaMethod` field — keep
  //      working without any data migration.
  //   2. Old clients that send the legacy request bodies (a bare `token`, with
  //      no `method` field) against `/enroll`, `/login-enroll`, `/verify`, and
  //      `/disable` get the same outcomes they always did.
  //   3. The new email factor is strictly opt-in: a project with no
  //      `allowedMfaMethods` setting never sends a verification email and only
  //      offers TOTP.
  //
  // The linchpin under test is `getEnrolledMfaMethods`, which infers `['totp']`
  // from `mfaEnrolled === true` when `mfaMethod` is absent.
  // ===========================================================================
  describe('Legacy backward compatibility', () => {
    /**
     * Registers a new account and returns its access token plus the user.
     * @returns The access token and the registered user.
     */
    async function registerLegacyAccount(): Promise<{ accessToken: string; user: WithId<User>; email: string }> {
      const email = `legacy${randomUUID()}@example.com`;
      const password = 'password!@#';
      const { accessToken, user } = await withTestContext(() =>
        registerNew({
          firstName: 'Legacy',
          lastName: 'User',
          projectName: `Legacy MFA Project ${randomUUID()}`,
          email,
          password,
        })
      );
      return { accessToken, user, email };
    }

    /**
     * Puts the user into the exact persisted state that pre-`mfaMethod` users
     * have: enrolled in MFA with a TOTP secret, but with NO `mfaMethod` field.
     * The secret is taken from the offer returned by `/status`; we then store it,
     * flip the user to enrolled and explicitly strip `mfaMethod` to simulate a
     * row written by the old codebase.
     * @param accessToken - The user's access token.
     * @param user - The user to mutate.
     * @returns The base32 TOTP secret for generating valid codes.
     */
    async function makeLegacyEnrolledTotpUser(accessToken: string, user: WithId<User>): Promise<string> {
      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      const secret = new URL(statusRes.body.enrollUri).searchParams.get('secret') as string;

      await withTestContext(async () => {
        const systemRepo = getGlobalSystemRepo();
        const current = await systemRepo.readResource<User>('User', user.id);
        await systemRepo.updateResource<User>({
          ...current,
          mfaSecret: secret,
          mfaEnrolled: true,
          // Explicitly absent: this is what distinguishes a legacy row.
          mfaMethod: undefined,
        });
      });

      // Sanity check: the persisted user really has no mfaMethod field.
      const persisted = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
      expect(persisted.mfaMethod).toBeUndefined();
      expect(persisted.mfaEnrolled).toBe(true);

      return secret;
    }

    /**
     * Starts a password login and returns the response body.
     * @param email - The user email.
     * @returns The login response body.
     */
    async function startLogin(email: string): Promise<any> {
      const res = await request(app).post('/auth/login').type('json').send({
        email,
        password: 'password!@#',
        scope: 'openid',
      });
      expect(res).toHaveStatus(200);
      return res.body;
    }

    // getEnrolledMfaMethods inference — the core compatibility shim.
    test('getEnrolledMfaMethods infers totp for legacy enrolled users', () => {
      // Legacy enrolled user: enrolled, has a secret, no mfaMethod.
      expect(getEnrolledMfaMethods({ resourceType: 'User', mfaEnrolled: true, mfaSecret: 'ABC' } as User)).toEqual([
        'totp',
      ]);

      // Legacy enrolled user without a secret still infers totp (secret presence
      // is checked separately by the endpoints).
      expect(getEnrolledMfaMethods({ resourceType: 'User', mfaEnrolled: true } as User)).toEqual(['totp']);

      // Not enrolled -> no methods.
      expect(getEnrolledMfaMethods({ resourceType: 'User' } as User)).toEqual([]);
      expect(getEnrolledMfaMethods({ resourceType: 'User', mfaEnrolled: false, mfaSecret: 'ABC' } as User)).toEqual([]);

      // When mfaMethod is present it takes precedence over the inference.
      expect(getEnrolledMfaMethods({ resourceType: 'User', mfaEnrolled: true, mfaMethod: ['email'] } as User)).toEqual([
        'email',
      ]);
    });

    // /status — legacy enrolled user still reports enrolled: true.
    test('status reports enrolled for a legacy user and keeps the same secret', async () => {
      const { accessToken, user } = await registerLegacyAccount();
      const secret = await makeLegacyEnrolledTotpUser(accessToken, user);

      const res = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(res).toHaveStatus(200);
      // The field old clients read:
      expect(res.body.enrolled).toBe(true);
      // For an already-enrolled user the secret must NOT be regenerated, and enrollment details are not returned.
      const stored = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
      expect(stored.mfaSecret).toBe(secret);
      expect(res.body.enrollUri).toBeUndefined();
      expect(res.body.enrollQrCode).toBeUndefined();
      // The new fields are additive and reflect the inferred method.
      expect(res.body.enrolledMethods).toEqual(['totp']);
    });

    // /verify — legacy login challenge with a bare TOTP token.
    test('verify accepts a legacy TOTP token with no method and no emailMfa', async () => {
      const { accessToken, user, email } = await registerLegacyAccount();
      const secret = await makeLegacyEnrolledTotpUser(accessToken, user);

      const login = await startLogin(email);
      expect(login.mfaRequired).toBe(true);

      // Missing token -> validator rejects exactly as before.
      const missing = await request(app).post('/auth/mfa/verify').type('json').send({ login: login.login, token: '' });
      expect(missing).toHaveStatus(400);
      expect(missing.body.issue[0].details.text).toBe('Missing token');

      // Invalid token -> historical 'Invalid MFA token'.
      const invalid = await request(app)
        .post('/auth/mfa/verify')
        .type('json')
        .send({ login: login.login, token: '000000' });
      expect(invalid).toHaveStatus(400);
      expect(invalid.body.issue[0].details.text).toBe('Invalid MFA token');

      // Valid TOTP token -> success with an auth code, no method field needed.
      const ok = await request(app)
        .post('/auth/mfa/verify')
        .type('json')
        .send({ login: login.login, token: authenticator.generate(secret) });
      expect(ok).toHaveStatus(200);
      expect(ok.body.code).toBeDefined();
    });

    // Login challenge must NOT email a legacy TOTP user.
    test('password login does not email a legacy TOTP-only user', async () => {
      const { accessToken, user, email } = await registerLegacyAccount();
      await makeLegacyEnrolledTotpUser(accessToken, user);

      mockSESv2Client.resetHistory();

      const login = await startLogin(email);
      expect(login.mfaRequired).toBe(true);
      // The inferred method is TOTP only; the server must not auto-send a code.
      expect(login.mfaMethods).toEqual(['totp']);
      expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);
    });

    // /enroll — legacy already-enrolled user, bare token, no method.
    test('enroll on a legacy enrolled user returns Already enrolled', async () => {
      const { accessToken, user } = await registerLegacyAccount();
      const secret = await makeLegacyEnrolledTotpUser(accessToken, user);

      const res = await request(app)
        .post('/auth/mfa/enroll')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ token: authenticator.generate(secret) });
      expect(res).toHaveStatus(400);
      expect(res.body.issue[0].details.text).toBe('Already enrolled');
    });

    // /login-enroll — legacy enroll flow, no method, bare token.
    test('login-enroll enrolls TOTP with no method and backfills mfaMethod', async () => {
      const { user, email } = await registerLegacyAccount();

      // Require enrollment (NOT yet enrolled).
      await withTestContext(async () => {
        const systemRepo = getGlobalSystemRepo();
        const current = await systemRepo.readResource<User>('User', user.id);
        await systemRepo.updateResource<User>({ ...current, mfaRequired: true });
      });

      const login = await startLogin(email);
      expect(login.mfaEnrollRequired).toBe(true);
      const secret = new URL(login.enrollUri).searchParams.get('secret') as string;

      // Legacy client: { login, token } with no method.
      const enroll = await request(app)
        .post('/auth/mfa/login-enroll')
        .type('json')
        .send({ login: login.login, token: authenticator.generate(secret) });
      expect(enroll).toHaveStatus(200);
      expect(enroll.body.code).toBeDefined();

      // The user is now enrolled and the method was backfilled to totp.
      const persisted = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
      expect(persisted.mfaEnrolled).toBe(true);
      expect(persisted.mfaMethod).toEqual(['totp']);
    });

    test('login-enroll still requires a token for the legacy TOTP path', async () => {
      const { accessToken, user, email } = await registerLegacyAccount();

      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(statusRes).toHaveStatus(200);
      await withTestContext(async () => {
        const systemRepo = getGlobalSystemRepo();
        const current = await systemRepo.readResource<User>('User', user.id);
        await systemRepo.updateResource<User>({ ...current, mfaRequired: true });
      });

      const login = await startLogin(email);
      expect(login.mfaEnrollRequired).toBe(true);

      const res = await request(app).post('/auth/mfa/login-enroll').type('json').send({ login: login.login });
      expect(res).toHaveStatus(400);
      expect(res.body.issue[0].details.text).toBe('Missing token');
    });

    // /disable — legacy full-disable with a bare TOTP token, no method.
    test('disable with a bare TOTP token disables MFA entirely and rotates the secret', async () => {
      const { accessToken, user } = await registerLegacyAccount();
      const oldSecret = await makeLegacyEnrolledTotpUser(accessToken, user);

      // Missing token -> historical 'Missing token'.
      const missing = await request(app)
        .post('/auth/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json');
      expect(missing).toHaveStatus(400);
      expect(missing.body).toMatchObject(badRequest('Missing token'));

      // Invalid token -> historical 'Invalid token'.
      const invalid = await request(app)
        .post('/auth/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ token: 'invalid' });
      expect(invalid).toHaveStatus(400);
      expect(invalid.body).toMatchObject(badRequest('Invalid token'));

      // Valid TOTP token, no method -> full disable.
      const ok = await request(app)
        .post('/auth/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ token: authenticator.generate(oldSecret) });
      expect(ok).toHaveStatus(200);
      expect(ok.body).toMatchObject(allOk);

      // User is fully disabled, methods cleared, and the secret was rotated
      // (the lost/stolen-device behavior preserved from the old code).
      const persisted = await withTestContext(() => getGlobalSystemRepo().readResource<User>('User', user.id));
      expect(persisted.mfaEnrolled).toBe(false);
      // No methods remain. An empty array is persisted as absent by FHIR, which
      // is exactly the legacy "not enrolled" shape; the inference confirms it.
      expect(getEnrolledMfaMethods(persisted)).toEqual([]);
      expect(persisted.mfaSecret).toBeDefined();
      expect(persisted.mfaSecret).not.toBe(oldSecret);

      // Disabling again now reports not enrolled (the secret rotated, so the old
      // token would be invalid anyway).
      const again = await request(app)
        .post('/auth/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ token: authenticator.generate(oldSecret) });
      expect(again).toHaveStatus(400);
      expect(again.body).toMatchObject(badRequest('User not enrolled in MFA'));
    });

    test('disable before enrollment reports not enrolled (legacy behavior)', async () => {
      const { accessToken } = await registerLegacyAccount();
      const res = await request(app)
        .post('/auth/mfa/disable')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ token: '123' });
      expect(res).toHaveStatus(400);
      expect(res.body).toMatchObject(badRequest('User not enrolled in MFA'));
    });

    // verifyConnectedFactor — unit level, legacy user with no mfaMethod.
    test('verifyConnectedFactor accepts a TOTP token for a legacy user without mfaMethod', async () => {
      const secret = authenticator.generateSecret();
      const legacyUser = {
        resourceType: 'User',
        id: randomUUID(),
        mfaEnrolled: true,
        mfaSecret: secret,
      } as WithId<User>;
      const login = { resourceType: 'Login', id: randomUUID(), user: createReference(legacyUser) } as Login;

      expect(await verifyConnectedFactor(legacyUser, login, authenticator.generate(secret))).toBe(true);
      expect(await verifyConnectedFactor(legacyUser, login, '000000')).toBe(false);
      expect(await verifyConnectedFactor(legacyUser, login, undefined)).toBe(false);
    });

    // Email factor is strictly opt-in for default projects.
    test('default project (no allowedMfaMethods) only offers totp', async () => {
      const { accessToken, user } = await registerLegacyAccount();
      await makeLegacyEnrolledTotpUser(accessToken, user);

      const res = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(res).toHaveStatus(200);
      expect(res.body.allowedMethods).toEqual(['totp']);

      // Enrolling email is rejected when the project hasn't opted in: the
      // allowed-methods guard fires because the default project only allows totp.
      const enrollEmail = await request(app)
        .post('/auth/mfa/enroll')
        .set('Authorization', `Bearer ${accessToken}`)
        .type('json')
        .send({ method: 'email' });
      expect(enrollEmail).toHaveStatus(400);
      expect(enrollEmail.body.issue[0].details.text).toBe('MFA method not allowed');
    });

    // Full legacy lifecycle: old client, end to end.
    test('end-to-end legacy lifecycle: login challenge then verify with TOTP', async () => {
      const { accessToken, user, email } = await registerLegacyAccount();
      const secret = await makeLegacyEnrolledTotpUser(accessToken, user);

      mockSESv2Client.resetHistory();

      // 1. Password login returns an MFA challenge (no email sent).
      const login = await startLogin(email);
      expect(login.mfaRequired).toBe(true);
      expect(login.code).toBeUndefined();
      expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(0);

      // 2. Verify with a bare TOTP token completes the login.
      const verify = await request(app)
        .post('/auth/mfa/verify')
        .type('json')
        .send({ login: login.login, token: authenticator.generate(secret) });
      expect(verify).toHaveStatus(200);
      expect(verify.body.code).toBeDefined();
    });
  });

  describe('Project branding', () => {
    const appName = 'Acme Health';

    /**
     * Registers a project whose MFA content is white-labeled with `appName`,
     * and which allows both MFA methods.
     * @returns The new user's email, password, access token, and project.
     */
    async function registerBrandedProject(): Promise<{
      email: string;
      password: string;
      accessToken: string;
      project: WithId<Project>;
    }> {
      const email = `brand${randomUUID()}@example.com`;
      const password = 'password!@#';
      const { accessToken, project } = await withTestContext(() =>
        registerNew({
          firstName: 'Brand',
          lastName: 'User',
          projectName: `Brand Project ${randomUUID()}`,
          email,
          password,
        })
      );
      await setProjectSetting(project, 'appName', appName);
      await setAllowedMfaMethods(project, 'totp,email');
      return { email, password, accessToken, project };
    }

    test('appName brands the emailed code and the authenticator app entry', async () => {
      const { email, password, accessToken } = await registerBrandedProject();

      // The authenticator app entry is titled with the project and identifies the
      // user by email, so the app name is not repeated in the account label.
      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(statusRes).toHaveStatus(200);
      expect(parseEnrollUriLabels(statusRes.body.enrollUri)).toEqual({
        issuer: appName,
        label: `${appName}:${email}`,
      });

      // The code emailed during enrollment is branded.
      await enrollEmailMfa(accessToken);
      const enrollEmailMessage = await getLastEmail();
      expect(enrollEmailMessage.subject).toMatch(/^Your Acme Health verification code: \d{6}$/);
      expect(enrollEmailMessage.text).toContain(`The ${appName} Team`);
      expect(enrollEmailMessage.text).not.toContain('Medplum');

      // So is the code emailed automatically at login.
      mockSESv2Client.resetHistory();
      const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
      expect(loginRes).toHaveStatus(200);
      expect(loginRes.body.mfaRequired).toBe(true);
      const loginEmail = await getLastEmail();
      expect(loginEmail.subject).toMatch(/^Your Acme Health verification code: \d{6}$/);
      expect(loginEmail.text).not.toContain('Medplum');
    });

    test('appName brands the enrollment QR code returned at login', async () => {
      const { email, password, project } = await registerBrandedProject();

      // A project-wide MFA requirement forces enrollment during login, so the
      // enrollment URI is built from the login rather than an authenticated request.
      await setProjectMfaRequired(project, true);

      const loginRes = await request(app).post('/auth/login').type('json').send({ email, password, scope: 'openid' });
      expect(loginRes).toHaveStatus(200);
      expect(loginRes.body.mfaEnrollRequired).toBe(true);
      expect(parseEnrollUriLabels(loginRes.body.enrollUri)).toEqual({
        issuer: appName,
        label: `${appName}:${email}`,
      });
    });

    test('projects without a appName keep the Medplum defaults', async () => {
      const email = `unbranded${randomUUID()}@example.com`;
      const password = 'password!@#';
      const { accessToken, project } = await withTestContext(() =>
        registerNew({
          firstName: 'Unbranded',
          lastName: 'User',
          projectName: `Unbranded Project ${randomUUID()}`,
          email,
          password,
        })
      );
      await setAllowedMfaMethods(project, 'totp,email');

      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(statusRes).toHaveStatus(200);
      expect(parseEnrollUriLabels(statusRes.body.enrollUri)).toEqual({
        issuer: 'medplum.com',
        label: `medplum.com:${email}`,
      });

      await enrollEmailMfa(accessToken);
      const parsed = await getLastEmail();
      expect(parsed.subject).toMatch(/^Your Medplum verification code: \d{6}$/);
      expect(parsed.text).toContain('The Medplum Team');
    });

    test('a colon in appName does not corrupt the authenticator app entry', async () => {
      const email = `colon-brand${randomUUID()}@example.com`;
      const password = 'password!@#';
      const { accessToken, project } = await withTestContext(() =>
        registerNew({
          firstName: 'Colon',
          lastName: 'Brand',
          projectName: `Colon Brand Project ${randomUUID()}`,
          email,
          password,
        })
      );

      // Authenticator apps split the label on the first colon, so a app name
      // containing one would otherwise be read as a truncated issuer.
      await setProjectSetting(project, 'appName', 'Acme: Health');

      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(statusRes).toHaveStatus(200);
      expect(parseEnrollUriLabels(statusRes.body.enrollUri)).toEqual({
        issuer: 'Acme Health',
        label: `Acme Health:${email}`,
      });
    });

    test('a user without an email is identified by id, never "undefined"', async () => {
      const email = `no-email${randomUUID()}@example.com`;
      const password = 'password!@#';
      const { accessToken, user } = await withTestContext(() =>
        registerNew({
          firstName: 'No',
          lastName: 'Email',
          projectName: `No Email Project ${randomUUID()}`,
          email,
          password,
        })
      );

      // Users can be invited without an email address, so the account label must
      // still identify them.
      const systemRepo = getGlobalSystemRepo();
      await withTestContext(() => systemRepo.updateResource<User>({ ...user, email: undefined }));

      const statusRes = await request(app).get('/auth/mfa/status').set('Authorization', `Bearer ${accessToken}`);
      expect(statusRes).toHaveStatus(200);
      expect(parseEnrollUriLabels(statusRes.body.enrollUri)).toEqual({
        issuer: 'medplum.com',
        label: `medplum.com:${user.id}`,
      });
    });
  });
});

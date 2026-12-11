// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { badRequest, createReference, Operator } from '@medplum/core';
import type { DomainConfiguration, Login, User, UserSecurityRequest } from '@medplum/fhirtypes';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import express from 'express';
import { pwnedPassword } from 'hibp';
import { simpleParser } from 'mailparser';
import { authenticator } from 'otplib';
import request from 'supertest';
import type { Mock } from 'vitest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import { USER_SECURITY_REQUEST_EXPIRATION_MS } from '../constants';
import { getGlobalSystemRepo, Repository } from '../fhir/repo';
import { minCursorBasedSearchPageSize } from '../fhir/search';
import { generateSecret } from '../oauth/keys';
import { setLoginScope, tryLogin, verifyMfaToken } from '../oauth/utils';
import { setupPwnedPasswordMock, setupRecaptchaMock, withTestContext } from '../test.setup';
import { registerNew } from './register';
import { revokeUserLogins, setPassword } from './setpassword';

const fetchMock = vi.spyOn(globalThis, 'fetch');
const app = express();

describe('Set Password', () => {
  let mockSESv2Client: AwsClientStub<SESv2Client>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.emailProvider = 'awsses';
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    mockSESv2Client = mockClient(SESv2Client);
    mockSESv2Client.on(SendEmailCommand).resolves({ MessageId: 'ID_TEST_123' });

    fetchMock.mockClear();
    (pwnedPassword as unknown as Mock).mockClear();
    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 0);
    setupRecaptchaMock(true);
    getConfig().recaptchaSecretKey = 'testrecaptchasecretkey';
  });

  afterEach(() => {
    mockSESv2Client.restore();
  });

  test('Success', async () => {
    const email = `george${randomUUID()}@example.com`;

    const res = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );
    expect(res).toBeDefined();

    const login = await tryLogin({
      authMethod: 'password',
      scope: 'openid email',
      email,
      password: 'password!@#',
      nonce: 'hqp9aew8yrpwiubejrg',
    });

    const res2 = await request(app).post('/auth/resetpassword').type('json').send({
      email,
      recaptchaToken: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const userInfoRes1 = await request(app).get('/oauth2/userinfo').set('Authorization', `Bearer ${res.accessToken}`);
    expect(userInfoRes1).toHaveStatus(200);
    expect(userInfoRes1.body).toMatchObject({
      email,
      email_verified: false,
    });

    const args = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    const parsed = await simpleParser(args?.Content?.Raw?.Data as Buffer);
    const content = parsed.text as string;
    const url = /(https?:\/\/[^\s]+)/g.exec(content)?.[0] as string;
    const paths = url.split('/');
    const id = paths.at(-2);
    const secret = paths.at(-1);

    const res3 = await request(app).post('/auth/setpassword').type('json').send({
      id,
      secret,
      password: 'my-new-password',
    });
    expect(res3).toHaveStatus(200);

    // Make sure that the user can login with the new password
    const res4 = await request(app).post('/auth/login').type('json').send({
      email: email,
      password: 'my-new-password',
      scope: 'openid',
    });
    expect(res4).toHaveStatus(200);
    const newAccessToken = res4.body.access_token as string;

    // Make sure that the PCR cannot be used again
    const res5 = await request(app).post('/auth/setpassword').type('json').send({
      id,
      secret,
      password: 'bad-guys-trying-to-reuse-code',
    });
    expect(res5).toHaveStatus(400);

    // User must log in again
    const userInfoRes2 = await request(app).get('/oauth2/userinfo').set('Authorization', `Bearer ${newAccessToken}`);
    expect(userInfoRes2).toHaveStatus(401);

    // Make sure that previous active login was revoked
    const userInfoRes3 = await request(app).get('/oauth2/userinfo').set('Authorization', `Bearer ${res.accessToken}`);
    expect(userInfoRes3).toHaveStatus(401);

    // Ensure other Logins are also revoked
    const otherLogin = await getGlobalSystemRepo().readResource<Login>('Login', login.id);
    expect(otherLogin.revoked).toBe(true);
  });

  test('UserSecurityRequest', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
      })
    );

    const res3 = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res3).toHaveStatus(200);

    // Make sure that the user can login with the new password
    const res4 = await request(app).post('/auth/login').type('json').send({
      email: email,
      password: 'my-new-password',
      scope: 'openid',
    });
    expect(res4).toHaveStatus(200);
  });

  test('Setting a password retires earlier links', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const createRequest = (type: UserSecurityRequest['type']): Promise<UserSecurityRequest> =>
      withTestContext(() =>
        systemRepo.createResource<UserSecurityRequest>({
          resourceType: 'UserSecurityRequest',
          type,
          user: createReference(user),
          secret: generateSecret(16),
        })
      );
    const invite = await createRequest('invite');
    const verifyEmail = await createRequest('verify-email');
    const reset = await createRequest('reset');

    const res1 = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({ id: reset.id, secret: reset.secret, password: 'my-new-password' });
    expect(res1).toHaveStatus(200);

    const res2 = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({ id: invite.id, secret: invite.secret, password: 'other-new-password' });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Already used'));

    const stillOpen = await getGlobalSystemRepo().readResource<UserSecurityRequest>(
      'UserSecurityRequest',
      verifyEmail.id as string
    );
    expect(stillOpen.used).toBeFalsy();
  });

  test('Setting a password without a link retires earlier links', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const invite = await withTestContext(() =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'invite',
        user: createReference(user),
        secret: generateSecret(16),
      })
    );

    // As in /auth/changepassword and /admin/projects/setpassword
    await withTestContext(() => setPassword(getGlobalSystemRepo(), user, 'my-new-password'));

    const res = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({ id: invite.id, secret: invite.secret, password: 'other-new-password' });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Already used'));
  });

  test('Setting a password revokes all logins', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );
    const systemRepo = getGlobalSystemRepo();
    const searchLogins = (): Promise<Login[]> =>
      systemRepo.searchResources<Login>({
        resourceType: 'Login',
        count: 100,
        filters: [{ code: 'user', operator: Operator.EQUALS, value: 'User/' + user.id }],
      });

    // More than one page of the default search count
    for (let i = 0; i < 25; i++) {
      await systemRepo.createResource<Login>({
        resourceType: 'Login',
        user: createReference(user),
        authMethod: 'password',
        authTime: new Date().toISOString(),
      });
    }

    await withTestContext(() => setPassword(systemRepo, user, 'my-new-password'));
    const before = await searchLogins();
    expect(before.every((login) => login.revoked)).toBe(true);

    // Several pages at the minimum page size for cursor pagination
    for (let i = 0; i < 45; i++) {
      await systemRepo.createResource<Login>({
        resourceType: 'Login',
        user: createReference(user),
        authMethod: 'password',
        authTime: new Date().toISOString(),
      });
    }

    await withTestContext(() => revokeUserLogins(systemRepo, user, minCursorBasedSearchPageSize));
    const logins = await searchLogins();
    expect(logins).toHaveLength(before.length + 45);
    expect(logins.every((login) => login.revoked)).toBe(true);
  });

  test('Sign-in checked against a password replaced before its login was stored is rejected', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
      })
    );
    const systemRepo = getGlobalSystemRepo();

    // Replace the password after the sign-in has read the user, while it checks the old password
    const compareSpy = vi.spyOn(bcrypt, 'compare').mockImplementationOnce(async () => {
      await setPassword(systemRepo, user, 'my-new-password');
      return true;
    });
    const res = await request(app)
      .post('/auth/login')
      .type('json')
      .send({ email, password: 'password!@#', scope: 'openid' });
    compareSpy.mockRestore();
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Email or password is invalid'));

    const logins = await systemRepo.searchResources<Login>({
      resourceType: 'Login',
      filters: [{ code: 'user', operator: Operator.EQUALS, value: 'User/' + user.id }],
    });
    expect(logins).toHaveLength(2);
    expect(logins.every((login) => login.revoked)).toBe(true);

    const res2 = await request(app)
      .post('/auth/login')
      .type('json')
      .send({ email, password: 'my-new-password', scope: 'openid' });
    expect(res2).toHaveStatus(200);
  });

  test('Sign-in is rejected when the password is replaced just before its login is stored', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
      })
    );
    const systemRepo = getGlobalSystemRepo();

    // The change's revocation runs before the login exists, so only the sign-in can catch it
    const createResource = Repository.prototype.createResource;
    let replaced = false;
    const createSpy = vi.spyOn(Repository.prototype, 'createResource').mockImplementation(async function (
      this: Repository,
      resource,
      options
    ) {
      if (resource.resourceType === 'Login' && !replaced) {
        replaced = true;
        await setPassword(systemRepo, user, 'my-new-password');
      }
      return createResource.call(this, resource, options);
    });
    try {
      const res = await request(app)
        .post('/auth/login')
        .type('json')
        .send({ email, password: 'password!@#', scope: 'openid' });
      expect(replaced).toBe(true);
      expect(res).toHaveStatus(400);
      expect(res.body).toMatchObject(badRequest('Email or password is invalid'));
    } finally {
      createSpy.mockRestore();
    }

    const logins = await systemRepo.searchResources<Login>({
      resourceType: 'Login',
      filters: [{ code: 'user', operator: Operator.EQUALS, value: 'User/' + user.id }],
    });
    expect(logins).toHaveLength(2);
    expect(logins.every((login) => login.revoked)).toBe(true);
  });

  test('Completing a sign-in keeps the revocation from a password change', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
      })
    );
    const systemRepo = getGlobalSystemRepo();
    const secret = authenticator.generateSecret();
    await systemRepo.patchResource<User>('User', user.id, [
      { op: 'add', path: '/mfaEnrolled', value: true },
      { op: 'add', path: '/mfaSecret', value: secret },
    ]);

    const loginRequest = {
      authMethod: 'password',
      email,
      password: 'password!@#',
      scope: 'openid profile',
      nonce: 'nonce',
    } as const;
    const mfaLogin = await withTestContext(() => tryLogin(loginRequest));
    const scopeLogin = await withTestContext(() => tryLogin(loginRequest));
    expect(mfaLogin.membership).toBeDefined();
    expect(scopeLogin.membership).toBeDefined();

    // Both logins were read before the password change revoked them
    await withTestContext(() => setPassword(systemRepo, user, 'my-new-password'));
    await withTestContext(() => verifyMfaToken(mfaLogin, authenticator.generate(secret)));
    await withTestContext(() => setLoginScope(systemRepo, scopeLogin, 'openid'));

    expect((await systemRepo.readResource<Login>('Login', mfaLogin.id)).revoked).toBe(true);
    expect((await systemRepo.readResource<Login>('Login', scopeLogin.id)).revoked).toBe(true);
  });

  test('Expired UserSecurityRequest', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      })
    );

    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Expired'));

    // The old password still works
    const res2 = await request(app).post('/auth/login').type('json').send({
      email,
      password: 'password!@#',
      scope: 'openid',
    });
    expect(res2).toHaveStatus(200);
  });

  test('UserSecurityRequest without expiresAt expires from lastUpdated', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    // Predates the expiresAt field, so it falls back to lastUpdated plus the reset window
    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        meta: {
          lastUpdated: new Date(Date.now() - USER_SECURITY_REQUEST_EXPIRATION_MS.reset - 60_000).toISOString(),
        },
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
      })
    );
    expect(usr.expiresAt).toBeUndefined();

    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Expired'));
  });

  test('UserSecurityRequest cannot be used twice', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    );

    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-second-password',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Already used'));
  });

  test('Breached password does not consume the UserSecurityRequest', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    );

    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 10);
    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'breached-password',
    });
    expect(res).toHaveStatus(400);

    // The link still works with an acceptable password
    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 0);
    const res2 = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res2).toHaveStatus(200);
  });

  test('Failure to apply the password does not consume the UserSecurityRequest', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    );

    // Fail the User write that follows the consume, so the transaction rolls back
    const originalPatch = Repository.prototype.patchResource;
    const updateSpy = vi.spyOn(Repository.prototype, 'patchResource').mockImplementation(async function (
      this: Repository,
      resourceType,
      id,
      patch,
      options
    ) {
      if (resourceType === 'User') {
        throw new Error('Simulated failure');
      }
      return originalPatch.call(this, resourceType, id, patch, options);
    });

    try {
      const res = await request(app).post('/auth/setpassword').type('json').send({
        id: usr.id,
        secret: usr.secret,
        password: 'my-new-password',
      });
      expect(res.status).not.toBe(200);
    } finally {
      updateSpy.mockRestore();
    }

    // The request was not consumed, so the link still works
    const check = await systemRepo.readResource<UserSecurityRequest>('UserSecurityRequest', usr.id);
    expect(check.used).toBeFalsy();

    const res2 = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res2).toHaveStatus(200);
  });

  test('UserSecurityRequest invalid type', async () => {
    const email = `george${randomUUID()}@example.com`;

    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () =>
      systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'verify-email', // Invalid type
        user: createReference(user),
        secret: generateSecret(16),
      })
    );

    const res3 = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res3).toHaveStatus(400);
  });

  test('External auth', async () => {
    const domain = randomUUID() + '.example.com';
    const { user } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email: `george@${domain}`,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );

    const systemRepo = getGlobalSystemRepo();
    const usr = await withTestContext(async () => {
      await getGlobalSystemRepo().createResource<DomainConfiguration>({
        resourceType: 'DomainConfiguration',
        domain,
        identityProvider: {
          authorizeUrl: 'https://example.com/oauth2/authorize',
          tokenUrl: 'https://example.com/oauth2/token',
          userInfoUrl: 'https://example.com/oauth2/userinfo',
          clientId: '123',
          clientSecret: '456',
        },
      });
      return systemRepo.createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        type: 'invite',
        user: createReference(user),
        secret: generateSecret(16),
      });
    });

    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe(
      'Cannot set password for external auth. Contact your system administrator.'
    );
  });

  test('Request filed under a Project that does not own the User', async () => {
    const email = `george${randomUUID()}@example.com`;
    const { user, project } = await withTestContext(() =>
      registerNew({
        projectName: 'Set Password Project',
        firstName: 'George',
        lastName: 'Washington',
        email,
        password: 'password!@#',
        scope: 'openid profile email',
      })
    );
    expect(user.project).toBeUndefined();

    const usr = await withTestContext(() =>
      getGlobalSystemRepo().createResource<UserSecurityRequest>({
        resourceType: 'UserSecurityRequest',
        meta: { project: project.id },
        type: 'reset',
        user: createReference(user),
        secret: generateSecret(16),
      })
    );

    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: usr.id,
      secret: usr.secret,
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Invalid request'));

    const stored = await getGlobalSystemRepo().readResource<UserSecurityRequest>('UserSecurityRequest', usr.id);
    expect(stored.used).toBeFalsy();
    const login = await request(app).post('/auth/login').type('json').send({
      email,
      password: 'password!@#',
      scope: 'openid',
    });
    expect(login).toHaveStatus(200);
  });

  test('Wrong secret', async () => {
    const email = `george${randomUUID()}@example.com`;

    const res = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'George',
      lastName: 'Washington',
      email,
      password: 'password!@#',
      recaptchaToken: 'xyz',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/auth/resetpassword').type('json').send({
      email,
      recaptchaToken: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const args = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    const parsed = await simpleParser(args?.Content?.Raw?.Data as Buffer);
    const content = parsed.text as string;
    const url = /(https?:\/\/[^\s]+)/g.exec(content)?.[0] as string;
    const paths = url.split('/');
    const id = paths[paths.length - 2];

    const res3 = await request(app).post('/auth/setpassword').type('json').send({
      id,
      secret: 'WRONG!',
      password: 'my-new-password',
    });
    expect(res3).toHaveStatus(400);
  });

  test('Breached password', async () => {
    const email = `george${randomUUID()}@example.com`;

    const res = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'George',
      lastName: 'Washington',
      email,
      password: 'password!@#',
      recaptchaToken: 'xyz',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/auth/resetpassword').type('json').send({
      email,
      recaptchaToken: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(mockSESv2Client.commandCalls(SendEmailCommand)).toHaveLength(1);

    const args = mockSESv2Client.commandCalls(SendEmailCommand)[0].args[0].input;
    const parsed = await simpleParser(args?.Content?.Raw?.Data as Buffer);
    const content = parsed.text as string;
    const url = /(https?:\/\/[^\s]+)/g.exec(content)?.[0] as string;
    const paths = url.split('/');
    const id = paths.at(-2);
    const secret = paths.at(-1);

    // Mock the pwnedPassword function to return "1", meaning the password is breached.
    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 1);

    const res3 = await request(app).post('/auth/setpassword').type('json').send({
      id,
      secret,
      password: 'breached',
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body).toMatchObject(badRequest('Password found in breach database'));
  });

  test('Missing id', async () => {
    const res = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({
        id: '',
        secret: generateSecret(16),
        password: 'my-new-password',
      });
    expect(res).toHaveStatus(400);
  });

  test('Missing secret', async () => {
    const res = await request(app).post('/auth/setpassword').type('json').send({
      id: randomUUID(),
      secret: '',
      password: 'my-new-password',
    });
    expect(res).toHaveStatus(400);
  });

  test('Missing password', async () => {
    const res = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({
        id: randomUUID(),
        secret: generateSecret(16),
        password: '',
      });
    expect(res).toHaveStatus(400);
  });

  test('Password too long', async () => {
    const res = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({
        id: randomUUID(),
        secret: generateSecret(16),
        password: 'a'.repeat(73),
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Password must be no more than 72 characters');
  });

  test('Not found', async () => {
    const res = await request(app)
      .post('/auth/setpassword')
      .type('json')
      .send({
        id: randomUUID(),
        secret: generateSecret(16),
        password: 'my-new-password',
      });
    expect(res).toHaveStatus(404);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import * as MedplumCore from '@medplum/core';
import type {
  AccessPolicy,
  ClientApplication,
  Login,
  Observation,
  Patient,
  Project,
  ProjectMembership,
  Reference,
  SmartAppLaunch,
} from '@medplum/fhirtypes';
import express from 'express';
import type * as Jose from 'jose';
import { decodeJwt, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { createClient } from '../admin/client';
import { inviteUser } from '../admin/invite';
import { initApp, shutdownApp } from '../app';
import { setPassword } from '../auth/setpassword';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import { AUTH_CODE_EXPIRATION_MS } from '../constants';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from '../fhir/repo';
import { getCacheRedis } from '../redis';
import {
  addTestUser,
  createTestProject,
  generateSelfSignedCert,
  getSuperAdminTestProject,
  withTestContext,
} from '../test.setup';
import { mockFetchJson, mockFetchStatus, mockFetchText } from '../test.setup.fetch';
import { validateClientCert } from './cert';
import { generateRefreshToken, generateSecret, verifyJwt } from './keys';
import { hashCode } from './utils';

const {
  ContentType,
  createReference,
  encodeBase64,
  encodeBase64Url,
  getReferenceString,
  OAuthClientAssertionType,
  OAuthGrantType,
  OAuthTokenType,
  parseJWTPayload,
  parseSearchRequest,
} = MedplumCore;

type WithId<T> = MedplumCore.WithId<T>;

const joseMockState = vi.hoisted(() => ({ count: 0 }));

const MockJoseMultipleMatchingError = vi.hoisted(() => {
  class JoseMultipleMatchingError extends Error {
    code: string;
    [Symbol.asyncIterator]: () => AsyncIterableIterator<any> = async function* () {
      yield 'key1';
      yield 'key2';
    };
    constructor(message: string, code: string) {
      super(message);
      this.name = 'CustomError';
      this.code = code;
    }
  }
  return JoseMultipleMatchingError;
});

vi.mock('jose', async () => {
  const core = await vi.importActual<typeof MedplumCore>('@medplum/core');
  const original = await vi.importActual<typeof Jose>('jose');
  return {
    ...original,
    jwtVerify: vi.fn(async (credential: string) => {
      const payload = core.parseJWTPayload(credential);
      if (payload.invalid) {
        throw new Error('Verification failed');
      }
      if (payload.multipleMatching) {
        joseMockState.count = payload.successVerified ? joseMockState.count + 1 : 0;
        if (joseMockState.count <= 1) {
          const error = new MockJoseMultipleMatchingError(
            'multiple matching keys found in the JSON Web Key Set',
            'ERR_JWKS_MULTIPLE_MATCHING_KEYS'
          );
          throw error;
        }
        if (joseMockState.count === 2) {
          const error = new MockJoseMultipleMatchingError('Verification fail', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED');
          throw error;
        }
        return { payload };
      }
      return { payload };
    }),
  };
});

const fetchMock = vi.spyOn(globalThis, 'fetch');
describe('OAuth2 Token', () => {
  const app = express();
  const domain = randomUUID() + '.example.com';
  const email = `text@${domain}`;
  const password = randomUUID();
  const redirectUri = `https://${domain}/auth/callback`;
  const externalAuthIssuer = 'https://example.com';
  const alternateIssuer = 'https://alternate.example.com';
  const externalAuthConfigClientId = randomUUID();
  const externalIdentityProvider = {
    authorizeUrl: 'https://example.com/oauth2/authorize',
    tokenUrl: 'https://example.com/oauth2/token',
    userInfoUrl: 'https://example.com/oauth2/userinfo',
    clientId: '123',
    clientSecret: '456',
  };
  const gcipIdentityProvider = {
    ...externalIdentityProvider,
    userInfoUrl: 'https://identitytoolkit.googleapis.com/v1/accounts:lookup',
    userInfoMode: 'gcip' as const,
    userInfoApiKey: 'test-api-key',
  };
  let config: ServerConfig;
  let project: WithId<Project>;
  let client: WithId<ClientApplication>;
  let adminMembership: WithId<ProjectMembership>;
  let accessToken: string;
  let pkceOptionalClient: ClientApplication;
  let externalAuthClient: ClientApplication;
  let gcipAuthClient: ClientApplication;
  let gcipSubjectAuthClient: ClientApplication;
  let gcipMissingKeyClient: ClientApplication;
  let invalidAuthClient: ClientApplication;
  let systemRepo: SystemRepository;
  let userRepo: Repository;

  beforeAll(async () => {
    config = await loadTestConfig();
    await initApp(app, config);

    // Create a test project
    ({
      project,
      client,
      membership: adminMembership,
      accessToken,
    } = await createTestProject({
      withAccessToken: true,
      withClient: true,
      membership: { admin: true },
    }));
    systemRepo = await getProjectSystemRepo(project);

    // Add secondary secret for testing
    client.retiringSecret = generateSecret(32);
    client = await systemRepo.updateResource(client);

    // Create a 2nd client with PKCE optional
    pkceOptionalClient = await systemRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secret: generateSecret(32),
      retiringSecret: generateSecret(32),
      pkceOptional: true,
    });

    // Create access policy
    const accessPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      meta: { project: project.id },
      resource: [{ resourceType: '*' }],
      ipAccessRule: [
        { name: 'Block test', value: '6.6.6.6', action: 'block' },
        { name: 'Allow by default', value: '*', action: 'allow' },
      ],
    });

    // Create a test user
    const { user, membership } = await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      email,
    });

    // Set the access policy
    await systemRepo.updateResource({
      ...membership,
      accessPolicy: createReference(accessPolicy),
    });

    // Set the test user password
    await setPassword(systemRepo, user, password);
    userRepo = systemRepo.withOverrideConfig({ author: membership.profile });

    // Create a new client application with external auth
    externalAuthClient = await createClient(systemRepo, {
      project,
      name: 'External Auth Client',
      redirectUri,
      identityProvider: externalIdentityProvider,
    });

    gcipAuthClient = await createClient(systemRepo, {
      project,
      name: 'GCIP Auth Client',
      redirectUri,
      identityProvider: gcipIdentityProvider,
    });

    gcipSubjectAuthClient = await createClient(systemRepo, {
      project,
      name: 'GCIP Subject Auth Client',
      redirectUri,
      identityProvider: {
        ...gcipIdentityProvider,
        useSubject: true,
      },
    });

    gcipMissingKeyClient = await createClient(systemRepo, {
      project,
      name: 'GCIP Missing Key Client',
      redirectUri,
      identityProvider: {
        ...externalIdentityProvider,
        userInfoUrl: 'https://identitytoolkit.googleapis.com/v1/accounts:lookup',
        userInfoMode: 'gcip',
      },
    });

    // Create an invalid external auth client with invalid URLs
    invalidAuthClient = await createClient(systemRepo, {
      project,
      name: 'Invalid Auth Client',
      redirectUri,
      identityProvider: {
        authorizeUrl: 'file://example.com/oauth2/authorize',
        tokenUrl: 'file://example.com/oauth2/token',
        userInfoUrl: 'file://example.com/oauth2/userinfo',
        clientId: '123',
        clientSecret: '456',
      },
    });
  });

  afterEach(() => {
    joseMockState.count = 0;
    vi.mocked(jwtVerify).mockClear();
    fetchMock.mockClear();
    config.externalAuthProviders = undefined;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Token with wrong Content-Type', async () => {
    const res = await request(app).post('/oauth2/token').type('json').send({
      foo: 'bar',
    });
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Unsupported content type');
  });

  test('Token with missing grant type', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: '',
      code: 'fake-code',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing grant_type');
  });

  test('Token with unsupported grant type', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'xyz',
      code: 'fake-code',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Unsupported grant_type');
  });

  test('Token for client credentials success', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();

    const loginId = decodeJwt(res.body.access_token).login_id as string;
    const login = await systemRepo.readResource<Login>('Login', loginId);
    expect(login.meta?.project).toBe(project.id);
  });

  test.each(['ProjectMembership', 'Project'] as const)(
    'Token for client credentials with inactive %s',
    async (type) => {
      const inactive = await createTestProject({ withClient: true });
      const target = type === 'Project' ? inactive.project : inactive.membership;
      await withTestContext(() => systemRepo.updateResource({ ...target, active: false }));

      const res = await request(app).post('/oauth2/token').type('form').send({
        grant_type: 'client_credentials',
        client_id: inactive.client.id,
        client_secret: inactive.client.secret,
      });
      expect(res).toHaveStatus(400);
      expect(res.body.error).toBe('access_denied');
      expect(res.body.error_description).toBe(type === 'Project' ? 'Project not active' : 'Profile not active');
    }
  );

  test.each([
    ['openid', 200],
    ['openid system/*.rs', 400],
  ] as const)('Token for super admin client credentials with scope %s', async (scope, status) => {
    const superAdmin = await createTestProject({ superAdmin: true, withClient: true });
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: superAdmin.client.id,
      client_secret: superAdmin.client.secret,
      scope,
    });
    expect(res).toHaveStatus(status);
    if (status === 400) {
      expect(res.body.error_description).toBe('SMART scopes are not supported for super admin logins');
    }
  });

  test('Token for client credentials with missing client_id', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: '',
      client_secret: 'big-long-string',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing client_id');
  });

  test('Token for client credentials with missing client_secret', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: '',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing client_secret');
  });

  test('Token for client credentials with wrong client_id', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: randomUUID(),
      client_secret: 'big-long-string',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Token for client credentials with wrong client_secret', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: 'wrong-client-id',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid secret');
  });

  test('Token for client credentials with secondary client_secret', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.retiringSecret,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
  });

  test('Token for client credentials authentication header success', async () => {
    const res = await request(app)
      .post('/oauth2/token')
      .type('form')
      .set('Authorization', 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64'))
      .send({
        grant_type: 'client_credentials',
      });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
  });

  test('Token for client credentials wrong authentication header', async () => {
    const res = await request(app).post('/oauth2/token').type('form').set('Authorization', 'Bearer xyz').send({
      grant_type: 'client_credentials',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid authorization header');
  });

  test('Client credentials auth header empty secret', async () => {
    // Create a client without an secret
    const badClient = await withTestContext(() =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        name: 'Bad Client',
        description: 'Bad Client',
        secret: '',
        redirectUris: ['https://example.com'],
      })
    );

    const header = Buffer.from(badClient.id + ':' + badClient.secret).toString('base64');
    const res = await request(app)
      .get('/fhir/R4/Patient')
      .type('form')
      .set('Authorization', 'Basic ' + header)
      .send();
    expect(res).toHaveStatus(401);
  });

  test('Token for client empty secret', async () => {
    // Create a client without an secret
    const badClient = await withTestContext(() =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        name: 'Bad Client',
        description: 'Bad Client',
        secret: '',
        redirectUris: ['https://example.com'],
      })
    );

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: badClient.id,
      client_secret: 'wrong-client-secret',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Token for client without project membership', async () => {
    const client = await withTestContext(() =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        name: 'Client without project membership',
        secret: generateSecret(32),
      })
    );

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Token for client in "off" status', async () => {
    const { client } = await createTestProject({ withClient: true });
    await withTestContext(() => systemRepo.updateResource<ClientApplication>({ ...client, status: 'off' }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Token for client in "active" status', async () => {
    const { client } = await createTestProject({ withClient: true });
    await withTestContext(() => systemRepo.updateResource<ClientApplication>({ ...client, status: 'active' }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
  });

  test('Token for client with inactive ProjectMembership', async () => {
    const { client, membership } = await createTestProject({ withClient: true });

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    const accessToken = res.body.access_token;
    expect(accessToken).toBeDefined();

    const res1 = await request(app).get('/auth/me').set('Authorization', `Bearer ${accessToken}`).send();
    expect(res1).toHaveStatus(200);

    // Disable membership, access should be denied after
    await systemRepo.updateResource<ProjectMembership>({ ...membership, active: false });

    const res2 = await request(app).get('/auth/me').set('Authorization', `Bearer ${accessToken}`).send();
    expect(res2).toHaveStatus(401);
  });

  test('Client credentials on project-scoped URL uses membership for that project', async () => {
    const { client, project: homeProject } = await createTestProject({ withClient: true });
    const { project: otherProject } = await createTestProject();
    await withTestContext(() =>
      getGlobalSystemRepo().createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(otherProject),
        user: createReference(client),
        profile: createReference(client),
      })
    );

    for (const target of [homeProject, otherProject]) {
      const res = await request(app).post(`/projects/${target.id}/oauth2/token`).type('form').send({
        grant_type: 'client_credentials',
        client_id: client.id,
        client_secret: client.secret,
      });
      expect(res).toHaveStatus(200);
      expect(res.body.project.reference).toBe(getReferenceString(target));
    }

    const basicAuth = 'Basic ' + encodeBase64(client.id + ':' + client.secret);
    const res2 = await request(app)
      .get(`/projects/${otherProject.id}/fhir/R4/Patient`)
      .set('Authorization', basicAuth)
      .send();
    expect(res2).toHaveStatus(200);

    const res3 = await request(app).post(`/projects/${randomUUID()}/oauth2/token`).type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error_description).toBe('Invalid client');
  });

  test('Client credentials without project-scoped URL uses membership in project of client', async () => {
    const { client, project: homeProject, membership } = await createTestProject({ withClient: true });
    const { project: otherProject } = await createTestProject();
    const systemRepo = getGlobalSystemRepo();
    await withTestContext(() =>
      systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: createReference(otherProject),
        user: createReference(client),
        profile: createReference(client),
      })
    );
    // Rewrite the home membership so the other one is stored first
    await withTestContext(() => systemRepo.updateResource({ ...membership, userName: randomUUID() }));

    const credentials = { grant_type: 'client_credentials', client_id: client.id, client_secret: client.secret };
    const res = await request(app).post('/oauth2/token').type('form').send(credentials);
    expect(res).toHaveStatus(200);
    expect(res.body.project.reference).toBe(getReferenceString(homeProject));

    await withTestContext(() => systemRepo.deleteResource('ProjectMembership', membership.id));

    const res2 = await request(app).post('/oauth2/token').type('form').send(credentials);
    expect(res2).toHaveStatus(400);
    expect(res2.body.error_description).toBe('Invalid client');

    const basicAuth = 'Basic ' + encodeBase64(client.id + ':' + client.secret);
    const res3 = await request(app).get('/fhir/R4/Patient').set('Authorization', basicAuth).send();
    expect(res3).toHaveStatus(401);
  });

  test('Client credentials IP address restriction', async () => {
    const { client } = await createTestProject({
      withClient: true,
      withAccessToken: true,
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: '*' }],
        ipAccessRule: [
          { name: 'Block test', value: '6.6.6.6', action: 'block' },
          { name: 'Allow by default', value: '*', action: 'allow' },
        ],
      },
    });

    // Login with client credentials from 6.6.6.6
    // Should fail because of IP address block
    const res1 = await request(app).post('/oauth2/token').set('X-Forwarded-For', '6.6.6.6').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res1).toHaveStatus(400);
    expect(res1.body.error).toBe('invalid_request');
    expect(res1.body.error_description).toBe('IP address not allowed');

    // Login with client credentials from 5.5.5.5
    // Should succeed
    const res2 = await request(app).post('/oauth2/token').set('X-Forwarded-For', '5.5.5.5').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.error).toBeUndefined();
    expect(res2.body.access_token).toBeDefined();
  });

  test('Token for authorization_code with missing code', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: '',
      code_verifier: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing code');
  });

  test('Token for authorization_code with bad code', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: 'xyzxyz',
      code_verifier: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid code');
  });

  test('Token for authorization_code with expired code', async () => {
    const createLogin = (lastUpdated: string): Promise<WithId<Login>> =>
      systemRepo.createResource<Login>({
        resourceType: 'Login',
        meta: { lastUpdated },
        authMethod: 'password',
        project: createReference(project),
        client: createReference(client),
        membership: createReference(adminMembership),
        user: adminMembership.user,
        authTime: new Date().toISOString(),
        scope: 'openid',
        nonce: randomUUID(),
        code: generateSecret(16),
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });

    const freshLogin = await createLogin(new Date().toISOString());
    const res1 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: freshLogin.code,
      code_verifier: 'xyz',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.access_token).toBeDefined();

    const staleLogin = await createLogin(new Date(Date.now() - AUTH_CODE_EXPIRATION_MS - 1000).toISOString());
    expect(staleLogin.meta?.lastUpdated).not.toBe(freshLogin.meta?.lastUpdated);
    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: staleLogin.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_grant');
    expect(res2.body.error_description).toBe('Authorization code expired');
  });

  test('Token for authorization_code with invalid client ID', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: 'INVALID',
      code: '',
      code_verifier: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing code');
  });

  test('Token for authorization_code with invalid authorization header', async () => {
    const res = await request(app).post('/oauth2/token').set('Authorization', 'Bearer xyz').type('form').send({
      grant_type: 'authorization_code',
      code: '',
      code_verifier: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid authorization header');
  });

  test('Authorization code missing verification', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_request');
    expect(res2.body.error_description).toBe('Missing verification context');
  });

  test('Authorization code missing code_verifier', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_request');
    expect(res2.body.error_description).toBe('Missing code verifier');
  });

  test('Authorization code token with code verifier success', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid profile email',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid profile email');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();

    const idToken = parseJWTPayload(res2.body.id_token);
    expect(idToken.email).toBe(email);
  });

  test('Authorization code token with incorrect code verifier and client secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid profile email',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Basic ' + encodeBase64(client.id + ':' + client.secret))
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: res.body.code,
        code_verifier: 'incorrect',
      });
    expect(res2).toHaveStatus(400);
    expect(res2.body.access_token).toBeUndefined();
  });

  test('Authorization code token with code challenge and PKCE optional', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      clientId: pkceOptionalClient.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();
  });

  test('Logs pkceOptional code redemption without PKCE or client authentication', async () => {
    const codeVerifier = randomUUID();
    const challenge = { codeChallenge: hashCode(codeVerifier), codeChallengeMethod: 'S256' };

    // Each redemption uses a fresh client so the per-client log throttle does not suppress it
    const redeem = async (
      login: Record<string, string>,
      token: (client: WithId<ClientApplication>) => Record<string, string | string[]>,
      basicAuth?: (client: WithId<ClientApplication>) => string
    ): Promise<Record<string, unknown> | undefined> => {
      const client = await systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: generateSecret(32),
        pkceOptional: true,
      });
      const res = await request(app)
        .post('/auth/login')
        .type('json')
        .send({ clientId: client.id, email, password, ...login });
      expect(res).toHaveStatus(200);

      const warnSpy = vi.spyOn(MedplumCore.Logger.prototype, 'warn');
      let tokenReq = request(app).post('/oauth2/token').type('form');
      if (basicAuth) {
        tokenReq = tokenReq.set('Authorization', 'Basic ' + Buffer.from(basicAuth(client)).toString('base64'));
      }
      const res2 = await tokenReq.send({ grant_type: 'authorization_code', code: res.body.code, ...token(client) });
      expect(res2).toHaveStatus(200);
      const call = warnSpy.mock.calls.find(
        ([msg]) => msg === 'Authorization code redeemed by pkceOptional client without verification'
      );
      warnSpy.mockRestore();
      return call?.[1] as Record<string, unknown> | undefined;
    };

    // Client secret: not logged
    expect(await redeem({}, (c) => ({ client_id: c.id, client_secret: c.secret as string }))).toBeUndefined();

    // Valid code verifier: not logged
    expect(await redeem(challenge, () => ({ code_verifier: codeVerifier }))).toBeUndefined();

    // Code challenge without verifier or client authentication: logged
    expect(await redeem(challenge, () => ({}))).toMatchObject({
      reason: 'no-pkce-no-client-auth',
      authMethod: 'none',
      hasCodeChallenge: true,
      hasCodeVerifier: false,
      clientIdPresented: false,
    });

    // Wrong code verifier, even with a client secret: logged
    expect(
      await redeem(challenge, (c) => ({ client_id: c.id, client_secret: c.secret as string, code_verifier: 'wrong' }))
    ).toMatchObject({ reason: 'invalid-code-verifier', authMethod: 'client_secret_post', hasCodeVerifier: true });

    // Non-string code verifier: logged, and does not break the request
    expect(await redeem(challenge, () => ({ code_verifier: ['a', 'b'] }))).toMatchObject({
      reason: 'invalid-code-verifier',
      hasCodeVerifier: true,
    });

    // Basic auth header with a client ID but no secret is not client authentication: logged
    expect(
      await redeem(
        {},
        () => ({}),
        (c) => c.id
      )
    ).toMatchObject({
      reason: 'no-pkce-no-client-auth',
      authMethod: 'client_secret_basic',
      clientIdPresented: true,
    });
  });

  test('Authorization code token with wrong client secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      clientId: pkceOptionalClient.id,
      email,
      password,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      client_id: pkceOptionalClient.id,
      client_secret: 'wrong',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_request');
    expect(res2.body.error_description).toBe('Invalid secret');
  });

  test('Authorization code token with secondary client secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      clientId: pkceOptionalClient.id,
      email,
      password,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      client_id: pkceOptionalClient.id,
      client_secret: pkceOptionalClient.retiringSecret,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.error).toBeUndefined();
    expect(res2.body.access_token).toBeDefined();
  });

  test('Authorization code token with client secret success', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      clientId: pkceOptionalClient.id,
      email,
      password,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      client_id: pkceOptionalClient.id,
      client_secret: pkceOptionalClient.secret,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();
  });

  test('Authorization code revoked', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    // Find the login
    const loginBundle = await systemRepo.search<Login>(parseSearchRequest('Login?code=' + res.body.code));
    expect(loginBundle.entry).toHaveLength(1);

    // Revoke the login
    const login = loginBundle.entry?.[0]?.resource as Login;
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        revoked: true,
      })
    );

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_grant');
    expect(res2.body.error_description).toBe('Token revoked');
  });

  test('Authorization code token success with refresh using legacy remember flag', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      remember: true,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();
  });

  test('Authorization code token success with refresh using scope=offline', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();
  });

  test('Authorization code token success with refresh using scope=offline_access', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();
  });

  test('Authorization code token success with client ID', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: client.id,
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
  });

  test('Authorization code token failure with client ID', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: 'wrong-client-id',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.error).toBe('invalid_request');
    expect(res2.body.error_description).toBe('Invalid client');
  });

  test('Authorization code token failure already granted', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_grant');
    expect(res3.body.error_description).toBe('Token already granted');
  });

  test('Refresh token without token', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: '',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid refresh token');
  });

  test('Refresh token with malformed token', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid refresh token');
  });

  test('Refresh token success', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.token_type).toBe('Bearer');
    expect(res3.body.scope).toBe('openid offline_access');
    expect(res3.body.expires_in).toBe(3600);
    expect(res3.body.id_token).toBeDefined();
    expect(res3.body.access_token).toBeDefined();
    expect(res3.body.refresh_token).toBeDefined();
  });

  test('Refresh token success for the Medplum CLI', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: 'medplum-cli',
      redirectUri: 'http://localhost:9615',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: 'medplum-cli',
      code: res.body.code,
      code_verifier: 'xyz',
      redirect_uri: 'http://localhost:9615',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.access_token).toBeDefined();
  });

  test('Refresh token failed for no refresh secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid refresh token',
    });
  });

  test('Refresh token failed for no refresh_secret claim', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();
    const refreshToken = res2.body.refresh_token;

    const decodedToken = decodeJwt(refreshToken);
    decodedToken['refresh_secret'] = undefined;
    const invalidRefreshToken = new SignJWT(decodedToken);

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: invalidRefreshToken,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid refresh token',
    });
  });

  test('Refresh token failure with S256 code', async () => {
    const code = randomUUID();
    const codeHash = hashCode(code);

    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: codeHash,
      codeChallengeMethod: 'S256',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: codeHash, // sending hash, should be code
    });
    expect(res2).toHaveStatus(400);
  });

  test('Refresh token success with S256 code', async () => {
    const code = randomUUID();
    const codeHash = hashCode(code);

    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: codeHash,
      codeChallengeMethod: 'S256',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: code,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.token_type).toBe('Bearer');
    expect(res3.body.scope).toBe('openid offline_access');
    expect(res3.body.expires_in).toBe(3600);
    expect(res3.body.id_token).toBeDefined();
    expect(res3.body.access_token).toBeDefined();
    expect(res3.body.refresh_token).toBeDefined();
  });

  test('Refresh token revoked', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    // Find the login
    const loginBundle = await systemRepo.search<Login>(parseSearchRequest('Login?code=' + res.body.code));
    expect(loginBundle.entry).toHaveLength(1);

    // Revoke the login
    const login = loginBundle.entry?.[0]?.resource as Login;
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        revoked: true,
      })
    );

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_grant');
    expect(res3.body.error_description).toBe('Token revoked');
  });

  test.each(['ProjectMembership', 'Project'] as const)('Refresh token with inactive %s', async (type) => {
    // Use a dedicated user and project so deactivating them does not affect other tests
    const inactiveEmail = `test-${randomUUID()}@example.com`;
    const inactivePassword = 'test-password';
    const { project: inactiveProject } = await createTestProject();
    await inviteUser({
      project: inactiveProject,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'Test',
      email: inactiveEmail,
      password: inactivePassword,
    });

    const res = await request(app).post('/auth/login').type('json').send({
      email: inactiveEmail,
      password: inactivePassword,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.refresh_token).toBeDefined();

    // Find the login
    const loginBundle = await systemRepo.search<Login>(parseSearchRequest('Login?code=' + res.body.code));
    expect(loginBundle.entry).toHaveLength(1);

    const login = loginBundle.entry?.[0]?.resource as Login;
    const membership = await systemRepo.readReference<ProjectMembership>(
      login.membership as Reference<ProjectMembership>
    );
    const target = type === 'Project' ? inactiveProject : membership;
    await withTestContext(() => systemRepo.updateResource({ ...target, active: false }));

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('access_denied');
    expect(res3.body.error_description).toBe(type === 'Project' ? 'Project not active' : 'Profile not active');
  });

  test('Refresh token Basic auth success', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Basic ' + Buffer.from(client.id + ':' + client.secret).toString('base64'))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: res2.body.refresh_token,
      });
    expect(res3).toHaveStatus(200);
    expect(res3.body.token_type).toBe('Bearer');
    expect(res3.body.scope).toBe('openid offline_access');
    expect(res3.body.expires_in).toBe(3600);
    expect(res3.body.id_token).toBeDefined();
    expect(res3.body.access_token).toBeDefined();
    expect(res3.body.refresh_token).toBeDefined();
  });

  test('Refresh token Basic auth failure wrong auth type', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Bearer ' + Buffer.from(client.id + ':' + client.secret).toString('base64'))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: res2.body.refresh_token,
      });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_request');
    expect(res3.body.error_description).toBe('Invalid authorization header');
  });

  test('Refresh token Basic auth failure wrong client ID', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Basic ' + Buffer.from('wrong-id:' + client.secret).toString('base64'))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: res2.body.refresh_token,
      });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_grant');
    expect(res3.body.error_description).toBe('Incorrect client');
  });

  test('Refresh token Basic auth failure wrong secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Basic ' + Buffer.from(client.id + ':').toString('base64'))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: res2.body.refresh_token,
      });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_grant');
    expect(res3.body.error_description).toBe('Incorrect client secret');
  });

  test('Refresh token Basic auth failure incorrect secret', async () => {
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.refresh_token).toBeDefined();

    const res3 = await request(app)
      .post('/oauth2/token')
      .set('Authorization', 'Basic ' + Buffer.from(client.id + ':' + randomUUID()).toString('base64'))
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: res2.body.refresh_token,
      });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_request');
    expect(res3.body.error_description).toBe('Invalid secret');
  });

  test('Refresh token rotation', async () => {
    // 1) Authorize
    // 2) Get tokens with grant_type=authorization_code
    // 3) Get tokens with grant_type=refresh_token
    // 4) Get tokens again with grant_type=refresh_token
    // 5) Verify that replaying the first refresh token is rejected and revokes the login

    // 1) Authorize
    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    // 2) Get tokens with grant_type=authorization_code
    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    // 3) Get tokens with grant_type=refresh_token
    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.token_type).toBe('Bearer');
    expect(res3.body.scope).toBe('openid offline_access');
    expect(res3.body.expires_in).toBe(3600);
    expect(res3.body.id_token).toBeDefined();
    expect(res3.body.access_token).toBeDefined();
    expect(res3.body.refresh_token).toBeDefined();

    // 4) Get tokens again with grant_type=refresh_token
    const res4 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res3.body.refresh_token,
    });
    expect(res4).toHaveStatus(200);
    expect(res4.body.token_type).toBe('Bearer');
    expect(res4.body.scope).toBe('openid offline_access');
    expect(res4.body.expires_in).toBe(3600);
    expect(res4.body.id_token).toBeDefined();
    expect(res4.body.access_token).toBeDefined();
    expect(res4.body.refresh_token).toBeDefined();

    // 5) Verify that the first refresh token is invalid, and that replaying it revokes the login.
    //    It is older than the previous token, so the grace period does not apply.
    const res5 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res5).toHaveStatus(400);
    expect(res5.body).toMatchObject({ error: 'invalid_grant', error_description: 'Token revoked' });
  });

  test('accessTokenLifetime -- Valid duration', async () => {
    // Create a new client application with external auth
    const validLifetimeClient = await createClient(systemRepo, {
      project,
      name: 'accessTokenLifetime - Valid Client',
      accessTokenLifetime: '60s',
    });

    expect(validLifetimeClient?.id).toBeDefined();
    expect(validLifetimeClient?.secret).toBeDefined();

    const res = await request(app).post('/auth/login').type('json').send({
      clientId: validLifetimeClient.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: validLifetimeClient.id,
      code: res.body.code,
      code_verifier: 'xyz',
      scope: 'openid offline_access',
    });

    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(60);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const claims = (await verifyJwt(res2.body.access_token)).payload;
    expect(claims.exp).toStrictEqual((claims.iat as number) + 60);
  });

  test('accessTokenLifetime -- Invalid duration', async () => {
    // Create a new client application with external auth
    await expect(
      createClient(systemRepo, {
        project,
        name: 'accessTokenLifetime - Invalid Client',
        accessTokenLifetime: 'medplum',
      })
    ).rejects.toThrow(
      /Constraint clapp-1 not met: Token lifetime must be a valid string representing time duration (eg. 2w, 1h)*/
    );

    await expect(
      createClient(systemRepo, {
        project,
        name: 'accessTokenLifetime - Invalid Client',
        accessTokenLifetime: '300',
      })
    ).rejects.toThrow(
      /Constraint clapp-1 not met: Token lifetime must be a valid string representing time duration (eg. 2w, 1h)*/
    );
  });

  test('refreshTokenLifetime -- Valid duration', async () => {
    // Create a new client application with external auth
    const validLifetimeClient = await createClient(systemRepo, {
      project,
      name: 'refreshTokenLifetime - Valid Client',
      refreshTokenLifetime: '60s',
    });

    expect(validLifetimeClient?.id).toBeDefined();
    expect(validLifetimeClient?.secret).toBeDefined();

    const res = await request(app).post('/auth/login').type('json').send({
      clientId: validLifetimeClient.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      client_id: validLifetimeClient.id,
      code: res.body.code,
      code_verifier: 'xyz',
      scope: 'openid offline_access',
    });

    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();

    const claims = (await verifyJwt(res2.body.refresh_token)).payload;
    expect(claims.exp).toStrictEqual((claims.iat as number) + 60);
  });

  test('refreshTokenLifetime -- Invalid duration', async () => {
    // Create a new client application with external auth
    await expect(
      createClient(systemRepo, {
        project,
        name: 'refreshTokenLifetime - Invalid Client',
        refreshTokenLifetime: 'medplum',
      })
    ).rejects.toThrow(
      /Constraint clapp-1 not met: Token lifetime must be a valid string representing time duration (eg. 2w, 1h)*/
    );

    await expect(
      createClient(systemRepo, {
        project,
        name: 'refreshTokenLifetime - Invalid Client',
        refreshTokenLifetime: '300',
      })
    ).rejects.toThrow(
      /Constraint clapp-1 not met: Token lifetime must be a valid string representing time duration (eg. 2w, 1h)*/
    );
  });

  test('Patient in token response', async () => {
    const patientEmail = `test-patient-${randomUUID()}@example.com`;
    const patientPassword = 'test-patient-password';

    // Invite a test patient
    const testPatient = await withTestContext(async () => {
      const patient = await inviteUser({
        project,
        resourceType: 'Patient',
        firstName: 'Test',
        lastName: 'Patient',
        email: patientEmail,
      });
      expect(patient.user).toBeDefined();
      expect(patient.profile).toBeDefined();

      // Force set the password
      await setPassword(systemRepo, patient.user, patientPassword);
      return patient;
    });

    // Authenticate
    const res = await request(app).post('/auth/login').type('json').send({
      email: patientEmail,
      password: patientPassword,
      clientId: client.id,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access',
    });
    expect(res).toHaveStatus(200);

    // Get tokens
    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.patient).toStrictEqual(testPatient.profile.id);
  });

  test('Client assertion success', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ 'urn:example:claim': true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
  });

  test('Client assertion client not found', async () => {
    const fakeClientId = randomUUID();

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ 'urn:example:claim': true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(fakeClientId)
      .setSubject(fakeClientId)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Client not found',
    });
  });

  test('Client assertion missing jwks URL', async () => {
    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ 'urn:example:claim': true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client.id)
      .setSubject(client.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Client must have a JWK Set URL',
    });
  });

  test('Client assertion invalid audience', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ 'urn:example:claim': true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('https://invalid-audience.com')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion audience',
    });
  });

  test('Client assertion invalid issuer', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ 'urn:example:claim': true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer('invalid-issuer')
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion issuer',
    });
  });

  test('Client assertion invalid signature', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ invalid: true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion signature',
    });
  });

  test('Client assertion multiple matching 3rd check success', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ multipleMatching: true, successVerified: true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    vi.mocked(jwtVerify).mockClear();
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(200);
    expect(jwtVerify).toHaveBeenCalledTimes(3);
  });

  test('Client assertion multiple inner error', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ multipleMatching: true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(jwtVerify).toHaveBeenCalledTimes(2);
  });

  test('Client assertion invalid assertion type', async () => {
    const client2 = await withTestContext(async () => {
      // Create a new client
      const client = await createClient(systemRepo, { project, name: 'Test Client 2' });
      // Set the client jwksUri
      await systemRepo.updateResource<ClientApplication>({ ...client, jwksUri: 'https://example.com/jwks.json' });
      return client;
    });

    // Create the JWT
    const keyPair = await generateKeyPair('ES384');
    const jwt = await new SignJWT({ invalid: true })
      .setProtectedHeader({ alg: 'ES384' })
      .setIssuedAt()
      .setIssuer(client2.id)
      .setSubject(client2.id)
      .setAudience('http://localhost:8103/oauth2/token')
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    expect(jwt).toBeDefined();

    // Then use the JWT for a client credentials grant
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer',
      client_assertion: jwt,
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Unsupported client assertion type',
    });
  });

  test('Client assertion missing JWT', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.ClientCredentials,
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: '', // empty JWT
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion',
    });
  });

  test('Client assertion invalid JWT', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.ClientCredentials,
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: 'foo', // not a valid JWT
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion',
    });
  });

  test('Client assertion with invalid JSON payload', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.ClientCredentials,
      client_assertion_type: OAuthClientAssertionType.JwtBearer,
      client_assertion: 'eyJhbGciOiJIUzI1NiJ9.dWk.sig', // payload base64url-decodes to "ui"
    });
    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Invalid client assertion',
    });
  });

  test('Smart App Launch tokens', async () => {
    // Create a SmartAppLaunch
    const launch = await withTestContext(() =>
      userRepo.createResource<SmartAppLaunch>({
        resourceType: 'SmartAppLaunch',
        meta: { project: project.id },
        patient: { reference: `Patient/${randomUUID()}` },
        encounter: { reference: `Encounter/${randomUUID()}` },
      })
    );

    const res = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      launch: launch.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      client_id: client.id,
      client_secret: client.secret,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.patient).toBeDefined();
    expect(res2.body.encounter).toBeDefined();
  });

  test.each([
    ['another user', () => systemRepo, async () => project.id],
    ['another project', () => userRepo, async () => (await createTestProject()).project.id],
  ])('Smart App Launch from %s', async (_, getRepo, getProjectId) => {
    const launchProjectId = await getProjectId();
    const launch = await withTestContext(() =>
      getRepo().createResource<SmartAppLaunch>({
        resourceType: 'SmartAppLaunch',
        meta: { project: launchProjectId },
        patient: { reference: `Patient/${randomUUID()}` },
      })
    );

    const res = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      launch: launch.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Invalid launch');
  });

  test.each([
    {
      fieldName: 'patient',
      resourceType: 'Patient',
      externalId: '0e4af968e733693405e943e1',
      identifierSystem: 'https://healthgorilla.com/patient-id',
      responseField: 'patient',
    },
    {
      fieldName: 'encounter',
      resourceType: 'Encounter',
      externalId: 'VISIT-12345',
      identifierSystem: 'https://example.com/visit-id',
      responseField: 'encounter',
    },
  ])(
    'Smart App Launch with $fieldName identifier returns identifier value',
    async ({ fieldName, resourceType, externalId, identifierSystem, responseField }) => {
      const fhirId = randomUUID();

      // Create a SmartAppLaunch with both reference and identifier
      const launch = await withTestContext(() =>
        userRepo.createResource<SmartAppLaunch>({
          resourceType: 'SmartAppLaunch',
          meta: { project: project.id },
          [fieldName]: {
            reference: `${resourceType}/${fhirId}`,
            identifier: {
              system: identifierSystem,
              value: externalId,
            },
          },
        })
      );

      const res = await request(app).post('/auth/login').type('json').send({
        clientId: client.id,
        launch: launch.id,
        email,
        password,
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
      expect(res).toHaveStatus(200);

      const res2 = await request(app).post('/oauth2/token').type('form').send({
        grant_type: 'authorization_code',
        code: res.body.code,
        client_id: client.id,
        client_secret: client.secret,
        code_verifier: 'xyz',
      });
      expect(res2).toHaveStatus(200);
      // When identifier is present, it should be returned instead of the FHIR resource ID
      expect(res2.body[responseField]).toBe(externalId);
    }
  );

  test('Smart App Launch cannot be updated or deleted to alter an issued token context', async () => {
    const patientA = await userRepo.createResource<Patient>({
      resourceType: 'Patient',
      meta: { project: project.id },
    });
    const patientB = await userRepo.createResource<Patient>({
      resourceType: 'Patient',
      meta: { project: project.id },
    });
    const observationA = await userRepo.createResource<Observation>({
      resourceType: 'Observation',
      meta: { project: project.id },
      status: 'final',
      code: { text: 'A' },
      subject: createReference(patientA),
    });
    const observationB = await userRepo.createResource<Observation>({
      resourceType: 'Observation',
      meta: { project: project.id },
      status: 'final',
      code: { text: 'B' },
      subject: createReference(patientB),
    });
    const launch = await userRepo.createResource<SmartAppLaunch>({
      resourceType: 'SmartAppLaunch',
      meta: { project: project.id },
      patient: createReference(patientA),
    });
    const originalAuthor = launch.meta?.author?.reference;

    // Sign in with the launch and a patient-scoped access token
    const loginRes = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      launch: launch.id,
      email,
      password,
      scope: 'openid offline_access patient/Observation.rs',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(loginRes).toHaveStatus(200);
    const tokenRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.AuthorizationCode,
      code: loginRes.body.code,
      client_id: client.id,
      client_secret: client.secret,
      code_verifier: 'xyz',
    });
    expect(tokenRes).toHaveStatus(200);
    expect(tokenRes.body.patient).toBe(patientA.id);
    const accessToken = tokenRes.body.access_token as string;
    const refreshToken = tokenRes.body.refresh_token as string;

    // A second user, without patient scopes, attempts to update or delete the launch
    const writerEmail = `writer-${randomUUID()}@example.com`;
    const writerPassword = randomUUID();
    const { user: writerUser } = await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'Writer',
      lastName: 'User',
      email: writerEmail,
    });
    await setPassword(systemRepo, writerUser, writerPassword);
    const writerLogin = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email: writerEmail,
      password: writerPassword,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(writerLogin).toHaveStatus(200);
    const writerTokenRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.AuthorizationCode,
      code: writerLogin.body.code,
      client_id: client.id,
      client_secret: client.secret,
      code_verifier: 'xyz',
    });
    expect(writerTokenRes).toHaveStatus(200);
    const writerToken = writerTokenRes.body.access_token as string;

    // Updates (even non-context), patches, and deletes on SmartAppLaunch are forbidden for non-super-admins
    const tagRes = await request(app)
      .put(`/fhir/R4/SmartAppLaunch/${launch.id}`)
      .set('Authorization', `Bearer ${writerToken}`)
      .type('json')
      .send({ ...launch, meta: { ...launch.meta, tag: [{ system: 'https://example.com/tag', code: 'reviewed' }] } });
    expect(tagRes).toHaveStatus(403);

    const changeRes = await request(app)
      .put(`/fhir/R4/SmartAppLaunch/${launch.id}`)
      .set('Authorization', `Bearer ${writerToken}`)
      .type('json')
      .send({ ...launch, patient: createReference(patientB) });
    expect(changeRes).toHaveStatus(403);

    const patchRes = await request(app)
      .patch(`/fhir/R4/SmartAppLaunch/${launch.id}`)
      .set('Authorization', `Bearer ${writerToken}`)
      .type('application/json-patch+json')
      .send([{ op: 'replace', path: '/patient', value: createReference(patientB) }]);
    expect(patchRes).toHaveStatus(403);

    const deleteRes = await request(app)
      .delete(`/fhir/R4/SmartAppLaunch/${launch.id}`)
      .set('Authorization', `Bearer ${writerToken}`);
    expect(deleteRes).toHaveStatus(403);

    const storedLaunch = await systemRepo.readResource<SmartAppLaunch>('SmartAppLaunch', launch.id);
    expect(storedLaunch.patient?.reference).toBe(`Patient/${patientA.id}`);
    expect(storedLaunch.meta?.author?.reference).toBe(originalAuthor);

    // The issued token still reads patient A only
    await request(app)
      .get(`/fhir/R4/Observation/${observationA.id}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    await request(app)
      .get(`/fhir/R4/Observation/${observationB.id}`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(404);

    // Refresh and introspection still report patient A
    const refreshRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.RefreshToken,
      refresh_token: refreshToken,
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(refreshRes).toHaveStatus(200);
    expect(refreshRes.body.patient).toBe(patientA.id);

    const introspectRes = await request(app)
      .post('/oauth2/introspect')
      .auth(client.id, client.secret as string)
      .type('form')
      .send({ token: accessToken });
    expect(introspectRes).toHaveStatus(200);
    expect(introspectRes.body.patient).toBe(patientA.id);
  });

  test('IP address allow', async () => {
    const res = await request(app).post('/auth/login').set('X-Forwarded-For', '5.5.5.5').type('json').send({
      clientId: client.id,
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      client_id: client.id,
      client_secret: client.secret,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
  });

  test('IP address block', async () => {
    const res = await request(app).post('/auth/login').set('X-Forwarded-For', '6.6.6.6').type('json').send({
      clientId: client.id,
      email,
      password,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('IP address not allowed');
  });

  test('Token exchange JSON success', async () => {
    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
  });

  test('Token exchange JWT success', async () => {
    fetchMock.mockImplementation(() =>
      mockFetchText(`header.${encodeBase64Url(JSON.stringify({ email }))}.signature`, { contentType: ContentType.JWT })
    );

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
  });

  test('Token exchange selects server external auth provider by client ID', async () => {
    config.externalAuthProviders = [
      {
        issuer: externalAuthIssuer,
        clientId: externalAuthConfigClientId,
        identityProvider: {
          ...externalIdentityProvider,
          userInfoUrl: 'https://server-config.example.com/oauth2/userinfo',
        },
      },
    ];

    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthConfigClientId,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(res.body.expires_in).toBe(3600);
    const claims = (await verifyJwt(res.body.access_token)).payload;
    expect(claims.aud).toBe(config.issuer);
    expect(claims.client_id).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith('https://server-config.example.com/oauth2/userinfo', expect.anything());
  });

  test('Token exchange defaults server external auth selector to identity provider client ID', async () => {
    config.externalAuthProviders = [
      {
        issuer: externalAuthIssuer,
        identityProvider: {
          ...externalIdentityProvider,
          userInfoUrl: 'https://server-config.example.com/oauth2/userinfo',
        },
      },
    ];

    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalIdentityProvider.clientId,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('https://server-config.example.com/oauth2/userinfo', expect.anything());
  });

  test('Token exchange supports server external auth provider with user info URL only', async () => {
    config.externalAuthProviders = [
      {
        issuer: externalAuthIssuer,
        clientId: externalAuthConfigClientId,
        userInfoUrl: 'https://server-config.example.com/oauth2/userinfo',
      },
    ];

    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthConfigClientId,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('https://server-config.example.com/oauth2/userinfo', expect.anything());
  });

  test('Token exchange rejects identity provider without user info URL', async () => {
    const noUserInfoClient = await createClient(systemRepo, {
      project,
      name: 'No User Info Client',
      redirectUri,
      identityProvider: {
        issuer: externalAuthIssuer,
        jwksUrl: 'https://example.com/.well-known/jwks.json',
      },
    });

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: noUserInfoClient.id,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing user info URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Token exchange rejects unknown client ID', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: randomUUID(),
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Token exchange rejects client without identity provider or server config match', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, identityProvider: externalIdentityProvider },
      {
        issuer: alternateIssuer,
        identityProvider: {
          ...externalIdentityProvider,
          userInfoUrl: 'https://alternate.example.com/oauth2/userinfo',
        },
      },
    ];

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: client.id,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Token exchange preserves client identity provider fallback with multiple server providers', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, identityProvider: externalIdentityProvider },
      {
        issuer: alternateIssuer,
        identityProvider: {
          ...externalIdentityProvider,
          userInfoUrl: 'https://alternate.example.com/oauth2/userinfo',
        },
      },
    ];

    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: 'opaque-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('https://example.com/oauth2/userinfo', expect.anything());
  });

  test('Token exchange membership ID derives project across client project boundary', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, clientId: externalAuthConfigClientId, identityProvider: externalIdentityProvider },
    ];

    const { project: otherProject } = await createTestProject();
    const { membership: otherMembership } = await inviteUser({
      project: otherProject,
      resourceType: 'Practitioner',
      firstName: 'Other',
      lastName: 'Project',
      email,
      sendEmail: false,
    });

    fetchMock.mockImplementation(() => mockFetchJson({ email }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthConfigClientId,
      subject_token: 'opaque-token',
      membership_id: otherMembership.id,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(res.body.project.reference).toBe(`Project/${otherProject.id}`);
  });

  test('Token exchange rejects unknown membership ID for server external auth provider', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, clientId: externalAuthConfigClientId, identityProvider: externalIdentityProvider },
    ];

    fetchMock.mockImplementation(() => mockFetchJson({ email }));
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthConfigClientId,
      subject_token: 'opaque-token',
      membership_id: randomUUID(),
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid membership');
  });

  test('Token exchange rejects membership without project for server external auth provider', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, clientId: externalAuthConfigClientId, identityProvider: externalIdentityProvider },
    ];
    fetchMock.mockImplementation(() => mockFetchJson({ email }));
    const membershipId = randomUUID();
    const readResourceSpy = vi.spyOn(Repository.prototype, 'readResource').mockResolvedValueOnce({
      resourceType: 'ProjectMembership',
      id: membershipId,
    } as WithId<ProjectMembership>);

    let res: request.Response;
    try {
      res = await request(app).post('/oauth2/token').type('form').send({
        grant_type: OAuthGrantType.TokenExchange,
        subject_token_type: OAuthTokenType.AccessToken,
        client_id: externalAuthConfigClientId,
        subject_token: 'opaque-token',
        membership_id: membershipId,
      });
    } finally {
      readResourceSpy.mockRestore();
    }
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid membership');
  });

  test('Token exchange rejects a membership of another user', async () => {
    config.externalAuthProviders = [
      { issuer: externalAuthIssuer, clientId: externalAuthConfigClientId, identityProvider: externalIdentityProvider },
    ];
    fetchMock.mockImplementation(() => mockFetchJson({ email }));
    const { project: otherProject } = await createTestProject();
    const { membership } = await inviteUser({
      project: otherProject,
      resourceType: 'Practitioner',
      firstName: 'Another',
      lastName: 'User',
      email: `another-${randomUUID()}@${domain}`,
      sendEmail: false,
    });

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthConfigClientId,
      subject_token: 'opaque-token',
      membership_id: membership.id,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid membership');
  });

  test('Token exchange GCIP success', async () => {
    fetchMock.mockImplementation(() => mockFetchJson({ users: [{ email, localId: 'firebase-user-id' }] }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipAuthClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=test-api-key',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Accept: ContentType.JSON,
          'Content-Type': ContentType.JSON,
        }),
        body: JSON.stringify({ idToken: 'firebase-token' }),
      })
    );
    const fetchInput = fetchMock.mock.calls.at(-1)?.[0];
    expect(fetchInput).toBeDefined();
    const input = fetchInput as string | URL | Request;
    let fetchUrl: string;
    if (typeof input === 'string') {
      fetchUrl = input;
    } else if (input instanceof URL) {
      fetchUrl = input.href;
    } else {
      fetchUrl = input.url;
    }
    expect(new URL(fetchUrl).searchParams.get('key')).toBe('test-api-key');
  });

  test('Token exchange GCIP unverified email', async () => {
    fetchMock.mockImplementation(() =>
      mockFetchJson({ users: [{ email, emailVerified: false, localId: 'firebase-user-id' }] })
    );

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipAuthClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error_description).toBe('External identity provider reported unverified email address');
  });

  test('Token exchange GCIP subject success', async () => {
    const externalId = randomUUID();
    await inviteUser({
      project,
      externalId,
      resourceType: 'Patient',
      firstName: 'GCIP',
      lastName: 'User',
    });

    fetchMock.mockImplementation(() => mockFetchJson({ users: [{ email: '', localId: externalId }] }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipSubjectAuthClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.access_token).toBeTruthy();
  });

  test('Token exchange GCIP invalid response', async () => {
    fetchMock.mockImplementation(() => mockFetchJson({ users: [] }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipAuthClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error_description).toBe('Failed to verify code - invalid user info response');
  });

  test('Token exchange GCIP missing localId', async () => {
    fetchMock.mockImplementation(() => mockFetchJson({ users: [{ email }] }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipAuthClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error_description).toBe('Failed to verify code - missing localId in user info response');
  });

  test('Token exchange GCIP missing API key', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: gcipMissingKeyClient.id,
      subject_token: 'firebase-token',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error_description).toBe('Missing user info API key - check your identity provider configuration');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('Token exchange unsupported content type', async () => {
    fetchMock.mockImplementation(() => mockFetchText('', { contentType: ContentType.TEXT }));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Failed to verify code - unsupported content type: text/plain');
  });

  test('Too many requests', async () => {
    fetchMock.mockImplementation(() => mockFetchStatus(429));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(429);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Too Many Requests');
  });

  test('Token exchange missing client ID', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: '',
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Token exchange missing subject token', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: externalAuthClient.id,
      subject_token: '',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid subject_token');
  });

  test('Token exchange unknown subject token type', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.Saml1Token,
      client_id: externalAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid subject_token_type');
  });

  test('Token exchange invalid external URL', async () => {
    fetchMock.mockClear();
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.TokenExchange,
      subject_token_type: OAuthTokenType.AccessToken,
      client_id: invalidAuthClient.id,
      subject_token: 'xyz',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Failed to verify code - check your identity provider configuration');
    expect(fetchMock).toHaveBeenCalled();
  });

  test.each([
    ['root', () => ''],
    ['project-scoped', () => `projects/${project.id}/`],
  ])('FHIRcast scopes added to client credentials flow on %s URL', async (_name, getScope) => {
    const res = await request(app).post(`/${getScope()}oauth2/token`).type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
      scope: 'openid fhircast/Patient-open.read',
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
    expect(res.body['hub.topic']).toBeDefined();
    expect(res.body['hub.url']).toBe(`${config.baseUrl}${getScope()}fhircast/STU3`);
  });

  test('FHIRcast scopes NOT added - should not have Hub topic or URL', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: client.secret,
    });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
    expect(res.body['hub.topic']).not.toBeDefined();
    expect(res.body['hub.url']).not.toBeDefined();
  });

  test('FHIRcast topic failure returns no tokens', async () => {
    const multiSpy = vi.spyOn(getCacheRedis(), 'multi').mockImplementationOnce(() => {
      throw new Error('Redis unavailable');
    });
    let res: request.Response;
    try {
      res = await request(app).post('/oauth2/token').type('form').send({
        grant_type: 'client_credentials',
        client_id: client.id,
        client_secret: client.secret,
        scope: 'openid fhircast/Patient-open.read',
      });
    } finally {
      multiSpy.mockRestore();
    }
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('Redis unavailable');
    expect(res.body.access_token).toBeUndefined();
  });

  test('Refresh token for a login without a membership', async () => {
    const refreshSecret = generateSecret(32);
    const login = await systemRepo.createResource<Login>({
      resourceType: 'Login',
      user: adminMembership.user,
      authMethod: 'password',
      authTime: new Date().toISOString(),
      granted: true,
      refreshSecret,
    });
    const refreshToken = await generateRefreshToken({ login_id: login.id, refresh_secret: refreshSecret });

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid profile');
  });

  test('FHIRcast topic is per project for a server-scoped user', async () => {
    const userEmail = `fhircast-${randomUUID()}@example.com`;
    const userPassword = randomUUID();
    const { project: project1 } = await createTestProject();
    const { project: project2 } = await createTestProject();
    for (const p of [project1, project2]) {
      await inviteUser({
        project: p,
        resourceType: 'Practitioner',
        firstName: 'FHIRcast',
        lastName: 'User',
        email: userEmail,
        password: userPassword,
        sendEmail: false,
      });
    }

    const getTopic = async (projectId: string): Promise<string> => {
      const res = await request(app).post('/auth/login').type('json').send({
        email: userEmail,
        password: userPassword,
        projectId,
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
        scope: 'openid fhircast/Patient-open.read',
      });
      expect(res).toHaveStatus(200);

      const res2 = await request(app).post('/oauth2/token').type('form').send({
        grant_type: 'authorization_code',
        code: res.body.code,
        code_verifier: 'xyz',
      });
      expect(res2).toHaveStatus(200);
      expect(res2.body.project.reference).toBe(`Project/${projectId}`);
      expect(res2.body['hub.topic']).toBeDefined();
      return res2.body['hub.topic'];
    };

    const topic1 = await getTopic(project1.id);
    expect(await getTopic(project2.id)).not.toBe(topic1);
    expect(await getTopic(project1.id)).toBe(topic1);
  });

  test('Refresh tokens disabled for super admins', async () => {
    // Create a super admin project
    const { project: superAdminProject } = await getSuperAdminTestProject();

    // Create a test user
    const email = `test-${randomUUID()}@example.com`;
    const password = 'test-password';
    await inviteUser({
      project: superAdminProject,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'Test',
      email,
      password,
    });

    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid offline_access', // Request offline_access access
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid offline_access');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();
  });

  test('Grant types refresh_token should include refresh token', async () => {
    const client = await createClient(systemRepo, {
      project,
      name: 'Test Client with Refresh Token',
      refreshTokenLifetime: '60s',
      grantType: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
    });

    // Create a test user
    const email = `test-${randomUUID()}@example.com`;
    const password = 'test-password';
    await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'Test',
      email,
      password,
    });

    const res = await request(app).post('/auth/login').type('json').send({
      email,
      password,
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
      scope: 'openid', // Do not request offline_access access
      clientId: client.id,
    });
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeDefined();
  });

  test('mTLS error on client not found', async () => {
    const res = await request(app)
      .post('/oauth2/token')
      .type('form')
      .set('x-mtls-cert', encodeURIComponent('invalid-cert'))
      .send({
        grant_type: 'client_credentials',
        client_id: randomUUID(),
      });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toStrictEqual('invalid_request');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('mTLS error missing trust store', async () => {
    const res = await request(app)
      .post('/oauth2/token')
      .type('form')
      .set('x-mtls-cert', encodeURIComponent('fake-cert'))
      .send({
        grant_type: 'client_credentials',
        client_id: client.id,
      });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toStrictEqual('invalid_request');
    expect(res.body.error_description).toBe('Client does not have a configured certificate trust store');
  });

  test('mTLS with self-signed certificate success', async () => {
    const { cert } = generateSelfSignedCert('CN=Test Client');
    const result = validateClientCert(cert, cert);
    expect(result).toBeInstanceOf(X509Certificate);
    expect(result.subject).toBe('CN=Test Client');

    const { client } = await createTestProject({
      withClient: true,
      client: {
        certificateTrustStore: cert,
      },
    });

    const res = await request(app)
      .post('/oauth2/token')
      .type('form')
      .set('x-mtls-cert', encodeURIComponent(cert))
      .send({
        grant_type: 'client_credentials',
        client_id: client.id,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.access_token).toBeDefined();
  });

  test('Pre-authorized code with missing client_id', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      'pre-authorized_code': 'big-long-string',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing client_id');
  });

  test('Pre-authorized code with missing code', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Missing pre-authorized_code');
  });

  test('Pre-authorized code with invalid client_id', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      'pre-authorized_code': 'big-long-string',
      client_id: 'invalid-client-id',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_client');
    expect(res.body.error_description).toBe('Invalid client');
  });

  test('Pre-authorized code with invalid code', async () => {
    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': 'invalid-code',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_request');
    expect(res.body.error_description).toBe('Invalid pre-authorized_code');
  });

  test('Pre-authorized code expired', async () => {
    // Create a pre-authorized code that is already expired
    const preAuthorizedCode = generateSecret(128);
    const preAuthorizedCodeHash = createHash('sha256').update(preAuthorizedCode).digest('hex');
    const expiresAt = new Date(Date.now() - 1000).toISOString(); // expired 1 second ago
    await systemRepo.createResource<Login>({
      resourceType: 'Login',
      authMethod: 'pre-authorized',
      project: createReference(project),
      client: createReference(client),
      membership: createReference(adminMembership),
      user: adminMembership.user,
      authTime: new Date().toISOString(),
      scope: 'openid',
      nonce: randomUUID(),
      preAuthorizedCodeHash,
      expiresAt,
    });

    const res = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': preAuthorizedCode,
    });
    expect(res).toHaveStatus(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(res.body.error_description).toBe('Pre-authorized code expired');
  });

  test('Pre-authorized code IP address restriction', async () => {
    const testAccount = await addTestUser(project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: '*' }],
        ipAccessRule: [
          { name: 'Block test', value: '6.6.6.6', action: 'block' },
          { name: 'Allow by default', value: '*', action: 'allow' },
        ],
      },
    });

    const res = await request(app)
      .post('/auth/preauthorize')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.profile))
      .type('json')
      .send({ clientId: client.id });
    expect(res).toHaveStatus(200);
    expect(res.body.preAuthorizedCode).toBeDefined();
    expect(res.body.code).toBeUndefined();

    // Login with pre-authorized code from 6.6.6.6
    // Should fail because of IP address block
    const res1 = await request(app).post('/oauth2/token').set('X-Forwarded-For', '6.6.6.6').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': res.body.preAuthorizedCode,
    });
    expect(res1).toHaveStatus(400);
    expect(res1.body.error).toBe('invalid_request');
    expect(res1.body.error_description).toBe('IP address not allowed');

    // Login with pre-authorized code from 5.5.5.5
    // Should succeed
    const res2 = await request(app).post('/oauth2/token').set('X-Forwarded-For', '5.5.5.5').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': res.body.preAuthorizedCode,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.error).toBeUndefined();
    expect(res2.body.access_token).toBeDefined();
  });

  test('Pre-authorized code success', async () => {
    const testAccount = await addTestUser(project);

    const res = await request(app)
      .post('/auth/preauthorize')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('X-Medplum-On-Behalf-Of', getReferenceString(testAccount.profile))
      .type('json')
      .send({ clientId: client.id });
    expect(res).toHaveStatus(200);
    expect(res.body.preAuthorizedCode).toBeDefined();
    expect(res.body.code).toBeUndefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': res.body.preAuthorizedCode,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.token_type).toBe('Bearer');
    expect(res2.body.scope).toBe('openid');
    expect(res2.body.expires_in).toBe(3600);
    expect(res2.body.id_token).toBeDefined();
    expect(res2.body.access_token).toBeDefined();
    expect(res2.body.refresh_token).toBeUndefined();

    // Try to use the same pre-authorized code again, should fail since it can only be used once
    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: OAuthGrantType.PreAuthorizedCode,
      client_id: client.id,
      'pre-authorized_code': res.body.preAuthorizedCode,
    });
    expect(res3).toHaveStatus(400);
    expect(res3.body.error).toBe('invalid_grant');
    expect(res3.body.error_description).toBe('Token already granted');
  });
});

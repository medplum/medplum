// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { assert, Operator } from '@medplum/core';
import type { ClientApplication, Login, Project, SmartAppLaunch } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import { parse as parseSetCookie } from 'set-cookie-parser';
import request from 'supertest';
import { URL, URLSearchParams } from 'url';
import { inviteUser } from '../admin/invite';
import { initApp, shutdownApp } from '../app';
import { setPassword } from '../auth/setpassword';
import { loadTestConfig } from '../config/loader';
import type { Repository, SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { createTestProject, withTestContext } from '../test.setup';
import { revokeLogin } from './utils';

describe('OAuth Authorize', () => {
  const app = express();
  let systemRepo: SystemRepository;
  const email = randomUUID() + '@example.com';
  const password = randomUUID();
  let project: WithId<Project>;
  let client: WithId<ClientApplication>;
  let userRepo: Repository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);

    // Create a test project
    let repo: Repository;
    ({ project, client, repo } = await createTestProject({ withClient: true, withRepo: true }));
    systemRepo = repo.getSystemRepo();

    // Create a test user
    const { user, membership } = await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'User',
      email,
    });

    // Set the test user password
    await setPassword(systemRepo, user, password);
    userRepo = systemRepo.withOverrideConfig({ author: membership.profile });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Client not found', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: '123',
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Client not found');
  });

  test('Missing redirect', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Missing redirect URI');
  });

  test('Cannot parse redirect', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: ';%%%',
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Invalid redirect URI');
  });

  test('Wrong redirect', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: 'https://example2.com',
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Invalid redirect URI');
  });

  test('Invalid response_type', async () => {
    const params = new URLSearchParams({
      response_type: 'xyz',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);

    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('unsupported_response_type');
  });

  test('Unsupported request', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      request: 'unsupported-request',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);

    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('request_not_supported');
  });

  test('Missing scope', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
  });

  test('Missing code_challenge_method', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: '',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
  });

  test('Invalid audience', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      aud: 'https://example.com/invalid',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
  });

  test('Invalid launch', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      launch: randomUUID(),
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
  });

  test('Launch from another project', async () => {
    const { project: otherProject, repo: otherRepo } = await createTestProject({ withRepo: true });
    const launch = await otherRepo.getSystemRepo().createResource<SmartAppLaunch>({
      resourceType: 'SmartAppLaunch',
      meta: { project: otherProject.id },
    });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      launch: launch.id,
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
    expect(location.searchParams.get('error_description')).toStrictEqual('Invalid launch');
  });

  test('Launch from client project', async () => {
    const launch = await systemRepo.createResource<SmartAppLaunch>({
      resourceType: 'SmartAppLaunch',
      meta: { project: project.id },
    });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      launch: launch.id,
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('Malformed audience', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      aud: 'x',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toStrictEqual('invalid_request');
  });

  test('Server URL audience', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      aud: 'http://localhost:8103', // Intentionally omit the trailing slash, should still work
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('FHIR URL audience', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      aud: 'http://localhost:8103/fhir/R4',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('Success', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
  });

  test('prompt=none and no existing login', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      prompt: 'none',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    expect(res.headers.location).toBeDefined();
    const location = new URL(res.headers.location);
    expect(location.host).toBe('example.com');
    expect(location.searchParams.get('error')).toBe('login_required');
  });

  test('prompt=none success', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();
    expect(res1.headers['set-cookie']).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.id_token).toBeDefined();

    const cookies = parseSetCookie(res1.headers['set-cookie']);
    expect(cookies.length).toBe(1);

    const cookie = cookies[0];

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      prompt: 'none',
    });

    const res3 = await request(app)
      .get('/oauth2/authorize?' + params.toString())
      .set('Cookie', cookie.name + '=' + cookie.value);
    expect(res3).toHaveStatus(302);
    expect(res3.headers.location).toBeDefined();

    const location = new URL(res3.headers.location);
    expect(location.host).toBe('example.com');
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('Show scope screen on subsequent authorize', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();
    expect(res1.headers['set-cookie']).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.id_token).toBeDefined();

    const cookies = parseSetCookie(res1.headers['set-cookie']);
    expect(cookies.length).toBe(1);

    const cookie = cookies[0];

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid user/Patient.rs',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });

    const res3 = await request(app)
      .get('/oauth2/authorize?' + params.toString())
      .set('Cookie', cookie.name + '=' + cookie.value);
    expect(res3).toHaveStatus(302);
    expect(res3.headers.location).toBeDefined();

    const location = new URL(res3.headers.location);
    expect(location.pathname).toBe('/oauth');
    expect(location.searchParams.get('login')).not.toBeNull();
    expect(location.searchParams.get('login')).not.toEqual(res1.body.login);
    expect(location.searchParams.get('scope')).toContain('user/Patient.rs');
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('Revoked cookie', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();
    expect(res1.headers['set-cookie']).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.id_token).toBeDefined();

    const cookies = parseSetCookie(res1.headers['set-cookie']);
    expect(cookies.length).toBe(1);

    const cookie = cookies[0];

    const globalSystemRepo = getGlobalSystemRepo();
    const login = (
      await globalSystemRepo.search<Login>({
        resourceType: 'Login',
        filters: [{ code: 'cookie', operator: Operator.EQUALS, value: cookie.value }],
      })
    ).entry?.[0]?.resource;
    assert(login);
    await withTestContext(async () => revokeLogin(globalSystemRepo, login));

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      prompt: 'none',
    });

    const res3 = await request(app)
      .get('/oauth2/authorize?' + params.toString())
      .set('Cookie', cookie.name + '=' + cookie.value);
    expect(res3).toHaveStatus(302);
    expect(res3.headers.location).toBeDefined();

    const location = new URL(res3.headers.location);
    expect(location.host).toBe('example.com');
    expect(location.searchParams.get('error')).toBe('login_required');
  });

  test('Subsequent authorization creates a new login', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid offline_access',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();
    expect(res1.headers['set-cookie']).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.refresh_token).toBeDefined();

    const originalLogin = await systemRepo.readResource<Login>('Login', res1.body.login);

    const cookies = parseSetCookie(res1.headers['set-cookie']);
    expect(cookies.length).toBe(1);

    const cookie = cookies[0];

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid offline_access',
      code_challenge: 'abc',
      code_challenge_method: 'plain',
    });

    const launch = await userRepo.createResource<SmartAppLaunch>({
      resourceType: 'SmartAppLaunch',
      meta: { project: project.id },
    });

    const res3 = await request(app)
      .get(`/oauth2/authorize?launch=${launch.id}&${params.toString()}&prompt=none`)
      .set('Cookie', cookie.name + '=' + cookie.value);
    expect(res3).toHaveStatus(302);
    expect(res3.headers.location).toBeDefined();

    const location = new URL(res3.headers.location);
    expect(location.host).toBe('example.com');
    expect(location.searchParams.get('error')).toBeNull();

    const code = location.searchParams.get('code') as string;
    expect(code).not.toEqual(res1.body.code);

    // The original login is untouched
    const unchangedLogin = await systemRepo.readResource<Login>('Login', originalLogin.id);
    expect(unchangedLogin.meta?.versionId).toEqual(originalLogin.meta?.versionId);

    // The new login carries the session, but has its own per-request state and refresh secret
    const newLogin = await systemRepo.searchOne<Login>({
      resourceType: 'Login',
      filters: [{ code: 'code', operator: Operator.EQUALS, value: code }],
    });
    assert(newLogin);
    expect(newLogin.id).not.toEqual(originalLogin.id);
    expect(newLogin.basedOn?.reference).toEqual(`Login/${originalLogin.id}`);
    expect(newLogin.user).toEqual(originalLogin.user);
    expect(newLogin.membership).toEqual(originalLogin.membership);
    expect(newLogin.authTime).toEqual(originalLogin.authTime);
    expect(newLogin.codeChallenge).toEqual('abc');
    expect(newLogin.launch?.reference).toEqual(`SmartAppLaunch/${launch.id}`);
    expect(newLogin.granted).toBe(false);
    expect(newLogin.cookie).toBeUndefined();
    expect(newLogin.refreshSecret).toBeDefined();
    expect(newLogin.refreshSecret).not.toEqual(originalLogin.refreshSecret);

    const res4 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: 'abc',
    });
    expect(res4).toHaveStatus(200);
    expect(res4.body.refresh_token).toBeDefined();

    // Both sessions can refresh independently
    const res5 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res4.body.refresh_token,
    });
    expect(res5).toHaveStatus(200);

    const res6 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res6).toHaveStatus(200);
  });

  test('Subsequent authorization with launch from another user', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    const cookie = parseSetCookie(res1.headers['set-cookie'])[0];

    const launch = await systemRepo.createResource<SmartAppLaunch>({
      resourceType: 'SmartAppLaunch',
      meta: { project: project.id },
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'abc',
      code_challenge_method: 'plain',
      launch: launch.id,
      prompt: 'none',
    });
    const res3 = await request(app)
      .get('/oauth2/authorize?' + params.toString())
      .set('Cookie', cookie.name + '=' + cookie.value);
    expect(res3).toHaveStatus(302);
    const location = new URL(res3.headers.location);
    expect(location.searchParams.get('code')).toBeNull();
    expect(location.searchParams.get('error_description')).toBe('Invalid launch');
  });

  test('Using id_token_hint', async () => {
    // 1) Authorize as normal
    // 2) Get tokens
    // 3) Authorize using id_token_hint
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.id_token).toBeDefined();

    const params2 = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      id_token_hint: res2.body.id_token,
      prompt: 'none',
    });
    const res3 = await request(app).get('/oauth2/authorize?' + params2.toString());
    expect(res3).toHaveStatus(302);
    expect(res3.headers.location).toBeDefined();

    const location2 = new URL(res3.headers.location);
    expect(location2.host).toBe('example.com');
    expect(location2.searchParams.get('error')).toBeNull();
    expect(location2.searchParams.get('code')).not.toBeNull();
  });

  test('max_age cannot extend the default limit', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);

    // Age the login past the default limit of one hour
    const login = await systemRepo.searchOne<Login>({
      resourceType: 'Login',
      filters: [{ code: 'code', operator: Operator.EQUALS, value: res1.body.code }],
    });
    assert(login);
    await systemRepo.updateResource<Login>({ ...login, authTime: new Date(Date.now() - 7200_000).toISOString() });

    for (const maxAge of ['999999999', 'x']) {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: client.id,
        redirect_uri: client.redirectUris?.[0] as string,
        scope: 'openid',
        code_challenge: 'xyz',
        code_challenge_method: 'plain',
        id_token_hint: res2.body.id_token,
        prompt: 'none',
        max_age: maxAge,
      });
      const res = await request(app).get('/oauth2/authorize?' + params.toString());
      expect(res).toHaveStatus(302);
      expect(new URL(res.headers.location).searchParams.get('error')).toBe('login_required');
    }
  });

  test('Invalid id_token_hint', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      id_token_hint: 'invalid.jwt.invalid',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(302);
    expect(res.headers.location).toBeDefined();

    const location = new URL(res.headers.location);
    expect(location.host).not.toBe('example.com');
  });

  test('Rejects expired refresh token as id_token_hint', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      clientId: client.id,
      email,
      password,
      scope: 'openid offline_access',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.code).toBeDefined();

    const res2 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res1.body.code,
      code_verifier: 'xyz',
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.refresh_token).toBeDefined();

    // Use the refresh token, which rotates the login's refresh secret and expires this token
    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: res2.body.refresh_token,
    });
    expect(res3).toHaveStatus(200);

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
      id_token_hint: res2.body.refresh_token,
      prompt: 'none',
    });
    const res4 = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res4).toHaveStatus(302);
    expect(res4.headers.location).toBeDefined();

    const location = new URL(res4.headers.location);
    expect(location.host).toBe('example.com');
    expect(location.searchParams.get('code')).toBeNull();
    expect(location.searchParams.get('error')).toBe('login_required');
  });

  test('Post success', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });

    const res = await request(app).post('/oauth2/authorize').send(params.toString());
    expect(res).toHaveStatus(302);

    const location = new URL(res.headers.location);
    expect(location.searchParams.get('error')).toBeNull();
  });

  test('Post client not found', async () => {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: '123',
      redirect_uri: client.redirectUris?.[0] as string,
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });

    const res = await request(app).post('/oauth2/authorize').send(params.toString());
    expect(res).toHaveStatus(400);
  });

  test('Missing ClientApplication.redirectUri', async () => {
    const client = await systemRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secret: randomUUID(),
      meta: { project: project.id },
      name: 'Test Client Application',
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: 'https://example2.com',
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Invalid redirect URI');
  });

  test('Invalid ClientApplication.redirectUri', async () => {
    const client = await systemRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secret: randomUUID(),
      meta: { project: project.id },
      name: 'Test Client Application',
      redirectUris: ['invalid'],
    });

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: 'https://example2.com',
      scope: 'openid',
      code_challenge: 'xyz',
      code_challenge_method: 'plain',
    });
    const res = await request(app).get('/oauth2/authorize?' + params.toString());
    expect(res).toHaveStatus(400);
    expect(res.text).toBe('Invalid redirect URI');
  });
});

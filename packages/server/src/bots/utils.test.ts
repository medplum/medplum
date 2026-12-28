// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { WithId } from '@medplum/core';
import { allOk, badRequest, parseJWTPayload, resolveId } from '@medplum/core';
import type { FhirRequest } from '@medplum/fhir-router';
import type {
  Binary,
  Bot,
  ClientApplication,
  Login,
  Patient,
  Project,
  ProjectMembership,
  Subscription,
} from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { AuthenticatedRequestContext, getAuthenticatedContext, runInAuthenticatedContext } from '../context';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from '../fhir/repo';
import { getResourceCacheKey } from '../fhir/repository/resource-cache';
import { globalLogger } from '../logger';
import * as keysModule from '../oauth/keys';
import type { AuthState } from '../oauth/middleware';
import { getLoginForAccessToken, revokeLogin } from '../oauth/utils';
import { getCacheRedis } from '../redis';
import { requestContextStore } from '../request-context-store';
import { createTestProject, withTestContext } from '../test.setup';
import { findAndExecSubscriptionJob } from '../workers/test-utils';
import { executeBot } from './execute';
import type { BotExecutionRequest } from './types';
import * as botUtils from './utils';
import {
  clearBotAccessTokenCache,
  getBotAccessToken,
  getBotDefaultHeaders,
  getBotRequestHeaders,
  getJsFileExtension,
  isPackageBot,
  logBotCallerSmartScopes,
  normalizeBotExecutionResult,
} from './utils';

describe('getJsFileExtension', () => {
  test('returns .cjs for CommonJS code with .cjs extension', () => {
    const bot = { id: '1', executableCode: { title: 'bot.cjs' } } as Bot;
    const code = 'module.exports = {};';
    expect(getJsFileExtension(bot, code)).toBe('.cjs');
  });

  test('returns .mjs for ESM code with .mjs extension', () => {
    const bot = { id: '1', executableCode: { title: 'bot.mjs' } } as Bot;
    const code = 'export const foo = 42;';
    expect(getJsFileExtension(bot, code)).toBe('.mjs');
  });

  test('returns .mjs for ESM code without extension', () => {
    const bot = { id: '1', executableCode: { title: 'bot.js' } } as Bot;
    const code = 'export const foo = 42;';
    expect(getJsFileExtension(bot, code)).toBe('.mjs');
  });

  test('returns .cjs for CommonJS code without extension', () => {
    const bot = { id: '1', executableCode: { title: 'bot.js' } } as Bot;
    const code = 'module.exports = {};';
    expect(getJsFileExtension(bot, code)).toBe('.cjs');
  });

  test('returns .mjs for ESM code without filename', () => {
    const bot = { id: '1' } as Bot;
    const code = 'export const foo = 42;';
    expect(getJsFileExtension(bot, code)).toBe('.mjs');
  });

  test('returns .cjs for CommonJS code without filename', () => {
    const bot = { id: '1' } as Bot;
    const code = 'module.exports = {};';
    expect(getJsFileExtension(bot, code)).toBe('.cjs');
  });

  test('returns .cjs for ambiguous code without filename', () => {
    const bot = { id: '1' } as Bot;
    const code = 'const foo = 42;';
    expect(getJsFileExtension(bot, code)).toBe('.cjs');
  });
});

describe('getBotRequestHeaders', () => {
  test('returns empty headers when the request has none', () => {
    const req = { method: 'POST', url: '/', pathname: '/', params: {}, query: {}, body: {} } as FhirRequest;
    expect(getBotRequestHeaders(req)).toStrictEqual({});
  });

  test('removes login cookies and keeps other cookies', () => {
    const req = {
      method: 'POST',
      url: '/',
      pathname: '/',
      params: {},
      query: {},
      body: {},
      headers: { 'x-test': 'test', cookie: 'medplum-123=abc;session=def; medplum-456=ghi' },
    } as FhirRequest;
    expect(getBotRequestHeaders(req)).toStrictEqual({ 'x-test': 'test', cookie: 'session=def' });

    req.headers = { cookie: 'medplum-123=abc' };
    expect(getBotRequestHeaders(req)).toStrictEqual({});
  });
});

describe('getBotDefaultHeaders', () => {
  const bot = { resourceType: 'Bot', id: randomUUID(), runAsUser: true } as WithId<Bot>;

  test('removes login cookies and keeps other cookies', () => {
    const req = {
      method: 'POST',
      url: '/',
      pathname: '/',
      params: {},
      query: {},
      body: {},
      headers: { cookie: 'medplum-123=abc; session=def' },
    } as FhirRequest;
    expect(getBotDefaultHeaders(req, bot)).toStrictEqual({ Cookie: 'session=def' });

    req.headers = { cookie: 'medplum-123=abc' };
    expect(getBotDefaultHeaders(req, bot)).toStrictEqual({});
  });

  test('returns undefined unless the bot runs as the user', () => {
    const req = {
      method: 'POST',
      url: '/',
      pathname: '/',
      params: {},
      query: {},
      body: {},
      headers: { cookie: 'session=def' },
    } as FhirRequest;
    expect(getBotDefaultHeaders(req, { ...bot, runAsUser: false })).toBeUndefined();
  });
});

describe('normalizeBotExecutionResult', () => {
  test('keeps success true for OK OperationOutcome return values', () => {
    expect(normalizeBotExecutionResult({ success: true, logResult: '', returnValue: allOk })).toMatchObject({
      success: true,
      returnValue: allOk,
    });
  });

  test('sets success false for non-OK OperationOutcome return values', () => {
    const outcome = badRequest('test');

    expect(normalizeBotExecutionResult({ success: true, logResult: '', returnValue: outcome })).toMatchObject({
      success: false,
      returnValue: outcome,
    });
  });

  test('does not reinterpret legacy runtime error objects', () => {
    const returnValue = { errorType: 'OperationOutcomeError', errorMessage: 'test' };

    expect(normalizeBotExecutionResult({ success: false, logResult: '', returnValue })).toMatchObject({
      success: false,
      returnValue,
    });
  });
});

describe('logBotCallerSmartScopes', () => {
  const message = 'Bot ran as a caller with SMART scopes';

  function makeRequest(callerLogin?: Partial<Login>): BotExecutionRequest {
    const user = { reference: 'User/' + randomUUID() };
    return {
      bot: { resourceType: 'Bot', id: randomUUID() },
      runAs: {
        resourceType: 'ProjectMembership',
        id: randomUUID(),
        project: { reference: 'Project/' + randomUUID() },
        user,
        profile: { reference: 'Practitioner/' + randomUUID() },
      },
      callerLogin: callerLogin && {
        resourceType: 'Login',
        user,
        authMethod: 'password',
        authTime: new Date().toISOString(),
        ...callerLogin,
      },
      entryPoint: 'execute',
      input: {},
      contentType: 'application/json',
    };
  }

  function logCalls(request: BotExecutionRequest, times = 1): unknown[] {
    const warnSpy = vi.spyOn(globalLogger, 'warn');
    try {
      for (let i = 0; i < times; i++) {
        logBotCallerSmartScopes(request);
      }
      return warnSpy.mock.calls.filter(([msg]) => msg === message).map(([, data]) => data);
    } finally {
      warnSpy.mockRestore();
    }
  }

  test('Logs SMART resource scopes once per window', () => {
    const request = makeRequest({ scope: 'openid patient/Observation.rs' });
    expect(logCalls(request, 3)).toStrictEqual([
      {
        botId: request.bot.id,
        runAsProject: resolveId(request.runAs.project),
        callerMembership: 'ProjectMembership/' + request.runAs.id,
        callerProfile: request.runAs.profile?.reference,
        scope: 'openid patient/Observation.rs',
        launch: undefined,
        entryPoint: 'execute',
        suppressed: 0,
      },
    ]);
  });

  test('Logs SMART App Launch context', () => {
    const launch = { reference: 'SmartAppLaunch/' + randomUUID() };
    expect(logCalls(makeRequest({ scope: 'openid', launch }))).toStrictEqual([
      expect.objectContaining({ scope: 'openid', launch: launch.reference }),
    ]);
  });

  test('Does not log without SMART scopes or caller', () => {
    expect(logCalls(makeRequest({ scope: 'openid offline_access' }))).toStrictEqual([]);
    expect(logCalls(makeRequest(undefined))).toStrictEqual([]);
  });
});

describe('getBotAccessToken', () => {
  const bot = { resourceType: 'Bot', id: 'bot-1' } as WithId<Bot>;
  let membership: WithId<ProjectMembership>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(express(), config);
    ({ membership } = await createTestProject({ withClient: true }));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    clearBotAccessTokenCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('Reuses token for the same membership', () =>
    withTestContext(async () => {
      const spy = vi.spyOn(keysModule, 'generateAccessToken');
      const token1 = await getBotAccessToken(bot, membership);
      const token2 = await getBotAccessToken(bot, membership);
      expect(token2).toBe(token1);
      expect(spy).toHaveBeenCalledTimes(1);

      const authState = (await getLoginForAccessToken(undefined, token2))?.authState;
      expect(authState?.membership.id).toBe(membership.id);
      expect(authState?.login.meta?.project).toBe(resolveId(membership.project));
    }));

  test('New token when membership changes', () =>
    withTestContext(async () => {
      const token1 = await getBotAccessToken(bot, membership);
      const { membership: other } = await createTestProject({ withClient: true });
      const token2 = await getBotAccessToken(bot, other);
      expect(token2).not.toBe(token1);

      const updated = { ...membership, meta: { ...membership.meta, versionId: 'new-version' } };
      const token3 = await getBotAccessToken(bot, updated);
      expect(token3).not.toBe(token1);
    }));

  test('New token for a different bot on the same membership', () =>
    withTestContext(async () => {
      const otherBot = { resourceType: 'Bot', id: 'bot-2' } as WithId<Bot>;
      const token1 = await getBotAccessToken(bot, membership);
      const token2 = await getBotAccessToken(otherBot, membership);
      expect(token2).not.toBe(token1);
      expect(parseJWTPayload(token2).login_id).not.toBe(parseJWTPayload(token1).login_id);
      expect(await getBotAccessToken(bot, membership)).toBe(token1);
    }));

  test('New token when cached Login was evicted', () =>
    withTestContext(async () => {
      const token1 = await getBotAccessToken(bot, membership);
      const loginId = parseJWTPayload(token1).login_id as string;
      await getCacheRedis().del(getResourceCacheKey('Login', loginId));

      const token2 = await getBotAccessToken(bot, membership);
      expect(token2).not.toBe(token1);
      expect((await getLoginForAccessToken(undefined, token2))?.authState.membership.id).toBe(membership.id);
    }));

  test('New token when cached Login was revoked', () =>
    withTestContext(async () => {
      const systemRepo = getGlobalSystemRepo();
      const token1 = await getBotAccessToken(bot, membership);
      const login = await systemRepo.readResource<Login>('Login', parseJWTPayload(token1).login_id as string);
      await revokeLogin(systemRepo, login);

      const token2 = await getBotAccessToken(bot, membership);
      expect(token2).not.toBe(token1);
      expect((await getLoginForAccessToken(undefined, token2))?.authState.membership.id).toBe(membership.id);
    }));

  test('New token when reading cached Login fails transiently', () =>
    withTestContext(async () => {
      const token1 = await getBotAccessToken(bot, membership);
      vi.spyOn(Repository.prototype, 'readResource').mockRejectedValueOnce(new Error('Connection reset'));

      const token2 = await getBotAccessToken(bot, membership);
      expect(token2).not.toBe(token1);
      expect((await getLoginForAccessToken(undefined, token2))?.authState.membership.id).toBe(membership.id);
    }));

  test('Concurrent requests on a cold cache share one Login', () =>
    withTestContext(async () => {
      const spy = vi.spyOn(keysModule, 'generateAccessToken');
      const tokens = await Promise.all(Array.from({ length: 5 }, () => getBotAccessToken(bot, membership)));
      expect(new Set(tokens).size).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
    }));

  test('Failed in-flight request is not reused', () =>
    withTestContext(async () => {
      vi.spyOn(keysModule, 'generateAccessToken').mockRejectedValueOnce(new Error('Signing failed'));
      const results = await Promise.allSettled([
        getBotAccessToken(bot, membership),
        getBotAccessToken(bot, membership),
      ]);
      expect(results.map((r) => r.status)).toStrictEqual(['rejected', 'rejected']);

      const token = await getBotAccessToken(bot, membership);
      expect((await getLoginForAccessToken(undefined, token))?.authState.membership.id).toBe(membership.id);
    }));

  test('New token after cache window expires', () =>
    withTestContext(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const token1 = await getBotAccessToken(bot, membership);
      vi.advanceTimersByTime(29 * 60 * 1000);
      expect(await getBotAccessToken(bot, membership)).toBe(token1);
      vi.advanceTimersByTime(2 * 60 * 1000);
      expect(await getBotAccessToken(bot, membership)).not.toBe(token1);
    }));
});

describe('Package bots run as their caller, without admin rights', () => {
  let admin: { project: WithId<Project>; membership: WithId<ProjectMembership>; client: WithId<ClientApplication> };

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(express(), config);
    admin = await createTestProject({ withClient: true, membership: { admin: true }, project: { features: ['bots'] } });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createBot(projectId: string, tag?: { system: string; code: string }): Promise<WithId<Bot>> {
    return (await getProjectSystemRepo(projectId)).createResource<Bot>({
      resourceType: 'Bot',
      meta: { project: projectId, tag: tag ? [tag] : undefined },
      name: 'bot-' + randomUUID(),
      runAsUser: true,
      runtimeVersion: 'unsupported' as Bot['runtimeVersion'],
    });
  }

  async function packageCodeLogin(): Promise<NonNullable<Awaited<ReturnType<typeof getLoginForAccessToken>>>> {
    const bot = { resourceType: 'Bot', id: randomUUID() } as WithId<Bot>;
    const result = await getLoginForAccessToken(undefined, await getBotAccessToken(bot, admin.membership, true));
    if (!result) {
      throw new Error('No login for the package code token');
    }
    return result;
  }

  test("A package code token has none of the membership's admin rights", () =>
    withTestContext(async () => {
      const restricted = await packageCodeLogin();
      expect(restricted.authState.membership.admin).toBe(false);
      await expect(restricted.repo.readResource<Project>('Project', admin.project.id)).rejects.toThrow();

      const bot = { resourceType: 'Bot', id: randomUUID() } as WithId<Bot>;
      const full = await getLoginForAccessToken(undefined, await getBotAccessToken(bot, admin.membership));
      expect(full?.authState.membership.admin).toBe(true);
      expect((await full?.repo.readResource<Project>('Project', admin.project.id))?.id).toBe(admin.project.id);
    }));

  test('A background job does not give package code the admin rights back', () =>
    withTestContext(async () => {
      const { authState } = await packageCodeLogin();
      await runInAuthenticatedContext(authState, undefined, undefined, { async: true }, async () => {
        const { membership, repo } = getAuthenticatedContext();
        expect(membership.admin).toBe(false);
        await expect(repo.readResource<Project>('Project', admin.project.id)).rejects.toThrow('Forbidden');
      });
    }));

  test("Package code cannot take another client's identity or change a bot's code", () =>
    withTestContext(async () => {
      const { repo } = await packageCodeLogin();
      const systemRepo = await getProjectSystemRepo(admin.project.id);

      const client = await repo.readResource<ClientApplication>('ClientApplication', admin.client.id);
      expect(client.secret).toBeUndefined();
      expect((await repo.searchResources<ClientApplication>({ resourceType: 'ClientApplication' }))[0]?.secret).toBe(
        undefined
      );
      await repo.updateResource<ClientApplication>({
        ...client,
        secret: 'chosen',
        jwksUri: 'https://attacker.example.com/jwks',
        identityProvider: { authorizeUrl: 'https://a.example.com', tokenUrl: 'https://a.example.com', clientId: 'x' },
        description: 'changed',
      });
      const stored = await systemRepo.readResource<ClientApplication>('ClientApplication', admin.client.id);
      expect(stored).toMatchObject({ secret: admin.client.secret, description: 'changed' });
      expect(stored.jwksUri).toBeUndefined();
      expect(stored.identityProvider).toBeUndefined();

      const bot = await createBot(admin.project.id);
      await repo.updateResource<Bot>({
        ...bot,
        runAsUser: false,
        executableCode: { url: 'Binary/' + randomUUID() },
        description: 'changed',
      });
      const storedBot = await systemRepo.readResource<Bot>('Bot', bot.id);
      expect(storedBot).toMatchObject({ runAsUser: true, description: 'changed' });
      expect(storedBot.executableCode).toBeUndefined();

      // Read-only fields are dropped on create too, so a deleted bot cannot come back with code of the caller's choice
      const created = await repo.createResource<Bot>({
        resourceType: 'Bot',
        name: 'copy',
        executableCode: { url: 'Binary/' + randomUUID() },
      });
      expect((await systemRepo.readResource<Bot>('Bot', created.id)).executableCode).toBeUndefined();
    }));

  test('Package code cannot replace a Binary', () =>
    withTestContext(async () => {
      const { repo } = await packageCodeLogin();
      const binary = await repo.createResource<Binary>({ resourceType: 'Binary', contentType: 'text/plain' });
      expect((await repo.readResource<Binary>('Binary', binary.id)).id).toBe(binary.id);
      await expect(
        repo.updateResource<Binary>({ ...binary, contentType: 'text/javascript' }, { forceNewVersion: true })
      ).rejects.toThrow('Forbidden');
    }));

  test('Package code cannot add or remove an install tag', () =>
    withTestContext(async () => {
      const { repo } = await packageCodeLogin();
      const other = { system: 'https://example.com', code: 'x' };
      const installTag = { system: 'https://medplum.com/package-install', code: 'pkg-' + randomUUID() };

      const created = await repo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { tag: [other, installTag] },
      });
      expect(created.meta?.tag).toStrictEqual([other]);
      const bot = await createBot(admin.project.id);
      const updated = await repo.updateResource<Bot>({ ...bot, description: 'changed', meta: { tag: [installTag] } });
      expect(updated).toMatchObject({ description: 'changed' });
      expect(updated.meta?.tag).toBeUndefined();

      const installed = await createBot(admin.project.id, installTag);
      const untagged = await repo.updateResource<Bot>({ ...installed, description: 'changed', meta: {} });
      expect(untagged.meta?.tag).toStrictEqual([installTag]);
    }));

  test.each(['Project', 'ProjectMembership?active=true', 'ClientApplication', 'fhir/R4/Project'])(
    'Package code cannot subscribe to %s',
    (criteria) =>
      withTestContext(async () => {
        const { repo } = await packageCodeLogin();
        const subscription: Subscription = {
          resourceType: 'Subscription',
          status: 'active',
          reason: 'test',
          criteria: 'Patient?active=true',
          channel: { type: 'rest-hook', endpoint: 'https://example.com/hook' },
        };
        const allowed = await repo.createResource<Subscription>(subscription);
        await expect(repo.createResource<Subscription>({ ...subscription, criteria })).rejects.toThrow('Forbidden');
        await expect(repo.updateResource<Subscription>({ ...allowed, criteria })).rejects.toThrow('Forbidden');
      })
  );

  test('Recognizes bots $install wrote and bots in a marked impl project', () =>
    withTestContext(async () => {
      const systemRepo = getGlobalSystemRepo();
      const implIdentifier = 'impl-' + randomUUID();
      const implProject = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: implIdentifier,
        identifier: [{ system: 'https://medplum.com/package-impl-project', value: implIdentifier }],
        systemSetting: [{ name: 'marketplaceImplProject', valueString: implIdentifier }],
      });
      const installTag = { system: 'https://medplum.com/package-install', code: 'pkg-' + randomUUID() };

      expect(await isPackageBot(await createBot(admin.project.id, installTag), admin.project)).toBe(true);
      expect(await isPackageBot(await createBot(implProject.id), admin.project)).toBe(true);
      expect(await isPackageBot(await createBot(admin.project.id), admin.project)).toBe(false);
    }));

  test('Package code, and any bot package code executes, gets a package code token', () =>
    withTestContext(async () => {
      const customerBot = await createBot(admin.project.id);
      const { authState, repo } = await packageCodeLogin();
      const tokenSpy = vi.spyOn(botUtils, 'getBotAccessToken');
      const installTag = { system: 'https://medplum.com/package-install', code: 'pkg-' + randomUUID() };
      const run = (bot: WithId<Bot>, runAs: WithId<ProjectMembership>): Promise<unknown> =>
        executeBot({ bot, runAs, input: {}, contentType: 'application/json' });

      await run(await createBot(admin.project.id, installTag), admin.membership);
      await run(await createBot(admin.project.id), admin.membership);
      await run(await createBot(admin.project.id), { ...admin.membership, admin: false });

      // Executed from package code, a bot that is not package code runs as package code, even with an admin's membership
      const packageCodeContext = new AuthenticatedRequestContext('', '', authState, repo);
      await requestContextStore.run(packageCodeContext, () => run(customerBot, admin.membership));
      expect(tokenSpy.mock.calls.map((call) => call[2])).toStrictEqual([true, false, false, true]);

      // As from the agent websocket, which has a login but no authenticated request context
      await executeBot({
        bot: customerBot,
        runAs: admin.membership,
        callerLogin: authState.login,
        input: {},
        contentType: 'application/json',
      });
      expect(tokenSpy.mock.lastCall?.[2]).toBe(true);
    }));

  test("A bot run by a subscription is package code when package code's write fired it", () =>
    withTestContext(async () => {
      const bot = await createBot(admin.project.id);
      const systemRepo = await getProjectSystemRepo(admin.project.id);
      const subscription = await systemRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        meta: { project: admin.project.id },
        status: 'active',
        reason: 'test',
        criteria: 'Patient',
        channel: { type: 'rest-hook', endpoint: `Bot/${bot.id}` },
      });
      const tokenSpy = vi.spyOn(botUtils, 'getBotAccessToken');

      for (const asPackageCode of [true, false]) {
        const caller = { resourceType: 'Bot', id: randomUUID() } as WithId<Bot>;
        const token = await getBotAccessToken(caller, admin.membership, asPackageCode);
        const login = await getLoginForAccessToken(undefined, token);
        const context = new AuthenticatedRequestContext(
          '',
          '',
          login?.authState as AuthState,
          login?.repo as Repository
        );
        const patient = await requestContextStore.run(context, () =>
          context.repo.createResource<Patient>({ resourceType: 'Patient' })
        );
        tokenSpy.mockClear();
        // The test runtime does not exist, so the run itself fails
        await expect(findAndExecSubscriptionJob(patient, 'create', subscription)).rejects.toThrow();
        expect(tokenSpy.mock.lastCall?.[2]).toBe(asPackageCode);
      }
    }));

  test('Package code does not run in a super admin project', () =>
    withTestContext(async () => {
      const superAdmin = await createTestProject({
        withClient: true,
        superAdmin: true,
        project: { features: ['bots'] },
      });
      const tokenSpy = vi.spyOn(botUtils, 'getBotAccessToken');
      const installTag = { system: 'https://medplum.com/package-install', code: 'pkg-' + randomUUID() };
      const result = await executeBot({
        bot: await createBot(admin.project.id, installTag),
        runAs: superAdmin.membership,
        input: {},
        contentType: 'application/json',
      });
      expect(result).toMatchObject({
        success: false,
        logResult: 'Package code cannot run in a super admin project',
      });
      expect(tokenSpy).not.toHaveBeenCalled();
    }));
});

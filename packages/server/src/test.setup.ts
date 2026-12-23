// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString, sleep } from '@medplum/core';
import type {
  AccessPolicy,
  AsyncJob,
  Bot,
  Bundle,
  BundleEntry,
  ClientApplication,
  Login,
  Project,
  ProjectMembership,
  Reference,
  Resource,
} from '@medplum/fhirtypes';
import { generateKeyPairSync } from 'crypto';
import type { Express } from 'express';
import type Redis from 'ioredis';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type internal from 'node:stream';
import type { QueryConfigValues, QueryResult, QueryResultRow } from 'pg';
import { Client as PgClient } from 'pg';
import request from 'supertest';
import type { Mock, MockInstance } from 'vitest';
import { inject, vi } from 'vitest';
import type { ServerInviteResponse } from './admin/invite';
import type * as App from './app';
import type { MedplumRedisConfig } from './config/types';
import './test-matchers';
// `fhir/repo`, `fhir/accesspolicy`, `admin/invite`, `oauth/keys`, and `context` are dynamically imported below.
// Static imports here would load `workers/subscription` (via `fhir/repo`) or `database` (via `oauth/keys` /
// `context`) while setupFiles still run. Vitest hoists `vi.mock` per file, not across setupFiles and test
// files, so modules that import `node-fetch`, `../constants`, or `pg` statically would bind to the wrong
// instances before test files register their mocks.
import type { DefaultAccessPolicyProfileType } from './fhir/default-access-policies';
import { DEFAULT_ACCESS_POLICIES } from './fhir/default-access-policies';
import type { Repository } from './fhir/repo';
import { PLACEHOLDER_SHARD_ID } from './fhir/sharding';
import type { PgQueryable } from './fhir/sql';
// Dynamically imported below. A static import would load `fhir/repo` → `database` → `pg`
// while setupFiles run, before per-test-file `vi.mock('pg')` is registered.
import { requestContextStore } from './request-context-store';
// supertest v7 can cause websocket tests to hang without this
setDefaultResultOrder('ipv4first');

Error.stackTraceLimit = 20;

// Many integration tests call initApp/shutdownApp in quick succession (e.g. resource-cap.test.ts
// does both in beforeEach/afterEach). Without serialization, shutdown can overlap the next init,
// leaving the DB pool or Redis in a bad state and causing intermittent HTTP failures in later tests.
const { withAppLifecycle } = vi.hoisted(() => {
  let appLifecycleLock: Promise<unknown> = Promise.resolve();
  function withAppLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const result = appLifecycleLock.then(fn, fn);
    appLifecycleLock = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  return { withAppLifecycle };
});

// Share one `node-fetch` mock between setup and test files so `subscription.ts` and
// tests configure the same `vi.fn()` instance.
const { mockFetch } = vi.hoisted(() => ({
  mockFetch: vi.fn() as Mock,
}));

vi.mock('node-fetch', () => ({ default: mockFetch }));

export { mockFetch };
vi.mock('bullmq', async () => import('./__mocks__/bullmq'));

vi.mock('./app', async (importOriginal) => {
  const actual = await importOriginal<typeof App>();
  return {
    ...actual,
    initApp: (...args: Parameters<typeof actual.initApp>) => withAppLifecycle(() => actual.initApp(...args)),
    initAppServices: (...args: Parameters<typeof actual.initAppServices>) =>
      withAppLifecycle(() => actual.initAppServices(...args)),
    shutdownApp: () => withAppLifecycle(() => actual.shutdownApp()),
  };
});

export interface TestProjectOptions {
  project?: Partial<Project>;
  client?: Partial<ClientApplication>;
  accessPolicy?: Partial<AccessPolicy>;
  membership?: Partial<ProjectMembership>;
  superAdmin?: boolean;
  withClient?: boolean;
  withAccessToken?: boolean;
  withRepo?: boolean;
  extendedMode?: boolean;
}

type Exact<T, U extends T> = T & Record<Exclude<keyof U, keyof T>, never>;
type StrictTestProjectOptions<T extends TestProjectOptions> = Exact<TestProjectOptions, T>;

export type TestProjectResult<T extends TestProjectOptions> = {
  project: WithId<Project>;
  accessPolicy: T['accessPolicy'] extends Partial<AccessPolicy> ? WithId<AccessPolicy> : undefined;
  client: T['withClient'] extends true ? WithId<ClientApplication> : undefined;
  membership: T['withClient'] extends true ? WithId<ProjectMembership> : undefined;
  login: T['withAccessToken'] extends true ? WithId<Login> : undefined;
  accessToken: T['withAccessToken'] extends true ? string : undefined;
  repo: T['withRepo'] extends true ? Repository : undefined;
};

export async function createTestProject<T extends StrictTestProjectOptions<T> = TestProjectOptions>(
  options?: T
): Promise<TestProjectResult<T>> {
  const { getRepoForLogin } = await import('./fhir/accesspolicy');
  const { getShardSystemRepo } = await import('./fhir/repo');
  const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID); // shardId will be an optional input parameter
  // Every membership needs an access policy. Unless the caller says otherwise, members of a test project get
  // unrestricted access, as `invite`, `Bot/$init`, and new clients use the project defaults.
  // One transaction, as in `$init`: the policy's post-commit jobs then find the Project
  const { project, unrestrictedPolicy } = await systemRepo.withTransaction(
    async (txRepo) => {
      const projectId = options?.project?.id ?? txRepo.generateId('Project');
      const unrestrictedPolicy = createReference(await createUnrestrictedAccessPolicy(txRepo, projectId));
      const project = await txRepo.createResource<Project>(
        {
          resourceType: 'Project',
          id: projectId,
          name: 'Test Project',
          owner: {
            reference: 'User/' + randomUUID(),
          },
          strictMode: true,
          features: ['bots', 'email', 'graphql-introspection', 'cron'],
          secret: [
            {
              name: 'foo',
              valueString: 'bar',
            },
          ],
          superAdmin: options?.superAdmin,
          defaultAccessPolicies: (Object.keys(DEFAULT_ACCESS_POLICIES) as DefaultAccessPolicyProfileType[]).map(
            (profileType) => ({ profileType, accessPolicy: unrestrictedPolicy })
          ),
          ...options?.project,
        },
        { assignedId: true }
      );
      return { project, unrestrictedPolicy };
    },
    { resourceTypes: ['AccessPolicy', 'Project'], source: 'createTestProject' }
  );

  let client: WithId<ClientApplication> | undefined;
  let accessPolicy: AccessPolicy | undefined;
  let membership: WithId<ProjectMembership> | undefined;
  let login: WithId<Login> | undefined;
  let accessToken: string | undefined;
  let repo: Repository | undefined;

  if (options?.withClient || options?.withAccessToken || options?.withRepo) {
    ({ client, accessPolicy, membership } = await createTestClientMembership(project, options, unrestrictedPolicy));

    if (options?.withAccessToken || options?.withRepo) {
      ({ login, accessToken } = await loginTestClient(client, membership, 'openid'));

      if (options?.withRepo) {
        const userConfig = { resourceType: 'UserConfiguration' } as const;
        repo = await getRepoForLogin({ login, project, membership, userConfig }, options?.extendedMode ?? true);
      }
    }
  }

  return {
    project,
    accessPolicy,
    client,
    membership,
    login,
    accessToken,
    repo,
  } as TestProjectResult<T>;
}

async function createTestClientMembership(
  project: WithId<Project>,
  options: Pick<TestProjectOptions, 'client' | 'accessPolicy' | 'membership'>,
  fallbackPolicy?: Reference<AccessPolicy>
): Promise<{
  client: WithId<ClientApplication>;
  accessPolicy: WithId<AccessPolicy> | undefined;
  membership: WithId<ProjectMembership>;
}> {
  const { getShardSystemRepo } = await import('./fhir/repo');
  const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);
  const client = await systemRepo.createResource<ClientApplication>({
    resourceType: 'ClientApplication',
    secret: randomUUID(),
    redirectUris: ['https://example.com/'],
    meta: {
      project: project.id,
    },
    name: 'Test Client Application',
    signInForm: {
      welcomeString: 'Test Welcome String',
      logo: {
        url: 'https://example.com/logo.png',
      },
    },
    ...options.client,
  });

  let accessPolicy: WithId<AccessPolicy> | undefined;
  if (options.accessPolicy) {
    accessPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      meta: { project: project.id },
      ...options.accessPolicy,
    });
  }

  const membership = await systemRepo.createResource<ProjectMembership>({
    resourceType: 'ProjectMembership',
    user: createReference(client),
    profile: createReference(client),
    project: createReference(project),
    accessPolicy: accessPolicy ? createReference(accessPolicy) : fallbackPolicy,
    ...options.membership,
  });

  return { client, accessPolicy, membership };
}

async function loginTestClient(
  client: WithId<ClientApplication>,
  membership: WithId<ProjectMembership>,
  scope: string
): Promise<{ login: WithId<Login>; accessToken: string }> {
  const { getShardSystemRepo } = await import('./fhir/repo');
  const login = await getShardSystemRepo(PLACEHOLDER_SHARD_ID).createResource<Login>({
    resourceType: 'Login',
    authMethod: 'client',
    user: createReference(client),
    client: createReference(client),
    membership: createReference(membership),
    authTime: new Date().toISOString(),
    scope,
  });

  const { generateAccessToken } = await import('./oauth/keys');
  const accessToken = await generateAccessToken({
    login_id: login.id,
    sub: client.id,
    username: client.id,
    client_id: client.id,
    profile: client.resourceType + '/' + client.id,
    scope,
  });

  return { login, accessToken };
}

/**
 * Adds a logged-in ClientApplication member to an existing project.
 * Unlike `addTestUser`, it runs no SERIALIZABLE transactions, so concurrent test files cannot make it fail with 40001.
 * @param project - The project to add the client to.
 * @param options - Optional access policy for the membership and SMART scope for the login.
 * @param options.accessPolicy - Access policy to create and assign to the membership.
 * @param options.scope - Login scope. Defaults to `openid`.
 * @returns The client, its membership, and an access token for it.
 */
export async function addTestClient(
  project: WithId<Project>,
  options?: { accessPolicy?: Partial<AccessPolicy>; scope?: string }
): Promise<{ client: WithId<ClientApplication>; membership: WithId<ProjectMembership>; accessToken: string }> {
  const { getShardSystemRepo } = await import('./fhir/repo');
  const fallbackPolicy = options?.accessPolicy
    ? undefined
    : createReference(await createUnrestrictedAccessPolicy(getShardSystemRepo(PLACEHOLDER_SHARD_ID), project.id));
  const { client, membership } = await createTestClientMembership(
    project,
    { accessPolicy: options?.accessPolicy },
    fallbackPolicy
  );
  const { accessToken } = await loginTestClient(client, membership, options?.scope ?? 'openid');
  return { client, membership, accessToken };
}

/**
 * Returns the unrestricted AccessPolicy that `createTestProject` sets as the default for every profile type.
 * Use it for ProjectMemberships that a test writes directly.
 * @param project - A project from `createTestProject`.
 * @returns A reference to the project's unrestricted test AccessPolicy.
 */
export function getTestAccessPolicy(project: Project): Reference<AccessPolicy> | undefined {
  return project.defaultAccessPolicies?.[0]?.accessPolicy;
}

/**
 * Creates an AccessPolicy that allows everything, for test memberships that do not name a policy.
 * @param systemRepo - A system repository.
 * @param projectId - The ID of the project to create the policy in.
 * @returns The new AccessPolicy.
 */
async function createUnrestrictedAccessPolicy(
  systemRepo: Repository,
  projectId: string
): Promise<WithId<AccessPolicy>> {
  return systemRepo.createResource<AccessPolicy>({
    resourceType: 'AccessPolicy',
    meta: { project: projectId },
    name: 'Unrestricted Test Access',
    resource: [{ resourceType: '*' }],
  });
}

export async function createTestClient(options?: TestProjectOptions): Promise<WithId<ClientApplication>> {
  return (await createTestProject({ ...options, withClient: true })).client;
}

export async function initTestAuth(options?: TestProjectOptions): Promise<string> {
  return (await createTestProject({ ...options, withAccessToken: true })).accessToken;
}

type SuperAdminTestProjectOptions = {
  superAdmin: true;
  withClient: true;
  withAccessToken: true;
  withRepo: true;
};

let superAdminTestProjectPromise: Promise<TestProjectResult<SuperAdminTestProjectOptions>> | undefined;

/**
 * Returns the Super Admin test project shared by every test file in the run.
 * @returns The shared Super Admin `TestProjectResult`.
 */
export function getSuperAdminTestProject(): Promise<TestProjectResult<SuperAdminTestProjectOptions>> {
  superAdminTestProjectPromise ??= (async () => {
    const { getRepoForLogin } = await import('./fhir/accesspolicy');
    const { getShardSystemRepo } = await import('./fhir/repo');
    const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID);

    const [project, client, membership, login] = await Promise.all([
      systemRepo.readResource<Project>('Project', inject('superAdminProjectId')),
      systemRepo.readResource<ClientApplication>('ClientApplication', inject('superAdminClientId')),
      systemRepo.readResource<ProjectMembership>('ProjectMembership', inject('superAdminMembershipId')),
      systemRepo.readResource<Login>('Login', inject('superAdminLoginId')),
    ]);

    const userConfig = { resourceType: 'UserConfiguration' } as const;
    const repo = await getRepoForLogin({ login, project, membership, userConfig }, true);

    return {
      project,
      accessPolicy: undefined,
      client,
      membership,
      login,
      accessToken: inject('superAdminAccessToken'),
      repo,
    };
  })();
  return superAdminTestProjectPromise;
}

/**
 * Returns an access token for the shared Super Admin test project. See `getSuperAdminTestProject`.
 * @returns A Super Admin access token.
 */
export async function getSuperAdminAccessToken(): Promise<string> {
  const { accessToken } = await getSuperAdminTestProject();
  return accessToken;
}

/**
 * Invites a new User to an existing project and logs it in with a password.
 * Prefer `addTestClient` when the test only needs another member with an access policy or a SMART scope:
 * it is faster and creates no User, profile, or password. Use `addTestUser` only when the test depends on a real
 * User, for example its email or password, a Practitioner or Patient profile, `%profile` or `%patient` in an
 * access policy, MFA, `/auth/me`, or acting on behalf of a user.
 * @param project - The project to add the user to.
 * @param options - Optional access policy, profile resource type, and login scope.
 * @param options.accessPolicy - Access policy to create and assign to the membership.
 * @param options.resourceType - Profile resource type. Defaults to `Practitioner` (a server-scoped User).
 * `Patient` creates a project-scoped User.
 * @param options.scope - Login scope. Defaults to `openid`.
 * @returns The invited User, profile, and membership, and an access token for the User.
 */
export async function addTestUser(
  project: WithId<Project>,
  options?: {
    accessPolicy?: AccessPolicy;
    resourceType?: 'Practitioner' | 'Patient';
    scope?: string;
  }
): Promise<ServerInviteResponse & { accessToken: string }> {
  const resourceType = options?.resourceType ?? 'Practitioner';
  const { getProjectSystemRepo } = await import('./fhir/repo');
  const systemRepo = await getProjectSystemRepo(project);
  const accessPolicy = options?.accessPolicy
    ? await systemRepo.createResource<AccessPolicy>({ ...options.accessPolicy, meta: { project: project.id } })
    : await createUnrestrictedAccessPolicy(systemRepo, project.id);

  const email = randomUUID() + '@example.com';
  const password = randomUUID();
  const { inviteUserForTestsOnly } = await import('./admin/invite');
  const inviteResponse = await inviteUserForTestsOnly({
    project,
    email,
    password,
    resourceType,
    firstName: 'Bob',
    lastName: 'Jones',
    sendEmail: false,
    membership: {
      accessPolicy: createReference(accessPolicy),
    },
  });

  const { user, profile } = inviteResponse;

  const { tryLogin } = await import('./oauth/utils');
  const login = await tryLogin({
    authMethod: 'password',
    email,
    password,
    scope: options?.scope ?? 'openid',
    nonce: 'nonce',
    projectId: project.id,
  });

  const { generateAccessToken } = await import('./oauth/keys');
  const accessToken = await generateAccessToken({
    login_id: login.id,
    sub: user.id,
    username: user.id,
    scope: login.scope as string,
    profile: getReferenceString(profile),
  });

  return { ...inviteResponse, accessToken };
}

/**
 * Creates a Bot's ProjectMembership in its project, like `Bot/$init` and the admin bot route do.
 * Executing a Bot without `runAsUser` requires one.
 * @param project - The Bot's project, or its ID.
 * @param bot - The Bot.
 * @returns The Bot's ProjectMembership.
 */
export async function createBotMembership(
  project: WithId<Project> | string,
  bot: WithId<Bot>
): Promise<WithId<ProjectMembership>> {
  const projectId = typeof project === 'string' ? project : project.id;
  const { getProjectSystemRepo } = await import('./fhir/repo');
  const systemRepo = await getProjectSystemRepo(projectId);
  const accessPolicy = await createUnrestrictedAccessPolicy(systemRepo, projectId);
  return systemRepo.createResource<ProjectMembership>({
    resourceType: 'ProjectMembership',
    project: { reference: 'Project/' + projectId },
    user: createReference(bot),
    profile: createReference(bot),
    accessPolicy: createReference(accessPolicy),
    meta: { project: projectId },
  });
}

/**
 * Sets up the pwnedPassword mock to handle "Have I Been Pwned" requests.
 * @param pwnedPassword - The pwnedPassword mock.
 * @param numPwns - The mock value to return. Zero is a safe password.
 */
export function setupPwnedPasswordMock(pwnedPassword: Mock, numPwns: number): void {
  pwnedPassword.mockImplementation(async () => numPwns);
}

export {
  mockFetchJson,
  mockFetchStatus,
  mockFetchText,
  setupRecaptchaMock,
  type MockFetchInit,
} from './test.setup.fetch';

/**
 * Spies on `process.stdout.write` and swallows everything written to it, keeping
 * log output (from any `Logger` instance) out of the terminal during a test.
 *
 * Because all loggers ultimately write through `process.stdout.write`, this silences
 * `globalLogger` and any request-context logger alike, without altering logger
 * behavior or having to mock individual log methods.
 *
 * The returned spy must be restored once the test (or suite) finishes, e.g.:
 *
 * ```ts
 * let stdoutSpy: vi.SpyInstance;
 * beforeEach(() => { stdoutSpy = mockStdoutWrite(); });
 * afterEach(() => { stdoutSpy.mockRestore(); });
 * ```
 *
 * Note: this suppresses the terminal output only. To assert on what was logged,
 * spy on the relevant logger method directly (e.g. `vi.spyOn(getLogger(), 'info')`).
 *
 * @returns The spy installed on `process.stdout.write`; call `mockRestore()` to undo.
 */
export function mockStdoutWrite(): MockInstance<typeof process.stdout.write> {
  return vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
}

/**
 * Returns true if the resource is in an entry in the bundle.
 * @param bundle - A bundle of resources.
 * @param resource - The resource to search for.
 * @returns The matching bundle entry, or undefined if not found
 */
export function bundleContains(bundle: Bundle, resource: Resource): BundleEntry | undefined {
  return bundle.entry?.find((entry) => entry.resource?.id === resource.id);
}

/**
 * Waits for a function to evaluate successfully.
 * Use this to wait for async behaviors without a handle.
 * @param fn - Function to call.
 * @param timeoutMs - Maximum time to wait before rejecting (default 10s).
 */
export function waitFor(fn: () => Promise<void>, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
        return;
      }
      fn()
        .then(() => {
          clearInterval(timer);
          resolve();
        })
        .catch(() => {
          // ignore
        });
    }, 100);
  });
}

export type WaitForAsyncJobOptions = {
  maxAttempts?: number;
  pollIntervalMs?: number;
  completionDelayMs?: number;
};

export async function waitForAsyncJob(
  contentLocation: string,
  app: Express,
  accessToken: string,
  options?: WaitForAsyncJobOptions
): Promise<AsyncJob> {
  const maxAttempts = options?.maxAttempts ?? 100;
  const pollIntervalMs = options?.pollIntervalMs ?? 450;
  const completionDelayMs = options?.completionDelayMs ?? 500;

  for (let i = 0; i < maxAttempts; i++) {
    const res = await request(app)
      .get(new URL(contentLocation).pathname)
      .set('X-Medplum', 'extended')
      .set('Authorization', 'Bearer ' + accessToken);
    if (res.status !== 202) {
      if (completionDelayMs > 0) {
        await sleep(completionDelayMs); // Buffer time to ensure that any remaining async processing has fully completed
      }
      return res.body as AsyncJob;
    }
    await sleep(pollIntervalMs);
  }
  throw new Error('Async Job did not complete');
}

const DEFAULT_TEST_CONTEXT = { requestId: 'test-request-id', traceId: 'test-trace-id' };
export async function withTestContext<T>(
  fn: () => T | Promise<T>,
  ctx?: { requestId?: string; traceId?: string }
): Promise<T> {
  const defaults = ctx ?? DEFAULT_TEST_CONTEXT;
  const { RequestContext } = await import('./context');
  const context = new RequestContext(defaults.requestId ?? '', defaults.traceId ?? '');
  return requestContextStore.run(context, fn);
}

/**
 * Reads a stream into a string.
 * See: https://stackoverflow.com/a/49428486/2051724
 * @param stream - The readable stream.
 * @returns The string contents.
 */
export function streamToString(stream: internal.Readable): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

export type TestRedisConfig = MedplumRedisConfig & {
  keyPrefix: string;
};

/**
 * Deletes all keys from the given Redis instance that match the given prefix. This should be preferred to
 * `flushdb` when possible.
 *
 * @param redisInstance - The Redis instance to delete keys from.
 * @param prefix - The prefix to match against.
 * @returns The number of keys deleted.
 */
export async function deleteRedisKeys(redisInstance: Redis, prefix: string): Promise<number> {
  const stream = redisInstance.scanStream({
    match: prefix + '*',
    count: 100, // Process 100 keys per batch
  });

  let totalDeleted = 0;
  const deletePromises: Promise<number>[] = [];

  stream.on('data', (keys: string[]) => {
    if (keys.length > 0) {
      // ioredis does NOT include options.keyPrefix in the keys returned by `scanStream`,
      // so we need to remove it manually before calling del, where ioredis automatically
      // includes the keyPrefix in the keys passed to del
      const keysToDelete = redisInstance.options.keyPrefix
        ? keys.map((k) => (k.startsWith(prefix) ? k.replace(prefix, '') : k))
        : keys;
      if (keysToDelete.length > 0) {
        deletePromises.push(redisInstance.del(keysToDelete));
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    stream.on('end', () => resolve());
    stream.on('error', (err) => reject(err));
  });

  const deletedCounts = await Promise.all(deletePromises);
  totalDeleted = deletedCounts.reduce((sum, count) => sum + count, 0);

  return totalDeleted;
}

/**
 * Waits for a pub/sub subscriber connection to become ready before SUBSCRIBE.
 * ioredis runs an INFO ready check during connect; if SUBSCRIBE completes first,
 * the connection enters subscriber mode and the ready check fails.
 * @param subscriber - The subscriber to wait for.
 * @returns A promise that resolves when the subscriber is ready.
 */
export async function waitForPubSubRedisSubscriberReady(subscriber: Redis): Promise<void> {
  if (subscriber.status === 'ready') {
    return;
  }
  if (subscriber.status === 'end' || subscriber.status === 'close') {
    throw new Error('Redis subscriber connection is not open');
  }

  await new Promise<void>((resolve, reject) => {
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onEnd = (): void => {
      cleanup();
      reject(new Error('Redis subscriber connection closed before ready'));
    };
    function cleanup(): void {
      subscriber.off('ready', onReady);
      subscriber.off('error', onError);
      subscriber.off('end', onEnd);
    }
    subscriber.once('ready', onReady);
    subscriber.once('error', onError);
    subscriber.once('end', onEnd);
    if (subscriber.status === 'ready') {
      onReady();
    }
  });
}

/**
 * Helper function to generate a self-signed certificate for testing.
 * @param subject - The subject name for the certificate.
 * @param isCA - Whether the certificate should be a CA certificate.
 * @returns The generated certificate and private key.
 */
export function generateSelfSignedCert(subject: string, isCA = false): { cert: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Create certificate using X509Certificate (Node.js 15.6+)
  const cert = createCertificate(subject, subject, publicKey, privateKey, isCA);

  return { cert, privateKey };
}

/**
 * Helper function to generate a CA-signed certificate for testing.
 * @param subject - The subject name for the certificate.
 * @param ca - The CA certificate and private key.
 * @param ca.cert - The CA certificate.
 * @param ca.privateKey - The CA private key.
 * @returns The generated certificate and private key.
 */
export function generateCaSignedCert(
  subject: string,
  ca: { cert: string; privateKey: string }
): { cert: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const cert = createCaSignedCertificate(subject, publicKey, privateKey, ca.cert, ca.privateKey);

  return { cert, privateKey };
}

/**
 * Creates a certificate using openssl command
 * @param subject - The subject name for the certificate.
 * @param issuer - The issuer name for the certificate.
 * @param publicKey - The public key for the certificate.
 * @param signingKey - The private key used to sign the certificate.
 * @param isCA - Whether the certificate should be a CA certificate.
 * @param notBeforeDays - Number of days from now when the certificate becomes valid.
 * @param notAfterDays - Number of days from now when the certificate expires.
 * @returns The generated certificate in PEM format.
 */
function createCertificate(
  subject: string,
  issuer: string,
  publicKey: string,
  signingKey: string,
  isCA: boolean,
  notBeforeDays = 0,
  notAfterDays = 365
): string {
  // Create temporary directory
  const tmpDir = mkdtempSync(join(tmpdir(), 'cert-test-'));

  try {
    // Write keys to temporary files
    const publicKeyPath = join(tmpDir, 'public.pem');
    const signingKeyPath = join(tmpDir, 'signing.pem');
    const certPath = join(tmpDir, 'cert.pem');
    const configPath = join(tmpDir, 'openssl.cnf');

    writeFileSync(publicKeyPath, publicKey);
    writeFileSync(signingKeyPath, signingKey);

    // Create OpenSSL config
    const config = `
[req]
distinguished_name = req_distinguished_name
x509_extensions = v3_req
prompt = no

[req_distinguished_name]
CN = ${subject.replace('CN=', '')}

[v3_req]
basicConstraints = CA:${isCA ? 'TRUE' : 'FALSE'}
keyUsage = ${isCA ? 'keyCertSign, cRLSign' : 'digitalSignature, keyEncipherment'}
`;

    writeFileSync(configPath, config);

    // Calculate dates
    const notBefore = new Date();
    notBefore.setDate(notBefore.getDate() + notBeforeDays);
    const notAfter = new Date();
    notAfter.setDate(notAfter.getDate() + notAfterDays);

    // Generate certificate using OpenSSL
    const cmd = `openssl req -new -x509 -key "${signingKeyPath}" -out "${certPath}" -days ${notAfterDays - notBeforeDays} -config "${configPath}"`;

    execSync(cmd, { stdio: 'pipe' });

    const cert = readFileSync(certPath, 'utf8');
    return cert;
  } finally {
    // Cleanup
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Creates a CA-signed certificate using openssl command.
 * @param subject - The subject name for the certificate.
 * @param publicKey - The public key for the certificate.
 * @param privateKey - The private key for the certificate.
 * @param caCert - The CA certificate.
 * @param caPrivateKey - The CA private key.
 * @param notBeforeDays - Number of days from now when the certificate becomes valid.
 * @param notAfterDays - Number of days from now when the certificate expires.
 * @returns The generated certificate in PEM format.
 */
function createCaSignedCertificate(
  subject: string,
  publicKey: string,
  privateKey: string,
  caCert: string,
  caPrivateKey: string,
  notBeforeDays = 0,
  notAfterDays = 365
): string {
  // Create temporary directory
  const tmpDir = mkdtempSync(join(tmpdir(), 'cert-test-'));

  try {
    // Write files to temporary directory
    const privateKeyPath = join(tmpDir, 'private.pem');
    const csrPath = join(tmpDir, 'csr.pem');
    const certPath = join(tmpDir, 'cert.pem');
    const caCertPath = join(tmpDir, 'ca-cert.pem');
    const caKeyPath = join(tmpDir, 'ca-key.pem');
    const configPath = join(tmpDir, 'openssl.cnf');
    const extConfigPath = join(tmpDir, 'ext.cnf');

    writeFileSync(privateKeyPath, privateKey);
    writeFileSync(caCertPath, caCert);
    writeFileSync(caKeyPath, caPrivateKey);

    // Create OpenSSL config for CSR
    const config = `
[req]
distinguished_name = req_distinguished_name
prompt = no

[req_distinguished_name]
CN = ${subject.replace('CN=', '')}
`;

    writeFileSync(configPath, config);

    // Create extension config
    const extConfig = `
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
`;

    writeFileSync(extConfigPath, extConfig);

    // Step 1: Generate CSR
    execSync(`openssl req -new -key "${privateKeyPath}" -out "${csrPath}" -config "${configPath}"`, {
      stdio: 'pipe',
    });

    // Step 2: Sign CSR with CA
    const days = notAfterDays - notBeforeDays;
    execSync(
      `openssl x509 -req -in "${csrPath}" -CA "${caCertPath}" -CAkey "${caKeyPath}" -CAcreateserial -out "${certPath}" -days ${days} -extfile "${extConfigPath}"`,
      { stdio: 'pipe' }
    );

    const cert = readFileSync(certPath, 'utf8');
    return cert;
  } finally {
    // Cleanup
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Installs a spy on `PgClient.prototype.query` that consults `interceptor`
 * for each query and restores the spy after `fn` settles. The interceptor receives
 * the SQL text (if any) and may:
 *  - throw — the query rejects with the thrown error
 *  - return a value — the query resolves with that value (the real DB is not hit)
 *  - return undefined — the real query implementation runs
 *
 * Useful for injecting failures at the PG layer, which is necessary because the
 * reindex worker runs its search via the transaction-scoped repo created inside
 * `systemRepo.withTransaction(...)` — a distinct instance from `systemRepo`, so
 * spying on `systemRepo.search` does not intercept it.
 * @param interceptor - Called for each PG query with the SQL text; throws to reject, returns a value to resolve, or returns undefined to delegate to the real query.
 * @param fn - The async block to run while the interceptor is installed.
 * @returns The resolved value of `fn`.
 */
export async function withQueryInterceptor<T>(
  interceptor: (sql: string | undefined) => unknown,
  fn: () => Promise<T>
): Promise<T> {
  const realQuery = PgClient.prototype.query;
  const spy = vi.spyOn(PgClient.prototype, 'query').mockImplementation(async function (
    this: PgClient,
    ...args: unknown[]
  ): Promise<any> {
    const query = args[0] as string | { text?: string } | undefined;
    const sql = typeof query === 'string' ? query : query?.text;
    const result = await interceptor(sql);
    if (result !== undefined) {
      return result;
    }
    return (realQuery as any).apply(this, args);
  });
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

/**
 * Convenience function to spy on the `query` method of the given `client: PgQueryable` returning
 * the spy cast to the `query` overload signature commonly used in the codebase.
 * @param client - The client to spy on.
 * @returns The spy instance.
 */
export function spyOnQuery<R extends QueryResultRow = any, I = any[]>(
  client: PgQueryable
): MockInstance<(queryText: string, values?: QueryConfigValues<I>) => Promise<QueryResult<R>>> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- narrow pg's overloaded query to the promise-based signature used in tests
  return vi.spyOn(client, 'query') as unknown as MockInstance<
    (queryText: string, values?: QueryConfigValues<I>) => Promise<QueryResult<R>>
  >;
}

/**
 * Shard ID to use for testing purposes. Matches the default shard in medplum-sharded.config.json.
 */
export const TEST_SHARD_ID = 'shard-1';

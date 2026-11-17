// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import * as awsConfigModule from '../cloud/aws/config';
import * as azureConfigModule from '../cloud/azure/config';
import * as gcpConfigModule from '../cloud/gcp/config';
import { GLOBAL_SHARD_ID, PLACEHOLDER_SHARD_ID, TODO_SHARD_ID } from '../fhir/sharding';
import { globalLogger } from '../logger';
import { getConfig, loadConfig, loadTestConfig } from './loader';

describe('Config', () => {
  const envKeysToClean: string[] = [];

  function setEnv(key: string, value: string): void {
    envKeysToClean.push(key);
    process.env[key] = value;
  }

  afterEach(() => {
    for (const key of envKeysToClean) {
      delete process.env[key];
    }
    envKeysToClean.length = 0;
  });

  test('getConfig before loading', async () => {
    // Use isolateModules to get a fresh module where cachedConfig is undefined
    vi.resetModules();
    const { getConfig: freshGetConfig } = await import('./loader');
    expect(() => freshGetConfig()).toThrow('Config not loaded');
  });

  test('Unrecognized config', async () => {
    await expect(loadConfig('unrecognized')).rejects.toThrow('Unrecognized config type: unrecognized');
  });

  test('Load config file', async () => {
    const config = await loadConfig('file:medplum.config.json');

    expect(config).toBeDefined();
    expect(config.baseUrl).toBeDefined();
    expect(getConfig()).toBe(config);
  });

  test('Missing baseUrl throws', async () => {
    setEnv('MEDPLUM_PORT', '3000');
    await expect(loadConfig('env')).rejects.toThrow('Missing required config setting: baseUrl');
  });

  test('Empty baseUrl throws', async () => {
    setEnv('MEDPLUM_BASE_URL', '');
    await expect(loadConfig('env')).rejects.toThrow('Missing required config setting: baseUrl');
  });

  test('Whitespace-only baseUrl throws', async () => {
    setEnv('MEDPLUM_BASE_URL', '   ');
    await expect(loadConfig('env')).rejects.toThrow('Missing required config setting: baseUrl');
  });

  test('Load env config', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_PORT', '3000');
    setEnv('MEDPLUM_DATABASE_PORT', '5432');
    setEnv('MEDPLUM_REDIS_TLS', '{}');
    setEnv('MEDPLUM_DATABASE_SSL', '{"require":true}');
    setEnv('MEDPLUM_SMTP_HOST', 'smtp.example.com');

    const config = await loadConfig('env');
    expect(config).toBeDefined();
    expect(config.baseUrl).toStrictEqual('http://localhost:3000/');
    expect(config.issuer).toStrictEqual('http://localhost:3000');
    expect(config.port).toStrictEqual(3000);
    expect(config.database.port).toStrictEqual(5432);
    expect(config.redis.tls).toStrictEqual({});
    expect(config.database.ssl).toStrictEqual({ require: true });
    expect(config.smtp?.host).toStrictEqual('smtp.example.com');
    expect(config.autoDownloadEnabled).toBe(true);
    expect(getConfig()).toBe(config);
  });

  test('Load database SSL env config', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_DATABASE_SSL_REQUIRE', 'true');
    setEnv('MEDPLUM_DATABASE_SSL_REJECT_UNAUTHORIZED', 'true');
    setEnv('MEDPLUM_DATABASE_SSL_CA', 'DatabaseSslCa');

    const config = await loadConfig('env');
    expect(config.database.ssl).toStrictEqual({
      require: true,
      rejectUnauthorized: true,
      ca: 'DatabaseSslCa',
    });
  });

  test('Load readonly database env config', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_READONLY_DATABASE_HOST', 'readonly.example.com');
    setEnv('MEDPLUM_READONLY_DATABASE_PORT', '5432');
    setEnv('MEDPLUM_READONLY_DATABASE_MAX_CONNECTIONS', '5');
    setEnv('MEDPLUM_READONLY_DATABASE_SSL_REQUIRE', 'true');
    setEnv('MEDPLUM_READONLY_DATABASE_SSL_REJECT_UNAUTHORIZED', 'false');

    const config = await loadConfig('env');
    expect(config.readonlyDatabase).toStrictEqual({
      host: 'readonly.example.com',
      port: 5432,
      maxConnections: 5,
      ssl: {
        require: true,
        rejectUnauthorized: false,
      },
    });
  });

  test('Env config ignores non-MEDPLUM_ variables', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('NOT_MEDPLUM_SOMETHING', 'ignored');
    setEnv('BASE_URL', 'also-ignored');

    const config = await loadConfig('env');
    expect(config.baseUrl).toStrictEqual('http://localhost:3000/');
    expect((config as unknown as Record<string, unknown>)['something']).toBeUndefined();
  });

  test('Env config camelCase conversion', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_LOG_LEVEL', 'debug');
    setEnv('MEDPLUM_APP_BASE_URL', 'http://localhost:4000');

    const config = await loadConfig('env');
    expect(config.logLevel).toStrictEqual('debug');
    expect(config.appBaseUrl).toStrictEqual('http://localhost:4000');
  });

  test('Warns about unsupported botCustomFunctionsEnabled setting', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_BOT_CUSTOM_FUNCTIONS_ENABLED', 'true');
    const warnSpy = vi.spyOn(globalLogger, 'warn').mockImplementation(() => undefined);
    try {
      await loadConfig('env');
      expect(warnSpy).toHaveBeenCalledWith(
        'The botCustomFunctionsEnabled config setting is no longer supported and is ignored'
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('Env config boolean values', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_REGISTER_ENABLED', 'true');
    setEnv('MEDPLUM_LOG_REQUESTS', 'false');
    setEnv('MEDPLUM_RATE_LIMITS_ENABLED', 'false');
    setEnv('MEDPLUM_AUTO_DOWNLOAD_ENABLED', 'false');
    setEnv('MEDPLUM_REQUIRE_VERIFIED_EMAIL_FOR_PROJECT_CREATION', 'false');

    const config = await loadConfig('env');
    expect(config.registerEnabled).toBe(true);
    expect(config.logRequests).toBe(false);
    expect(config.rateLimitsEnabled).toBe(false);
    expect(config.autoDownloadEnabled).toBe(false);
    expect(config.requireVerifiedEmailForProjectCreation).toBe(false);
  });

  test('Env config externalAuthProviders as JSON array', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv(
      'MEDPLUM_EXTERNAL_AUTH_PROVIDERS',
      JSON.stringify([{ issuer: 'https://idp.example.com', userInfoUrl: 'https://idp.example.com/userinfo' }])
    );

    const config = await loadConfig('env');
    expect(config.externalAuthProviders).toHaveLength(1);
    expect(config.externalAuthProviders?.[0].issuer).toStrictEqual('https://idp.example.com');
    expect(config.externalAuthProviders?.[0].userInfoUrl).toStrictEqual('https://idp.example.com/userinfo');
  });

  describe('encryptedSecretKeys', () => {
    const key = Buffer.alloc(32, 1).toString('base64');

    test('Env config loads keys as JSON', async () => {
      setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
      setEnv(
        'MEDPLUM_ENCRYPTED_SECRET_KEYS',
        JSON.stringify([
          { kid: 'new', key, status: 'active' },
          { kid: 'old', key, status: 'decrypt-only' },
        ])
      );
      const config = await loadConfig('env');
      expect(config.encryptedSecretKeys?.map((k) => k.kid)).toStrictEqual(['new', 'old']);
    });

    test.each<[string, unknown, string]>([
      ['not an array', { kid: 'a', key, status: 'active' }, 'expected an array'],
      ['missing kid', [{ key, status: 'active' }], 'each key needs a kid and a key'],
      [
        'duplicate kid',
        [
          { kid: 'a', key, status: 'active' },
          { kid: 'a', key, status: 'decrypt-only' },
        ],
        'duplicate kid a',
      ],
      ['short key', [{ kid: 'a', key: Buffer.alloc(16).toString('base64'), status: 'active' }], 'key a must be'],
      ['unknown status', [{ kid: 'a', key, status: 'retired' }], 'key a status must be'],
      ['no active key', [{ kid: 'a', key, status: 'decrypt-only' }], 'exactly one key must be active'],
      [
        'two active keys',
        [
          { kid: 'a', key, status: 'active' },
          { kid: 'b', key, status: 'active' },
        ],
        'exactly one key must be active',
      ],
    ])('Rejects %s', async (_name, keys, message) => {
      setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
      setEnv('MEDPLUM_ENCRYPTED_SECRET_KEYS', JSON.stringify(keys));
      await expect(loadConfig('env')).rejects.toThrow(message);
    });
  });

  test('Env config integer values', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_PORT', '9000');
    setEnv('MEDPLUM_ACCURATE_COUNT_THRESHOLD', '500000');
    setEnv('MEDPLUM_SHUTDOWN_TIMEOUT_MILLISECONDS', '60000');
    setEnv('MEDPLUM_DEFAULT_RATE_LIMIT', '100');
    setEnv('MEDPLUM_DEFAULT_MFA_RATE_LIMIT', '12');
    setEnv('MEDPLUM_BCRYPT_HASH_SALT', '12');

    const config = await loadConfig('env');
    expect(config.port).toStrictEqual(9000);
    expect(config.accurateCountThreshold).toStrictEqual(500000);
    expect(config.shutdownTimeoutMilliseconds).toStrictEqual(60000);
    expect(config.defaultRateLimit).toStrictEqual(100);
    expect(config.defaultMfaRateLimit).toStrictEqual(12);
    expect(config.bcryptHashSalt).toStrictEqual(12);
  });

  test('Env config cacheRedis prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_CACHE_REDIS_HOST', 'cache-redis.example.com');
    setEnv('MEDPLUM_CACHE_REDIS_PORT', '6380');
    setEnv('MEDPLUM_CACHE_REDIS_DB', '2');
    setEnv('MEDPLUM_CACHE_REDIS_PASSWORD', 'cache-secret');

    const config = await loadConfig('env');
    expect(config.cacheRedis).toBeDefined();
    expect(config.cacheRedis?.host).toStrictEqual('cache-redis.example.com');
    expect(config.cacheRedis?.port).toStrictEqual(6380);
    expect(config.cacheRedis?.db).toStrictEqual(2);
    expect(config.cacheRedis?.password).toStrictEqual('cache-secret');
  });

  test('Env config rateLimitRedis prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_RATE_LIMIT_REDIS_HOST', 'ratelimit-redis.example.com');
    setEnv('MEDPLUM_RATE_LIMIT_REDIS_PORT', '6381');

    const config = await loadConfig('env');
    expect(config.rateLimitRedis).toBeDefined();
    expect(config.rateLimitRedis?.host).toStrictEqual('ratelimit-redis.example.com');
    expect(config.rateLimitRedis?.port).toStrictEqual(6381);
  });

  test('Env config pubSubRedis prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_PUBSUB_REDIS_HOST', 'pubsub-redis.example.com');
    setEnv('MEDPLUM_PUBSUB_REDIS_PORT', '6382');

    const config = await loadConfig('env');
    expect(config.pubSubRedis).toBeDefined();
    expect(config.pubSubRedis?.host).toStrictEqual('pubsub-redis.example.com');
    expect(config.pubSubRedis?.port).toStrictEqual(6382);
  });

  test('Env config backgroundJobsRedis prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_BACKGROUND_JOBS_REDIS_HOST', 'jobs-redis.example.com');
    setEnv('MEDPLUM_BACKGROUND_JOBS_REDIS_PORT', '6383');
    setEnv('MEDPLUM_BACKGROUND_JOBS_REDIS_DB', '3');

    const config = await loadConfig('env');
    expect(config.backgroundJobsRedis).toBeDefined();
    expect(config.backgroundJobsRedis?.host).toStrictEqual('jobs-redis.example.com');
    expect(config.backgroundJobsRedis?.port).toStrictEqual(6383);
    expect(config.backgroundJobsRedis?.db).toStrictEqual(3);
  });

  test('Env config bullmq prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_BULLMQ_CONCURRENCY', '10');
    setEnv('MEDPLUM_BULLMQ_LIMITER', '{"max":2,"duration":1000}');

    const config = await loadConfig('env');
    expect(config.bullmq).toBeDefined();
    expect(config.bullmq?.concurrency).toStrictEqual(10);
    expect(config.bullmq?.limiter).toStrictEqual({ max: 2, duration: 1000 });
  });

  test('Env config fission prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_FISSION_NAMESPACE', 'medplum');
    setEnv('MEDPLUM_FISSION_ROUTER_HOST', 'fission-router.example.com');
    setEnv('MEDPLUM_FISSION_ROUTER_PORT', '8888');

    const config = await loadConfig('env');
    expect(config.fission).toBeDefined();
    expect(config.fission?.namespace).toStrictEqual('medplum');
    expect(config.fission?.routerHost).toStrictEqual('fission-router.example.com');
    expect(config.fission?.routerPort).toStrictEqual(8888);
  });

  test('Env config redis prefix does not capture cacheRedis', async () => {
    // Ensure REDIS_ prefix doesn't accidentally consume CACHE_REDIS_ vars
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_REDIS_HOST', 'default-redis.example.com');
    setEnv('MEDPLUM_CACHE_REDIS_HOST', 'cache-redis.example.com');

    const config = await loadConfig('env');
    expect(config.redis.host).toStrictEqual('default-redis.example.com');
    expect(config.cacheRedis?.host).toStrictEqual('cache-redis.example.com');
  });

  test('Env config database integer keys', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_DATABASE_PORT', '5433');
    setEnv('MEDPLUM_DATABASE_MAX_CONNECTIONS', '50');

    const config = await loadConfig('env');
    expect(config.database.port).toStrictEqual(5433);
    expect(config.database.maxConnections).toStrictEqual(50);
  });

  test('Env config database boolean keys', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_DATABASE_RUN_MIGRATIONS', 'true');
    setEnv('MEDPLUM_DATABASE_DISABLE_CONNECTION_CONFIGURATION', 'false');

    const config = await loadConfig('env');
    expect(config.database.runMigrations).toBe(true);
    expect(config.database.disableConnectionConfiguration).toBe(false);
  });

  test('Env config object values', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_DEFAULT_PROJECT_SYSTEM_SETTING', '[{"name":"foo","value":"bar"}]');

    const config = await loadConfig('env');
    expect(config.defaultProjectSystemSetting).toStrictEqual([{ name: 'foo', value: 'bar' }]);
  });

  test('Env config redis with all fields', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_REDIS_HOST', 'redis.example.com');
    setEnv('MEDPLUM_REDIS_PORT', '6379');
    setEnv('MEDPLUM_REDIS_PASSWORD', 'secret');
    setEnv('MEDPLUM_REDIS_DB', '5');

    const config = await loadConfig('env');
    expect(config.redis.host).toStrictEqual('redis.example.com');
    expect(config.redis.port).toStrictEqual(6379);
    expect(config.redis.password).toStrictEqual('secret');
    expect(config.redis.db).toStrictEqual(5);
  });

  test('Env config smtp with all fields', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_SMTP_HOST', 'smtp.example.com');
    setEnv('MEDPLUM_SMTP_PORT', '587');
    setEnv('MEDPLUM_SMTP_USERNAME', 'user@example.com');
    setEnv('MEDPLUM_SMTP_PASSWORD', 'smtp-secret');

    const config = await loadConfig('env');
    expect(config.smtp).toBeDefined();
    expect(config.smtp?.host).toStrictEqual('smtp.example.com');
    expect(config.smtp?.port).toStrictEqual(587);
    expect(config.smtp?.username).toStrictEqual('user@example.com');
    expect(config.smtp?.password).toStrictEqual('smtp-secret');
  });

  test('Load file config sets defaults', async () => {
    const config = await loadConfig('file:medplum.config.json');
    // Verify addDefaults was applied
    expect(config.issuer).toBeDefined();
    expect(config.jwksUrl).toBeDefined();
    expect(config.authorizeUrl).toBeDefined();
    expect(config.tokenUrl).toBeDefined();
    expect(config.userInfoUrl).toBeDefined();
    expect(config.introspectUrl).toBeDefined();
    expect(config.awsRegion).toBeDefined();
  });

  test('Load AWS config', async () => {
    const mockConfig = { baseUrl: 'http://aws.example.com', database: {}, redis: {} };
    const loadAwsConfigSpy = vi.spyOn(awsConfigModule, 'loadAwsConfig').mockResolvedValue(mockConfig as never);
    const config = await loadConfig('aws:my-ssm-path');
    expect(config.baseUrl).toStrictEqual('http://aws.example.com/');
    loadAwsConfigSpy.mockRestore();
  });

  test('Load GCP config', async () => {
    const mockConfig = { baseUrl: 'http://gcp.example.com', database: {}, redis: {} };
    const loadGcpConfigSpy = vi.spyOn(gcpConfigModule, 'loadGcpConfig').mockResolvedValue(mockConfig as never);
    const config = await loadConfig('gcp:my-project');
    expect(config.baseUrl).toStrictEqual('http://gcp.example.com/');
    loadGcpConfigSpy.mockRestore();
  });

  test('Load Azure config', async () => {
    const mockConfig = { baseUrl: 'http://azure.example.com', database: {}, redis: {} };
    const loadAzureConfigSpy = vi.spyOn(azureConfigModule, 'loadAzureConfig').mockResolvedValue(mockConfig as never);
    const config = await loadConfig('azure:my-vault');
    expect(config.baseUrl).toStrictEqual('http://azure.example.com/');
    loadAzureConfigSpy.mockRestore();
  });

  test('Env config with trailing slash keeps the same issuer', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000/');
    const config = await loadConfig('env');
    expect(config.baseUrl).toStrictEqual('http://localhost:3000/');
    expect(config.issuer).toStrictEqual('http://localhost:3000/');
  });

  test('Env config with explicit issuer', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_ISSUER', 'https://issuer.example.com/');
    const config = await loadConfig('env');
    expect(config.baseUrl).toStrictEqual('http://localhost:3000/');
    expect(config.issuer).toStrictEqual('https://issuer.example.com/');
  });

  test('Env config workers prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_WORKERS_ENABLED', '["subscription","cron"]');

    const config = await loadConfig('env');
    expect(config.workers).toBeDefined();
    expect(config.workers?.enabled).toStrictEqual(['subscription', 'cron']);
  });

  test('Env config workers bullmq prefix', async () => {
    setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
    setEnv('MEDPLUM_WORKERS_BULLMQ', '{"subscription":{"concurrency":50}}');

    const config = await loadConfig('env');
    expect(config.workers).toBeDefined();
    expect(config.workers?.bullmq).toStrictEqual({ subscription: { concurrency: 50 } });
  });

  test('Multi-source: file then env overlay', async () => {
    setEnv('MEDPLUM_PORT', '9999');

    const config = await loadConfig('file:medplum.config.json,env');
    // baseUrl comes from file
    expect(config.baseUrl).toBeDefined();
    // port comes from env overlay
    expect(config.port).toStrictEqual(9999);
  });

  test('Multi-source: deep merge preserves unrelated nested fields', async () => {
    setEnv('MEDPLUM_DATABASE_PORT', '5433');

    const config = await loadConfig('file:medplum.config.json,env');
    // database.port overridden by env
    expect(config.database.port).toStrictEqual(5433);
    // database.host preserved from file
    expect(config.database.host).toBeDefined();
  });

  test('Multi-source: single source backwards compatibility', async () => {
    const config = await loadConfig('file:medplum.config.json');
    expect(config.baseUrl).toBeDefined();
  });

  test('Multi-source: empty and trailing comma segments skipped', async () => {
    const config = await loadConfig('file:medplum.config.json,,');
    expect(config.baseUrl).toBeDefined();
  });

  describe('Shards', () => {
    const database = { host: 'localhost', dbname: 'medplum_shard_x' };
    let dir: string;
    let overlayCount = 0;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'medplum-config-'));
    });

    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function writeOverlay(overlay: object): string {
      const overlayPath = join(dir, `overlay-${overlayCount++}.json`);
      writeFileSync(overlayPath, JSON.stringify(overlay));
      return overlayPath;
    }

    test('Rejects more than one default shard', async () => {
      const overlayPath = writeOverlay({ shards: { 'shard-2': { isDefaultShard: true, database } } });
      await expect(
        loadConfig(`file:medplum.config.json,file:medplum-sharded.config.json,file:${overlayPath}`)
      ).rejects.toThrow('Only one shard can set isDefaultShard: shard-1, shard-2');
    });

    test.each([GLOBAL_SHARD_ID, PLACEHOLDER_SHARD_ID, TODO_SHARD_ID])(
      'Rejects reserved shard ID %s',
      async (shardId) => {
        const overlayPath = writeOverlay({ shards: { [shardId]: { database } } });
        await expect(loadConfig(`file:medplum.config.json,file:${overlayPath}`)).rejects.toThrow(
          `Cannot use reserved shard ID ${shardId}`
        );
      }
    );

    test.each(['Shard-1', '1', 'shard_1', 'shard.1', '-shard', '__proto__', 'constructor', 'prototype'])(
      'Rejects malformed shard ID "%s"',
      async (shardId) => {
        const overlayPath = writeOverlay({ shards: { [shardId]: { database } } });
        await expect(loadConfig(`file:medplum.config.json,file:${overlayPath}`)).rejects.toThrow(
          `Invalid shard ID "${shardId}"`
        );
      }
    );

    test.each<[string, unknown, string]>([
      ['shards is not an object', 'shard-x', 'Invalid shards config: expected an object keyed by shard ID'],
      ['shard is not an object', { 'shard-x': 'nope' }, 'shard shard-x: expected an object'],
      [
        'isDefaultShard is a string',
        { 'shard-x': { isDefaultShard: 'false', database } },
        'shard shard-x: isDefaultShard must be a boolean',
      ],
      ['database is missing', { 'shard-x': {} }, 'shard shard-x: database must be an object'],
      [
        'dbname is missing',
        { 'shard-x': { database: { host: 'h' } } },
        'shard shard-x: database.dbname must be a string',
      ],
      [
        'port is a string',
        { 'shard-x': { database: { ...database, port: '5432' } } },
        'shard shard-x: database.port must be a number',
      ],
      [
        'readonlyDatabase is incomplete',
        { 'shard-x': { database, readonlyDatabase: { host: 'h' } } },
        'shard shard-x: readonlyDatabase.dbname must be a string',
      ],
    ])('Rejects config when %s', async (_label, shards, message) => {
      const overlayPath = writeOverlay({ shards });
      await expect(loadConfig(`file:medplum.config.json,file:${overlayPath}`)).rejects.toThrow(message);
    });

    test('Rejects unsafe keys in overlay files', async () => {
      const overlayPath = writeOverlay({ database: { ['__proto__']: { host: 'evil' } } });
      await expect(loadConfig(`file:medplum.config.json,file:${overlayPath}`)).rejects.toThrow(
        'Invalid config key: __proto__'
      );
    });

    test('Loads shards from MEDPLUM_SHARDS', async () => {
      setEnv('MEDPLUM_BASE_URL', 'http://localhost:3000');
      setEnv(
        'MEDPLUM_SHARDS',
        JSON.stringify({ 'shard-1': { isDefaultShard: true, database: { ...database, port: 5433 } } })
      );
      const config = await loadConfig('env');
      expect(config.shards?.['shard-1']).toStrictEqual({
        id: 'shard-1',
        isDefaultShard: true,
        database: { ...database, port: 5433 },
      });
    });
  });

  test('Multi-source: empty config name throws', async () => {
    await expect(loadConfig('')).rejects.toThrow('Empty config name');
  });

  test('loadTestConfig', async () => {
    const config = await loadTestConfig();
    expect(config).toBeDefined();
    expect(config.baseUrl).toBeDefined();
    expect(config.binaryStorage).toMatch(/^file:/);
    expect(config.allowedOrigins).toBeUndefined();
    expect(config.database.dbname).toStrictEqual('medplum_test');
    expect(config.database.runMigrations).toBe(false);
    expect(config.database.disableRunPostDeployMigrations).toBe(true);
    expect(config.readonlyDatabase).toBeDefined();
    expect(config.readonlyDatabase?.username).toStrictEqual('medplum_test_readonly');
    expect(config.readonlyDatabase?.password).toStrictEqual('medplum_test_readonly');
    expect(config.redis.db).toStrictEqual(7);
    expect(config.approvedSenderEmails).toStrictEqual('no-reply@example.com');
    expect(config.emailProvider).toStrictEqual('none');
    expect(config.logLevel).toStrictEqual('error');
    expect(config.rateLimitsEnabled).toBe(true);
    expect(config.defaultRateLimit).toStrictEqual(-1);
    expect(config.defaultSuperAdminClientId).toBeDefined();
    expect(config.defaultSuperAdminClientSecret).toBeDefined();
  });

  test('loadTestConfig with sharded points shards at test databases', async () => {
    const config = await loadTestConfig({ sharded: true });
    const shard = config.shards?.['shard-1'];
    expect(shard?.database.dbname).toStrictEqual('medplum_test_shard_1');
    expect(shard?.readonlyDatabase?.dbname).toStrictEqual('medplum_test_shard_1');
    expect(shard?.readonlyDatabase?.username).toStrictEqual('medplum_test_readonly');
  });
});

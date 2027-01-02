// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { concatUrls, projectAdminResourceTypes } from '@medplum/core';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { getLogger } from '../logger';
import type { MedplumServerConfig, MedplumShardConfig } from './types';

const DEFAULT_AWS_REGION = 'us-east-1';

/** Config after addDefaults: defaulted settings are required, and each shard has its `id`. */
export type ServerConfig = MedplumServerConfig &
  Required<Pick<MedplumServerConfig, DefaultConfigKeys>> & { shards?: Record<string, ShardConfig> };

/** A shard config with its `id` filled in from its key in `shards`. */
export type ShardConfig = MedplumShardConfig & { id: string };

/**
 * Adds default values to the config.
 * @param config - The input config as loaded from the config file.
 * @returns The config with default values added.
 */
export function addDefaults(config: MedplumServerConfig): ServerConfig {
  config.port ||= 8103;
  config.issuer ||= config.baseUrl;
  config.jwksUrl ||= concatUrls(config.baseUrl, '/.well-known/jwks.json');
  config.authorizeUrl ||= concatUrls(config.baseUrl, '/oauth2/authorize');
  config.tokenUrl ||= concatUrls(config.baseUrl, '/oauth2/token');
  config.userInfoUrl ||= concatUrls(config.baseUrl, '/oauth2/userinfo');
  config.introspectUrl ||= concatUrls(config.baseUrl, '/oauth2/introspect');
  config.registerUrl ||= concatUrls(config.baseUrl, '/oauth2/register');
  config.storageBaseUrl ||= concatUrls(config.baseUrl, '/storage');
  config.maxJsonSize ||= '1mb';
  config.maxBatchSize ||= '50mb';
  config.awsRegion ||= DEFAULT_AWS_REGION;
  config.botLambdaLayerName ||= 'medplum-bot-layer';
  config.bcryptHashSalt ||= 10;
  config.bullmq = { concurrency: 20, removeOnComplete: { count: 1 }, removeOnFail: { count: 1 }, ...config.bullmq };
  config.shutdownTimeoutMilliseconds ??= 30_000;
  config.accurateCountThreshold ??= 1_000_000;
  config.maxSearchOffset ??= 10_000;
  config.bulkExportTransactionTimeMarginMs ??= 60_000;
  config.defaultBotRuntimeVersion ??= 'awslambda';
  config.storeBotInput ??= false;
  config.defaultProjectFeatures ??= [];
  config.defaultProjectSystemSetting ??= [];
  config.emailProvider ||= config.smtp ? 'smtp' : 'awsses';
  config.dispatchEnabled ??= true;
  config.subscriptionsEnabled ??= true;
  config.autoDownloadEnabled ??= true;
  config.serverScopedSubscriptionsEnabled ??= false;
  config.base64BinaryMaxBytes ??= 1 * 1024 * 1024; // 1 MB default cap for base64Binary
  config.inlineAttachmentsMaxTotalBytes ??= 0;
  // History:
  // Before, the default "auth rate limit" was 600 per 15 minutes, but used "MemoryStore" rather than "RedisStore"
  // That meant that the rate limit was per server instance, rather than per server cluster
  // The value was primarily tuned for one particular cluster with 6 server instances
  // Therefore, to maintain parity, the new default "auth rate limit" is 1200 per 15 minutes
  config.rateLimitsEnabled ??= true;
  config.defaultRateLimit ??= 60_000;
  config.defaultAuthRateLimit ??= 160;
  config.defaultMfaRateLimit ??= 10;
  config.defaultFhirQuota ??= 50_000;
  config.defaultMaxUserWebSocketSubscriptions ??= 20;
  config.aiRealtimeTranscriptionUrl ??= 'wss://api.openai.com/v1/realtime?intent=transcription';

  const ignoredResourceTypes = projectAdminResourceTypes.filter((rt) => config.disableChainedSearch?.includes(rt));
  for (const resourceType of ignoredResourceTypes) {
    getLogger().warn(`Ignoring ${resourceType} in disableChainedSearch: its references are always indexed`);
  }

  // Automatically generate a signing key if using built-in storage and no signing key is provided
  if (config.storageBaseUrl.startsWith(config.baseUrl) && !config.signingKey) {
    getLogger().warn(
      'Generating temporary signing key. Storage URLs will not work in cluster environments, and will be invalid after server restart.'
    );
    const passphrase = randomUUID();
    const signingKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: {
        type: 'spki',
        format: 'pem',
      },
      privateKeyEncoding: {
        type: 'pkcs1',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase,
      },
    });
    config.signingKeyId = 'medplum-generated-key';
    config.signingKey = signingKey.privateKey;
    config.signingKeyPassphrase = passphrase;
  }

  if (config.shards && Object.keys(config.shards).length > 0) {
    for (const [shardId, shardConfig] of Object.entries(config.shards)) {
      (shardConfig as ShardConfig).id = shardId;
    }
  } else {
    config.shards = undefined;
  }
  return config as ServerConfig;
}

type DefaultConfigKeys =
  | 'port'
  | 'issuer'
  | 'jwksUrl'
  | 'authorizeUrl'
  | 'tokenUrl'
  | 'userInfoUrl'
  | 'introspectUrl'
  | 'registerUrl'
  | 'storageBaseUrl'
  | 'maxJsonSize'
  | 'maxBatchSize'
  | 'awsRegion'
  | 'botLambdaLayerName'
  | 'bcryptHashSalt'
  | 'bullmq'
  | 'shutdownTimeoutMilliseconds'
  | 'accurateCountThreshold'
  | 'maxSearchOffset'
  | 'bulkExportTransactionTimeMarginMs'
  | 'base64BinaryMaxBytes'
  | 'inlineAttachmentsMaxTotalBytes'
  | 'defaultBotRuntimeVersion'
  | 'storeBotInput'
  | 'defaultProjectFeatures'
  | 'defaultProjectSystemSetting'
  | 'emailProvider'
  | 'dispatchEnabled'
  | 'subscriptionsEnabled'
  | 'autoDownloadEnabled'
  | 'rateLimitsEnabled'
  | 'defaultRateLimit'
  | 'defaultAuthRateLimit'
  | 'defaultMfaRateLimit'
  | 'defaultFhirQuota'
  | 'defaultMaxUserWebSocketSubscriptions'
  | 'aiRealtimeTranscriptionUrl'
  | 'serverScopedSubscriptionsEnabled';

const integerKeys = new Set([
  'accurateCountThreshold',
  'bcryptHashSalt',
  'base64BinaryMaxBytes',
  'defaultAuthRateLimit',
  'defaultMfaRateLimit',
  'defaultFhirQuota',
  'defaultRateLimit',
  'heartbeatMilliseconds',
  'keepAliveTimeout',
  'maxBotLogLengthForLogs',
  'maxBotLogLengthForResource',
  'maxSearchOffset',
  'bulkExportTransactionTimeMarginMs',
  'inlineAttachmentsMaxTotalBytes',
  'mfaAuthenticatorWindow',
  'port',
  'shutdownTimeoutMilliseconds',
  'transactionAttempts',
  'transactionExpBackoffBaseDelayMs',
  'idleInTransactionLogThresholdMs',
  'fhirSearchMinLimit',

  'database.maxConnections',
  'database.minConnections',
  'database.maxConnectionUses',
  'database.idleTimeoutMs',
  'database.connectionTimeoutMs',
  'database.port',
  'database.queryTimeout',
  'readonlyDatabase.maxConnections',
  'readonlyDatabase.minConnections',
  'readonlyDatabase.maxConnectionUses',
  'readonlyDatabase.idleTimeoutMs',
  'readonlyDatabase.connectionTimeoutMs',
  'readonlyDatabase.port',
  'readonlyDatabase.queryTimeout',

  'redis.db',
  'redis.port',
  'cacheRedis.db',
  'cacheRedis.port',
  'rateLimitRedis.db',
  'rateLimitRedis.port',
  'pubSubRedis.db',
  'pubSubRedis.port',
  'backgroundJobsRedis.db',
  'backgroundJobsRedis.port',

  'smtp.port',

  'bullmq.concurrency',
  'bullmq.globalConcurrency',

  'fission.routerPort',
]);

export function isIntegerConfig(key: string): boolean {
  return integerKeys.has(key);
}

export function isFloatConfig(_key: string): boolean {
  return false;
}

const booleanKeys = new Set([
  'allowProjectSmtp',
  'aiGatewayEnabled',
  'allowUnsafeOutbound',
  'autoDownloadEnabled',
  'cacheResourcesOnWrite',
  'database.ssl.rejectUnauthorized',
  'database.ssl.require',
  'database.disableConnectionConfiguration',
  'database.disableRunPostDeployMigrations',
  'database.runMigrations',
  'readonlyDatabase.ssl.rejectUnauthorized',
  'readonlyDatabase.ssl.require',
  'readonlyDatabase.disableConnectionConfiguration',
  'rateLimitsEnabled',
  'logRequests',
  'logAuditEvents',
  'mcpEnabled',
  'newProjectRegistrationEnabled',
  'newProjectsActiveByDefault',
  'registerEnabled',
  'requireVerifiedEmailForProjectCreation',
  'serverScopedSubscriptionsEnabled',
  'storeBotInput',
  'isDefaultShard',
  'require',
  'rejectUnauthorized',
  'fhirSearchDiscourageSeqScan',
  'redactAuditEvents',
  'saveAuditEvents',
  'introspectionEnabled',
  'vmContextBotsEnabled',
  'heartbeatEnabled',
  'dispatchEnabled',
  'subscriptionsEnabled',
  'preCommitSubscriptionsEnabled',
  'rangeSearch',
]);

export function isBooleanConfig(key: string): boolean {
  return booleanKeys.has(key);
}

const objectKeys = new Set([
  'capabilityStatement',
  'encryptedSecretKeys',
  'tls',
  'ssl',
  'defaultProjectFeatures',
  'defaultProjectSystemSetting',
  'defaultOAuthClients',
  'externalAuthProviders',
  'smtp',
  'arrayColumnPadding',
  'subscriptionAutoDisable',
  'shards',
  'workers',
  'workers.enabled',
  'workers.bullmq',
  'bullmq.limiter',
]);

export function isObjectConfig(key: string): boolean {
  return objectKeys.has(key);
}

const arrayKeys = new Set(['blockedEmailDomains', 'disableChainedSearch', 'loginRateLimitExemptIps']);

export function isArrayConfig(key: string): boolean {
  return arrayKeys.has(key);
}

/**
 * Keys that `obj[key] = value` would turn into a prototype write (`__proto__` invokes the setter;
 * `constructor.prototype` walks to `Object.prototype`). No config setting uses them.
 */
export const unsafeConfigKeys: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function setValue(config: Record<string, unknown>, key: string, value: string): void {
  const keySegments = key.split('.');
  if (keySegments.some((segment) => unsafeConfigKeys.has(segment))) {
    throw new Error(`Invalid config key: ${key}`);
  }
  let obj = config;

  while (keySegments.length > 1) {
    const segment = keySegments.shift() as string;
    // Own-property check so inherited members (e.g. toString) are never descended into and mutated
    if (!Object.hasOwn(obj, segment) || !obj[segment]) {
      obj[segment] = {};
    }
    obj = obj[segment] as Record<string, unknown>;
  }

  // Shard settings are typed like their top-level equivalents: shards.<id>.database.port → database.port
  let typeKey = key;
  if (key.startsWith('shards.')) {
    const idEnd = key.indexOf('.', 'shards.'.length);
    if (idEnd !== -1) {
      typeKey = key.slice(idEnd + 1);
    }
  }

  let parsedValue: unknown = value;
  if (isIntegerConfig(typeKey)) {
    parsedValue = Number.parseInt(value, 10);
  } else if (isBooleanConfig(typeKey)) {
    parsedValue = value === 'true';
  } else if (isObjectConfig(typeKey)) {
    parsedValue = JSON.parse(value);
  } else if (isArrayConfig(typeKey)) {
    parsedValue = value.split(',').map((v) => v.trim());
  }

  obj[keySegments[0]] = parsedValue;
}

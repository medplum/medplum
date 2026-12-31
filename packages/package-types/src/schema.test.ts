// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Ajv } from 'ajv';
import schema from './manifest.schema.json';
import { checkManifestSchema } from './schema';
import type {
  BotAccessPolicy,
  BotAccessPolicyResource,
  BotIntegrationArtifacts,
  BotRuntime,
  BotRuntimeMatrix,
  BotRuntimeName,
  ClientAppDef,
  Compatibility,
  ConsumerArtifacts,
  DataArtifacts,
  Documentation,
  EnvConstants,
  Hooks,
  ImplArtifacts,
  ImplBot,
  LinkedBot,
  MigrationRef,
  OperationBot,
  PackageChannel,
  PackageManifest,
  PackageType,
  ProxyBot,
  ReferenceDataArtifacts,
  WebhookBot,
} from './types';

/** `field: true` if the type requires the field. A field the type lacks, or one left out, is a compile error. */
type Fields<T> = { [K in keyof T]-?: object extends Pick<T, K> ? false : true };

/** Every member of a string union, so that leaving one out is a compile error. */
type Members<T extends string> = Record<T, true>;

const implBot: Fields<ImplBot> = {
  identifier: true,
  name: false,
  description: false,
  file: true,
  runtime: false,
  streamingEnabled: false,
  runAsUser: false,
  internal: false,
  admin: false,
  adminReason: false,
};
const webhookBot: Fields<WebhookBot> = {
  identifier: true,
  name: false,
  description: false,
  delegatesTo: true,
  runAsUser: true,
  accessPolicy: false,
  admin: false,
  adminReason: false,
};
const proxyBot: Fields<ProxyBot> = { ...webhookBot, runAsUser: false };
const operation: Fields<OperationBot> = {
  code: true,
  delegatesTo: true,
  resource: false,
  url: false,
  title: false,
  system: false,
  type: false,
  instance: false,
  parameter: false,
};
const manifestFields: Fields<PackageManifest> = {
  $schema: false,
  schemaVersion: true,
  package: true,
  displayName: true,
  vendor: true,
  version: true,
  majorVersion: true,
  type: true,
  channel: true,
  compatibility: true,
  configQuestionnaire: false,
  documentation: false,
  envConstants: false,
  hooks: false,
  migrations: false,
  artifacts: true,
};
const consumerArtifacts: Fields<ConsumerArtifacts> = {
  linkedBots: false,
  webhookBots: false,
  proxyBots: false,
  clientApplications: false,
  operations: false,
};
const botAccessPolicyResource: Fields<BotAccessPolicyResource> = {
  resourceType: true,
  interaction: false,
  readonly: false,
  criteria: false,
  hiddenFields: false,
  readonlyFields: false,
};
const compatibility: Fields<Compatibility> = {
  minMedplumVersion: true,
  acceptsWireShapes: false,
  dropsLegacyExecuteBot: false,
};
const everyTarget: Fields<EnvConstants> & Fields<BotRuntimeMatrix> = { local: true, staging: true, production: true };
const botIntegrationArtifacts: Fields<BotIntegrationArtifacts> = { consumer: true, impl: true, data: false };
const referenceDataArtifacts: Fields<Omit<ReferenceDataArtifacts, 'consumer'>> = { data: true, impl: false };
const implArtifacts: Fields<ImplArtifacts> = { bots: true, runtime: false };
const dataArtifacts: Fields<DataArtifacts> = { bundles: true };
const linkedBot: Fields<LinkedBot> = { identifier: true, description: false };
const clientApplication: Fields<ClientAppDef> = { identifier: true, name: true, description: false, bindings: true };
const botAccessPolicy: Fields<BotAccessPolicy> = { resource: true };
const botRuntime: Fields<BotRuntime> = { runtimeVersion: true, timeout: false };
const hooks: Fields<Hooks> = { postInstall: false };
const migration: Fields<MigrationRef> = { version: true, file: true };
const documentation: Fields<Documentation> = { contract: false, wireShapes: false };

const packageTypes: Members<PackageType> = { 'bot-integration': true, 'reference-data': true, mixed: true };
const channels: Members<PackageChannel> = { stable: true, beta: true, canary: true, 'end-of-life': true };
const runtimes: Members<BotRuntimeName> = { awslambda: true, vmcontext: true, fission: true };
const interactions: Members<NonNullable<BotAccessPolicyResource['interaction']>[number]> = {
  create: true,
  read: true,
  update: true,
  delete: true,
  search: true,
  history: true,
  vread: true,
};

const valid: PackageManifest = {
  schemaVersion: 1,
  package: 'demo',
  displayName: 'Demo',
  vendor: 'Acme',
  version: '1.0.0',
  majorVersion: 1,
  type: 'mixed',
  channel: 'stable',
  compatibility: { minMedplumVersion: '5.1.7' },
  artifacts: {
    consumer: {
      webhookBots: [{ identifier: 'demo-webhook', delegatesTo: 'demo-impl', runAsUser: false }],
      operations: [
        {
          code: 'demo-op',
          delegatesTo: 'demo-impl',
          resource: ['Patient'],
          parameter: [{ name: 'q', use: 'in', min: 0, max: '1', type: 'string', searchType: 'string' }],
        },
      ],
    },
    impl: {
      runtime: {
        local: { runtimeVersion: 'vmcontext' },
        staging: { runtimeVersion: 'awslambda', timeout: 30 },
        production: { runtimeVersion: 'awslambda', timeout: 30 },
      },
      bots: [{ identifier: 'demo-impl', file: 'dist/bots/demo-impl.js' }],
    },
    data: { bundles: ['data/seed.json'] },
  },
};

describe('manifest.schema.json', () => {
  it.each<
    [string, Record<string, boolean>, { properties: object; required?: string[]; additionalProperties?: unknown }]
  >([
    ['PackageManifest', manifestFields, schema],
    ['Compatibility', compatibility, schema.definitions.compatibility],
    ['Documentation', documentation, schema.definitions.documentation],
    ['EnvConstants', everyTarget, schema.definitions.envConstants],
    ['Hooks', hooks, schema.definitions.hooks],
    ['MigrationRef', migration, schema.definitions.migration],
    ['BotIntegrationArtifacts', botIntegrationArtifacts, schema.definitions.botIntegrationArtifacts],
    ['ReferenceDataArtifacts', referenceDataArtifacts, schema.definitions.referenceDataArtifacts],
    ['DataArtifacts', dataArtifacts, schema.definitions.dataArtifacts],
    ['ConsumerArtifacts', consumerArtifacts, schema.definitions.consumerArtifacts],
    ['LinkedBot', linkedBot, schema.definitions.linkedBot],
    ['WebhookBot', webhookBot, schema.definitions.webhookBot],
    ['ProxyBot', proxyBot, schema.definitions.proxyBot],
    ['BotAccessPolicy', botAccessPolicy, schema.definitions.botAccessPolicy],
    ['BotAccessPolicyResource', botAccessPolicyResource, schema.definitions.botAccessPolicyResource],
    ['ClientAppDef', clientApplication, schema.definitions.clientApplication],
    ['OperationBot', operation, schema.definitions.operation],
    ['ImplArtifacts', implArtifacts, schema.definitions.implArtifacts],
    ['ImplBot', implBot, schema.definitions.implBot],
    ['BotRuntimeMatrix', everyTarget, schema.definitions.botRuntimeMatrix],
    ['BotRuntime', botRuntime, schema.definitions.botRuntime],
  ])('has the fields of %s, and requires the same ones', (_, fields, definition) => {
    const required = Object.keys(fields).filter((key) => fields[key]);
    expect(Object.keys(definition.properties).sort()).toEqual(Object.keys(fields).sort());
    expect([...(definition.required ?? [])].sort()).toEqual(required.sort());
    expect(definition.additionalProperties).toBe(false);
  });

  it.each<[string, object, string[]]>([
    ['package types', packageTypes, schema.properties.type.enum],
    ['channels', channels, schema.properties.channel.enum],
    ['bot runtimes', runtimes, schema.definitions.botRuntime.properties.runtimeVersion.enum],
    ['interactions', interactions, schema.definitions.botAccessPolicyResource.properties.interaction.items.enum],
  ])('lists the same %s as the types', (_, members, values) => {
    expect([...values].sort()).toEqual(Object.keys(members).sort());
  });

  it('is itself a valid schema', () => {
    expect(new Ajv().validateSchema(schema)).toBe(true);
  });
});

describe('checkManifestSchema', () => {
  it('accepts a valid manifest', () => {
    expect(checkManifestSchema(valid)).toEqual([]);
  });

  it.each<[string, (m: any) => void, string, string | undefined, string]>([
    [
      'a misspelled field',
      (m) => (m.configQuestionaire = './q.json'),
      'field-unknown',
      undefined,
      'configQuestionaire',
    ],
    [
      'a misspelled field on a bot',
      (m) => (m.artifacts.impl.bots[0].streamingEnabeld = true),
      'field-unknown',
      'artifacts.impl.bots[0]',
      'streamingEnabeld',
    ],
    ['a missing field', (m) => delete m.displayName, 'field-missing', undefined, 'displayName'],
    [
      'a runtime without one of the targets',
      (m) => delete m.artifacts.impl.runtime.production,
      'field-missing',
      'artifacts.impl.runtime',
      'production',
    ],
    ['a value outside the list', (m) => (m.channel = 'stabel'), 'field-invalid', 'channel', 'stable, beta, canary'],
    ['another schema version', (m) => (m.schemaVersion = 2), 'field-invalid', 'schemaVersion', 'must be 1'],
    [
      'a webhook bot that runs as its caller',
      (m) => (m.artifacts.consumer.webhookBots[0].runAsUser = true),
      'field-invalid',
      'artifacts.consumer.webhookBots[0].runAsUser',
      'must be false',
    ],
    [
      'a value of the wrong type',
      (m) => (m.artifacts.impl.runtime.staging.timeout = '30'),
      'field-invalid',
      'artifacts.impl.runtime.staging.timeout',
      'must be of type integer',
    ],
    [
      'an object in place of a list',
      (m) => (m.artifacts.impl.bots = {}),
      'field-invalid',
      'artifacts.impl.bots',
      'must be of type array',
    ],
    ['an empty path', (m) => (m.artifacts.data.bundles = ['']), 'field-invalid', 'artifacts.data.bundles[0]', 'empty'],
    [
      'bots a reference-data package cannot expose',
      (m) => (m.type = 'reference-data'),
      'field-unknown',
      'artifacts',
      'consumer',
    ],
  ])('reports %s, and nothing else', (_, change, code, path, message) => {
    const manifest = structuredClone(valid);
    change(manifest);
    const issues = checkManifestSchema(manifest);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: 'error', code, path, message: expect.stringContaining(message) });
  });

  it.each([null, [], 'manifest', 1])('refuses %j, which is not an object', (value) => {
    expect(checkManifestSchema(value).map((x) => x.message)).toContain('the manifest must be of type object.');
  });
});

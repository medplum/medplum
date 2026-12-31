// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  Bot,
  Bundle,
  BundleEntry,
  ClientApplication,
  Coding,
  Extension,
  Meta,
  OperationDefinition,
  Questionnaire,
  QuestionnaireItem,
  Resource,
} from '@medplum/fhirtypes';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  botIdentifierSystem,
  CLIENT_APPLICATION_WEBHOOK_BOT_EXT,
  implProjectIdentifier,
  implProjectName,
  OPERATION_DEFINITION_IMPLEMENTATION_EXTENSION,
  PACKAGE_CONFIG_TAG_SYSTEM,
  PACKAGE_IMPL_TAG_SYSTEM,
  PACKAGE_IMPL_VERSION_TAG_SYSTEM,
  PACKAGE_INSTALL_TAG_SYSTEM,
  PACKAGE_INSTALL_VERSION_TAG_SYSTEM,
  PACKAGE_SECRET_EXT,
  packageVersionRef,
  RESERVED_SECRET_NAMES,
  versionedImplIdentifier,
} from './constants';
import { DENIED_INSTALL_RESOURCE_TYPES } from './reserved-types';
import type { BotAccessPolicy, BotRuntime, Hooks, ImplBot, PackageManifest, TargetEnv } from './types';
import { getImplBotRuntime, getImplBots, hasConsumerArtifacts, implVersioning } from './types';

export interface BuildOptions {
  target: TargetEnv;
  /**
   * Package root directory. When set, embeds the config `Questionnaire` and the
   * compiled post-install setup bot into the install Bundle (required for
   * `$install` validation).
   */
  packageDir?: string;
}

/** The set of artifacts a manifest compiles into for a single target env. */
export interface BuildArtifacts {
  packageId: string;
  version: string;
  majorVersion: number;
  target: TargetEnv;
  /**
   * Conventional impl project name, or undefined for a package with no impl bots
   * (a pure `reference-data` package needs no impl project at all).
   */
  implProject?: string;
  /**
   * Stable `identifier` value for the impl project. This, not the display name,
   * is what the publisher resolves the project by. Undefined when there is no
   * impl project.
   */
  implProjectIdentifier?: string;
  /**
   * Where this package's impl version lives: in the bot identifiers, or in the
   * impl project. Determines whether the publisher writes to a per-major or a
   * per-version project.
   */
  implVersioning: 'identifier' | 'project';
  /** Customer-side install Bundle (transaction); every entry is package-tagged. */
  installBundle: Bundle;
  /** Impl Bot resources published into the impl project (additive). */
  implBots: Bot[];
  /** Resolved per-env constants for the target. */
  envConstants: Record<string, string>;
  /** Hook references, passed through to the publisher. */
  hooks?: Hooks;
  /** Relative path to the config Questionnaire, passed through to the publisher. */
  configQuestionnaire?: string;
  /** Bot identifier for the post-install hook, when declared. */
  setupBotIdentifier?: string;
  /**
   * Access policies declared by consumer bots, keyed by the bot's customer-side
   * identifier, for the publisher to put on the release. Never in the install Bundle.
   */
  botAccessPolicies: { identifier: string; policy: BotAccessPolicy }[];
}

// Customer-side proxy bot runtime by target (no per-bot matrix for proxies).
function proxyRuntime(target: TargetEnv): BotRuntime {
  return target === 'local' ? { runtimeVersion: 'vmcontext' } : { runtimeVersion: 'awslambda', timeout: 30 };
}

// Two tags per resource: the package it belongs to, which is the teardown key and
// is stable across releases, and the release that last wrote it, which is what
// distinguishes a resource the current version still declares from one an upgrade
// left behind.
function installTag(packageId: string, version: string): Coding[] {
  return [
    { system: PACKAGE_INSTALL_TAG_SYSTEM, code: packageId },
    { system: PACKAGE_INSTALL_VERSION_TAG_SYSTEM, code: packageVersionRef(packageId, version) },
  ];
}

function implTag(packageId: string, version: string): Coding[] {
  return [
    { system: PACKAGE_IMPL_TAG_SYSTEM, code: packageId },
    { system: PACKAGE_IMPL_VERSION_TAG_SYSTEM, code: packageVersionRef(packageId, version) },
  ];
}

/** Every package tag and identifier system starts with this. */
const PACKAGE_SYSTEM_PREFIX = 'https://medplum.com/package';

// `meta` for an author-supplied resource: its profiles and its own tags, then this
// package's install tags. Everything else is dropped, since `account`,
// `compartment`, `security` and `project` decide who can see the resource, and a
// copied package tag would make it look like it belongs to some other package.
function authoredInstallMeta(meta: Meta | undefined, packageId: string, version: string): Meta & { tag: Coding[] } {
  const tag = [
    ...(meta?.tag ?? []).filter((coding) => !coding.system?.startsWith(PACKAGE_SYSTEM_PREFIX)),
    ...installTag(packageId, version),
  ];
  return meta?.profile?.length ? { profile: meta.profile, tag } : { tag };
}

// Types a data bundle may not install: those `$install` refuses, and Bots and ClientApplications, which the
// manifest's consumer and impl sections build with the right runtime, identifiers and tags.
const DATA_BUNDLE_REFUSED_TYPES = new Set([...DENIED_INSTALL_RESOURCE_TYPES, 'Bot', 'ClientApplication']);

/**
 * Generates customer-side proxy bot code. The proxy keeps a stable identity
 * (URL/creds survive upgrades) and forwards to the impl bot across the project
 * link.
 *
 * How it addresses the impl bot depends on where the package keeps its version.
 * Under `'project'` versioning the impl identifier is already unversioned and the
 * customer's `Project.link` selects the release, so the proxy forwards to the bare
 * identifier and never has to be redeployed on upgrade. Under `'identifier'`
 * versioning it has to name `<impl>@<version>`, and since `PackageInstallation` is
 * a `projectAdminResourceType` in core the proxy cannot read the installed version
 * at runtime — neither a webhook running as its own non-admin membership nor a
 * provider-facing proxy running as a clinician can search it. The version is
 * therefore pinned at build time, which makes a within-major `$upgrade` a code
 * rewrite rather than a data flip. That rewrite is invisible to consumers, so the
 * stable-identity guarantee holds either way.
 * @param implIdentifier - The impl bot identifier this proxy delegates to.
 * @param identifierSystem - The package's Bot identifier system.
 * @param pinnedVersion - The build-time version, or undefined under project versioning.
 * @returns The generated proxy bot source code.
 */
export function generateWebhookProxyCode(
  implIdentifier: string,
  identifierSystem: string,
  pinnedVersion: string | undefined
): string {
  const target = JSON.stringify(implIdentifierFor(implIdentifier, pinnedVersion));
  return `// Generated by @medplum/package-types. Do not edit by hand.
exports.handler = async (medplum, event) => {
  return medplum.executeBot(
    { system: ${JSON.stringify(identifierSystem)}, value: ${target} },
    event.input !== undefined ? event.input : event,
    event.contentType
  );
};
`;
}

// Builds the `identifier` conditional for a customer-side Bot upsert. The token is
// encoded for the same reason the `name=` and `url=` conditionals are: an
// unencoded `&` or `?` would add search parameters, and the upsert would then
// match — and overwrite — something other than the intended resource. The
// validator constrains identifiers to slugs as well; this is the second line.
function identifierConditional(system: string, identifier: string): string {
  const token = `${system}|${identifier}`;
  return `identifier=${encodeURIComponent(token)}`;
}

// Applies the version tag to an impl identifier, or leaves it bare when the impl
// project carries the version instead.
function implIdentifierFor(identifier: string, versionTag: string | undefined): string {
  return versionTag ? versionedImplIdentifier(identifier, versionTag) : identifier;
}

// Wraps a resource as a conditional-update (upsert) transaction entry so
// re-applying the Bundle is idempotent.
function putEntry<T extends Resource>(resource: T, conditional: string): BundleEntry<T> {
  return { resource, request: { method: 'PUT', url: `${resource.resourceType}?${conditional}` } };
}

/**
 * Compiles a manifest into the artifacts for one target env: a tagged,
 * customer-side install transaction Bundle (proxy Bots, ClientApps,
 * OperationDefinitions, seed data) plus the impl Bot resources. Code upload
 * (`$deploy`) and registry writes are the publisher's job; this step is pure and
 * deterministic apart from reading the files the manifest names.
 *
 * Linked bots contribute nothing to the install Bundle by design, so a package
 * that exposes everything that way produces a Bundle with only its config
 * Questionnaire — and a pure data package produces one with no bots at all.
 * @param manifest - The loaded package manifest.
 * @param options - Build options (the target env).
 * @returns The compiled build artifacts for the target env.
 */
export function buildPackage(manifest: PackageManifest, options: BuildOptions): BuildArtifacts {
  const { target } = options;
  const packageId = manifest.package;
  const version = manifest.version;
  const envConstants = manifest.envConstants?.[target] ?? {};
  const identifierSystem = botIdentifierSystem(packageId);
  const versioning = implVersioning(manifest);

  // Under project versioning the project name carries the release, so the bot
  // identifiers stay bare and consumers can hold them across an upgrade.
  const implVersionTag = versioning === 'identifier' ? version : undefined;
  const declaredImplBots = getImplBots(manifest);
  const implBots: Bot[] = declaredImplBots.map((bot) =>
    buildImplBot(manifest, bot, target, identifierSystem, implVersionTag)
  );

  const ctx: EntryContext = { packageId, version, target, identifierSystem, implVersionTag };
  const installEntries: BundleEntry[] = [];

  if (hasConsumerArtifacts(manifest)) {
    installEntries.push(...buildConsumerEntries(manifest.artifacts.consumer, ctx));
  }

  if (options.packageDir) {
    const dataEntries = readDataEntries(options.packageDir, manifest, packageId, version);
    installEntries.push(...dataEntries);
    const questionnaireEntry = buildConfigQuestionnaireEntry(options.packageDir, manifest, dataEntries, ctx);
    if (questionnaireEntry) {
      installEntries.push(questionnaireEntry);
    }
  }

  const installBundle: Bundle = { resourceType: 'Bundle', type: 'transaction', entry: installEntries };

  // The post-install hook is a published impl bot, so the release points at its
  // identifier rather than at a copy in the install Bundle. That makes an upgrade
  // pick up the new hook with no per-customer redeploy.
  const postInstallId = manifest.hooks?.postInstall
    ? implIdentifierFor(manifest.hooks.postInstall, implVersionTag)
    : undefined;

  // No impl bots means no impl project: a pure `reference-data` package ships a
  // Bundle and nothing else, so creating a project for it would leave an empty
  // one behind per release and a `Project.link` with nothing on the other end.
  const hasImplProject = declaredImplBots.length > 0;
  const projectVersion = versioning === 'project' ? version : undefined;

  return {
    packageId,
    version,
    majorVersion: manifest.majorVersion,
    target,
    implProject: hasImplProject ? implProjectName(packageId, manifest.majorVersion, projectVersion) : undefined,
    implProjectIdentifier: hasImplProject
      ? implProjectIdentifier(packageId, manifest.majorVersion, projectVersion)
      : undefined,
    implVersioning: versioning,
    installBundle,
    implBots,
    envConstants,
    hooks: manifest.hooks,
    configQuestionnaire: manifest.configQuestionnaire,
    setupBotIdentifier: postInstallId,
    botAccessPolicies: hasConsumerArtifacts(manifest) ? botAccessPolicies(manifest.artifacts.consumer) : [],
  };
}

// Webhook bots first, then proxy bots, each in manifest order.
function botAccessPolicies(consumer: ConsumerArtifacts): BuildArtifacts['botAccessPolicies'] {
  return [...(consumer.webhookBots ?? []), ...(consumer.proxyBots ?? [])].flatMap((bot) =>
    bot.accessPolicy
      ? [{ identifier: bot.identifier, policy: { resource: bot.accessPolicy.resource.map((r) => ({ ...r })) } }]
      : []
  );
}

/** The release coordinates every generated install entry is stamped with. */
interface EntryContext {
  packageId: string;
  version: string;
  target: TargetEnv;
  identifierSystem: string;
  /** Set only under identifier versioning; otherwise the project name carries the release. */
  implVersionTag: string | undefined;
}

type ConsumerArtifacts = Extract<PackageManifest['artifacts'], { consumer: object }>['consumer'];

/**
 * Builds the customer-project resources: webhook and proxy Bots, ClientApplications,
 * and OperationDefinitions.
 *
 * `linkedBots` deliberately produce no install entry. The whole point of the
 * exposure is that the customer project holds nothing for them: the caller names
 * the impl bot and the server resolves it across the link.
 * @param consumer - The manifest's consumer artifacts.
 * @param ctx - Release coordinates for tagging and identifiers.
 * @returns The install Bundle entries for the consumer surface.
 */
function buildConsumerEntries(consumer: ConsumerArtifacts, ctx: EntryContext): BundleEntry[] {
  const { packageId, version, identifierSystem, implVersionTag } = ctx;
  const runtime = proxyRuntime(ctx.target);
  const entries: BundleEntry[] = [];

  for (const wb of consumer.webhookBots ?? []) {
    const bot: Bot = {
      resourceType: 'Bot',
      meta: { tag: installTag(packageId, version) },
      identifier: [{ system: identifierSystem, value: wb.identifier }],
      name: wb.name ?? wb.identifier,
      description: wb.description,
      runtimeVersion: runtime.runtimeVersion,
      timeout: runtime.timeout,
      runAsUser: false,
      code: generateWebhookProxyCode(wb.delegatesTo, identifierSystem, implVersionTag),
    };
    entries.push(putEntry(bot, identifierConditional(identifierSystem, wb.identifier)));
  }

  for (const pb of consumer.proxyBots ?? []) {
    const bot: Bot = {
      resourceType: 'Bot',
      meta: { tag: installTag(packageId, version) },
      identifier: [{ system: identifierSystem, value: pb.identifier }],
      name: pb.name ?? pb.identifier,
      description: pb.description,
      runtimeVersion: runtime.runtimeVersion,
      timeout: runtime.timeout,
      runAsUser: pb.runAsUser ?? true,
      code: generateWebhookProxyCode(pb.delegatesTo, identifierSystem, implVersionTag),
    };
    entries.push(putEntry(bot, identifierConditional(identifierSystem, pb.identifier)));
  }

  for (const ca of consumer.clientApplications ?? []) {
    // `$install` accepts no other fields here: it generates the secret and builds the
    // client's access from these bindings.
    const extension: Extension[] = [];
    for (const binding of ca.bindings) {
      extension.push({
        url: CLIENT_APPLICATION_WEBHOOK_BOT_EXT,
        valueIdentifier: { system: identifierSystem, value: binding },
      });
    }
    const client: ClientApplication = {
      resourceType: 'ClientApplication',
      meta: { tag: installTag(packageId, version) },
      extension,
      name: ca.name,
      description: ca.description,
    };
    // `ca.identifier` is deliberately not written: ClientApplication has no
    // identifier element, and `name` is its only search parameter, so the
    // upsert has to key on name. Exactly: a plain `name=` is a prefix match, so
    // "Lab" would find a customer's "Lab Results Feed". The `$install` hardening
    // in medplum/medplum#9490 also refuses to overwrite a match this package did
    // not install.
    entries.push(putEntry(client, `name:exact=${encodeURIComponent(ca.name)}`));
  }

  for (const op of consumer.operations ?? []) {
    const url = op.url ?? `https://medplum.com/fhir/OperationDefinition/${op.code}`;
    const od: OperationDefinition = {
      resourceType: 'OperationDefinition',
      meta: { tag: installTag(packageId, version) },
      url,
      name: op.code,
      title: op.title,
      status: 'active',
      kind: 'operation',
      code: op.code,
      system: op.system ?? false,
      type: op.type ?? true,
      instance: op.instance ?? false,
      resource: op.resource,
      parameter: op.parameter,
      extension: [
        {
          url: OPERATION_DEFINITION_IMPLEMENTATION_EXTENSION,
          valueReference: {
            // Identifier only. `$install` resolves it to `Bot/<id>` within the
            // release's impl project (the hardening in medplum/medplum#9490). A
            // literal `Bot/<id>` must not be written here, by the build or the
            // publisher: it would name a bot without going through that check.
            identifier: { system: identifierSystem, value: implIdentifierFor(op.delegatesTo, implVersionTag) },
          },
        },
      ],
    };
    entries.push(putEntry(od, `url=${encodeURIComponent(url)}`));
  }

  return entries;
}

/**
 * Reads the optional install-config Questionnaire and returns its tagged entry.
 * @param packageDir - The package directory the manifest was loaded from.
 * @param manifest - The loaded package manifest.
 * @param dataEntries - The package's data entries, which may not hold a Questionnaire with the same key.
 * @param ctx - Release coordinates for tagging.
 * @returns The Bundle entry, or undefined when the package declares no questionnaire.
 */
function buildConfigQuestionnaireEntry(
  packageDir: string,
  manifest: PackageManifest,
  dataEntries: BundleEntry[],
  ctx: EntryContext
): BundleEntry | undefined {
  const questionnaire = readConfigQuestionnaire(packageDir, manifest.configQuestionnaire);
  if (!questionnaire) {
    return undefined;
  }
  for (const { linkId } of secretItems(questionnaire.item)) {
    if (RESERVED_SECRET_NAMES.some((name) => name === linkId)) {
      throw new Error(
        `configQuestionnaire declares the secret ${linkId}, which Medplum itself reads from Project.secret. ` +
          `Use a package-specific name instead, such as ACME_${linkId}.`
      );
    }
  }
  if (flagsSecret(questionnaire.contained)) {
    throw new Error(
      'configQuestionnaire flags a package secret in a contained resource, which an install never reads.'
    );
  }
  checkConfigQuestionnaireKey(questionnaire, dataEntries);
  const conditional = questionnaire.url
    ? `url=${encodeURIComponent(questionnaire.url)}`
    : `name:exact=${encodeURIComponent(configQuestionnaireName(questionnaire))}`;
  // Tagged like every other entry: an untagged entry is one `$uninstall` cannot find.
  const meta = authoredInstallMeta(questionnaire.meta, ctx.packageId, ctx.version);
  meta.tag.push({ system: PACKAGE_CONFIG_TAG_SYSTEM, code: ctx.packageId });
  return putEntry({ ...questionnaire, meta }, conditional);
}

// What the upsert keys on when the config Questionnaire has no `url`.
function configQuestionnaireName(questionnaire: Questionnaire): string {
  return questionnaire.name ?? questionnaire.title ?? 'install-config';
}

// The two would share one row in the customer's project, each install overwriting one with the other.
function checkConfigQuestionnaireKey(config: Questionnaire, dataEntries: BundleEntry[]): void {
  const key = config.url ? 'url' : 'name';
  const value = config.url || configQuestionnaireName(config);
  for (const { resource, request } of dataEntries) {
    if (resource?.resourceType !== 'Questionnaire') {
      continue;
    }
    if (resource[key] === value) {
      throw new Error(
        `configQuestionnaire has the same ${key} as a Questionnaire in artifacts.data.bundles (${value}); ` +
          'give each its own, or installing one would overwrite the other.'
      );
    }
    // Whatever its own url and name, an entry that looks up the config's would match it once it is installed.
    const query = new URLSearchParams(request?.ifNoneExist ?? request?.url.slice(request.url.indexOf('?') + 1));
    for (const [param, wanted] of query) {
      const target = param.split(':')[0];
      if (
        (target === 'url' && wanted === config.url) ||
        (target === 'name' && wanted === configQuestionnaireName(config))
      ) {
        throw new Error(
          `A Questionnaire in artifacts.data.bundles looks up the configQuestionnaire by ${target} (${wanted}); ` +
            'make its request match only itself, or an install could overwrite one with the other.'
        );
      }
    }
  }
}

/**
 * Returns the items flagged as secrets, at any depth.
 *
 * The flag counts whatever its value: only `valueBoolean: true` makes `$install`
 * store the answer as a secret, but any other value is at best a mistake.
 * @param items - The Questionnaire's items.
 * @returns The flagged items.
 */
function secretItems(items: QuestionnaireItem[] | undefined): QuestionnaireItem[] {
  const found: QuestionnaireItem[] = [];
  for (const item of items ?? []) {
    if (item.extension?.some((ext) => ext.url === PACKAGE_SECRET_EXT)) {
      found.push(item);
    }
    found.push(...secretItems(item.item));
  }
  return found;
}

/**
 * Reads the declared data Bundles and returns their entries, tagged for teardown.
 *
 * The author's `request` is preserved verbatim: only they know what makes a given
 * resource idempotent, and inventing a conditional key here would silently change
 * what a re-install matches. Every entry with a resource must already carry one —
 * a bare POST would duplicate the row on the next `$install`.
 * @param packageDir - The package root directory.
 * @param manifest - The loaded package manifest.
 * @param packageId - The package identifier, for the install tag.
 * @param version - The release version, for the version tag.
 * @returns The data Bundle entries to append to the install Bundle.
 */
function readDataEntries(
  packageDir: string,
  manifest: PackageManifest,
  packageId: string,
  version: string
): BundleEntry[] {
  const entries: BundleEntry[] = [];
  for (const relativePath of manifest.artifacts.data?.bundles ?? []) {
    const file = resolveWithinPackage(packageDir, relativePath, 'artifacts.data.bundles');
    if (!existsSync(file)) {
      throw new Error(`data bundle not found at ${file}`);
    }
    const bundle = JSON.parse(readFileSync(file, 'utf8')) as Bundle;
    for (const [entryIndex, entry] of (bundle.entry ?? []).entries()) {
      const where = `data bundle ${relativePath} entry[${entryIndex}]`;
      if (!entry.resource) {
        throw new Error(`${where} has no resource; an install can only create or update resources.`);
      }
      const type = entry.resource.resourceType;
      if (DATA_BUNDLE_REFUSED_TYPES.has(type)) {
        throw new Error(
          type === 'Bot' || type === 'ClientApplication'
            ? `${where} is a ${type}; declare it in the manifest's artifacts.consumer or artifacts.impl instead.`
            : `${where} has resourceType ${type}, which a package install may not write.`
        );
      }
      if (!entry.request?.method || !entry.request.url) {
        throw new Error(
          `${where} is missing request.method/url; ` +
            `without a conditional key, re-install would create a duplicate instead of updating.`
        );
      }
      // The only forms the `$install` hardening in medplum/medplum#9490 accepts.
      const { method, url } = entry.request;
      const queryStart = url.indexOf('?');
      const path = queryStart >= 0 ? url.slice(0, queryStart) : url;
      if (path !== type || !((method === 'POST' && queryStart < 0) || (method === 'PUT' && queryStart > 0))) {
        throw new Error(`${where}: ${method} ${url} is not allowed; use POST ${type} or PUT ${type}?<query>.`);
      }
      checkNotConfig(entry.resource, where);
      entries.push({
        ...entry,
        resource: { ...entry.resource, meta: authoredInstallMeta(entry.resource.meta, packageId, version) },
      });
    }
  }
  return entries;
}

// `$install` reads settings and secrets from the config Questionnaire only, so data may neither pose as it nor
// ask for a secret, which would be stored and handled as an ordinary answer.
function checkNotConfig(resource: Resource, where: string): void {
  if (resource.meta?.tag?.some((tag) => tag.system === PACKAGE_CONFIG_TAG_SYSTEM)) {
    throw new Error(
      `${where} carries a ${PACKAGE_CONFIG_TAG_SYSTEM} tag, which only the build may add, and only to the ` +
        "manifest's configQuestionnaire."
    );
  }
  if (flagsSecret(resource)) {
    throw new Error(
      `${where} flags a package secret, but only answers to the manifest's configQuestionnaire are stored as secrets. ` +
        'Declare it there instead.'
    );
  }
}

// Looks at any depth, so that a contained Questionnaire counts too.
function flagsSecret(value: unknown): boolean {
  return !!JSON.stringify(value)?.includes(PACKAGE_SECRET_EXT);
}

function readConfigQuestionnaire(packageDir: string, configPath: string | undefined): Questionnaire | undefined {
  if (!configPath) {
    return undefined;
  }
  const file = resolveWithinPackage(packageDir, configPath, 'configQuestionnaire');
  if (!existsSync(file)) {
    throw new Error(`configQuestionnaire not found at ${file}`);
  }
  const questionnaire = JSON.parse(readFileSync(file, 'utf8')) as Questionnaire;
  // Otherwise this entry would get round the data-bundle type checks.
  if (questionnaire.resourceType !== 'Questionnaire') {
    throw new Error(
      `configQuestionnaire ${configPath} has resourceType ${questionnaire.resourceType}; it must be a Questionnaire.`
    );
  }
  return questionnaire;
}

/**
 * Resolves a manifest-declared path and requires it to stay inside the package.
 *
 * Manifest paths are author-supplied and their contents are read by the publisher
 * and, for bot files, uploaded as executable code — so `../..` traversal would be
 * a way to read whatever the publisher can and ship it into the shared impl
 * project.
 * @param packageDir - The package root directory.
 * @param relativePath - The manifest-declared path.
 * @param field - Manifest field name, for the error message.
 * @returns The resolved absolute path.
 */
export function resolveWithinPackage(packageDir: string, relativePath: string, field: string): string {
  const root = resolve(packageDir);
  const file = resolve(root, relativePath);
  const outside = (path: string, base: string): boolean => path !== base && !path.startsWith(base + sep);
  // Checked on the real path too: a symlink inside the package can point anywhere.
  const target = existsSync(file) ? realpathSync(file) : undefined;
  if (outside(file, root) || (target && outside(target, realpathSync(root)))) {
    throw new Error(
      `${field} "${relativePath}" resolves outside the package directory (${target ?? file}); refusing to read it.`
    );
  }
  return file;
}

function buildImplBot(
  manifest: PackageManifest,
  bot: ImplBot,
  target: TargetEnv,
  identifierSystem: string,
  versionTag: string | undefined
): Bot {
  const runtime = getImplBotRuntime(manifest, bot)?.[target];
  if (!runtime) {
    throw new Error(`Impl bot "${bot.identifier}" has no runtime for ${target}.`);
  }
  return {
    resourceType: 'Bot',
    meta: { tag: implTag(manifest.package, manifest.version) },
    identifier: [{ system: identifierSystem, value: implIdentifierFor(bot.identifier, versionTag) }],
    name: bot.name ?? bot.identifier,
    description: bot.description,
    runtimeVersion: runtime.runtimeVersion,
    timeout: runtime.timeout,
    runAsUser: true,
    streamingEnabled: bot.streamingEnabled,
  };
}

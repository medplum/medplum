// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, WithId } from '@medplum/core';
import { getReferenceString, normalizeErrorString } from '@medplum/core';
import type {
  AccessPolicy,
  AuditEvent,
  AuditEventAgent,
  Binary,
  Bot,
  Extension,
  Identifier,
  Project,
} from '@medplum/fhirtypes';
import type { BuildArtifacts, ImplBot, PackageManifest, TargetEnv } from '@medplum/package-types';
import {
  botIdentifierSystem,
  buildPackage,
  getImplBots,
  PACKAGE_IDENTIFIER_SYSTEM,
  PACKAGE_IMPL_PROJECT_IDENTIFIER_SYSTEM,
  PACKAGE_IMPL_PROJECT_SETTING,
  PACKAGE_RELEASE_ARTIFACT_DIGEST_EXT,
  PACKAGE_RELEASE_AUTHOR_EXT,
  PACKAGE_RELEASE_BOT_ACCESS_POLICY_EXT,
  PACKAGE_RELEASE_CONFIG_QUESTIONNAIRE_EXT,
  PACKAGE_RELEASE_IDENTIFIER_SYSTEM,
  PACKAGE_RELEASE_IMPL_PROJECT_EXT,
  PACKAGE_RELEASE_INSTALL_BUNDLE_DIGEST_EXT,
  PACKAGE_RELEASE_SETUP_BOT_EXT,
  PACKAGE_RELEASE_SOURCE_REVISION_EXT,
  PACKAGE_RELEASE_TARGET_EXT,
  resolveWithinPackage,
  validateManifestObject,
  versionedImplIdentifier,
} from '@medplum/package-types';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Marketplace package publisher.
 *
 * Compiles a package `manifest.ts` with `@medplum/package-types` and pushes the
 * result to a Medplum server, following the shared-impl topology:
 *
 *   1. Validate + build the manifest for the target env (pure; no network).
 *   2. Refuse a version whose release or impl bots already exist, before any write.
 *   3. Upload the customer-side install Bundle as a `Binary`.
 *   4. Ensure the impl project `<package>-impl-v<major>` exists.
 *   5. Deploy each version-tagged impl Bot (`<identifier>@<version>`) into the
 *      impl project, uploading its compiled code via `$deploy`. This step is
 *      strictly **additive**: if a Bot with the same versioned identifier
 *      already exists, publishing aborts (a released version is immutable).
 *   6. Register the release: upsert a `Package` and create a `PackageRelease`
 *      pointing at the Binary. This step is guarded — if the server does not
 *      yet know the `Package`/`PackageRelease` resource types, it is skipped
 *      with a warning so the impl-bot deploy still lands.
 *
 * The compiled impl bot code is expected at `<package-dir>/<ImplBot.file>`
 * (e.g. `dist/bots/example-search-bot.js`), produced by the package's own
 * `npm run build` before this runs.
 *
 * Requires a **super-admin** login: creating Projects and deploying bots into a
 * foreign project needs it.
 */

export interface PublishOptions {
  /** Overwrite an already-published version instead of refusing. */
  force: boolean;
  /**
   * Project id to publish the catalog (Package, PackageRelease, Binary) into.
   * Defaults to the caller's own project.
   *
   * Without it the catalog lands in the caller's own project, which is fine for a
   * super admin (super admins bypass catalog visibility rules) but is not what a
   * customer project admin can browse: the catalog belongs in a dedicated
   * catalog/publisher project that customers link to and that exports `Package`
   * and `PackageRelease`.
   */
  catalogProject?: string;
}

export interface PublishSummary {
  packageId: string;
  version: string;
  target: TargetEnv;
  /** Absent for a data-only package, which has no impl project. */
  implProject?: string;
  /** True when this publish waived version immutability. */
  forced?: boolean;
  implBotsDeployed: number;
  binaryId?: string;
  /**
   * Binary holding the config Questionnaire. Tracked separately so a publish that
   * fails after uploading it still names it — otherwise it is an orphan nothing
   * points at, findable only by scanning the catalog project.
   */
  configQuestionnaireBinaryId?: string;
  releaseId?: string;
  /**
   * Whether the publish AuditEvent was written. False means the publish happened
   * but is not attributable, which the caller must be able to detect rather than
   * having to notice a warning line in a CI log.
   */
  auditRecorded?: boolean;
  registrySkipped?: string;
  sourceRevision?: string;
  artifactDigest?: string;
  notes: string[];
}

/** Coding system for the publish AuditEvent's type/subtype. */
const PUBLISH_AUDIT_SYSTEM = 'https://medplum.com/package-publish';

/**
 * Reference to whoever performed the publish. Typed as the reference `AuditEvent`
 * accepts for an agent, since that is the narrowest of the places it is used.
 */
type PublishAgentRef = NonNullable<AuditEventAgent['who']>;

/** Who published, from what source, and digests of what was produced. */
interface PublishProvenance {
  authorRef: PublishAgentRef;
  sourceRevision?: string;
  artifactDigest: string;
  installBundleDigest: string;
}

/**
 * Validates, builds, and publishes a package manifest to a Medplum server per
 * the shared-impl topology. Returns a structured summary of what was done.
 * @param medplum - An authenticated (super-admin) Medplum client.
 * @param manifest - The loaded package manifest.
 * @param packageDir - Absolute path to the package directory (holds compiled bot code).
 * @param target - The deployment target env.
 * @param options - Publish options.
 * @returns A summary of the publish run.
 */
export async function publishPackage(
  medplum: MedplumClient,
  manifest: PackageManifest,
  packageDir: string,
  target: TargetEnv,
  options: PublishOptions
): Promise<PublishSummary> {
  // The CLI validates before calling this, but a harness calling it directly would otherwise skip the checks that
  // only the validator makes, such as refusing a bot that asks for admin.
  const errors = validateManifestObject(manifest).issues.filter((issue) => issue.severity === 'error');
  if (errors.length > 0) {
    const listed = errors.map((issue) => `[${issue.code}] ${issue.message}`).join('; ');
    throw new Error(`Cannot publish: the manifest has ${errors.length} validation error(s): ${listed}`);
  }
  const artifacts = buildPackage(manifest, { target, packageDir });
  const summary: PublishSummary = {
    packageId: artifacts.packageId,
    version: artifacts.version,
    target,
    implProject: artifacts.implProject,
    implBotsDeployed: 0,
    notes: [],
  };
  if (options.force) {
    summary.forced = true;
  }

  const author = medplum.getProfile();
  if (!author) {
    throw new Error('Cannot publish: no authenticated profile to attribute the release to');
  }
  // Serialized once: `$install` checks the uploaded bytes against this digest.
  const installBundleJson = JSON.stringify(artifacts.installBundle);
  const installBundleDigest = sha256Digest(installBundleJson);
  const provenance = {
    authorRef: { reference: getReferenceString(author) } satisfies PublishAgentRef,
    sourceRevision: resolveSourceRevision(packageDir),
    // Reads every compiled bot file, so a missing one stops the publish here, before any write.
    artifactDigest: computeArtifactDigest(manifest, artifacts, installBundleDigest, packageDir),
    installBundleDigest,
  };
  summary.sourceRevision = provenance.sourceRevision;
  summary.artifactDigest = provenance.artifactDigest;
  if (!provenance.sourceRevision) {
    summary.notes.push('no source revision recorded (not in CI, and git rev-parse failed)');
  }

  try {
    return await runPublish(medplum, manifest, artifacts, installBundleJson, summary, packageDir, options, provenance);
  } catch (err) {
    // Audited before rethrowing, so a failed publish is as visible as a successful
    // one. A partially-applied publish is exactly the case someone later needs to
    // reconstruct.
    await recordPublishAuditEvent(medplum, {
      author: provenance.authorRef,
      summary,
      catalogProject: options.catalogProject,
      sourceRevision: provenance.sourceRevision,
      artifactDigest: provenance.artifactDigest,
      error: err,
    });
    throw err;
  }
}

async function runPublish(
  medplum: MedplumClient,
  manifest: PackageManifest,
  artifacts: BuildArtifacts,
  installBundleJson: string,
  summary: PublishSummary,
  packageDir: string,
  options: PublishOptions,
  provenance: PublishProvenance
): Promise<PublishSummary> {
  // The catalog upsert matches rows by identifier, and a super admin's search spans
  // every project, so it is always scoped to the project the rows are written to.
  const catalogScope = options.catalogProject ?? medplum.getProject()?.id;
  if (!catalogScope) {
    throw new Error('Cannot publish: no --catalog-project and no active project to scope the catalog lookup to.');
  }

  if (!options.force) {
    await assertReleaseUnpublished(medplum, artifacts, catalogScope);
  }

  // A data-only package has no impl project: nothing to deploy, nothing for a
  // customer to link to, and creating one anyway would leave an empty project per
  // release plus a `Project.link` pointing at nothing.
  let implProject: WithId<Project> | undefined;
  if (artifacts.implProjectIdentifier) {
    implProject = await findImplProject(medplum, artifacts, artifacts.implProjectIdentifier);
    if (implProject && !options.force) {
      await assertImplBotsUnpublished(medplum, artifacts, implProject.id);
    }
  }

  // Before the impl bots: a deployed bot makes this version published, so an upload that failed after one could only
  // be retried with --force. An unused Binary gets in the way of nothing.
  const catalogProject = options.catalogProject;
  if (catalogProject) {
    console.log(`catalog project: Project/${catalogProject}`);
  }

  const binary = await uploadInstallBundle(medplum, artifacts, installBundleJson, catalogProject);
  summary.binaryId = binary.id;
  console.log(`install Bundle uploaded as Binary/${binary.id}`);

  // Uploaded here rather than inside registerRelease so it reaches the summary —
  // and therefore the AuditEvent — before anything that can throw. A Binary
  // created inside the failing call would be an orphan with nothing recording it.
  const questionnaireBinaryRef = await uploadConfigQuestionnaire(
    medplum,
    manifest,
    artifacts,
    packageDir,
    catalogProject
  );
  if (questionnaireBinaryRef) {
    summary.configQuestionnaireBinaryId = questionnaireBinaryRef.split('/')[1];
    console.log(`config Questionnaire uploaded as ${questionnaireBinaryRef}`);
  }

  if (artifacts.implProjectIdentifier) {
    implProject ??= await createImplProject(medplum, artifacts, artifacts.implProjectIdentifier);
  }
  if (implProject) {
    console.log(`impl project: ${getReferenceString(implProject)} (${artifacts.implProject})`);
    summary.implBotsDeployed = await deployImplBots(
      medplum,
      manifest,
      artifacts,
      implProject.id,
      packageDir,
      options.force
    );
  } else {
    console.log('impl project: none (data-only package)');
  }

  const release = await registerRelease(medplum, {
    manifest,
    artifacts,
    binary,
    questionnaireBinaryRef,
    implProject,
    catalogProject,
    catalogScope,
    force: options.force,
    provenance,
  });
  if (release.skipped) {
    summary.registrySkipped = release.skipped;
    summary.notes.push(`registry write skipped: ${release.skipped}`);
  } else {
    summary.releaseId = release.releaseId;
    if (release.packageStatus !== 'active') {
      summary.notes.push(
        `the release was registered, but the package is ${release.packageStatus}, so it cannot be installed until a ` +
          'super admin sets it to active'
      );
    }
  }

  await recordPublishAuditEvent(medplum, {
    author: provenance.authorRef,
    summary,
    catalogProject,
    sourceRevision: provenance.sourceRevision,
    artifactDigest: provenance.artifactDigest,
  });

  return summary;
}

/**
 * Refuses a version whose release is already in the catalog, before anything is written.
 * `upsertByIdentifier` checks again when it registers the release, which catches a concurrent publish.
 * @param medplum - Super-admin client.
 * @param artifacts - The compiled build artifacts.
 * @param catalogScope - The project the catalog lookup is limited to.
 */
async function assertReleaseUnpublished(
  medplum: MedplumClient,
  artifacts: BuildArtifacts,
  catalogScope: string
): Promise<void> {
  const releaseIdValue = versionedImplIdentifier(artifacts.packageId, artifacts.version);
  let existing: IdentifiedResource | undefined;
  try {
    existing = await findByIdentifier(
      medplum,
      'PackageRelease',
      PACKAGE_RELEASE_IDENTIFIER_SYSTEM,
      releaseIdValue,
      catalogScope
    );
  } catch (err) {
    // Such a server holds no releases; `registerRelease` reports the skipped registry write.
    if (!isUnknownCatalogTypeError(err)) {
      throw err;
    }
  }
  if (existing?.id) {
    throw immutableError('PackageRelease', existing.id, `release ${releaseIdValue}`);
  }
}

// Finds the impl project by its identifier plus the super-admin marker. Returns
// undefined only when it is safe to create one.
//
// Neither `Project.name` nor `Project.identifier` is enough on its own: both are
// fields a project's own admins can set, and adopting the wrong project would deploy
// a package's impl bots into it and have every install `Project.link` customers to it.
// A project that matches without the marker is reported rather than adopted.
async function findImplProject(
  medplum: MedplumClient,
  artifacts: BuildArtifacts,
  identifierValue: string
): Promise<WithId<Project> | undefined> {
  const identifierQuery = `${PACKAGE_IMPL_PROJECT_IDENTIFIER_SYSTEM}|${identifierValue}`;

  // Publishing runs as super admin, so this search spans every project on the
  // deployment, and any project admin can put this identifier on their own project.
  // Only the `systemSetting` marker, which a project admin cannot write, says that a
  // super admin created the project as an impl project.
  const matches = await medplum.searchResources('Project', { identifier: identifierQuery, _count: '100' });
  const marked = matches.filter((project) => hasImplProjectMarker(project, identifierValue));
  if (marked.length > 1) {
    throw new Error(
      `${marked.map(getReferenceString).join(', ')} are all marked as the impl project for ${identifierQuery}. ` +
        'Exactly one may be; remove the marker from the others before publishing.'
    );
  }
  if (marked.length === 1) {
    await assertImplProjectIsolated(medplum, marked[0]);
    return marked[0];
  }
  if (matches.length > 0) {
    throw new Error(
      `${matches.map(getReferenceString).join(', ')} carr${matches.length === 1 ? 'ies' : 'y'} the impl-project ` +
        `identifier ${identifierQuery} without the super-admin marker. Any project admin can set Project.identifier, ` +
        'so publishing will not adopt it. If one of these is the impl project an earlier publisher created, confirm ' +
        `it has no ProjectMembership, then as a super admin add systemSetting { name: "${PACKAGE_IMPL_PROJECT_SETTING}", ` +
        `valueString: "${identifierValue}" } to it and re-run. Otherwise remove the identifier from it.`
    );
  }

  // Exact: `name` alone is a prefix match, so it would also find "demo-impl-v10", and
  // any project named to start like this one could block the publish.
  const nameMatch = await medplum.searchOne('Project', { 'name:exact': artifacts.implProject });
  if (nameMatch) {
    throw new Error(
      `Project/${nameMatch.id} is named "${artifacts.implProject}" but is not marked as the impl project for ` +
        `${identifierQuery}. Publishing will not adopt a project by name. Rename it so it does not shadow the impl project.`
    );
  }
  return undefined;
}

async function createImplProject(
  medplum: MedplumClient,
  artifacts: BuildArtifacts,
  identifierValue: string
): Promise<WithId<Project>> {
  // `exportedResourceType` is restricted to Bot: a linked customer needs to resolve
  // impl bots across the link and nothing else, and an unset value exports nothing.
  const scope =
    artifacts.implVersioning === 'project'
      ? `release ${artifacts.version}`
      : `v${artifacts.majorVersion} (all releases)`;
  const created = await medplum.createResource<Project>({
    resourceType: 'Project',
    identifier: [{ system: PACKAGE_IMPL_PROJECT_IDENTIFIER_SYSTEM, value: identifierValue }],
    name: artifacts.implProject,
    description: `Shared implementation project for ${artifacts.packageId} ${scope} (marketplace).`,
    features: ['bots'],
    exportedResourceType: ['Bot'],
    systemSetting: [{ name: PACKAGE_IMPL_PROJECT_SETTING, valueString: identifierValue }],
  });
  console.log(
    `+ created impl project ${artifacts.implProject} (${PACKAGE_IMPL_PROJECT_IDENTIFIER_SYSTEM}|${identifierValue})`
  );
  return created;
}

function hasImplProjectMarker(project: Project, identifierValue: string): boolean {
  return (
    project.systemSetting?.some(
      (setting) => setting.name === PACKAGE_IMPL_PROJECT_SETTING && setting.valueString === identifierValue
    ) ?? false
  );
}

/**
 * Refuses an impl project that is no longer as the publisher created it. Impl bot
 * code runs in every customer project that installs the package, so a member of
 * the impl project could change what runs there, and a wider export would hand
 * customers more of the project than its bots.
 * @param medplum - Super-admin client.
 * @param project - The marked impl project.
 */
async function assertImplProjectIsolated(medplum: MedplumClient, project: WithId<Project>): Promise<void> {
  const exported = project.exportedResourceType ?? [];
  if (exported.length !== 1 || exported[0] !== 'Bot') {
    throw new Error(
      `${getReferenceString(project)} exports [${exported.join(', ') || 'nothing'}] rather than only Bot. ` +
        'Restore exportedResourceType to ["Bot"] before publishing into it.'
    );
  }
  const member = await medplum.searchOne('ProjectMembership', { project: getReferenceString(project) });
  if (member) {
    throw new Error(
      `${getReferenceString(project)} has ProjectMembership/${member.id}, but an impl project has no members: ` +
        'anyone in it could change the bots every installing customer runs. Remove the membership before publishing.'
    );
  }
}

/**
 * Refuses a version any of whose impl bots is already published, before any of them is deployed.
 * `deployImplBots` checks each again, which catches a concurrent publish.
 * @param medplum - Super-admin client.
 * @param artifacts - The compiled build artifacts.
 * @param implProjectId - The impl project.
 */
async function assertImplBotsUnpublished(
  medplum: MedplumClient,
  artifacts: BuildArtifacts,
  implProjectId: string
): Promise<void> {
  for (const spec of artifacts.implBots) {
    const identifier = spec.identifier?.[0];
    const existing = identifier && (await findImplBot(medplum, identifier, implProjectId));
    if (existing) {
      throw alreadyPublishedError(identifier, existing);
    }
  }
}

function findImplBot(
  medplum: MedplumClient,
  identifier: Identifier,
  implProjectId: string
): Promise<WithId<Bot> | undefined> {
  return medplum.searchOne('Bot', {
    identifier: `${identifier.system}|${identifier.value}`,
    _project: implProjectId,
  });
}

function alreadyPublishedError(identifier: Identifier, existing: WithId<Bot>): Error {
  return new Error(
    `impl bot ${identifier.value} is already published (Bot/${existing.id}). A released version is immutable: ` +
      `bump manifest.version, or re-run with --force to overwrite it.`
  );
}

// Deploys every impl bot into the impl project. Additive: an identifier that
// already exists in that project aborts the publish.
//
// The published identifier comes from the compiled spec rather than being
// recomputed here, because whether it carries `@version` depends on where the
// package keeps its version (`artifacts.implVersioning`) and the build has already
// resolved that. Under project versioning the identifier is bare and immutability
// is still enforced, since the project itself holds exactly one release.
async function deployImplBots(
  medplum: MedplumClient,
  manifest: PackageManifest,
  artifacts: BuildArtifacts,
  implProjectId: string,
  packageDir: string,
  force: boolean
): Promise<number> {
  const defs = getImplBots(manifest);
  let deployed = 0;
  for (let i = 0; i < defs.length; i++) {
    const def = defs[i];
    const spec = artifacts.implBots[i];
    if (!def || !spec) {
      continue;
    }
    const publishedIdentifier = spec.identifier?.[0];
    if (!publishedIdentifier?.system || !publishedIdentifier.value) {
      throw new Error(`impl bot "${def.identifier}" compiled without an identifier`);
    }
    const publishedId = publishedIdentifier.value;

    // Version-immutable: a published version's code is never rewritten. Skipping
    // silently would be worse than either alternative, because the release's
    // install Bundle and PackageRelease row *are* rewritten below — so a
    // re-publish of edited code would ship a new Bundle against old impl code
    // under the same version. Bump the manifest version, or pass --force to
    // knowingly rewrite (e.g. resuming a partially-failed publish).
    const existing = await findImplBot(medplum, publishedIdentifier, implProjectId);
    if (existing?.id) {
      if (!force) {
        throw alreadyPublishedError(publishedIdentifier, existing);
      }
      // Refresh the row, not just the code. A forced republish exists to correct a
      // bad publish, and several of these fields change behavior rather than
      // describing it: `streamingEnabled` selects the streaming execution path, and
      // `timeout` and `runAsUser` decide how and as whom the bot runs. Deploying new
      // code over a stale row produces a bot that behaves like the previous publish
      // while reporting the new one — and the tags would stay stale too.
      // Read the compiled file first so a missing output throws before any write —
      // otherwise the row would carry the new metadata while still executing the
      // previous code, which is the split-brain `--force` exists to prevent.
      const code = readImplBotCode(packageDir, def);
      await medplum.updateResource<Bot>({
        ...existing,
        meta: { ...existing.meta, ...spec.meta, project: implProjectId },
        identifier: [publishedIdentifier],
        name: spec.name,
        description: spec.description,
        runtimeVersion: spec.runtimeVersion,
        timeout: spec.timeout,
        runAsUser: spec.runAsUser,
        streamingEnabled: spec.streamingEnabled,
      });

      await medplum.post(medplum.fhirUrl('Bot', existing.id, '$deploy'), {
        code,
        filename: `${def.identifier}.js`,
      });
      console.log(`  ! re-deployed impl bot ${publishedId} (Bot/${existing.id}) — --force`);
      deployed++;
      continue;
    }

    const code = readImplBotCode(packageDir, def);

    // Create the Bot directly in the (foreign) impl project as super-admin by
    // setting meta.project. The `admin/projects/:id/bot` endpoint instead places
    // the bot in the caller's active project, which lacks the `bots` feature, so
    // $deploy would fail with "Bots not enabled".
    const created = await medplum.createResource<Bot>({
      resourceType: 'Bot',
      meta: { ...spec.meta, project: implProjectId },
      identifier: [publishedIdentifier],
      name: spec.name,
      description: spec.description,
      runtimeVersion: spec.runtimeVersion,
      timeout: spec.timeout,
      runAsUser: spec.runAsUser,
      streamingEnabled: spec.streamingEnabled,
    });
    if (!created.id) {
      throw new Error(`Created impl Bot ${publishedId} has no id`);
    }

    await medplum.post(medplum.fhirUrl('Bot', created.id, '$deploy'), {
      code,
      filename: `${def.identifier}.js`,
    });

    console.log(`  + deployed impl bot ${publishedId} (Bot/${created.id})`);
    deployed++;
  }
  return deployed;
}

// Reads a compiled impl bot file relative to the package directory.
function readImplBotCode(packageDir: string, def: ImplBot): string {
  const file = resolveWithinPackage(packageDir, def.file, `impl bot "${def.identifier}" file`);
  if (!existsSync(file)) {
    throw new Error(
      `Compiled bot code not found for ${def.identifier} at ${file}. Run the package build (npm run build) first.`
    );
  }
  return readFileSync(file, 'utf8');
}

// Uploads the customer-side install Bundle as a Binary for the release to reference.
async function uploadInstallBundle(
  medplum: MedplumClient,
  artifacts: BuildArtifacts,
  installBundleJson: string,
  catalogProject?: string
): Promise<WithId<Binary>> {
  if (catalogProject) {
    return createBinaryInProject(medplum, catalogProject, installBundleJson, 'application/fhir+json');
  }
  return medplum.createBinary({
    data: installBundleJson,
    contentType: 'application/fhir+json',
    filename: `${artifacts.packageId}-${artifacts.version}-install.json`,
  });
}

// createBinary() streams to the caller's own project, so it cannot place content
// in a separate catalog project. An update keeps the project a Binary already has,
// so this creates an empty one there and streams the content into it. Sending the
// content inline would cap it at the server's `base64BinaryMaxBytes`, 1 MB by default.
async function createBinaryInProject(
  medplum: MedplumClient,
  projectId: string,
  content: string,
  contentType: string
): Promise<WithId<Binary>> {
  const binary = await medplum.createResource<Binary>({
    resourceType: 'Binary',
    meta: { project: projectId },
    contentType,
  });
  await medplum.put(medplum.fhirUrl('Binary', binary.id), content, contentType);
  return binary;
}

interface RegisterResult {
  releaseId?: string;
  /** The status the `Package` was left with. */
  packageStatus?: string;
  skipped?: string;
}

interface RegisterReleaseOptions {
  manifest: PackageManifest;
  artifacts: BuildArtifacts;
  /** The uploaded install Bundle that the release's `content` points at. */
  binary: WithId<Binary>;
  questionnaireBinaryRef?: string;
  /** Absent for a data-only package, which has no impl bots to link to. */
  implProject?: WithId<Project>;
  catalogProject?: string;
  /** The project the catalog lookup is limited to: `catalogProject`, else the caller's. */
  catalogScope: string;
  force: boolean;
  provenance: PublishProvenance;
}

function sha256Digest(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * Digests the release's artifacts: the install Bundle, the consumer bots' access
 * policies, the setup bot, and every impl bot's compiled code and run settings,
 * keyed by versioned identifier so the digest is order-independent.
 *
 * This is what makes "is the published version still the version that was
 * reviewed" answerable. Without it a release records only *that* code was
 * deployed, not *which* code.
 * @param manifest - The loaded manifest.
 * @param artifacts - The compiled build artifacts.
 * @param installBundleDigest - Digest of the serialized install Bundle.
 * @param packageDir - Absolute path to the package directory.
 * @returns A `sha256:<hex>` digest string.
 */
function computeArtifactDigest(
  manifest: PackageManifest,
  artifacts: BuildArtifacts,
  installBundleDigest: string,
  packageDir: string
): string {
  const bots: Record<string, unknown> = {};
  for (const [i, def] of getImplBots(manifest).entries()) {
    const spec = artifacts.implBots[i];
    const key = spec?.identifier?.[0]?.value ?? def.identifier;
    bots[key] = {
      code: sha256Digest(readImplBotCode(packageDir, def)),
      runAsUser: spec?.runAsUser,
      timeout: spec?.timeout,
      streamingEnabled: spec?.streamingEnabled,
      runtimeVersion: spec?.runtimeVersion,
    };
  }
  const canonical = JSON.stringify({
    installBundle: installBundleDigest,
    implBots: Object.fromEntries(Object.entries(bots).sort(([a], [b]) => a.localeCompare(b))),
    botAccessPolicies: artifacts.botAccessPolicies,
    setupBotIdentifier: artifacts.setupBotIdentifier,
  });
  return sha256Digest(canonical);
}

// `safe.bareRepository=explicit` stops a bare repository planted in the package
// directory from supplying git config, and with it commands for git to run.
const GIT_REV_PARSE_HEAD = ['-c', 'safe.bareRepository=explicit', 'rev-parse', 'HEAD'];

// The commit the release was built from. CI provides it directly; locally, fall
// back to git so a manual publish is still attributable. Undefined rather than a
// guess when neither is available — a wrong revision is worse than none, and this
// value is what later answers "is the published version the one that was reviewed".
//
// Resolved against the package directory, not the shell's cwd: publishing a package
// from another checkout would otherwise stamp the release with this repo's HEAD.
function resolveSourceRevision(packageDir: string): string | undefined {
  const fromCi = process.env.GITHUB_SHA ?? process.env.SOURCE_REVISION;
  if (fromCi) {
    return fromCi;
  }
  try {
    const head = execFileSync('git', GIT_REV_PARSE_HEAD, { cwd: packageDir, encoding: 'utf8' }); // NOSONAR: git comes from PATH like node itself; whoever controls PATH already controls this CLI
    return head.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records the publish attempt as an `AuditEvent`, so the deployment retains who
 * published what, from which source, and whether it succeeded — none of which the
 * catalog resources capture on their own. Written to the catalog project when one
 * is named, else the caller's own project.
 *
 * A failure to write the audit record never fails the publish, but it is reported
 * loudly: a silent gap in the audit trail is the thing worth avoiding.
 * @param medplum - Authenticated client.
 * @param options - What to record.
 * @param options.author - The publishing profile.
 * @param options.summary - The publish summary so far.
 * @param options.catalogProject - Catalog project id, when publishing into one.
 * @param options.sourceRevision - Source commit the build came from.
 * @param options.artifactDigest - Digest over the release's artifacts.
 * @param options.error - Present when the publish failed.
 */
async function recordPublishAuditEvent(
  medplum: MedplumClient,
  options: {
    author: PublishAgentRef;
    summary: PublishSummary;
    catalogProject?: string;
    sourceRevision?: string;
    artifactDigest?: string;
    error?: unknown;
  }
): Promise<void> {
  const { author, summary, catalogProject, sourceRevision, artifactDigest, error } = options;
  const detail = [
    `target=${summary.target}`,
    `implProject=${summary.implProject ?? 'none'}`,
    `implBotsDeployed=${summary.implBotsDeployed}`,
    summary.forced ? 'force=true' : undefined,
    sourceRevision ? `sourceRevision=${sourceRevision}` : undefined,
    artifactDigest ? `artifactDigest=${artifactDigest}` : undefined,
    error ? `error=${normalizeErrorString(error)}` : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  const auditEvent: AuditEvent = {
    resourceType: 'AuditEvent',
    ...(catalogProject ? { meta: { project: catalogProject } } : {}),
    type: { system: PUBLISH_AUDIT_SYSTEM, code: 'package-publish', display: 'Marketplace package publish' },
    subtype: [{ system: PUBLISH_AUDIT_SYSTEM, code: error ? 'publish-failure' : 'publish-success' }],
    action: 'C',
    recorded: new Date().toISOString(),
    outcome: error ? '8' : '0',
    outcomeDesc: `${summary.packageId}@${summary.version} ${error ? 'failed' : 'published'}: ${detail}`,
    source: { observer: { identifier: { value: medplum.getBaseUrl() } } },
    agent: [{ who: author, requestor: true }],
    entity: [
      summary.releaseId ? { what: { reference: `PackageRelease/${summary.releaseId}` } } : undefined,
      summary.binaryId ? { what: { reference: `Binary/${summary.binaryId}` } } : undefined,
      summary.configQuestionnaireBinaryId
        ? { what: { reference: `Binary/${summary.configQuestionnaireBinaryId}` }, name: 'config-questionnaire' }
        : undefined,
      { what: { display: `${summary.packageId}@${summary.version}` }, name: 'package-release' },
    ].filter((e): e is NonNullable<typeof e> => !!e),
  };

  try {
    await medplum.createResource(auditEvent);
    summary.auditRecorded = true;
  } catch (auditErr) {
    // Never fails the publish here — the caller decides, and in the error path the
    // original failure is the more useful thing to raise. But it is recorded on the
    // summary so "published but unattributable" cannot pass for success.
    summary.auditRecorded = false;
    console.warn(`! could not record publish AuditEvent — ${normalizeErrorString(auditErr)}`);
  }
}

// Upserts the Package and PackageRelease using the deployed marketplace profiles
// (Package: status+name+author required; PackageRelease: package+version+content
// required). Rich metadata with no base field (impl project, target, config
// Questionnaire) is carried via extensions. Guarded: if the server does not know
// these resource types yet, it is skipped with a warning.
async function registerRelease(medplum: MedplumClient, options: RegisterReleaseOptions): Promise<RegisterResult> {
  const {
    manifest,
    artifacts,
    binary,
    questionnaireBinaryRef,
    implProject,
    catalogProject,
    catalogScope,
    force,
    provenance,
  } = options;
  const author = medplum.getProfile();
  if (!author) {
    throw new Error('Cannot register release: no authenticated profile for Package.author');
  }

  const catalogMeta = catalogProject ? { meta: { project: catalogProject } } : {};
  const pkgIdentifier = { system: PACKAGE_IDENTIFIER_SYSTEM, value: artifacts.packageId };
  const pkgBody = {
    resourceType: 'Package',
    ...catalogMeta,
    identifier: [pkgIdentifier],
    status: 'active',
    name: manifest.displayName,
    description: `${manifest.displayName} (${manifest.vendor}) — ${manifest.type} marketplace package.`,
    category: [{ coding: [{ system: 'https://medplum.com/package-type', code: manifest.type }] }],
    author: { reference: getReferenceString(author) },
  };

  try {
    const pkg = await upsertByIdentifier(
      medplum,
      'Package',
      PACKAGE_IDENTIFIER_SYSTEM,
      artifacts.packageId,
      pkgBody,
      catalogScope,
      // A new release must not reactivate a withdrawn package.
      { keepStatus: true }
    );

    // No impl-project extension for a data-only release: `$install` skips linking
    // when it is absent, which is exactly right — there is nothing to link to.
    const extension: Extension[] = [
      ...(implProject
        ? [{ url: PACKAGE_RELEASE_IMPL_PROJECT_EXT, valueReference: { reference: getReferenceString(implProject) } }]
        : []),
      { url: PACKAGE_RELEASE_TARGET_EXT, valueString: artifacts.target },
      // `PackageRelease` has no `author` element, so without this the identity
      // behind a specific version is only recoverable from resource history — and
      // history is per-row, so it does not survive the release being rewritten.
      { url: PACKAGE_RELEASE_AUTHOR_EXT, valueReference: provenance.authorRef },
      { url: PACKAGE_RELEASE_ARTIFACT_DIGEST_EXT, valueString: provenance.artifactDigest },
      { url: PACKAGE_RELEASE_INSTALL_BUNDLE_DIGEST_EXT, valueString: provenance.installBundleDigest },
    ];

    if (provenance.sourceRevision) {
      extension.push({ url: PACKAGE_RELEASE_SOURCE_REVISION_EXT, valueString: provenance.sourceRevision });
    }

    if (artifacts.setupBotIdentifier) {
      extension.push({ url: PACKAGE_RELEASE_SETUP_BOT_EXT, valueString: artifacts.setupBotIdentifier });
    }

    if (questionnaireBinaryRef) {
      extension.push({
        url: PACKAGE_RELEASE_CONFIG_QUESTIONNAIRE_EXT,
        valueReference: { reference: questionnaireBinaryRef },
      });
    }

    const { contained, extensions: policyExtensions } = botAccessPolicyEntries(artifacts);
    extension.push(...policyExtensions);

    const releaseIdValue = versionedImplIdentifier(artifacts.packageId, artifacts.version);
    const releaseBody = {
      resourceType: 'PackageRelease',
      ...catalogMeta,
      identifier: [{ system: PACKAGE_RELEASE_IDENTIFIER_SYSTEM, value: releaseIdValue }],
      package: pkg.id ? { reference: `Package/${pkg.id}` } : { identifier: pkgIdentifier },
      version: artifacts.version,
      description: `${manifest.displayName} ${artifacts.version} (${artifacts.target}).`,
      content: {
        contentType: 'application/fhir+json',
        url: getReferenceString(binary),
        title: `${artifacts.packageId}-${artifacts.version}-install.json`,
      },
      ...(contained.length > 0 ? { contained } : {}),
      extension,
    };

    const release = await upsertByIdentifier(
      medplum,
      'PackageRelease',
      PACKAGE_RELEASE_IDENTIFIER_SYSTEM,
      releaseIdValue,
      releaseBody,
      catalogScope,
      // Rewriting a release in place would repoint an already-published version at
      // a different install Bundle, so a customer reinstalling would get something
      // other than what they first installed.
      { immutable: !force, label: `release ${releaseIdValue}` }
    );
    console.log(`+ registered Package/${pkg.id} + PackageRelease/${release.id} (${releaseIdValue})`);
    return { releaseId: release.id, packageStatus: pkg.status };
  } catch (err) {
    if (isUnknownCatalogTypeError(err)) {
      const msg = normalizeErrorString(err);
      console.warn(`! registry write skipped — server does not know Package/PackageRelease yet (${msg})`);
      return { skipped: msg };
    }
    throw err;
  }
}

// Whether the server does not know the catalog resource types yet.
//
// Matching any "resource type … not found" also swallowed real failures
// ("resource type 'Bot' not found in this project") into a skip — leaving
// impl bots deployed with no catalog entry and no error surfaced. Hence the
// `package` guard as well.
//
// Substring tests rather than one regex: the `resource type .*(not found)`
// form this replaces backtracks polynomially, since the literal prefix can
// match at many offsets and each drives a greedy scan to end-of-string.
function isUnknownCatalogTypeError(err: unknown): boolean {
  const lower = normalizeErrorString(err).toLowerCase();
  const mentionsUnknownType =
    lower.includes('unknown resource type') ||
    lower.includes('invalid resource type') ||
    (lower.includes('resource type') && (lower.includes('not found') || lower.includes('not supported')));
  return lower.includes('package') && mentionsUnknownType;
}

/**
 * Puts each consumer bot's declared access policy on the release, as a contained
 * `AccessPolicy` plus an extension naming the bot it is for, so the installer can
 * read it before installing and `$install` can apply it.
 * @param artifacts - The compiled build artifacts.
 * @returns The contained policies and their extensions; both empty when no bot declares one.
 */
function botAccessPolicyEntries(artifacts: BuildArtifacts): { contained: AccessPolicy[]; extensions: Extension[] } {
  const system = botIdentifierSystem(artifacts.packageId);
  const contained: AccessPolicy[] = [];
  const extensions: Extension[] = [];
  for (const [n, { identifier, policy }] of artifacts.botAccessPolicies.entries()) {
    const id = `bot-policy-${n}`;
    contained.push({ resourceType: 'AccessPolicy', id, name: identifier, resource: policy.resource });
    extensions.push({
      url: PACKAGE_RELEASE_BOT_ACCESS_POLICY_EXT,
      extension: [
        { url: 'bot', valueIdentifier: { system, value: identifier } },
        { url: 'policy', valueReference: { reference: `#${id}` } },
      ],
    });
  }
  return { contained, extensions };
}

interface IdentifiedResource {
  id?: string;
  identifier?: { system?: string; value?: string }[];
  /** Present on a `Package`. */
  status?: string;
}

// Finds a Package or PackageRelease, which lack an `identifier` search param: lists
// the type and matches by identifier client-side.
async function findByIdentifier(
  medplum: MedplumClient,
  resourceType: string,
  system: string,
  value: string,
  projectId: string
): Promise<IdentifiedResource | undefined> {
  // Always scoped: a super admin's search spans every project, so an unscoped list
  // would match, and overwrite, a row with this identifier in any of them.
  const pageSize = 1000; // Medplum's DEFAULT_MAX_SEARCH_COUNT; larger values are clamped.
  const listUrl = medplum.fhirUrl(resourceType);
  listUrl.search = new URLSearchParams({
    _count: String(pageSize),
    _total: 'accurate',
    _project: projectId,
  }).toString();
  const bundle: { total?: number; entry?: { resource?: IdentifiedResource }[] } = await medplum.get(listUrl);
  const entries = bundle.entry ?? [];
  if ((bundle.total ?? entries.length) > pageSize) {
    // Matching is client-side, so anything past the first page is invisible and
    // an existing row would be re-created rather than updated. Paginating is the
    // real fix; a catalog this large is not close, and a loud warning beats a
    // silent duplicate in the meantime.
    console.warn(
      `! ${resourceType} catalog has ${bundle.total} rows but only the first ${pageSize} were scanned — ` +
        `an existing "${value}" beyond that page would be duplicated rather than updated.`
    );
  }
  return entries
    .map((e) => e.resource)
    .find((r) => r?.identifier?.some((i) => i.system === system && i.value === value));
}

function immutableError(resourceType: string, id: string, label: string): Error {
  return new Error(
    `${resourceType}/${id} already exists for ${label} and is immutable once published. ` +
      `Bump manifest.version, or re-run with --force to overwrite it.`
  );
}

// Idempotent upsert for a Package or PackageRelease: PUT-by-id if one has the
// identifier, else POST-create.
async function upsertByIdentifier(
  medplum: MedplumClient,
  resourceType: string,
  system: string,
  value: string,
  body: Record<string, unknown>,
  projectId: string,
  options?: { immutable?: boolean; label?: string; keepStatus?: boolean }
): Promise<IdentifiedResource> {
  const match = await findByIdentifier(medplum, resourceType, system, value, projectId);
  if (match?.id) {
    if (options?.immutable) {
      throw immutableError(resourceType, match.id, options.label ?? value);
    }
    const updated: IdentifiedResource = await medplum.put(medplum.fhirUrl(resourceType, match.id), {
      ...body,
      ...(options?.keepStatus ? { status: match.status } : {}),
      id: match.id,
    });
    return updated;
  }
  const created: IdentifiedResource = await medplum.post(medplum.fhirUrl(resourceType), body);
  return created;
}

// Uploads the package's config Questionnaire as a Binary; returns its reference.
async function uploadConfigQuestionnaire(
  medplum: MedplumClient,
  manifest: PackageManifest,
  artifacts: BuildArtifacts,
  packageDir: string,
  catalogProject?: string
): Promise<string | undefined> {
  if (!manifest.configQuestionnaire) {
    return undefined;
  }
  const file = resolveWithinPackage(packageDir, manifest.configQuestionnaire, 'configQuestionnaire');
  if (!existsSync(file)) {
    throw new Error(`configQuestionnaire not found at ${file}`);
  }
  if (catalogProject) {
    const created = await createBinaryInProject(
      medplum,
      catalogProject,
      readFileSync(file, 'utf8'),
      'application/fhir+json'
    );
    return getReferenceString(created);
  }
  const binary = await medplum.createBinary({
    data: readFileSync(file, 'utf8'),
    contentType: 'application/fhir+json',
    filename: `${artifacts.packageId}-${artifacts.version}-config-questionnaire.json`,
  });
  return binary.id ? getReferenceString(binary) : undefined;
}

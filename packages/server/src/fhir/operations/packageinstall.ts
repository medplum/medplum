// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  conflict,
  createReference,
  forbidden,
  getExtension,
  getExtensionValue,
  getReferenceString,
  isCreated,
  isOk,
  isOperationOutcome,
  isResource,
  normalizeErrorString,
  normalizeOperationOutcome,
  OperationOutcomeError,
  Operator,
  parseSearchRequest,
  preconditionFailed,
  projectAdminResourceTypes,
  protectedResourceTypes,
  readInteractions,
} from '@medplum/core';
import type { FhirRepository, FhirRequest, FhirResponse, FhirRouter } from '@medplum/fhir-router';
import { processBatch } from '@medplum/fhir-router';
import type {
  AccessPolicy,
  AccessPolicyResource,
  AuditEvent,
  Binary,
  Bot,
  Bundle,
  BundleEntry,
  BundleEntryRequest,
  ClientApplication,
  Extension,
  Identifier,
  OperationOutcome,
  Package,
  PackageInstallation,
  PackageRelease,
  Parameters,
  Project,
  ProjectMembership,
  ProjectSetting,
  Questionnaire,
  QuestionnaireItem,
  Reference,
  Resource,
} from '@medplum/fhirtypes';
import { createHash } from 'node:crypto';
import { executeBot } from '../../bots/execute';
import type { BotExecutionResult } from '../../bots/types';
import { canProjectReadBot, getBotProjectMembership } from '../../bots/utils';
import { getConfig } from '../../config/loader';
import type { AuthenticatedRequestContext } from '../../context';
import { getAuthenticatedContext, requireNotSuperAdmin } from '../../context';
import { getLogger } from '../../logger';
import { generateSecret } from '../../oauth/keys';
import { getBinaryStorage } from '../../storage/loader';
import { readStreamToString } from '../../util/streams';
import { getDefaultAccessPolicy } from '../default-access-policies';
import { findProjectMembership } from '../projectmembership';
import { deployBot } from './deploy';
import {
  getInstallationSecretNames,
  isMarkedImplProject,
  PackageIdentifierSystem,
  PackageInstallationImplProjectUrl,
  PackageInstallationSecretUrl,
  PackageInstallTagSystem,
  PlatformSecretNames,
  searchProjectInstallations,
} from './utils/packages';

export {
  PackageIdentifierSystem,
  PackageImplProjectIdentifierSystem,
  PackageImplProjectSetting,
  PackageInstallTagSystem,
} from './utils/packages';

/**
 * Coding system for the install `AuditEvent`'s type and subtype.
 *
 * Deliberately the same URL as {@link PackageInstallTagSystem}: both identify the
 * install operation, and giving them separate namespaces would imply a distinction
 * that does not exist.
 */
export const PackageInstallAuditSystem = PackageInstallTagSystem;

/**
 * Extension declared on a `PackageRelease` naming the setupBot run in the
 * imperative setup phase, by its version-tagged Bot `identifier` value.
 *
 * The setupBot is an ordinary impl bot: published once into the shared impl
 * project rather than copied into every customer project by the install Bundle.
 * It runs with `runAsUser: true`, so it executes as the project admin who
 * invoked `$install` and writes into their project, though without admin rights:
 * package code never gets them (see `isPackageBot`). It reads secret answers from
 * `Project.secret`, which `$install` writes before running it. Because it is
 * version-tagged, an upgrade picks up the new hook without a per-customer redeploy.
 *
 * Requires {@link PackageReleaseImplProjectUrl} to also be declared.
 */
export const PackageReleaseSetupBotUrl = 'https://medplum.com/fhir/StructureDefinition/packageRelease-setup-bot';

/**
 * Extension declared on a `PackageRelease` referencing the shared impl `Project`
 * that the calling project must link to (Tier 3 packages). The handler appends
 * this to the calling `Project.link` imperatively (Ticket 0b resolution) — a
 * pure-declarative Bundle entry cannot cleanly mutate the calling project's link.
 */
export const PackageReleaseImplProjectUrl = 'https://medplum.com/fhir/StructureDefinition/packageRelease-impl-project';

/**
 * Extension on a `PackageRelease` naming the target it was built for (`staging`, `production`), as
 * `medplum package publish` records it. When the server's `packageReleaseTarget` is set, only releases built for
 * that target install.
 */
export const PackageReleaseTargetUrl = 'https://medplum.com/fhir/StructureDefinition/package-release-target';

/**
 * Extension on a `PackageRelease`, one per bot that declares its own access policy: sub-extension `bot` is the
 * bot's identifier, and `policy` references an `AccessPolicy` contained in the release. It is on the release, not
 * in the install Bundle, so an installer can read it before installing.
 */
export const PackageReleaseBotAccessPolicyUrl =
  'https://medplum.com/fhir/StructureDefinition/packageRelease-bot-access-policy';

/**
 * Extension on a `PackageRelease`: the SHA-256 of the install Bundle exactly as published, as `sha256:<hex>`. Only a
 * super admin can write a release, but a member of the catalog project may be able to replace the `Binary` it points
 * at, so `$install` applies a Bundle only if it matches.
 */
export const PackageReleaseInstallBundleDigestUrl =
  'https://medplum.com/fhir/StructureDefinition/packageRelease-install-bundle-digest';

/**
 * Repeated on a bundled `ClientApplication`: the identifier of a webhook bot from the same Bundle that the client is
 * for. `$install` lets the client execute those bots and nothing else.
 */
export const ClientApplicationWebhookBotUrl =
  'https://medplum.com/fhir/StructureDefinition/clientApplication-webhook-bot';

/**
 * `meta.tag` system of a package's config `Questionnaire`, coded with the package id. A package may ship other
 * Questionnaires as data, so the one whose answers `$install` takes has to be named.
 */
export const PackageConfigTagSystem = 'https://medplum.com/package-config';

/** The extension that points an `OperationDefinition` at the bot implementing it. */
const OperationImplementationUrl = 'https://medplum.com/fhir/StructureDefinition/operationDefinition-implementation';

// What an install Bundle may not write: the project's own configuration and identities, which would give a
// package standing in the project beyond the bots it ships, and Subscriptions, which would keep sending the
// project's data to an endpoint the package chose.
const deniedInstallResourceTypes = new Set([...projectAdminResourceTypes, ...protectedResourceTypes, 'Subscription']);

// What an install Bundle may set on a ClientApplication. The other elements decide who can sign in through the client,
// and as whom: an `identityProvider` of the package's choosing could vouch for any member of the project.
const allowedClientFields = new Set(['resourceType', 'id', 'meta', 'name', 'description', 'extension']);

/**
 * Extension on a config `Questionnaire.item` marking its answer as a secret, so
 * `$install` writes it to `Project.secret` instead of leaving it to the package.
 *
 * Owned here rather than by the manifest tooling for the same reason as the two
 * extensions above: the install operation is what acts on it, and a convention only
 * the publisher knows is one the server cannot honor. A package that declares it and
 * gets nothing is worse than one that never declared it, because the failure is
 * silent until a bot tries to read the secret.
 */
export const PackageSecretExtensionUrl = 'https://medplum.com/fhir/StructureDefinition/package-secret';

/**
 * `PackageInstallation` state extensions. Per RFC §Idempotent reconciliation these
 * are stored as extensions for v1 (no `status` enum change, no schema migration).
 */
export const PackageInstallationErrorPhaseUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-error-phase';
export const PackageInstallationLastErrorUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-last-error';
export const PackageInstallationInFlightTargetUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-in-flight-target';
export const PackageInstallationConfigHashUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-config-hash';
export const PackageInstallationMigrationProgressUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-migration-progress';
/** The version that was installed when a reconfigure of it began; removed once an install succeeds. */
export const PackageInstallationInstalledVersionUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-installed-version';

/**
 * Default staleness window for an `installing` record. A record stuck in
 * `installing` longer than this is treated as a crashed install on re-invoke
 * (RFC §Stuck installing/upgrading states; default 5 min on read).
 */
export const STALE_INSTALL_MS = 5 * 60 * 1000;

/** Kebab-case URLs that earlier builds of the publisher wrote. */
const LEGACY_PACKAGE_RELEASE_EXTENSION_URLS: Record<string, string> = {
  [PackageReleaseImplProjectUrl]: 'https://medplum.com/fhir/StructureDefinition/package-release-impl-project',
  [PackageReleaseSetupBotUrl]: 'https://medplum.com/fhir/StructureDefinition/package-release-setup-bot',
};

function getReleaseExtensionValue(release: PackageRelease, url: string): ReturnType<typeof getExtensionValue> {
  const direct = getExtensionValue(release, url);
  if (direct !== undefined) {
    return direct;
  }
  const legacyUrl = LEGACY_PACKAGE_RELEASE_EXTENSION_URLS[url];
  return legacyUrl ? getExtensionValue(release, legacyUrl) : undefined;
}

/** Where an `$install` failed, recorded so a re-invoke can resume from the right point. */
type InstallErrorPhase = 'install-bundle' | 'setup-bot';

/** Settings derived from the optional install-bundle `Parameters` body, keyed by Questionnaire linkId. */
type InstallSettings = Record<string, boolean | number | string>;

/**
 * Handles a package install request.
 *
 * The operation is a reconciliation (kubectl/terraform `apply` style): re-invoking
 * with the same arguments is the recovery path. The handler reads any existing
 * `PackageInstallation` for the package and resumes from where the prior attempt
 * stopped (RFC §`$install` state-aware behavior).
 *
 * Install-bundle phase (declarative): apply the PackageRelease Bundle into the
 * calling project via `processBatch`, then commission the bots it wrote — a
 * Bundle can describe a Bot row but cannot give it a membership or a deployed
 * function. Secret-flagged answers are written to `Project.secret`. Setup-bot phase
 * (imperative, Tier 3): invoke the declared setupBot with the `PackageInstallation`
 * + validated settings; it returns one-shot credentials in an OperationOutcome.
 *
 * Endpoint: [fhir base]/PackageRelease/[id]/$install
 * @param req - The FHIR request.
 * @param repo - The FHIR repository.
 * @param router - The FHIR router.
 * @returns The FHIR response.
 */
export async function packageInstallHandler(
  req: FhirRequest,
  repo: FhirRepository,
  router: FhirRouter
): Promise<FhirResponse> {
  // A super admin's searches span every project, and this operation finds the
  // existing installation and resolves the Bundle's conditional entries by search,
  // so either could land on another project's resources. Install as an admin of
  // the project the package is for.
  const ctx = requireNotSuperAdmin();
  const { project, membership, systemRepo } = ctx;
  if (!membership.admin) {
    return [forbidden];
  }

  const { id } = req.params;
  // Caller-scoped read is the authorization gate: a project admin can only reach a
  // PackageRelease in their own project or in a linked catalog project that exports
  // it (see catalogResourceTypes / Project.exportedResourceType).
  const packageRelease = await repo.readResource<PackageRelease>('PackageRelease', id);
  assertReleaseTarget(packageRelease);
  const { packageRef, packageId } = await resolveInstallablePackage(systemRepo, packageRelease);

  // Load the install Bundle (install-bundle phase content) and validate the optional settings
  // body against the bundled config Questionnaire *before* mutating any state.
  // The Bundle is stored as a Binary, which cannot be exported cross-project, so it
  // is read via systemRepo now that the caller has proven access to the release.
  const bundle = await readPackageBundle(systemRepo, packageRelease);
  validateInstallBundle(bundle, packageId);
  const settings = parseSettings(req.body);
  const questionnaire = findQuestionnaire(bundle, packageId);
  if (questionnaire) {
    validateSettings(questionnaire, settings);
  }
  const secretNames = getSecretLinkIds(questionnaire);
  const reserved = secretNames.filter((name) => PlatformSecretNames.includes(name));
  if (reserved.length > 0) {
    throw new OperationOutcomeError(
      badRequest(`Secret ${reserved.join(', ')} is reserved for the platform; a package must use a name of its own`)
    );
  }
  // The secrets this install writes. A name the package declares but is not given stays out of its reach.
  const answeredSecretNames = secretNames.filter((name) => settings[name] !== undefined);
  // Over the non-secret answers only: it is stored on the installation and in its AuditEvent.
  const configHash = computeConfigHash(withoutSecretSettings(questionnaire, settings));

  // Checked on every install rather than only when the link is first added: the
  // setup bot runs out of this project as the installing admin each time.
  const implProject = await resolveImplProject(systemRepo, packageRelease);
  const botPolicies = await readBotAccessPolicies(systemRepo, project, packageRelease);

  await assertClaimsAvailable(systemRepo, project, { packageRef, packageId }, answeredSecretNames);

  // Idempotent reconciliation: resolve what (if anything) is already installed.
  // Scoped to this project: the caller's searches also cover linked projects, and
  // the record found here is rewritten with the system repository.
  const existing = await repo.searchOne<PackageInstallation>({
    resourceType: 'PackageInstallation',
    filters: [
      { code: 'package', operator: Operator.EQUALS, value: packageRef },
      { code: '_project', operator: Operator.EQUALS, value: project.id },
    ],
  });

  const decision = planReconciliation(
    existing,
    configHash,
    packageRelease.version,
    await secretAnswersStored(systemRepo, project, secretNames, settings)
  );
  if ('respond' in decision) {
    return decision.respond;
  }
  const skipInstallBundle = decision.skipInstallBundle;

  // Mark the record `installing` for the duration of this attempt, claiming the secrets it is about to write.
  const ownedSecretNames = existing ? getInstallationSecretNames(existing) : [];
  let installation = await upsertInstalling(systemRepo, existing, project, packageRelease, membership.profile, {
    configHash,
    packageRef,
    packageId,
    secretNames: [...new Set([...ownedSecretNames, ...answeredSecretNames])],
    implProject,
  });

  // Checked again now that this install's claims are recorded. Two packages installing at once can both pass the
  // check above, but each then sees the other's record, so neither goes on with the same id or secret name.
  try {
    const installations = await searchProjectInstallations(systemRepo, project.id);
    assertNoOtherClaims(installations, { packageRef, packageId }, answeredSecretNames);
  } catch (err) {
    await restoreInstallation(systemRepo, installation, existing);
    throw err;
  }

  let phase: InstallErrorPhase = skipInstallBundle ? 'setup-bot' : 'install-bundle';
  let installBundleResult: Bundle | undefined;
  let commissionedBots: string[] = [];
  let secretsWritten = 0;
  try {
    if (!skipInstallBundle) {
      installBundleResult = await applyInstallBundle(req, repo, router, bundle, packageRelease, packageId, implProject);
      commissionedBots = await commissionInstalledBots(ctx, installBundleResult, packageId, botPolicies);
      await commissionInstalledClients(ctx, installBundleResult, packageId);
      phase = 'setup-bot';
    }

    // Link the shared impl project (Ticket 0b: handler-side, idempotent) before
    // the setup-bot phase runs, so the setupBot can resolve impl resources through
    // the link.
    if (implProject) {
      await linkImplProject(systemRepo, project, implProject);
    }

    // Before the setup bot, so a hook can verify the state it will run against, and
    // outside the skip above, so a reconfigure with rotated values takes effect on a
    // re-invoke that resumes past the committed bundle.
    secretsWritten = await writePackageSecrets(systemRepo, project, secretNames, ownedSecretNames, settings);

    // Secret answers reach the hook through Project.secret, just written above. Bot
    // input is stored by default, so passing them in `settings` as well would write
    // the customer's credentials to bot input storage on every install.
    const setupBotSettings = withoutSecretSettings(questionnaire, settings);
    const setupBotResult = await runSetupBot(ctx, packageRelease, implProject, installation, setupBotSettings);

    installation = await systemRepo.updateResource<PackageInstallation>(
      clearErrorState({ ...installation, status: 'installed' })
    );

    await recordInstallAuditEvent(ctx, {
      packageRelease,
      installation,
      phase,
      skippedInstallBundle: skipInstallBundle,
      commissionedBots,
      secretsWritten,
      configHash,
    });

    // Prefer the setupBot's one-shot-credentials outcome; otherwise fall back to
    // the install-bundle batch response (legacy behavior) or the installation record.
    return [allOk, setupBotResult ?? installBundleResult ?? installation];
  } catch (err) {
    getLogger().error('Package install failed', { err, phase });
    const outcome = normalizeOperationOutcome(err);
    let failed = setErrorState(installation, phase, outcome.issue?.[0]?.details?.text ?? 'Package install failed');
    if (!secretsWritten) {
      // This attempt never wrote the secrets it claimed, so the package does not hold them.
      failed = withSecretNames(failed, ownedSecretNames);
    }
    await systemRepo.updateResource<PackageInstallation>(failed);
    await recordInstallAuditEvent(ctx, {
      packageRelease,
      installation,
      phase,
      skippedInstallBundle: skipInstallBundle,
      commissionedBots,
      secretsWritten,
      configHash,
      error: outcome,
    });
    return [outcome];
  }
}

/**
 * Records the install attempt as an `AuditEvent` in the installing project.
 *
 * The `PackageInstallation` alone cannot answer "what happened here": it is a
 * current-state record that this operation mutates in place, and a success clears
 * the error extensions a previous attempt set. So a package that installed only on
 * the third try, or that reached the setup bot and failed there, reads afterwards
 * exactly like one that installed cleanly the first time.
 *
 * Written for failures as well as successes, because a partially-applied install is
 * the case someone actually needs to reconstruct — which phase it reached, what it
 * commissioned, and whether the install bundle was replayed or resumed past.
 *
 * A failure to write the record never fails the install: the install already
 * happened, and turning an audit problem into an install problem would be worse
 * than the gap. It is logged at error level so the gap is not silent.
 * @param ctx - The authenticated request context of the installing admin.
 * @param details - What to record.
 * @param details.packageRelease - The release being installed.
 * @param details.installation - The installation record as it now stands.
 * @param details.phase - The phase reached (on failure, the phase that failed).
 * @param details.skippedInstallBundle - Whether this attempt resumed past the install bundle.
 * @param details.commissionedBots - Bots given a membership and deployed by this attempt.
 * @param details.secretsWritten - How many secret-flagged answers reached `Project.secret`.
 * @param details.configHash - Hash of the submitted settings, to correlate reconfigures.
 * @param details.error - Present when the install failed.
 */
async function recordInstallAuditEvent(
  ctx: AuthenticatedRequestContext,
  details: {
    packageRelease: WithId<PackageRelease>;
    installation: WithId<PackageInstallation>;
    phase: InstallErrorPhase;
    skippedInstallBundle: boolean;
    commissionedBots: string[];
    secretsWritten: number;
    configHash: string;
    error?: OperationOutcome;
  }
): Promise<void> {
  const { packageRelease, installation, phase, skippedInstallBundle, commissionedBots, configHash, error } = details;
  const { secretsWritten } = details;
  const releaseRef = packageRelease.identifier?.[0]?.value ?? getReferenceString(packageRelease);
  const detail = [
    `phase=${phase}`,
    `version=${packageRelease.version}`,
    `installBundle=${skippedInstallBundle ? 'resumed' : 'applied'}`,
    `commissionedBots=${commissionedBots.length}`,
    `secretsWritten=${secretsWritten}`,
    `configHash=${configHash}`,
    error ? `error=${error.issue?.[0]?.details?.text ?? 'unknown'}` : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  try {
    await ctx.systemRepo.createResource<AuditEvent>({
      resourceType: 'AuditEvent',
      meta: { project: ctx.project.id },
      type: {
        system: PackageInstallAuditSystem,
        code: 'package-install',
        display: 'Marketplace package install',
      },
      subtype: [{ system: PackageInstallAuditSystem, code: error ? 'install-failure' : 'install-success' }],
      action: 'C',
      recorded: new Date().toISOString(),
      outcome: error ? '8' : '0',
      outcomeDesc: `${releaseRef} ${error ? 'failed' : 'installed'}: ${detail}`,
      // `AuditEvent.source.observer` cannot reference a Project, and the project is
      // already recorded by `meta.project`, so name the recorder rather than
      // duplicating the agent.
      source: { observer: { display: 'Medplum server' } },
      agent: [{ who: ctx.membership.profile, requestor: true }],
      entity: [
        { what: createReference(packageRelease), name: 'package-release' },
        { what: createReference(installation), name: 'package-installation' },
        ...commissionedBots.map((reference) => ({ what: { reference }, name: 'commissioned-bot' })),
      ],
    });
  } catch (auditErr) {
    getLogger().error('Could not record package install AuditEvent', { err: auditErr, release: releaseRef });
  }
}

// The outcome of idempotent reconciliation: either respond immediately (no-op or
// 409), or proceed with an install attempt (optionally skipping the committed
// install bundle).
type ReconcileDecision = { respond: FhirResponse } | { skipInstallBundle: boolean };

// Decides how a re-invoke should proceed based on the existing PackageInstallation
// state (RFC §`$install` state-aware behavior).
//
// The version matters as much as the state. `existing` is found by package, not by
// version, so the record for an installed v1 is what a caller installing v2 hits.
// Reconciliation is about recovering or reconfiguring *this* install; moving between
// versions is `$upgrade`'s job, since it also has to run declared migrations and
// rewrite what the install bundle already wrote.
function planReconciliation(
  existing: WithId<PackageInstallation> | undefined,
  configHash: string,
  version: string,
  secretsStored: boolean
): ReconcileDecision {
  if (!existing) {
    return { skipInstallBundle: false };
  }
  const sameVersion = existing.version === version;
  // Set while a reconfigure of an installed version is in flight, or after it failed: the project still holds that
  // version, so moving to another one is still an upgrade.
  const installedVersion = getExtensionValue(existing, PackageInstallationInstalledVersionUrl);
  if (existing.status !== 'installed' && typeof installedVersion === 'string' && installedVersion !== version) {
    return {
      respond: [
        conflict(
          `Package is installed at version ${installedVersion}; installing ${version} is an upgrade, not an install`,
          'version-mismatch'
        ),
      ],
    };
  }
  switch (existing.status) {
    case 'installed':
      if (!sameVersion) {
        // Neither branch below is safe across versions: the config hash could match
        // and return `allOk` having applied nothing, and skipping the install bundle
        // would leave the record relabelled to a version whose Bundle never ran.
        return {
          respond: [
            conflict(
              `Package is already installed at version ${existing.version}; installing ${version} is an upgrade, not an install`,
              'version-mismatch'
            ),
          ],
        };
      }
      // No-op when nothing changed; otherwise refresh via the idempotent setupBot,
      // skipping the already-committed install bundle.
      return getExtensionValue(existing, PackageInstallationConfigHashUrl) === configHash && secretsStored
        ? { respond: [allOk, existing] }
        : { skipInstallBundle: true };
    case 'installing':
      // A recent record means another caller is in flight; a stale one crashed
      // mid-install and must redo the install bundle.
      return isRecentlyActive(existing)
        ? { respond: [conflict('Package installation already in progress', 'in-progress')] }
        : { skipInstallBundle: false };
    case 'error':
      // An `install-bundle` failure is either the Bundle transaction, which
      // committed nothing, or bot commissioning after it, which is idempotent —
      // so redoing the install-bundle phase is correct either way. Only resume
      // past it when the prior failure was in the setupBot, and only for the
      // same version: whatever the install bundle committed belongs to the old
      // one. A failed first install must stay recoverable by a newer release,
      // because `PackageInstallation` is read-only to project admins and they
      // have no way to clear it themselves; a failed reconfigure was refused above.
      return {
        skipInstallBundle: sameVersion && getExtensionValue(existing, PackageInstallationErrorPhaseUrl) === 'setup-bot',
      };
    default:
      // 'requested' or unknown → full install from scratch.
      return { skipInstallBundle: false };
  }
}

/**
 * Refuses a release built for another target than the one this server installs (`packageReleaseTarget`), so a
 * staging build, which points at staging services, cannot be installed on production.
 * @param packageRelease - The release being installed.
 */
function assertReleaseTarget(packageRelease: WithId<PackageRelease>): void {
  const expected = getConfig().packageReleaseTarget;
  if (!expected) {
    return;
  }
  const target = getExtensionValue(packageRelease, PackageReleaseTargetUrl);
  if (target !== expected) {
    throw new OperationOutcomeError(
      badRequest(
        `${getReferenceString(packageRelease)} was built for ${typeof target === 'string' ? target : 'no target'}; ` +
          `this server installs ${expected} releases`
      )
    );
  }
}

// Reads and parses the FHIR Bundle stored in the PackageRelease's Binary content, refusing one that is not the
// Bundle the release was published with.
async function readPackageBundle(systemRepo: FhirRepository, packageRelease: WithId<PackageRelease>): Promise<Bundle> {
  const binary = await systemRepo.readReference<Binary>({ reference: packageRelease.content.url });

  // `content.url` is caller-influenced data read with system privilege, so it has
  // to stay inside the project whose release the caller proved access to. Without
  // this, a catalog row could name any Binary on the server and $install would
  // fetch it — the caller's access check covers the PackageRelease, not its target.
  //
  // The release's own project has to come from a system read: `meta.project` is
  // stripped from the caller-scoped copy for anyone but a super admin.
  const release = await systemRepo.readResource<PackageRelease>('PackageRelease', packageRelease.id);
  if (binary.meta?.project !== release.meta?.project) {
    throw new OperationOutcomeError(
      badRequest(`Package release content ${packageRelease.content.url} does not belong to the release's project`)
    );
  }

  const stream = await getBinaryStorage().readBinary(binary);
  const json = await readStreamToString(stream);
  const expected = getExtensionValue(packageRelease, PackageReleaseInstallBundleDigestUrl);
  const actual = `sha256:${createHash('sha256').update(json).digest('hex')}`;
  if (expected !== actual) {
    throw new OperationOutcomeError(
      badRequest(
        expected
          ? `The install Bundle of ${getReferenceString(packageRelease)} is not the one it was published with`
          : `${getReferenceString(packageRelease)} has no install Bundle digest; it must be published again`
      )
    );
  }
  return JSON.parse(json) as Bundle;
}

interface InstallablePackage {
  packageRef: string;
  packageId: string;
}

/**
 * Resolves the release's `Package` and refuses one that may not be installed.
 *
 * The caller proved access to the release; the package is read as system, but only
 * from the release's own catalog project. Only an `active` package installs, and it
 * must carry the package id its install tag uses, since that tag is how the install
 * recognizes the resources it owns.
 * @param systemRepo - System repository.
 * @param packageRelease - The release being installed.
 * @returns The package's reference string and its package id.
 */
async function resolveInstallablePackage(
  systemRepo: FhirRepository,
  packageRelease: WithId<PackageRelease>
): Promise<InstallablePackage> {
  if (!packageRelease.package?.reference) {
    throw new OperationOutcomeError(badRequest(`${getReferenceString(packageRelease)} names no Package`));
  }
  const pkg = await systemRepo.readReference<Package>(packageRelease.package);
  const packageRef = getReferenceString(pkg);
  // From a system read, as in `readPackageBundle`: the caller's copy carries no `meta.project`.
  const release = await systemRepo.readResource<PackageRelease>('PackageRelease', packageRelease.id);
  if (pkg.meta?.project !== release.meta?.project) {
    throw new OperationOutcomeError(
      badRequest(`${getReferenceString(packageRelease)} names ${packageRef}, which is outside its catalog project`)
    );
  }
  if (pkg.status !== 'active') {
    throw new OperationOutcomeError(
      badRequest(`${packageRef} is ${pkg.status ?? 'without a status'}; only an active package can be installed`)
    );
  }
  const packageId = pkg.identifier?.find((identifier) => identifier.system === PackageIdentifierSystem)?.value;
  if (!packageId) {
    throw new OperationOutcomeError(badRequest(`${packageRef} has no ${PackageIdentifierSystem} identifier`));
  }
  return { packageRef, packageId };
}

// Install-bundle phase: apply the declarative Bundle into the calling project.
async function applyInstallBundle(
  req: FhirRequest,
  repo: FhirRepository,
  router: FhirRouter,
  bundle: Bundle,
  packageRelease: PackageRelease,
  packageId: string,
  implProject: WithId<Project> | undefined
): Promise<Bundle> {
  const { membership, project, systemRepo } = getAuthenticatedContext();
  getLogger().info('Installing package', {
    profile: membership.profile,
    package: packageRelease.package,
    version: packageRelease.version,
  });
  const result = await processBatch(
    req,
    repo,
    router,
    await resolveConditionalEntries(
      repo,
      project.id,
      packageId,
      await resolveOperationImplementations(systemRepo, bundle, implProject)
    )
  );
  validateBatchResponse(result);
  return result;
}

/**
 * Rewrites the conditional entries of an install Bundle into unconditional ones.
 *
 * Install Bundles are written as conditional upserts (`PUT <Type>?<query>`) because
 * an install must be re-runnable. That makes the whole transaction serializable,
 * which caps it at `maxSerializableTransactionEntries` entries — a limit packages
 * outgrow as they ship more bots, and one that cannot keep being raised without
 * enlarging the worst-case serializable transaction for every other caller.
 *
 * Resolving the queries up front removes the need for that isolation while keeping
 * the install atomic: the Bundle still applies as a single transaction, just an
 * ordinary one. Two properties of install Bundles make this safe. They are
 * independent — no `fullUrl`s and no intra-Bundle references, since generated
 * resources bind to their bots by logical identifier — and `$install` already
 * excludes concurrent installs of the same package by rejecting a second attempt
 * while one is `in-progress`, which is the writer that serializable isolation
 * would otherwise be guarding against.
 *
 * Every conditional is matched against the installing project only. The caller's
 * searches also cover the projects it links to, the package's impl project among
 * them, and a match there would point the install at another project's resource.
 * `ifNoneExist` creates are left for `processBatch` to resolve, with the same scope
 * added to their query. Search filters combine with AND, so a `_project` already in
 * the author's query can only narrow the match further.
 *
 * A `PUT` that matches a resource this package did not install is refused rather
 * than applied: the match could be the customer's own resource, or another
 * package's, which a prefix match on `name` or a reused identifier would otherwise
 * overwrite. Every written resource carries the package's install tag, which is
 * how a later install of the same package recognizes it, and no other `meta`
 * than its profiles and tags. An update keeps what the project set since the last
 * install (see `keepProjectSettings`).
 *
 * @param repo - The FHIR repository of the calling project.
 * @param projectId - The installing project.
 * @param packageId - The package being installed, as its install tag names it.
 * @param bundle - The install Bundle as published, already checked by `validateInstallBundle`.
 * @returns An equivalent Bundle whose `PUT` entries carry no search queries.
 */
async function resolveConditionalEntries(
  repo: FhirRepository,
  projectId: string,
  packageId: string,
  bundle: Bundle
): Promise<Bundle> {
  const scope = `_project=${projectId}`;
  const entries: BundleEntry[] = [];
  for (const entry of bundle.entry ?? []) {
    const request = entry.request as BundleEntryRequest;
    const resource = withInstallMeta(entry.resource as Resource, packageId);
    if (request.method === 'POST') {
      const ifNoneExist = request.ifNoneExist ? `${request.ifNoneExist}&${scope}` : undefined;
      const created = keepProjectSettings(resource, undefined);
      entries.push({ ...entry, resource: created, request: { ...request, ifNoneExist } });
      continue;
    }

    const searchRequest = parseSearchRequest(`${request.url}&${scope}`);
    searchRequest.count = 2;
    searchRequest.offset = 0;
    searchRequest.sortRules = undefined;
    const [match, duplicate] = await repo.searchResources(searchRequest);
    if (duplicate) {
      throw new OperationOutcomeError(badRequest(`Conditional PUT matched multiple resources: ${request.url}`));
    }

    if (match) {
      if (!hasInstallTag(match, packageId)) {
        throw new OperationOutcomeError(
          conflict(
            `Install would overwrite ${getReferenceString(match)}, which package ${packageId} did not install ` +
              `(matched by ${request.url})`
          )
        );
      }
      entries.push({
        ...entry,
        resource: { ...keepProjectSettings(resource, match), id: match.id },
        request: { method: 'PUT', url: `${searchRequest.resourceType}/${match.id}` },
      });
    } else {
      // Create, not create-by-id: assigning the id would require the privileged
      // id-assignment path, which the installing project admin does not have.
      const { id: _id, ...created } = keepProjectSettings(resource, undefined);
      entries.push({
        ...entry,
        resource: created,
        request: { method: 'POST', url: searchRequest.resourceType },
      });
    }
  }
  return { ...bundle, entry: entries };
}

/**
 * Carries over what the installing project, not the package, decides about an installed resource: a client's
 * credentials and sign-in settings, and whether a bot can be called without signing in.
 * @param resource - The resource as the package ships it.
 * @param existing - The one an earlier install wrote, if any.
 * @returns The resource to write.
 */
function keepProjectSettings(resource: Resource, existing: Resource | undefined): Resource {
  if (resource.resourceType === 'ClientApplication') {
    return { ...(existing as ClientApplication | undefined), ...resource };
  }
  if (resource.resourceType === 'Bot') {
    return { ...resource, publicWebhook: (existing as Bot | undefined)?.publicWebhook };
  }
  return resource;
}

/**
 * Refuses an install Bundle that does more than create or update ordinary resources.
 *
 * The Bundle is applied with the installing admin's full rights, and its author is
 * whoever publishes the package, so this is the server's only say over what an
 * install writes. Allowed: `POST <Type>` (optionally with `ifNoneExist`) and
 * `PUT <Type>?<query>`. Refused: any other method or URL form, the project's own
 * configuration and identity types, a resource tagged as another package's, a
 * `ClientApplication` with sign-in settings, without a name of its own or for a bot the
 * Bundle does not ship, and `ifNoneExist` on a `Bot` or `ClientApplication`. A conditional create that matches
 * returns the project's own resource, which `$install` would then commission.
 * @param bundle - The install Bundle as published.
 * @param packageId - The package being installed.
 */
function validateInstallBundle(bundle: Bundle, packageId: string): void {
  const clientNames = new Set<string>();
  for (const [index, entry] of (bundle.entry ?? []).entries()) {
    const { request, resource } = entry;
    const where = `Install Bundle entry ${index}`;
    if (!request?.url || !resource) {
      throw new OperationOutcomeError(badRequest(`${where} must carry both a resource and a request`));
    }
    const queryStart = request.url.indexOf('?');
    const path = queryStart >= 0 ? request.url.slice(0, queryStart) : request.url;
    const allowed =
      path === resource.resourceType &&
      ((request.method === 'POST' && queryStart < 0) || (request.method === 'PUT' && queryStart > 0));
    if (!allowed) {
      throw new OperationOutcomeError(
        badRequest(
          `${where}: ${request.method} ${request.url} is not allowed; an install may only create ` +
            `(POST ${resource.resourceType}) or conditionally update (PUT ${resource.resourceType}?<query>)`
        )
      );
    }
    if (deniedInstallResourceTypes.has(resource.resourceType)) {
      throw new OperationOutcomeError(badRequest(`${where}: an install may not write ${resource.resourceType}`));
    }
    const foreign = resource.meta?.tag?.find((tag) => tag.system === PackageInstallTagSystem && tag.code !== packageId);
    if (foreign) {
      throw new OperationOutcomeError(
        badRequest(`${where} is tagged as installed by package ${foreign.code}, not ${packageId}`)
      );
    }
    if (request.ifNoneExist && (resource.resourceType === 'Bot' || resource.resourceType === 'ClientApplication')) {
      throw new OperationOutcomeError(
        badRequest(
          `${where}: an install may not use ifNoneExist for a ${resource.resourceType}; ` +
            `use PUT ${resource.resourceType}?<query>`
        )
      );
    }
    if (resource.resourceType === 'ClientApplication') {
      // A client's access policy is named for it, so two clients with one name would share theirs.
      if (!resource.name || clientNames.has(resource.name)) {
        throw new OperationOutcomeError(badRequest(`${where}: a ClientApplication must have a name of its own`));
      }
      clientNames.add(resource.name);
      validateInstallClient(resource, bundle, where);
    }
  }
}

function validateInstallClient(client: ClientApplication, bundle: Bundle, where: string): void {
  const refused = Object.keys(client).filter((field) => !allowedClientFields.has(field));
  for (const extension of client.extension ?? []) {
    if (extension.url !== ClientApplicationWebhookBotUrl) {
      refused.push(`extension ${extension.url}`);
    }
  }
  if (refused.length > 0) {
    throw new OperationOutcomeError(
      badRequest(`${where}: an install may not set ${refused.join(', ')} on a ClientApplication`)
    );
  }
  for (const identifier of getClientBotIdentifiers(client)) {
    const bot = (bundle.entry ?? []).find((e) => isBotWithIdentifier(e.resource, identifier))?.resource as
      Bot | undefined;
    if (bot?.runAsUser !== false) {
      throw new OperationOutcomeError(
        badRequest(`${where}: ${identifier.value ?? 'an unnamed bot'} is not a webhook bot in this install Bundle`)
      );
    }
  }
}

// Returns the identifiers of the webhook bots a bundled client is for.
function getClientBotIdentifiers(client: ClientApplication): Identifier[] {
  const identifiers: Identifier[] = [];
  for (const extension of client.extension ?? []) {
    if (extension.url === ClientApplicationWebhookBotUrl) {
      identifiers.push(extension.valueIdentifier ?? {});
    }
  }
  return identifiers;
}

function isBotWithIdentifier(resource: Resource | undefined, { system, value }: Identifier): boolean {
  return (
    isResource<Bot>(resource, 'Bot') &&
    !!system &&
    !!value &&
    !!resource.identifier?.some((i) => i.system === system && i.value === value)
  );
}

function hasInstallTag(resource: Resource, packageId: string): boolean {
  return !!resource.meta?.tag?.some((tag) => tag.system === PackageInstallTagSystem && tag.code === packageId);
}

// Every bot and client is checked before it is given access, however its entry was matched.
function assertInstalled(resource: Resource, packageId: string): void {
  if (!hasInstallTag(resource, packageId)) {
    throw new OperationOutcomeError(
      conflict(`${getReferenceString(resource)} was not installed by package ${packageId}`)
    );
  }
}

// Rebuilds `meta` from the profiles and tags, plus this package's install tag. The rest of `meta` (accounts,
// compartments, security labels) decides who can see a resource, which is not the package's to set.
function withInstallMeta(resource: Resource, packageId: string): Resource {
  const tag = (resource.meta?.tag ?? []).filter((t) => t.system !== PackageInstallTagSystem);
  tag.push({ system: PackageInstallTagSystem, code: packageId });
  return { ...resource, meta: { profile: resource.meta?.profile, tag } };
}

/**
 * Points each `OperationDefinition` in an install Bundle at its implementing bot in the release's impl project.
 *
 * The publisher names the bot by identifier, because its id is only known once deployed, and leaves the Bundle as
 * built so it still matches the release's artifact digest. Custom operations dispatch only on a literal
 * `Bot/<id>`, so it is resolved here. A literal reference is accepted only to a bot in the impl project: anything
 * else would let a package route its operation to a bot it does not own.
 * @param systemRepo - System repository.
 * @param bundle - The install Bundle as published.
 * @param implProject - The release's verified impl project, if any.
 * @returns The Bundle with every implementation reference resolved.
 */
async function resolveOperationImplementations(
  systemRepo: FhirRepository,
  bundle: Bundle,
  implProject: WithId<Project> | undefined
): Promise<Bundle> {
  const entries: BundleEntry[] = [];
  for (const [index, entry] of (bundle.entry ?? []).entries()) {
    const resource = entry.resource;
    if (resource?.resourceType !== 'OperationDefinition' || !getExtension(resource, OperationImplementationUrl)) {
      entries.push(entry);
      continue;
    }
    const where = `Install Bundle entry ${index} (OperationDefinition ${resource.code})`;
    const extension: Extension[] = [];
    for (const ext of resource.extension ?? []) {
      extension.push(
        ext.url === OperationImplementationUrl
          ? {
              url: ext.url,
              valueReference: await resolveImplementationBot(systemRepo, ext.valueReference, implProject, where),
            }
          : ext
      );
    }
    entries.push({ ...entry, resource: { ...resource, extension } });
  }
  return { ...bundle, entry: entries };
}

async function resolveImplementationBot(
  systemRepo: FhirRepository,
  reference: Reference | undefined,
  implProject: WithId<Project> | undefined,
  where: string
): Promise<Reference> {
  if (!implProject) {
    throw new OperationOutcomeError(badRequest(`${where} names a bot, but the release has no impl project`));
  }
  if (reference?.reference) {
    const bot = reference.reference.startsWith('Bot/')
      ? await systemRepo.readReference<Bot>(reference as Reference<Bot>).catch(() => undefined)
      : undefined;
    if (bot?.meta?.project !== implProject.id) {
      throw new OperationOutcomeError(
        badRequest(`${where}: ${reference.reference} is not a bot in the release's impl project`)
      );
    }
    return { reference: getReferenceString(bot) };
  }
  const { system, value } = reference?.identifier ?? {};
  if (!system || !value) {
    throw new OperationOutcomeError(badRequest(`${where} names its bot by neither reference nor identifier`));
  }
  const [bot, duplicate] = await systemRepo.searchResources<Bot>({
    resourceType: 'Bot',
    filters: [
      { code: 'identifier', operator: Operator.EQUALS, value: `${system}|${value}` },
      { code: '_project', operator: Operator.EQUALS, value: implProject.id },
    ],
    count: 2,
  });
  if (!bot || duplicate) {
    throw new OperationOutcomeError(
      badRequest(`${where}: ${duplicate ? 'more than one bot' : 'no bot'} in the impl project has identifier ${value}`)
    );
  }
  return { reference: getReferenceString(bot), identifier: { system, value } };
}

/**
 * Commissions every Bot the install Bundle just wrote: gives it a
 * `ProjectMembership` to execute under, and deploys its code to the bot runtime.
 *
 * A Bundle can only describe resources, so an installed Bot arrives as a row
 * carrying `code` and nothing else. `Bot/$init` performs both of these steps for
 * an interactively created bot, and an installed bot had nobody to perform them:
 * `$install` reported success while every proxy it wrote was unexecutable, the
 * runtime failing with "function not found" on first call. That is the whole gap
 * between "the install Bundle applied" and "the package works", so it belongs in
 * the operation rather than in each package's setup hook.
 *
 * Runs after the install-bundle phase commits, and is idempotent for the same
 * reasons that phase is: the membership is created only when absent, and a
 * deploy overwrites whatever the last one left. A re-installed Bundle in fact
 * requires the redeploy, since its conditional `PUT` replaces the Bot row and
 * drops the `executableCode` the previous deploy attached.
 * @param ctx - The authenticated request context of the installing admin.
 * @param installBundleResult - The install-bundle batch response, whose entries carry the written resources.
 * @param packageId - The package being installed.
 * @param botPolicies - The access policies the release declares for its bots.
 * @returns References to the bots commissioned, for the install audit record.
 */
async function commissionInstalledBots(
  ctx: AuthenticatedRequestContext,
  installBundleResult: Bundle,
  packageId: string,
  botPolicies: BotAccessPolicyDeclaration[]
): Promise<string[]> {
  const commissioned: string[] = [];
  for (const entry of installBundleResult.entry ?? []) {
    const written = entry.resource;
    if (!isResource(written, 'Bot') || !written.id) {
      continue;
    }

    // Re-read as system: `deployBot` resolves the bot's project from `meta.project`
    // to check the `bots` feature, and a project admin's own read does not
    // necessarily carry it (same rationale as `Bot/$init`).
    const bot = await ctx.systemRepo.readResource<Bot>('Bot', written.id);
    assertInstalled(bot, packageId);
    await ensureBotMembership(ctx, bot, packageId, botPolicies);
    commissioned.push(getReferenceString(bot));

    if (!bot.code) {
      // Nothing to deploy. A Bundle entry with no `code` is a declaration the
      // package expects to be satisfied some other way, not a broken bot.
      continue;
    }

    try {
      const { warnings } = await deployBot(ctx.repo, bot, bot.code, 'index.js');
      for (const warning of warnings) {
        getLogger().warn('Package install deployed a bot with warnings', {
          bot: getReferenceString(bot),
          warning,
        });
      }
    } catch (err) {
      // Named, because the generic deploy errors ("Bots not enabled") give no
      // indication of which bot or that an install was what tripped over it.
      throw new OperationOutcomeError(
        badRequest(`Could not deploy installed bot ${getReferenceString(bot)}: ${normalizeErrorString(err)}`)
      );
    }
  }
  return commissioned;
}

/**
 * Gives an installed bot the `ProjectMembership` it needs, with the access policy it should have.
 *
 * A `runAsUser: false` bot, such as a webhook proxy, has no identity to execute under without one. It gets the
 * policy the release declares for it, or else the project's default Bot policy, as `Bot/$init` gives one. A
 * `runAsUser: true` bot runs as its caller and gets none: a membership would let it run under its own identity from
 * a subscription or cron, so one an earlier install made is removed when a release flips the bot.
 *
 * Only memberships this package's installs created, which carry its install tag, are changed. One the project made
 * for the bot itself is the project's to manage.
 * @param ctx - The authenticated request context of the installing admin.
 * @param bot - The installed bot.
 * @param packageId - The package being installed.
 * @param botPolicies - The access policies the release declares for its bots.
 */
async function ensureBotMembership(
  ctx: AuthenticatedRequestContext,
  bot: WithId<Bot>,
  packageId: string,
  botPolicies: BotAccessPolicyDeclaration[]
): Promise<void> {
  const profile = createReference(bot);
  const membership = await findProjectMembership(ctx.project.id, profile);
  const installed = !!membership && hasInstallTag(membership, packageId);
  if (bot.runAsUser) {
    if (installed) {
      await ctx.systemRepo.deleteResource('ProjectMembership', membership.id);
    }
    return;
  }
  if (membership && !installed) {
    return;
  }

  const declared = botPolicies.find((d) =>
    bot.identifier?.some((i) => i.system === d.bot.system && i.value === d.bot.value)
  );
  const accessPolicy = declared
    ? createReference(await upsertInstalledPolicy(ctx, packageId, `bot ${declared.bot.value}`, declared.policy))
    : getDefaultAccessPolicy(ctx.project, 'Bot');
  await upsertInstalledMembership(ctx, packageId, profile, membership, accessPolicy);
}

// Creates the membership of a bot or client this package installed, or moves the one it has to `accessPolicy`.
async function upsertInstalledMembership(
  ctx: AuthenticatedRequestContext,
  packageId: string,
  profile: Reference<Bot> | Reference<ClientApplication>,
  existing: WithId<ProjectMembership> | undefined,
  accessPolicy: Reference<AccessPolicy> | undefined
): Promise<void> {
  if (existing) {
    if (existing.accessPolicy?.reference !== accessPolicy?.reference) {
      await ctx.systemRepo.updateResource<ProjectMembership>({ ...existing, accessPolicy });
    }
    return;
  }
  await ctx.systemRepo.createResource<ProjectMembership>({
    resourceType: 'ProjectMembership',
    meta: { project: ctx.project.id, tag: [{ system: PackageInstallTagSystem, code: packageId }] },
    project: createReference(ctx.project),
    user: profile,
    profile,
    accessPolicy,
  });
}

/**
 * Finishes every ClientApplication the install Bundle wrote for its webhook bots, so that an admin only has to copy
 * its id and secret to the vendor.
 *
 * Each gets a secret, kept across re-installs, and a membership whose access policy lets it read, and so execute, the
 * webhook bots it is for and nothing else. As with bots, a membership the project made itself is left alone. Only the
 * admin sees the secret, on the ClientApplication: package code cannot read it.
 * @param ctx - The authenticated request context of the installing admin.
 * @param installBundleResult - The install-bundle batch response, whose entries carry the written resources.
 * @param packageId - The package being installed.
 */
async function commissionInstalledClients(
  ctx: AuthenticatedRequestContext,
  installBundleResult: Bundle,
  packageId: string
): Promise<void> {
  const written = (installBundleResult.entry ?? []).map((entry) => entry.resource);
  for (const resource of written) {
    if (!isResource<ClientApplication>(resource, 'ClientApplication') || !resource.id) {
      continue;
    }
    const client = await ctx.systemRepo.readResource<ClientApplication>('ClientApplication', resource.id);
    assertInstalled(client, packageId);
    if (!client.secret) {
      await ctx.systemRepo.updateResource<ClientApplication>({ ...client, secret: generateSecret(32) });
    }

    const profile = createReference(client);
    const membership = await findProjectMembership(ctx.project.id, profile);
    if (membership && !hasInstallTag(membership, packageId)) {
      continue;
    }
    const policy: AccessPolicy = { resourceType: 'AccessPolicy', resource: [] };
    for (const identifier of getClientBotIdentifiers(client)) {
      const bot = written.find((r) => isBotWithIdentifier(r, identifier));
      if (!bot) {
        continue;
      }
      assertInstalled(bot, packageId);
      policy.resource?.push({
        resourceType: 'Bot',
        criteria: `Bot?_id=${bot.id}`,
        interaction: ['read', 'search'],
        hiddenFields: ['code', 'sourceCode', 'executableCode'],
      });
    }
    if (!policy.resource?.length) {
      continue;
    }
    const defaultRef = getDefaultAccessPolicy(ctx.project, 'ClientApplication');
    if (defaultRef) {
      policy.ipAccessRule = (await ctx.systemRepo.readReference<AccessPolicy>(defaultRef)).ipAccessRule;
    }
    const accessPolicy = await upsertInstalledPolicy(ctx, packageId, `client ${client.name}`, policy);
    await upsertInstalledMembership(ctx, packageId, profile, membership, createReference(accessPolicy));
  }
}

/** An access policy a release declares for one of its bots, as `$install` will write it. */
interface BotAccessPolicyDeclaration {
  bot: Identifier;
  policy: AccessPolicy;
}

/**
 * Reads the access policies a release declares for its bots (see {@link PackageReleaseBotAccessPolicyUrl}), and
 * refuses any that would give a bot more than the project would otherwise give it.
 *
 * Each policy lists concrete resource types, none of the project's configuration or identity types, and no write
 * access to `Bot`, which would let a bot rewrite other bots. It must allow searching `Bot`: these bots delegate to a
 * bot in the impl project, which they look up by identifier under this policy. When the project has a default Bot
 * policy, every declared entry must also be within an entry of that policy, and keeps that entry's compartment and
 * write constraints; the policy keeps the default's compartment and IP rules.
 * @param systemRepo - System repository.
 * @param project - The installing project.
 * @param packageRelease - The release being installed.
 * @returns The declared policies, ready to write.
 */
async function readBotAccessPolicies(
  systemRepo: FhirRepository,
  project: WithId<Project>,
  packageRelease: PackageRelease
): Promise<BotAccessPolicyDeclaration[]> {
  const declarations: BotAccessPolicyDeclaration[] = [];
  for (const extension of packageRelease.extension ?? []) {
    if (extension.url !== PackageReleaseBotAccessPolicyUrl) {
      continue;
    }
    const bot = getExtensionValue(extension, 'bot') as Identifier | undefined;
    const policyRef = getExtensionValue(extension, 'policy') as Reference | undefined;
    const contained = packageRelease.contained?.find(
      (r) => r.resourceType === 'AccessPolicy' && `#${r.id}` === policyRef?.reference
    ) as AccessPolicy | undefined;
    if (!bot?.system || !bot.value || !contained?.resource?.length) {
      throw new OperationOutcomeError(
        badRequest(`${getReferenceString(packageRelease)} has a bot access policy without a bot or a policy`)
      );
    }
    const where = `The access policy declared for bot ${bot.value}`;
    for (const entry of contained.resource) {
      if (entry.resourceType === '*' || deniedInstallResourceTypes.has(entry.resourceType)) {
        throw new OperationOutcomeError(badRequest(`${where} may not grant ${entry.resourceType}`));
      }
      if (entry.resourceType === 'Bot' && entryInteractions(entry).some((i) => !READ_INTERACTIONS.includes(i))) {
        throw new OperationOutcomeError(badRequest(`${where} may only read Bot`));
      }
    }
    if (!contained.resource.some((r) => r.resourceType === 'Bot' && entryInteractions(r).includes('search'))) {
      throw new OperationOutcomeError(
        badRequest(`${where} must allow search on Bot, or the bot cannot find the bot it delegates to`)
      );
    }
    declarations.push({
      bot: { system: bot.system, value: bot.value },
      policy: { resourceType: 'AccessPolicy', resource: contained.resource.map(copyPolicyEntry) },
    });
  }

  const defaultRef = declarations.length ? getDefaultAccessPolicy(project, 'Bot') : undefined;
  if (defaultRef) {
    const defaultPolicy = await systemRepo.readReference<AccessPolicy>(defaultRef);
    for (const { bot, policy } of declarations) {
      policy.resource = policy.resource?.map((entry) => {
        const allowed = defaultPolicy.resource?.find((candidate) => isEntryWithin(entry, candidate));
        if (!allowed) {
          throw new OperationOutcomeError(
            badRequest(
              `The access policy declared for bot ${bot.value} grants ${entry.resourceType} beyond this project's ` +
                'default Bot access policy'
            )
          );
        }
        return withEntryLimits(entry, allowed);
      });
      policy.compartment = defaultPolicy.compartment;
      policy.ipAccessRule = defaultPolicy.ipAccessRule;
    }
  }
  return declarations;
}

const READ_INTERACTIONS: readonly string[] = readInteractions;

// The resource-policy elements a release may declare; anything else in the published entry is dropped.
function copyPolicyEntry(entry: AccessPolicyResource): AccessPolicyResource {
  const { resourceType, readonly, interaction, criteria, hiddenFields, readonlyFields } = entry;
  return { resourceType, readonly, interaction, criteria, hiddenFields, readonlyFields };
}

// The interactions a resource policy entry allows, as core's access check reads it: `readonly` counts only when
// `interaction` is absent, and an empty `interaction` allows nothing.
function entryInteractions(entry: AccessPolicyResource): string[] {
  if (entry.interaction) {
    return entry.interaction;
  }
  return entry.readonly ? [...READ_INTERACTIONS] : [...READ_INTERACTIONS, 'create', 'update', 'delete'];
}

// The elements of a default policy entry `isEntryWithin` accounts for. An entry with anything else limits access in a
// way the check does not model, so no declared entry counts as within it.
const MODELED_ENTRY_FIELDS = new Set([
  'id',
  'extension',
  'resourceType',
  'readonly',
  'interaction',
  'criteria',
  'hiddenFields',
  'readonlyFields',
  'compartment',
  'writeConstraint',
]);

// Whether a declared entry allows nothing that `allowed` does not: the same type (or `allowed` covers every type),
// no other interactions, the same criteria if `allowed` has any, and at least its hidden and read-only fields.
// `allowed`'s compartment and write constraints are not compared: `withEntryLimits` carries them over.
function isEntryWithin(entry: AccessPolicyResource, allowed: AccessPolicyResource): boolean {
  const allowedInteractions = entryInteractions(allowed);
  return (
    Object.keys(allowed).every((key) => MODELED_ENTRY_FIELDS.has(key)) &&
    (allowed.resourceType === entry.resourceType || allowed.resourceType === '*') &&
    entryInteractions(entry).every((i) => allowedInteractions.includes(i)) &&
    (!allowed.criteria || allowed.criteria === entry.criteria) &&
    (allowed.hiddenFields ?? []).every((f) => entry.hiddenFields?.includes(f)) &&
    (allowed.readonlyFields ?? []).every((f) => entry.readonlyFields?.includes(f))
  );
}

// Returns a declared entry limited to the compartment and write constraints of the default entry it is within.
function withEntryLimits(entry: AccessPolicyResource, allowed: AccessPolicyResource): AccessPolicyResource {
  const limited = { ...entry };
  if (allowed.compartment) {
    limited.compartment = allowed.compartment;
  }
  if (allowed.writeConstraint) {
    limited.writeConstraint = allowed.writeConstraint;
  }
  return limited;
}

/**
 * Writes the access policy of an installed bot or client into the installing project, tagged as this package's
 * and named for what it is for, updating the one an earlier install wrote.
 * @param ctx - The authenticated request context of the installing admin.
 * @param packageId - The package being installed.
 * @param usedBy - The bot or client the policy is for.
 * @param content - The policy.
 * @returns The policy as written.
 */
async function upsertInstalledPolicy(
  ctx: AuthenticatedRequestContext,
  packageId: string,
  usedBy: string,
  content: AccessPolicy
): Promise<WithId<AccessPolicy>> {
  const name = `${packageId}: ${usedBy}`;
  const tag = { system: PackageInstallTagSystem, code: packageId };
  const existing = await ctx.systemRepo.searchOne<AccessPolicy>({
    resourceType: 'AccessPolicy',
    filters: [
      { code: '_project', operator: Operator.EQUALS, value: ctx.project.id },
      { code: '_tag', operator: Operator.EQUALS, value: `${tag.system}|${tag.code}` },
      { code: 'name', operator: Operator.EXACT, value: name },
    ],
  });
  const policy: AccessPolicy = { ...content, meta: { project: ctx.project.id, tag: [tag] }, name };
  return existing
    ? ctx.systemRepo.updateResource<AccessPolicy>({ ...policy, id: existing.id })
    : ctx.systemRepo.createResource<AccessPolicy>(policy);
}

/**
 * Writes the secret-flagged install answers to `Project.secret`.
 *
 * The config `Questionnaire` marks which answers are secrets; everything else stays
 * in memory and is handed to the setup bot. Upserted by name rather than appended,
 * so rotating a value on a re-install replaces it instead of leaving two entries
 * under the same name with the stale one first.
 *
 * Written with `systemRepo` even though a project admin may edit `Project.secret`
 * themselves. The project-admin policy hides `superAdmin`, `systemSecret`, and
 * `strictMode` on the own-project entry, so a read-modify-write through the caller's
 * repo risks writing the project back without them. The operation has already
 * required the caller to be a project admin, which is the authorization; this is
 * only about not truncating the resource. Same reason
 * `linkImplProject` uses it.
 *
 * `Project.secret` is a single flat namespace shared with the platform, and names are not namespaced per package.
 * `assertSecretsUnclaimed` has already refused any name another package holds, or that was set before this package
 * wrote it. The latter is checked again here, against the version being written, because the customer may have set it
 * since.
 *
 * Values are never logged, and only the count reaches the audit record.
 * @param systemRepo - System repository.
 * @param project - The installing project.
 * @param secretNames - The secret names the release's config Questionnaire declares.
 * @param ownedNames - The secret names the package held before this install.
 * @param settings - The validated install answers.
 * @returns How many secrets were written.
 */
async function writePackageSecrets(
  systemRepo: FhirRepository,
  project: WithId<Project>,
  secretNames: string[],
  ownedNames: string[],
  settings: InstallSettings
): Promise<number> {
  const incoming = secretNames
    .filter((linkId) => settings[linkId] !== undefined)
    .map((linkId) => toProjectSetting(linkId, settings[linkId]));
  if (incoming.length === 0) {
    return 0;
  }

  await updateProject(systemRepo, project.id, (current) => {
    const merged = [...(current.secret ?? [])];
    for (const setting of incoming) {
      const existing = merged.findIndex((s) => s.name === setting.name);
      if (existing < 0) {
        merged.push(setting);
      } else if (ownedNames.includes(setting.name)) {
        merged[existing] = setting;
      } else {
        throw secretAlreadySet([setting.name]);
      }
    }
    return { ...current, secret: merged };
  });
  return incoming.length;
}

/**
 * Changes the installing project without losing an update made at the same time, such as another package's install
 * adding its own secret or link: the write applies only to the version that was read, and is otherwise tried again.
 * @param systemRepo - System repository.
 * @param projectId - The installing project.
 * @param change - Returns the project to write, or undefined to leave it as it is. May run more than once.
 */
async function updateProject(
  systemRepo: FhirRepository,
  projectId: string,
  change: (current: WithId<Project>) => WithId<Project> | undefined
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const current = await systemRepo.readResource<Project>('Project', projectId);
    const updated = change(current);
    if (!updated) {
      return;
    }
    try {
      await systemRepo.updateResource<Project>(updated, { ifMatch: current.meta?.versionId });
      return;
    } catch (err) {
      if (attempt >= MAX_PROJECT_UPDATE_ATTEMPTS || !isPreconditionFailed(err)) {
        throw err;
      }
    }
  }
}

const MAX_PROJECT_UPDATE_ATTEMPTS = 5;

function isPreconditionFailed(err: unknown): boolean {
  return err instanceof OperationOutcomeError && err.outcome.id === preconditionFailed.id;
}

function secretAlreadySet(names: string[]): OperationOutcomeError {
  return new OperationOutcomeError(
    conflict(
      `Secret ${names.join(', ')} is already set in this project; a package can only set a secret ` +
        'that does not exist yet'
    )
  );
}

// Returns the install answers minus those the config Questionnaire flags as secrets.
function withoutSecretSettings(questionnaire: Questionnaire | undefined, settings: InstallSettings): InstallSettings {
  const secretLinkIds = getSecretLinkIds(questionnaire);
  return Object.fromEntries(Object.entries(settings).filter(([linkId]) => !secretLinkIds.includes(linkId)));
}

// Returns the linkIds the config Questionnaire flags as secrets, which are also their secret names.
function getSecretLinkIds(questionnaire: Questionnaire | undefined): string[] {
  const secretLinkIds: string[] = [];
  collectSecretLinkIds(questionnaire?.item, secretLinkIds);
  return secretLinkIds;
}

/**
 * Refuses a package id or secret name this package may not use in the project.
 *
 * Install tags carry the package id, so a second package with the same id, from another catalog, would take over the
 * first one's resources.
 *
 * A package's bots see the secrets `$install` wrote for it, and a later install writes over them, so a name is the
 * package's only if no other package's installation holds it and it was not already set before this package first
 * wrote it. Otherwise a package could read or replace another package's credential, or one the customer set.
 * @param systemRepo - System repository.
 * @param project - The installing project.
 * @param pkg - The package being installed.
 * @param secretNames - The secret names this install will write.
 */
async function assertClaimsAvailable(
  systemRepo: FhirRepository,
  project: WithId<Project>,
  pkg: InstallablePackage,
  secretNames: string[]
): Promise<void> {
  const installations = await searchProjectInstallations(systemRepo, project.id);
  assertNoOtherClaims(installations, pkg, secretNames);
  if (secretNames.length === 0) {
    return;
  }

  const ownedBefore = new Set(
    installations.filter((i) => i.package?.reference === pkg.packageRef).flatMap(getInstallationSecretNames)
  );
  const current = await systemRepo.readResource<Project>('Project', project.id);
  const alreadySet = secretNames.filter(
    (name) => !ownedBefore.has(name) && current.secret?.some((setting) => setting.name === name)
  );
  if (alreadySet.length > 0) {
    throw secretAlreadySet(alreadySet);
  }
}

// Refuses a package id or secret name that another package's installation holds.
function assertNoOtherClaims(
  installations: PackageInstallation[],
  { packageRef, packageId }: InstallablePackage,
  secretNames: string[]
): void {
  for (const installation of installations) {
    if (installation.package?.reference === packageRef) {
      continue;
    }
    if (installation.identifier?.some((i) => i.system === PackageIdentifierSystem && i.value === packageId)) {
      throw new OperationOutcomeError(
        conflict(
          `Package id ${packageId} is already held by ${installation.package?.reference ?? 'another package'}` +
            ' installed in this project; two packages cannot share a package id'
        )
      );
    }
    const claimed = getInstallationSecretNames(installation).filter((name) => secretNames.includes(name));
    if (claimed.length > 0) {
      throw new OperationOutcomeError(
        conflict(
          `Secret ${claimed.join(', ')} is already held by ${installation.package?.reference ?? 'another package'}` +
            ' installed in this project; two packages cannot share a secret name'
        )
      );
    }
  }
}

// Puts an installation record back as this attempt found it, or removes the one this attempt created.
async function restoreInstallation(
  systemRepo: FhirRepository,
  installation: WithId<PackageInstallation>,
  existing: WithId<PackageInstallation> | undefined
): Promise<void> {
  if (existing) {
    await systemRepo.updateResource<PackageInstallation>(existing);
  } else {
    await systemRepo.deleteResource('PackageInstallation', installation.id);
  }
}

/**
 * Returns whether every secret answer submitted equals what `Project.secret` holds.
 *
 * The config hash leaves secrets out, so an unchanged hash alone does not mean an
 * unchanged install: a rotated secret has to reach `Project.secret` and the setup bot.
 * @param systemRepo - System repository.
 * @param project - The installing project.
 * @param secretNames - The secret names the config Questionnaire declares.
 * @param settings - The validated install answers.
 * @returns True if no submitted secret differs from the stored one.
 */
async function secretAnswersStored(
  systemRepo: FhirRepository,
  project: WithId<Project>,
  secretNames: string[],
  settings: InstallSettings
): Promise<boolean> {
  const submitted = secretNames.filter((name) => settings[name] !== undefined);
  if (submitted.length === 0) {
    return true;
  }
  const current = await systemRepo.readResource<Project>('Project', project.id);
  return submitted.every((name) => {
    const stored = current.secret?.find((setting) => setting.name === name);
    return !!stored && settingValue(stored) === settingValue(toProjectSetting(name, settings[name]));
  });
}

function settingValue(setting: ProjectSetting): string | number | boolean | undefined {
  return setting.valueString ?? setting.valueBoolean ?? setting.valueInteger ?? setting.valueDecimal;
}

// Collects the linkIds whose item is flagged as a secret, including inside groups.
function collectSecretLinkIds(items: QuestionnaireItem[] | undefined, out: string[]): void {
  for (const item of items ?? []) {
    if (item.linkId && getExtensionValue(item, PackageSecretExtensionUrl) === true) {
      out.push(item.linkId);
    }
    collectSecretLinkIds(item.item, out);
  }
}

// Maps a settings value onto the matching `ProjectSetting` value element.
function toProjectSetting(name: string, value: InstallSettings[string]): ProjectSetting {
  if (typeof value === 'boolean') {
    return { name, valueBoolean: value };
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { name, valueInteger: value } : { name, valueDecimal: value };
  }
  return { name, valueString: value };
}

// Setup-bot phase: invoke the declared setupBot, passing the PackageInstallation and
// the validated settings other than secrets. Returns the bot's OperationOutcome (one-shot credentials),
// or undefined when the package declares no setupBot.
async function runSetupBot(
  ctx: AuthenticatedRequestContext,
  packageRelease: PackageRelease,
  implProject: WithId<Project> | undefined,
  installation: WithId<PackageInstallation>,
  settings: InstallSettings
): Promise<Resource | undefined> {
  const setupBotIdentifier = getReleaseExtensionValue(packageRelease, PackageReleaseSetupBotUrl);
  if (!setupBotIdentifier || typeof setupBotIdentifier !== 'string') {
    return undefined;
  }

  // The setupBot is a version-tagged impl bot in the shared impl project, so the
  // release must name that project. It is deliberately not resolved through the
  // caller: `RepositoryContext.projects` is snapshotted from `Project.link` when
  // the request's Repository is built, so the link this handler just appended is
  // not visible to `ctx.repo` until a later request. Scoping a system search to
  // the declared impl project is deterministic on the first install instead.
  const implProjectId = implProject?.id;
  if (!implProjectId) {
    throw new OperationOutcomeError(
      badRequest(`Release declares setup bot "${setupBotIdentifier}" but no impl project to resolve it from`)
    );
  }

  // Reading as system is bounded to the one bot this release names, and the
  // caller already proved access to the release itself (same rationale as
  // reading the install Bundle Binary above). Two results are enough to know the
  // identifier is ambiguous — mirroring `getBotForRequest` and
  // `resolveConditionalEntries`, which refuse rather than execute whichever row
  // the database happened to return first.
  const [bot, duplicate] = await ctx.systemRepo.searchResources<Bot>({
    resourceType: 'Bot',
    filters: [
      { code: 'identifier', operator: Operator.EXACT, value: setupBotIdentifier },
      { code: '_project', operator: Operator.EQUALS, value: implProjectId },
    ],
    count: 2,
  });
  if (!bot) {
    throw new OperationOutcomeError(
      badRequest(`Setup bot not found in impl project: ${setupBotIdentifier}. Was the package published?`)
    );
  }
  if (duplicate) {
    throw new OperationOutcomeError(
      badRequest(
        `Setup bot identifier "${setupBotIdentifier}" matched multiple bots in the impl project; publish exactly one.`
      )
    );
  }

  // An impl bot has no membership in the installing project, so it can run there only as its caller.
  if (!bot.runAsUser) {
    throw new OperationOutcomeError(
      badRequest(
        `Setup bot "${setupBotIdentifier}" must be published with runAsUser: true, because it has no membership in the installing project`
      )
    );
  }

  // The check main requires wherever a bot is resolved on a system repository: the
  // search above reached into the impl project by id, so confirm the installing
  // project, as it stands after linking, can actually reach the bot.
  const installingProject = await ctx.systemRepo.readResource<Project>('Project', ctx.project.id);
  if (!(await canProjectReadBot(installingProject, bot))) {
    throw new OperationOutcomeError(
      badRequest(`Setup bot "${setupBotIdentifier}" is not reachable from this project through the impl project link`)
    );
  }

  const result = await executeBot({
    bot,
    runAs: await getBotProjectMembership(ctx, bot),
    requester: ctx.membership.profile,
    input: { installation, settings },
    contentType: 'application/json',
    traceId: ctx.traceId,
  });

  if (setupBotFailed(result)) {
    throw new OperationOutcomeError(badRequest(describeSetupBotFailure(result)));
  }

  if (isResource(result.returnValue)) {
    return result.returnValue;
  }
  return undefined;
}

/**
 * Decides whether a setup bot actually failed.
 *
 * `normalizeBotExecutionResult` marks *any* bot that returned a non-OK
 * `OperationOutcome` as failed, and an `OperationOutcome` is only "OK" if it says
 * so explicitly. But reporting through an outcome is precisely the setup-bot
 * contract: it hands back one-shot credentials that way, and a hook that merely
 * describes what it seeded returns nothing but `information` issues. Under the
 * plain `success` flag both of those read as failures, which makes the documented
 * contract unusable — an install would fail after the hook had already done its
 * work, and re-running it is the only recovery.
 *
 * So the outcome is inspected rather than trusted wholesale: a genuine failure is
 * an execution that produced no outcome to interpret, or one that reports an
 * `error` or `fatal` issue.
 * @param result - The bot execution result.
 * @returns True if the install should treat this as a failure.
 */
function setupBotFailed(result: BotExecutionResult): boolean {
  if (result.success) {
    return false;
  }
  if (!isOperationOutcome(result.returnValue)) {
    return true;
  }
  return (result.returnValue.issue ?? []).some((issue) => issue.severity === 'error' || issue.severity === 'fatal');
}

/**
 * Builds the message for a setup bot that did not succeed.
 *
 * A hook that reports its findings by returning an `OperationOutcome` — which is the
 * documented contract, and what makes one-shot credentials possible — will often log
 * nothing at all. `normalizeBotExecutionResult` then marks it failed for carrying a
 * non-OK outcome, so falling back to `logResult` alone throws away the only
 * description of what went wrong and reports a bare "execution failed" instead.
 * @param result - The bot execution result.
 * @returns The most specific description available.
 */
function describeSetupBotFailure(result: BotExecutionResult): string {
  if (result.logResult) {
    return result.logResult;
  }
  if (isOperationOutcome(result.returnValue)) {
    const problems = (result.returnValue.issue ?? [])
      .filter((issue) => issue.severity === 'error' || issue.severity === 'fatal')
      .map((issue) => issue.details?.text ?? issue.diagnostics)
      .filter((text): text is string => !!text);
    if (problems.length > 0) {
      return problems.join('; ');
    }
  }
  return 'Setup bot execution failed';
}

/**
 * Reads the shared impl `Project` a release names, and refuses one the publisher
 * did not create or that has changed since.
 *
 * Linking it makes its exports readable to the installing project, and the setup
 * bot runs out of it as the installing admin, so it must be exactly what the
 * publisher made:
 * - marked with {@link PackageImplProjectSetting}, which only a super admin can
 *   write, matching one of its impl identifiers;
 * - exporting only `Bot`: without it no installer can reach the bots, and any other
 *   type would turn a catalog row pointing at a PHI-bearing project into a leak for
 *   every installer;
 * - with no `ProjectMembership`, since a member could change the bots that every
 *   installing project runs.
 * @param systemRepo - System repository.
 * @param packageRelease - The release being installed.
 * @returns The impl project, or undefined when the release names none.
 */
async function resolveImplProject(
  systemRepo: FhirRepository,
  packageRelease: PackageRelease
): Promise<WithId<Project> | undefined> {
  const implProjectRef = getReleaseExtensionValue(packageRelease, PackageReleaseImplProjectUrl) as
    Reference<Project> | undefined;
  if (!implProjectRef?.reference) {
    return undefined;
  }
  const implProject = await systemRepo.readReference<Project>(implProjectRef);
  const reference = getReferenceString(implProject);

  if (!isMarkedImplProject(implProject)) {
    throw new OperationOutcomeError(
      badRequest(
        `Implementation project ${reference} is not marked as a marketplace impl project; ` +
          "it needs the publisher's systemSetting marker matching its impl identifier"
      )
    );
  }

  const exported = implProject.exportedResourceType ?? [];
  if (exported.length === 0 || exported.some((resourceType) => resourceType !== 'Bot')) {
    throw new OperationOutcomeError(
      badRequest(
        `Implementation project ${reference} must export only Bot resources; ` +
          `found ${exported.length === 0 ? 'no resource types' : exported.join(', ')}`
      )
    );
  }

  const member = await systemRepo.searchOne<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [{ code: 'project', operator: Operator.EQUALS, value: reference }],
  });
  if (member) {
    throw new OperationOutcomeError(
      badRequest(`Implementation project ${reference} must have no members; found ${getReferenceString(member)}`)
    );
  }

  return implProject;
}

// Appends the shared impl `Project` to the calling `Project.link`. Idempotent: a
// second call with the link already present is a no-op. Runs with system
// privileges (Ticket 0b resolution).
async function linkImplProject(
  systemRepo: FhirRepository,
  project: WithId<Project>,
  implProject: WithId<Project>
): Promise<void> {
  const reference = getReferenceString(implProject);
  await updateProject(systemRepo, project.id, (current) =>
    current.link?.some((l) => l.project?.reference === reference)
      ? undefined
      : { ...current, link: [...(current.link ?? []), { project: { reference } }] }
  );
}

/**
 * Creates or transitions the PackageInstallation record into the `installing` state.
 *
 * This write is what excludes a concurrent install of the same package, so it must
 * fail rather than succeed twice. A first install creates the record with a
 * serializable conditional create, so of two racing first installs only one creates
 * it; a later install moves the record it read with `If-Match`, so of two racing
 * re-installs only one moves it. The other gets the same 409 as an install that
 * finds one already in progress.
 *
 * The record also states what the install claims in the project: the secret names
 * the package holds, which no other package may set and which are the only run-as
 * secrets its bots see, and the impl project it links.
 * @param systemRepo - System repository.
 * @param existing - The installation record found for this package, if any.
 * @param project - The installing project.
 * @param packageRelease - The release being installed.
 * @param installedBy - The installing admin.
 * @param record - What to record on the installation.
 * @param record.configHash - Hash of the non-secret install answers.
 * @param record.packageRef - The package being installed.
 * @param record.packageId - Its package id, which its bots' install tags carry.
 * @param record.secretNames - The secret names the package holds: those it wrote before, and those this install writes.
 * @param record.implProject - The impl project the install links, if any.
 * @returns The installation record, now `installing`.
 */
async function upsertInstalling(
  systemRepo: FhirRepository,
  existing: WithId<PackageInstallation> | undefined,
  project: WithId<Project>,
  packageRelease: PackageRelease,
  installedBy: PackageInstallation['installedBy'],
  record: {
    configHash: string;
    packageRef: string;
    packageId: string;
    secretNames: string[];
    implProject?: WithId<Project>;
  }
): Promise<WithId<PackageInstallation>> {
  const base: PackageInstallation = existing
    ? { ...existing }
    : {
        resourceType: 'PackageInstallation',
        meta: { project: project.id },
        package: packageRelease.package,
        packageRelease: createReference(packageRelease),
        version: packageRelease.version,
        status: 'installing',
        installedBy,
      };

  let extension = setExtension(base.extension, PackageInstallationConfigHashUrl, {
    valueString: record.configHash,
  }).filter((e) => e.url !== PackageInstallationSecretUrl && e.url !== PackageInstallationImplProjectUrl);
  if (existing?.status === 'installed') {
    extension = setExtension(extension, PackageInstallationInstalledVersionUrl, { valueString: existing.version });
  }
  extension.push(...record.secretNames.map((name) => ({ url: PackageInstallationSecretUrl, valueString: name })));
  if (record.implProject) {
    extension.push({ url: PackageInstallationImplProjectUrl, valueReference: createReference(record.implProject) });
  }

  const next: PackageInstallation = {
    ...base,
    // How a bot's install tag finds the installation, and with it the secrets the bot may see.
    identifier: [
      ...(base.identifier ?? []).filter((i) => i.system !== PackageIdentifierSystem),
      { system: PackageIdentifierSystem, value: record.packageId },
    ],
    status: 'installing',
    packageRelease: createReference(packageRelease),
    version: packageRelease.version,
    extension,
  };

  const inProgress = new OperationOutcomeError(conflict('Package installation already in progress', 'in-progress'));
  if (existing) {
    try {
      return await systemRepo.updateResource<PackageInstallation>(next, { ifMatch: existing.meta?.versionId });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw inProgress;
      }
      throw err;
    }
  }

  const { resource, outcome } = await systemRepo.conditionalCreate<PackageInstallation>(next, {
    resourceType: 'PackageInstallation',
    filters: [
      { code: 'package', operator: Operator.EQUALS, value: record.packageRef },
      { code: '_project', operator: Operator.EQUALS, value: project.id },
    ],
  });
  if (!isCreated(outcome)) {
    throw inProgress;
  }
  return resource;
}

// Replaces the secret names an installation holds.
function withSecretNames(
  installation: WithId<PackageInstallation>,
  secretNames: string[]
): WithId<PackageInstallation> {
  const extension = (installation.extension ?? []).filter((e) => e.url !== PackageInstallationSecretUrl);
  extension.push(...secretNames.map((name) => ({ url: PackageInstallationSecretUrl, valueString: name })));
  return { ...installation, extension };
}

// Records the failed phase + error message so a re-invoke can resume correctly.
function setErrorState(
  installation: WithId<PackageInstallation>,
  phase: InstallErrorPhase,
  message: string
): WithId<PackageInstallation> {
  let extension = setExtension(installation.extension, PackageInstallationErrorPhaseUrl, { valueCode: phase });
  extension = setExtension(extension, PackageInstallationLastErrorUrl, { valueString: message });
  return { ...installation, status: 'error', extension };
}

// Clears transient error/in-flight extensions on a successful terminal state.
function clearErrorState(installation: PackageInstallation): PackageInstallation {
  const extension = (installation.extension ?? []).filter(
    (e) =>
      e.url !== PackageInstallationErrorPhaseUrl &&
      e.url !== PackageInstallationLastErrorUrl &&
      e.url !== PackageInstallationInFlightTargetUrl &&
      e.url !== PackageInstallationInstalledVersionUrl
  );
  return { ...installation, extension: extension.length > 0 ? extension : undefined };
}

// True when the record was updated within the staleness window.
function isRecentlyActive(installation: PackageInstallation): boolean {
  const lastUpdated = installation.meta?.lastUpdated;
  if (!lastUpdated) {
    return false;
  }
  return Date.now() - Date.parse(lastUpdated) < STALE_INSTALL_MS;
}

// Upserts a single-valued extension by URL, returning a new extension array.
function setExtension(
  extension: Extension[] | undefined,
  url: string,
  value: Pick<Extension, 'valueString' | 'valueCode' | 'valueReference' | 'valueBoolean'>
): Extension[] {
  const next = (extension ?? []).filter((e) => e.url !== url);
  next.push({ url, ...value });
  return next;
}

// Parses the optional `Parameters` request body into a flat settings map. Each
// `parameter.name` is matched against a `Questionnaire.item.linkId` by the
// validation below, so a caller must send the linkId as the parameter name; a value
// sent under any other name reads as absent. So does an empty string, which is not a
// valid FHIR value: a form field left blank must not claim or replace a secret.
function parseSettings(body: unknown): InstallSettings {
  const settings: InstallSettings = {};
  if (!isResource<Parameters>(body, 'Parameters')) {
    return settings;
  }
  for (const param of body.parameter ?? []) {
    if (!param.name) {
      continue;
    }
    const value = param.valueString ?? param.valueBoolean ?? param.valueInteger ?? param.valueDecimal;
    if (value !== undefined && value !== '') {
      settings[param.name] = value;
    }
  }
  return settings;
}

// Finds the config Questionnaire in the install Bundle, if any, by its tag (see `PackageConfigTagSystem`). A
// Questionnaire that flags secrets without the tag is refused: its answers would be treated as ordinary settings, so
// they would be hashed into the installation record and passed to the setup bot.
function findQuestionnaire(bundle: Bundle, packageId: string): Questionnaire | undefined {
  let config: Questionnaire | undefined;
  for (const [index, { resource }] of (bundle.entry ?? []).entries()) {
    if (resource?.resourceType !== 'Questionnaire') {
      continue;
    }
    if (resource.meta?.tag?.some((tag) => tag.system === PackageConfigTagSystem && tag.code === packageId)) {
      if (config) {
        throw new OperationOutcomeError(badRequest('The install Bundle has more than one config Questionnaire'));
      }
      config = resource;
    } else if (getSecretLinkIds(resource).length > 0) {
      throw new OperationOutcomeError(
        badRequest(`Install Bundle entry ${index} flags secrets but is not tagged as the config Questionnaire`)
      );
    }
  }
  return config;
}

// Validates that every required Questionnaire item has a value in the settings.
function validateSettings(questionnaire: Questionnaire, settings: InstallSettings): void {
  const missing: string[] = [];
  collectMissingRequired(questionnaire.item, settings, missing);
  if (missing.length > 0) {
    throw new OperationOutcomeError(badRequest(`Missing required settings: ${missing.join(', ')}`));
  }
}

function collectMissingRequired(
  items: QuestionnaireItem[] | undefined,
  settings: InstallSettings,
  missing: string[]
): void {
  for (const item of items ?? []) {
    if (item.type !== 'group' && item.required && item.linkId) {
      if (settings[item.linkId] === undefined) {
        missing.push(item.linkId);
      }
    }
    collectMissingRequired(item.item, settings, missing);
  }
}

// Computes a change-detector over the canonicalized settings. Callers leave secrets out: a stored hash of a guessable
// secret could be reversed by trying values.
function computeConfigHash(settings: InstallSettings): string {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(settings).sort(([a], [b]) => a.localeCompare(b))));
  return createHash('sha256').update(canonical).digest('hex');
}

function validateBatchResponse(result: Bundle): void {
  for (const entry of result.entry ?? []) {
    const outcome = entry.response?.outcome;
    if (outcome && isResource(outcome, 'OperationOutcome') && !isOk(outcome)) {
      throw new OperationOutcomeError(outcome);
    }
  }
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getReferenceString } from '@medplum/core';
import type { PackageManifest, TargetEnv, ValidationIssue } from '@medplum/package-types';
import { buildPackage, loadManifest, MANIFEST_FILE } from '@medplum/package-types';
import { Option } from 'commander';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { publishPackage } from './package-publish';
import { createMedplumClient } from './util/client';
import { addSubcommand, MedplumCommand } from './utils';

const TARGETS: TargetEnv[] = ['local', 'staging', 'production'];

const packageValidateCommand = new MedplumCommand('validate');
const packageBuildCommand = new MedplumCommand('build');
const packagePublishCommand = new MedplumCommand('publish');

export const packageCommand = new MedplumCommand('package');
addSubcommand(packageCommand, packageValidateCommand);
addSubcommand(packageCommand, packageBuildCommand);
addSubcommand(packageCommand, packagePublishCommand);

packageCommand.description('Build and publish Medplum marketplace packages');

function targetOption(): Option {
  return new Option('-t, --target <target>', 'Deployment target the manifest is compiled for')
    .choices(TARGETS)
    .default('staging');
}

function printIssues(issues: ValidationIssue[]): void {
  for (const issue of issues) {
    const where = issue.path ? ` (${issue.path})` : '';
    console.log(`  ${issue.severity.toUpperCase()} [${issue.code}] ${issue.message}${where}`);
  }
}

/**
 * Loads a manifest and requires it to pass validation.
 * @param packageDir - Directory containing the package's `manifest.json`.
 * @returns The validated manifest.
 */
function loadValidManifest(packageDir: string): PackageManifest {
  const { manifest, issues } = loadManifest(packageDir);
  for (const warning of issues.filter((x) => x.severity === 'warning')) {
    console.warn(`  WARNING [${warning.code}] ${warning.message}`);
  }
  if (!manifest) {
    const errors = issues.filter((x) => x.severity === 'error');
    printIssues(errors);
    throw new Error(`Manifest has ${errors.length} validation error(s); aborting.`);
  }
  return manifest;
}

packageValidateCommand
  .description('Validate a package manifest without contacting a server')
  .argument('[packageDir]', 'Package directory containing manifest.json', '.')
  .option('--existing-versions <versions>', 'Comma-separated versions already published, to reject a version collision')
  .action(async (packageDir, options) => {
    console.log(`Validating ${resolve(packageDir, MANIFEST_FILE)}`);

    const existingVersions = String(options.existingVersions ?? '')
      .split(',')
      .filter(Boolean);
    const { ok, issues } = loadManifest(packageDir, { existingVersions });
    printIssues(issues);

    const errors = issues.filter((x) => x.severity === 'error').length;
    const warnings = issues.length - errors;
    console.log(`\n${ok ? 'PASS' : 'FAIL'} — ${errors} error(s), ${warnings} warning(s)`);
    if (!ok) {
      throw new Error(`Manifest has ${errors} validation error(s).`);
    }
  });

packageBuildCommand
  .description('Compile a package manifest into an install Bundle and impl Bot specs')
  .argument('[packageDir]', 'Package directory containing manifest.json', '.')
  .addOption(targetOption())
  .option('-o, --out <dir>', 'Output directory (defaults to <packageDir>/dist/package/<target>)')
  .action(async (packageDir, options) => {
    const target = options.target as TargetEnv;
    const resolvedDir = resolve(packageDir);
    const manifest = loadValidManifest(resolvedDir);
    const artifacts = buildPackage(manifest, { target, packageDir: resolvedDir });

    const destination = options.out ? resolve(options.out) : resolve(resolvedDir, 'dist', 'package', target);
    mkdirSync(destination, { recursive: true });
    writeFileSync(resolve(destination, 'install-bundle.json'), JSON.stringify(artifacts.installBundle, null, 2));
    writeFileSync(resolve(destination, 'impl-bots.json'), JSON.stringify(artifacts.implBots, null, 2));
    const summary = {
      packageId: artifacts.packageId,
      version: artifacts.version,
      majorVersion: artifacts.majorVersion,
      target: artifacts.target,
      implProject: artifacts.implProject,
      installEntryCount: artifacts.installBundle.entry?.length ?? 0,
      implBotCount: artifacts.implBots.length,
      envConstants: artifacts.envConstants,
      hooks: artifacts.hooks,
      configQuestionnaire: artifacts.configQuestionnaire,
      setupBotIdentifier: artifacts.setupBotIdentifier,
      botAccessPolicies: artifacts.botAccessPolicies,
    };
    writeFileSync(resolve(destination, 'build-manifest.json'), JSON.stringify(summary, null, 2));

    console.log(`Built ${artifacts.packageId}@${artifacts.version} (${target}) -> ${destination}`);
    console.log(`  install bundle entries: ${summary.installEntryCount}`);
    console.log(`  impl bots: ${summary.implBotCount}`);
    console.log(`  impl project: ${summary.implProject}`);
  });

packagePublishCommand
  .description('Publish a package to a Medplum server (requires super-admin credentials)')
  .argument('[packageDir]', 'Package directory containing manifest.json', '.')
  .addOption(targetOption())
  // Dry-run is the default. Publishing deploys bot code into a shared impl project
  // and registers an immutable release, so the writes are opt-in rather than opt-out.
  .option('--apply', 'Perform server writes (without this, validate and build only)')
  .option('--force', 'Overwrite an already-published version instead of refusing')
  .option('--catalog-project <projectId>', 'Project to publish Package/PackageRelease/Binary into')
  .action(async (packageDir, options) => {
    const target = options.target as TargetEnv;
    const resolvedDir = resolve(packageDir);

    console.log('=== Marketplace package publish ===');
    console.log(`package-dir: ${resolvedDir}`);
    console.log(`target:      ${target}`);
    console.log(`mode:        ${options.apply ? 'APPLY (writes enabled)' : 'DRY-RUN (no writes)'}`);
    if (options.force) {
      console.log('force:       ON (--force) — version immutability is waived');
    }
    console.log('');

    const manifest = loadValidManifest(resolvedDir);
    const artifacts = buildPackage(manifest, { target, packageDir: resolvedDir });
    console.log(
      `built ${artifacts.implBots.length} impl bots, ${artifacts.installBundle.entry?.length ?? 0} install entries`
    );

    if (!options.apply) {
      console.log('\nDRY-RUN: skipping all server writes. Re-run with --apply to publish.');
      return;
    }

    const medplum = await createMedplumClient(options);
    // `Package.author` and the publish AuditEvent both need a profile. An access
    // token alone does not populate one, so fetch it before anything else runs.
    const profile = medplum.getProfile() ?? (await medplum.getProfileAsync());
    if (!profile) {
      throw new Error('Not authenticated — no active profile.');
    }
    console.log(`authenticated as ${getReferenceString(profile)} @ ${medplum.getBaseUrl()}\n`);

    const summary = await publishPackage(medplum, manifest, resolvedDir, target, {
      force: !!options.force,
      catalogProject: options.catalogProject,
    });

    console.log('\n=== PUBLISH SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    // A publish whose audit record did not land is not a clean publish. It is not
    // worth undoing the release over, but it must not read as success either.
    if (summary.auditRecorded === false) {
      throw new Error(
        'Publish completed but its AuditEvent could not be written; the publish is not attributable. See the warning above.'
      );
    }
  });

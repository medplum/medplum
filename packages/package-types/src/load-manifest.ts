// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { resolveWithinPackage } from './build';
import { evaluateManifestSource } from './manifest-source';
import type { PackageManifest } from './types';

/**
 * Reads the manifest a `manifest.ts` declares, without executing the module.
 *
 * See {@link evaluateManifestSource} for what a manifest module may contain.
 * @param manifestPath - Path to the `manifest.ts`.
 * @returns The manifest object.
 */
export async function loadManifest(manifestPath: string): Promise<PackageManifest> {
  const abs = resolve(manifestPath);
  resolveWithinPackage(dirname(abs), basename(abs), 'manifest');
  const { manifest, issues } = evaluateManifestSource(await readFile(abs, 'utf8'), abs);
  if (!manifest) {
    const errors = issues.filter((issue) => issue.severity === 'error').map((issue) => `  ${issue.message}`);
    throw new Error(`Manifest at ${abs} could not be read:\n${errors.join('\n')}`);
  }
  return manifest;
}

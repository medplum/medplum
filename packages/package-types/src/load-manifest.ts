// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { resolveWithinPackage } from './build';
import type { PackageManifest } from './types';
import type { SemanticValidationOptions, ValidationResult } from './validate';
import { validateManifestObject } from './validate';

/** Name of the manifest file in a package directory. */
export const MANIFEST_FILE = 'manifest.json';

export interface LoadedManifest extends ValidationResult {
  /** The manifest. Present only when there are no errors. */
  manifest?: PackageManifest;
}

/**
 * Reads and validates the `manifest.json` in a package directory.
 * @param packageDir - The package directory.
 * @param options - Optional validation options (e.g. registry versions).
 * @returns The issues found, and the manifest when none of them is an error.
 */
export function loadManifest(packageDir: string, options?: SemanticValidationOptions): LoadedManifest {
  const path = resolveWithinPackage(packageDir, MANIFEST_FILE, 'manifest');
  if (!existsSync(path)) {
    throw new Error(`No ${MANIFEST_FILE} found at ${path}`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    const message = `${MANIFEST_FILE} is not valid JSON: ${(err as Error).message}`;
    return { ok: false, issues: [{ severity: 'error', code: 'manifest-json', message }] };
  }
  const result = validateManifestObject(manifest, options);
  return result.ok ? { ...result, manifest: manifest as PackageManifest } : result;
}

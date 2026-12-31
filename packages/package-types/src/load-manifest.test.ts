// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadManifest } from './load-manifest';

const DATA_MANIFEST = {
  $schema: '../node_modules/@medplum/package-types/dist/manifest.schema.json',
  schemaVersion: 1,
  package: 'demo',
  displayName: 'Demo',
  vendor: 'Acme',
  version: '1.0.0',
  majorVersion: 1,
  type: 'reference-data',
  channel: 'stable',
  compatibility: { minMedplumVersion: '5.1.7' },
  artifacts: { data: { bundles: ['data/seed.json'] } },
};

let packageDir: string;

beforeEach(() => {
  packageDir = mkdtempSync(join(tmpdir(), 'package-types-load-'));
});

afterEach(() => {
  rmSync(packageDir, { recursive: true, force: true });
});

function writeManifest(text: string): void {
  writeFileSync(join(packageDir, 'manifest.json'), text, 'utf8');
}

describe('loadManifest', () => {
  it('returns the manifest of a package directory', () => {
    writeManifest(JSON.stringify(DATA_MANIFEST));
    expect(loadManifest(packageDir)).toEqual({ ok: true, issues: [], manifest: DATA_MANIFEST });
  });

  it('reports text that is not JSON, and returns no manifest', () => {
    writeManifest('{ "schemaVersion": 1, }');
    const { ok, issues, manifest } = loadManifest(packageDir);
    expect(ok).toBe(false);
    expect(issues.map((x) => x.code)).toEqual(['manifest-json']);
    expect(manifest).toBeUndefined();
  });

  it('returns no manifest when validation fails', () => {
    writeManifest(JSON.stringify(DATA_MANIFEST));
    const { issues, manifest } = loadManifest(packageDir, { existingVersions: ['1.0.0'] });
    expect(issues.map((x) => x.code)).toEqual(['version-not-unique']);
    expect(manifest).toBeUndefined();
  });

  it('throws when there is no manifest', () => {
    expect(() => loadManifest(packageDir)).toThrow(/No manifest.json found/);
  });

  it('refuses a manifest that links outside the package directory', () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'package-types-outside-'));
    writeFileSync(join(outsideDir, 'manifest.json'), JSON.stringify(DATA_MANIFEST));
    symlinkSync(join(outsideDir, 'manifest.json'), join(packageDir, 'manifest.json'));
    expect(() => loadManifest(packageDir)).toThrow(/manifest "manifest.json" resolves outside the package directory/);
    rmSync(outsideDir, { recursive: true, force: true });
  });
});

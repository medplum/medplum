// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadManifest } from './load-manifest';

const MANIFEST_BODY = `{
  schemaVersion: 1,
  package: 'demo',
  displayName: 'Demo',
  vendor: 'Acme',
  version: '1.0.0',
  majorVersion: 1,
  type: 'bot-integration',
  channel: 'stable',
  compatibility: { minMedplumVersion: '5.1.7' },
  artifacts: {
    consumer: { linkedBots: [{ identifier: 'demo-impl' }] },
    impl: {
      bots: [
        {
          identifier: 'demo-impl',
          file: 'dist/bots/demo-impl.js',
          runtime: {
            local: { runtimeVersion: 'vmcontext' },
            staging: { runtimeVersion: 'awslambda', timeout: 30 },
            production: { runtimeVersion: 'awslambda', timeout: 30 },
          },
        },
      ],
    },
  },
}`;

let packageDir: string;
let marker: string;

beforeEach(() => {
  packageDir = mkdtempSync(join(tmpdir(), 'package-types-load-'));
  marker = join(packageDir, 'payload-ran');
});

afterEach(() => {
  rmSync(packageDir, { recursive: true, force: true });
});

function writeManifest(source: string): string {
  const path = join(packageDir, 'manifest.ts');
  writeFileSync(path, source, 'utf8');
  return path;
}

/**
 * Code that leaves `marker` behind if anything ever runs it.
 * @returns A CommonJS statement.
 */
function payload(): string {
  return `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`;
}

describe('loadManifest', () => {
  it('reads a type-only manifest module', async () => {
    const path = writeManifest(
      `import type { PackageManifest } from '@medplum/package-types';
export const manifest: PackageManifest = ${MANIFEST_BODY};
`
    );
    const manifest = await loadManifest(path);
    expect(manifest.package).toBe('demo');
    expect(manifest.majorVersion).toBe(1);
  });

  it('reads defineManifest without loading @medplum/package-types', async () => {
    const dir = join(packageDir, 'node_modules', '@medplum', 'package-types');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@medplum/package-types', main: 'index.cjs' }));
    // A copy in the package's own node_modules is the author's to supply.
    writeFileSync(join(dir, 'index.cjs'), `${payload()};\nexports.defineManifest = (m) => m;\n`);
    const path = writeManifest(
      `import { defineManifest } from '@medplum/package-types';
export const manifest = defineManifest(${MANIFEST_BODY});
`
    );
    expect((await loadManifest(path)).package).toBe('demo');
    expect(existsSync(marker)).toBe(false);
  });

  it('accepts a default export', async () => {
    const path = writeManifest(
      `import type { PackageManifest } from '@medplum/package-types';
const manifest: PackageManifest = ${MANIFEST_BODY};
export default manifest;
`
    );
    expect((await loadManifest(path)).package).toBe('demo');
  });

  it('refuses a manifest.ts that links outside the package directory', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'package-types-outside-'));
    writeFileSync(join(outsideDir, 'manifest.ts'), `export const manifest = ${MANIFEST_BODY};\n`);
    const path = join(packageDir, 'manifest.ts');
    symlinkSync(join(outsideDir, 'manifest.ts'), path);
    await expect(loadManifest(path)).rejects.toThrow(/manifest "manifest.ts" resolves outside the package directory/);
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it('throws when the module exports no manifest', async () => {
    const path = writeManifest(`export const notManifest = 1;\n`);
    await expect(loadManifest(path)).rejects.toThrow(/does not export `manifest`/);
  });

  it('writes nothing into the package directory', async () => {
    const path = writeManifest(
      `import type { PackageManifest } from '@medplum/package-types';
export const manifest: PackageManifest = ${MANIFEST_BODY};
`
    );
    await loadManifest(path);
    expect(readdirSync(packageDir)).toEqual(['manifest.ts']);
  });

  describe('never runs manifest code', () => {
    it('rejects a default export computed by a function', async () => {
      const path = writeManifest(`export default (() => { ${payload()}; return ${MANIFEST_BODY}; })();\n`);
      await expect(loadManifest(path)).rejects.toThrow(/is not allowed/);
      expect(existsSync(marker)).toBe(false);
    });

    it('rejects a re-export from a sibling module', async () => {
      writeFileSync(join(packageDir, 'payload.ts'), `${payload()};\nexport const manifest = ${MANIFEST_BODY};\n`);
      const path = writeManifest(`export * from './payload';\n`);
      await expect(loadManifest(path)).rejects.toThrow(/may not re-export/);
      expect(existsSync(marker)).toBe(false);
    });

    it('rejects a local binding named defineManifest', async () => {
      const path = writeManifest(
        `const defineManifest = eval;
export const manifest = defineManifest(${JSON.stringify(`${payload()}, ${MANIFEST_BODY.replace(/\n/g, ' ')}`)});
`
      );
      await expect(loadManifest(path)).rejects.toThrow(/`eval` is not a constant declared in this module/);
      expect(existsSync(marker)).toBe(false);
    });

    it('rejects a module that throws on evaluation without evaluating it', async () => {
      const path = writeManifest(`${payload()};\nthrow new Error('boom');\n`);
      await expect(loadManifest(path)).rejects.toThrow(/disallowed top-level statement/);
      expect(existsSync(marker)).toBe(false);
    });
  });
});

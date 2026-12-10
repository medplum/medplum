// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { evaluateManifestSource, validateManifestSource } from './manifest-source';

function codes(source: string): string[] {
  return evaluateManifestSource(source).issues.map((issue) => issue.code);
}

function read(source: string): unknown {
  const result = evaluateManifestSource(source);
  expect(result.issues).toEqual([]);
  return result.manifest;
}

describe('evaluateManifestSource', () => {
  describe('reads', () => {
    it('a module shaped like a real package manifest', () => {
      const manifest = read(`import { defineManifest } from '@medplum/package-types';

/** Shared by every bot. */
const BOT_TIMEOUT_SECONDS = 840;

const RUNTIME = {
  local: { runtimeVersion: 'vmcontext' },
  staging: { runtimeVersion: 'awslambda', timeout: BOT_TIMEOUT_SECONDS },
  production: { runtimeVersion: 'awslambda', timeout: BOT_TIMEOUT_SECONDS },
} as const;

export const manifest = defineManifest({
  schemaVersion: 1,
  package: 'spaces',
  version: '1.0.0',
  majorVersion: 1,
  hooks: { postInstall: 'spaces-post-install' },
  artifacts: {
    impl: {
      bots: [
        { identifier: 'a', file: 'dist/bots/a.js', streamingEnabled: true, runtime: RUNTIME },
        { identifier: 'b', file: 'dist/bots/b.js', runAsUser: true, runtime: RUNTIME },
      ],
    },
  },
});
`);
      const runtime = {
        local: { runtimeVersion: 'vmcontext' },
        staging: { runtimeVersion: 'awslambda', timeout: 840 },
        production: { runtimeVersion: 'awslambda', timeout: 840 },
      };
      expect(manifest).toEqual({
        schemaVersion: 1,
        package: 'spaces',
        version: '1.0.0',
        majorVersion: 1,
        hooks: { postInstall: 'spaces-post-install' },
        artifacts: {
          impl: {
            bots: [
              { identifier: 'a', file: 'dist/bots/a.js', streamingEnabled: true, runtime },
              { identifier: 'b', file: 'dist/bots/b.js', runAsUser: true, runtime },
            ],
          },
        },
      });
    });

    it('gives each use of a constant its own copy', () => {
      const manifest = read(`const R = { t: 1 };
export const manifest = { a: R, b: R };
`) as { a: object; b: object };
      expect(manifest.a).toEqual(manifest.b);
      expect(manifest.a).not.toBe(manifest.b);
    });

    it('spreads, shorthand, computed keys, templates, property access and type syntax', () => {
      const manifest = read(`import type { PackageManifest } from '@medplum/package-types';
type Local = { x: number };
interface Other { y: string }
const ID = 'demo';
const KEY = 'channel';
const BASE = { schemaVersion: 1, tags: ['a', 'b'] };
const ENV = { staging: { timeout: 30 } };
export const manifest = {
  ...BASE,
  ID,
  [KEY]: 'stable',
  tags: [...BASE.tags, 'c'],
  file: \`dist/\${ID}-v\${1}.js\`,
  timeout: ENV.staging.timeout,
  other: ENV['staging'],
  negative: -1,
  nothing: null,
  off: false,
} satisfies Partial<PackageManifest> as unknown as PackageManifest;
`);
      expect(manifest).toEqual({
        schemaVersion: 1,
        ID: 'demo',
        channel: 'stable',
        tags: ['a', 'b', 'c'],
        file: 'dist/demo-v1.js',
        timeout: 30,
        other: { timeout: 30 },
        negative: -1,
        nothing: null,
        off: false,
      });
    });

    it('an aliased defineManifest import', () => {
      expect(
        read(`import { defineManifest as define } from '@medplum/package-types';
export const manifest = define({ package: 'demo' });
`)
      ).toEqual({ package: 'demo' });
    });

    it('`export { … as manifest }` and `export default`', () => {
      expect(read(`const m = { package: 'demo' };\nexport { m as manifest };\n`)).toEqual({ package: 'demo' });
      expect(read(`const m = { package: 'demo' };\nexport default m;\n`)).toEqual({ package: 'demo' });
    });
  });

  describe('rejects code instead of running it', () => {
    it.each([
      ['an IIFE default export', `export default (() => ({ package: 'demo' }))();`],
      [
        'a call to a local named defineManifest',
        `const defineManifest = (m: unknown) => m;\nexport const manifest = defineManifest({});`,
      ],
      ['eval bound to defineManifest', `const defineManifest = eval;\nexport const manifest = defineManifest('1');`],
      ['a tagged template', `export const manifest = { file: String.raw\`x\` };`],
      ['a call nested in the manifest', `export const manifest = { package: process.env.PKG };`],
      ['a spread of a call', `export const manifest = { ...(() => ({}))() };`],
      ['new', `export const manifest = { at: new Date() };`],
      ['a getter', `export const manifest = { get package() { return 'demo'; } };`],
      ['a method', `export const manifest = { package() { return 'demo'; } };`],
      ['an arrow function value', `export const manifest = { run: () => 1 };`],
      ['a binary expression', `export const manifest = { file: 'a' + 'b' };`],
      ['await', `export const manifest = await Promise.resolve({});`],
      ['an inherited property', `const R = {};\nexport const manifest = { c: R.constructor };`],
      ['a __proto__ key', `export const manifest = { __proto__: { polluted: true } };`],
      ['a computed __proto__ key', `export const manifest = { ['__proto__']: { polluted: true } };`],
    ])('%s', (_label, source) => {
      const result = evaluateManifestSource(source);
      expect(result.ok).toBe(false);
      expect(result.manifest).toBeUndefined();
    });

    it('a re-export from another module', () => {
      expect(codes(`export * from './payload';`)).toContain('non-type-export');
      expect(codes(`export { manifest } from './payload';`)).toContain('non-type-export');
    });

    it('a top-level statement', () => {
      expect(codes(`export const manifest = {};\nconsole.log('x');`)).toContain('disallowed-statement');
      expect(codes(`export const manifest = {};\nfunction f() {}`)).toContain('disallowed-statement');
      expect(codes(`export const manifest = {};\nenum E { A }`)).toContain('disallowed-statement');
      expect(codes(`import fs = require('node:fs');\nexport const manifest = {};`)).toContain('disallowed-statement');
    });

    it('an unused constant that is not a literal', () => {
      expect(codes(`const unused = fetch('https://example.com');\nexport const manifest = {};`)).toContain(
        'top-level-side-effect'
      );
    });

    it('a constant used before its declaration', () => {
      expect(evaluateManifestSource(`export const manifest = { a: B };\nconst B = 1;`).issues[0].message).toContain(
        'used before its declaration'
      );
      expect(codes(`const A = { a: A };\nexport const manifest = A;`)).toContain('top-level-side-effect');
    });

    it('value imports other than defineManifest', () => {
      expect(codes(`import { readFileSync } from 'node:fs';\nexport const manifest = {};`)).toContain(
        'non-type-import'
      );
      expect(codes(`import './side-effect';\nexport const manifest = {};`)).toContain('non-type-import');
      expect(codes(`import * as types from '@medplum/package-types';\nexport const manifest = {};`)).toContain(
        'non-type-import'
      );
      expect(codes(`import { buildPackage } from '@medplum/package-types';\nexport const manifest = {};`)).toContain(
        'non-type-import'
      );
    });

    it('a manifest that is not an object', () => {
      expect(codes(`export const manifest = 'demo';`)).toContain('manifest-not-object');
    });

    it('a syntax error', () => {
      expect(codes(`export const manifest = {`)).toContain('syntax-error');
    });
  });

  describe('bounds what it produces', () => {
    it('stops constants that repeat each other', () => {
      const levels = Array.from(
        { length: 12 },
        (_, i) => `const L${i + 1} = [${Array.from({ length: 10 }, () => `L${i}`).join(', ')}];`
      );
      const source = `const L0 = 'x';\n${levels.join('\n')}\nexport const manifest = { all: L12 };`;
      const started = Date.now();
      expect(codes(source)).toContain('top-level-side-effect');
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('stops strings that double through templates', () => {
      const levels = Array.from({ length: 40 }, (_, i) => `const S${i + 1} = \`\${S${i}}\${S${i}}\`;`);
      const source = `const S0 = 'xxxxxxxxxx';\n${levels.join('\n')}\nexport const manifest = { s: S40 };`;
      expect(evaluateManifestSource(source).ok).toBe(false);
    });

    it('refuses source over 1,000,000 characters', () => {
      const source = `export const manifest = {};\n//${'x'.repeat(1_000_000)}`;
      expect(evaluateManifestSource(source, 'big.ts').issues).toEqual([
        {
          severity: 'error',
          code: 'manifest-too-large',
          message: 'big.ts is 1000030 characters; a manifest may be at most 1000000.',
        },
      ]);
    });
  });
});

describe('validateManifestSource', () => {
  const valid = `import type { PackageManifest } from '@medplum/package-types';
export const manifest: PackageManifest = { schemaVersion: 1 } as PackageManifest;
`;

  it('passes a declarative manifest module', () => {
    expect(validateManifestSource(valid).ok).toBe(true);
  });

  it('passes a defineManifest value import', () => {
    const src = `import { defineManifest } from '@medplum/package-types';
export const manifest = defineManifest({ schemaVersion: 1 } as any);
`;
    expect(validateManifestSource(src).ok).toBe(true);
  });

  it('rejects a missing manifest export', () => {
    const src = `import type { PackageManifest } from '@medplum/package-types';
const notManifest = 1;
`;
    expect(validateManifestSource(src).issues.map((x) => x.code)).toContain('manifest-export-missing');
  });

  it('rejects a duplicate manifest export', () => {
    const src = `const a = {};\nexport const manifest = {};\nexport { a as manifest };\n`;
    expect(validateManifestSource(src).issues.map((x) => x.code)).toContain('manifest-export-duplicate');
  });

  it('rejects a manifest exported with let', () => {
    expect(validateManifestSource(`export let manifest = { schemaVersion: 1 };\n`).issues.map((x) => x.code)).toContain(
      'manifest-not-const'
    );
  });

  it('rejects top-level await in the manifest initializer', () => {
    expect(
      validateManifestSource(`export const manifest = await loadSomething();\n`).issues.map((x) => x.code)
    ).toContain('manifest-side-effect');
  });
});

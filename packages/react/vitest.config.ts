// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { coverageConfigDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    react(),
    /*
     * Replace CSS module imports with an identity proxy (see test-mocks/cssModuleProxy.ts).
     * Jest used identity-obj-proxy for the same purpose: `styles.foo` resolves to "foo"
     * so components render without parsing or applying real CSS in jsdom.
     */
    {
      name: 'css-module-identity-proxy',
      enforce: 'pre',
      resolveId(source) {
        if (source.endsWith('.module.css')) {
          return resolve(import.meta.dirname, 'src/test-mocks/cssModuleProxy.ts');
        }
        return undefined;
      },
    },
  ],
  resolve: {
    alias: [
      { find: /^@medplum\/([\w-]+)$/, replacement: resolve(import.meta.dirname, '../$1/src') },
      { find: 'signature_pad', replacement: resolve(import.meta.dirname, 'src/test-mocks/signature_pad.ts') },
    ],
  },
  test: {
    name: '@medplum/react',
    maxWorkers: process.env.TEST_MAX_WORKERS ?? '75%',
    globals: true,
    environment: 'jsdom',
    // Node 26 defines a localStorage global that hides jsdom's (vitest#10867); remove with Vitest 5 (#11478)
    execArgv: ['--no-experimental-webstorage'],
    environmentOptions: {
      jsdom: {
        /* Base URL for relative links and window.location in component tests. */
        url: 'http://localhost/',
      },
    },
    setupFiles: ['./src/test.setup.ts'],
    testTimeout: 10_000,
    pool: 'threads',
    fakeTimers: {
      /*
       * Advance mocked timers automatically (e.g. debounced search inputs) instead of
       * requiring manual vi.advanceTimersByTime in every test.
       */
      shouldAdvanceTime: true,
    },
    coverage: {
      // Coverage omits files outside this package root unless allowExternal is set.
      // These tests load @medplum/react-hooks through the package alias, and v5 stopped
      // counting that sibling source. Keep react-hooks and drop every other sibling package.
      allowExternal: true,
      exclude: [...coverageConfigDefaults.exclude, '../!(react-hooks)/**'],
    },
  },
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [{ find: /^@medplum\/([\w-]+)$/, replacement: resolve(import.meta.dirname, '../$1/src') }],
  },
  test: {
    name: '@medplum/react-hooks',
    maxWorkers: process.env.TEST_MAX_WORKERS ?? '75%',
    globals: true,
    environment: 'jsdom',
    // Node 26 defines a localStorage global that hides jsdom's (vitest#10867); remove with Vitest 5 (#11478)
    execArgv: ['--no-experimental-webstorage'],
    setupFiles: ['./src/test.setup.ts'],
    testTimeout: 120_000,
    pool: 'threads',
  },
});

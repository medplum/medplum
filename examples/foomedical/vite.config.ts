// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import react from '@vitejs/plugin-react';
import { copyFileSync, existsSync } from 'fs';
import path from 'path';
import { defineConfig } from 'vitest/config';

if (!existsSync(path.join(import.meta.dirname, '.env'))) {
  copyFileSync(path.join(import.meta.dirname, '.env.defaults'), path.join(import.meta.dirname, '.env'));
}

// https://vitejs.dev/config/
export default defineConfig({
  envPrefix: ['MEDPLUM_', 'GOOGLE_', 'RECAPTCHA_', 'FOOMEDICAL_PROJECT_ID'],
  plugins: [react()],
  server: {
    port: 3000,
  },
  test: {
    maxWorkers: process.env.TEST_MAX_WORKERS ?? '75%',
    environment: 'jsdom',
    // Node 26 defines a localStorage global that hides jsdom's (vitest#10867); remove with Vitest 5 (#11478)
    execArgv: ['--no-experimental-webstorage'],
    setupFiles: ['./src/test.setup.ts'],
    globals: true,
    testTimeout: 120000,
  },
});

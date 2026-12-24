// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
/* global console */
/* global process */
/* eslint no-process-exit: "off" */

import botLayer from '@medplum/bot-layer/package.json' with { type: 'json' };
import esbuild from 'esbuild';

// One Bot entry point. src/common is bundled into it; src/scripts are local tools, not Bots.
const esbuildOptions = {
  entryPoints: ['./src/bots/profile-validation-bot.ts'],
  bundle: true,
  outdir: './dist/bots',
  platform: 'node',
  loader: { '.ts': 'ts' },
  resolveExtensions: ['.ts', '.js'],
  // Provided by the Bot runtime (Lambda layer, or the server itself for VM Context Bots)
  external: [...Object.keys(botLayer.dependencies), '@aws-sdk/client-*'],
  format: 'cjs',
  target: 'es2020',
  tsconfig: 'tsconfig.json',
  footer: { js: 'Object.assign(exports, module.exports);' }, // Required for VM Context Bots
};

esbuild
  .build(esbuildOptions)
  .then(() => {
    console.log('Build completed successfully!');
  })
  .catch((error) => {
    console.error('Build failed:', JSON.stringify(error, null, 2));
    process.exit(1);
  });

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

/**
 * Routes Node's built-in fetch through this package's undici 8 instead of Node's bundled undici.
 *
 * Without this, which undici handles global fetch depends on the Node version and on import order.
 * On Node versions whose bundled undici only sets the legacy dispatcher slot, importing undici 8
 * replaces Node's env proxy agent, so the proxy is rebuilt here when Node's proxy support is on.
 *
 * Node's fetch reads the global dispatcher on every request, so this only needs to run before the first request.
 */
export function installGlobalDispatcher(): void {
  const useEnvProxy =
    process.env.NODE_USE_ENV_PROXY === '1' ||
    process.execArgv.includes('--use-env-proxy') ||
    !!process.env.NODE_OPTIONS?.includes('--use-env-proxy');
  setGlobalDispatcher(useEnvProxy ? new EnvHttpProxyAgent({ allowH2: false }) : new Agent({ allowH2: false }));
}

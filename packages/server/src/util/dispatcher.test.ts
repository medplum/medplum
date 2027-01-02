// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, Dispatcher1Wrapper, EnvHttpProxyAgent, getGlobalDispatcher } from 'undici';
import { vi } from 'vitest';
import { installGlobalDispatcher } from './dispatcher';

// Node's bundled fetch reads the legacy slot, so both slots must hold this package's undici
const legacySlot = Symbol.for('undici.globalDispatcher.1');

describe('installGlobalDispatcher', () => {
  afterEach(() => {
    delete process.env.NODE_USE_ENV_PROXY;
    installGlobalDispatcher();
  });

  test('Uses undici 8 Agent for global fetch', () => {
    installGlobalDispatcher();
    const dispatcher = getGlobalDispatcher();
    expect(dispatcher).toBeInstanceOf(Agent);
    expect(dispatcher).not.toBeInstanceOf(EnvHttpProxyAgent);
    expect((globalThis as any)[legacySlot]).toBeInstanceOf(Dispatcher1Wrapper);
  });

  test('Global fetch is dispatched through the installed agent', async () => {
    installGlobalDispatcher();
    const dispatch = vi.spyOn(getGlobalDispatcher(), 'dispatch');
    const server = createServer((_req, res) => res.end('ok'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      expect(await response.text()).toBe('ok');
      expect(dispatch).toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  test('Uses env proxy agent when NODE_USE_ENV_PROXY=1', () => {
    process.env.NODE_USE_ENV_PROXY = '1';
    installGlobalDispatcher();
    expect(getGlobalDispatcher()).toBeInstanceOf(EnvHttpProxyAgent);
    expect((globalThis as any)[legacySlot]).toBeInstanceOf(Dispatcher1Wrapper);
  });
});

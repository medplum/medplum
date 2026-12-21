// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Agent, Dispatcher1Wrapper, EnvHttpProxyAgent, getGlobalDispatcher } from 'undici';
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

  test('Uses env proxy agent when NODE_USE_ENV_PROXY=1', () => {
    process.env.NODE_USE_ENV_PROXY = '1';
    installGlobalDispatcher();
    expect(getGlobalDispatcher()).toBeInstanceOf(EnvHttpProxyAgent);
    expect((globalThis as any)[legacySlot]).toBeInstanceOf(Dispatcher1Wrapper);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Bundle, Communication, Parameters, Subscription, SubscriptionChannel } from '@medplum/fhirtypes';
import { onTestFinished, vi } from 'vitest';
import { WS } from 'vitest-websocket-mock';
import type { BackgroundJobInteraction, CriteriaState, SubscriptionEventMap } from '.';
import { resourceMatchesSubscriptionCriteria, SubscriptionEmitter, SubscriptionManager } from '.';
import { MockMedplumClient } from '../client-test-utils';
import { generateId } from '../crypto';
import { Logger, LogLevel } from '../logger';
import { OperationOutcomeError } from '../outcomes';
import { createReference, sleep } from '../utils';
import { ReconnectingWebSocket } from '../websockets/reconnecting-websocket';
import type { DEFAULT_PING_INTERVAL_MS, UNREF_GRACE_PERIOD_MS, WS_SUB_TOKEN_REFRESH_INTERVAL_MS } from './constants';
import { WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS } from './constants';
import { sendHandshakeBundle, sendSubscriptionMessage } from './test-utils';

// fake type for eslint to avoid importing the actual module
type SubscriptionsConstantsModule = {
  DEFAULT_PING_INTERVAL_MS: typeof DEFAULT_PING_INTERVAL_MS;
  WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS: typeof WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS;
  WS_SUB_TOKEN_REFRESH_INTERVAL_MS: typeof WS_SUB_TOKEN_REFRESH_INTERVAL_MS;
  UNREF_GRACE_PERIOD_MS: typeof UNREF_GRACE_PERIOD_MS;
};

vi.mock('./constants', async (importOriginal) => {
  const mod = await importOriginal<SubscriptionsConstantsModule>();
  return {
    ...mod,
    WS_SUB_TOKEN_REFRESH_INTERVAL_MS: 150,
    UNREF_GRACE_PERIOD_MS: 50,
  };
});

const ONE_HOUR = 60 * 60 * 1000;
const MOCK_SUBSCRIPTION_ID = '7b081dd8-a2d2-40dd-9596-58a7305a73b0';
const SECOND_SUBSCRIPTION_ID = '0474fa07-b98a-4172-b430-5ae234c95222';

const medplum = new MockMedplumClient();
medplum.addNextResourceId(MOCK_SUBSCRIPTION_ID);

describe('ReconnectingWebSocket', () => {
  let wsServer: WS;
  let reconnectingWebSocket: ReconnectingWebSocket;

  beforeEach(() => {
    wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
    reconnectingWebSocket = new ReconnectingWebSocket('wss://example.com/ws/subscriptions-r4');
  });

  afterEach(async () => {
    reconnectingWebSocket.close();
    await sleep(0);
    WS.clean();
  });

  test('.close()', async () => {
    await wsServer.connected;
    expect(reconnectingWebSocket.readyState).toStrictEqual(WebSocket.OPEN);

    reconnectingWebSocket.close();
    expect(reconnectingWebSocket.readyState).not.toStrictEqual(WebSocket.OPEN);
  });

  test('Getting readyState of underlying WebSocket', async () => {
    expect(reconnectingWebSocket.readyState).toStrictEqual(WebSocket.CONNECTING);

    await wsServer.connected;
    expect(reconnectingWebSocket.readyState).toStrictEqual(WebSocket.OPEN);

    reconnectingWebSocket.close();
    expect(reconnectingWebSocket.readyState).toStrictEqual(WebSocket.CLOSING);

    await wsServer.closed;
    expect(reconnectingWebSocket.readyState).toStrictEqual(WebSocket.CLOSED);
  });

  test('Sending before WebSocket is connected', async () => {
    expect(() => reconnectingWebSocket.send(JSON.stringify({ hello: 'medplum' }))).not.toThrow();
    expect(() => reconnectingWebSocket.send(JSON.stringify({ med: 'plum' }))).not.toThrow();

    // Test that open is fired
    await new Promise<void>((resolve) => {
      reconnectingWebSocket.addEventListener('open', () => {
        resolve();
      });
    });

    await expect(wsServer).toReceiveMessage({ hello: 'medplum' });
    await expect(wsServer).toReceiveMessage({ med: 'plum' });
  });

  test('Wait for `open` before sending', async () => {
    // Test that open is fired
    await new Promise<void>((resolve) => {
      reconnectingWebSocket.addEventListener('open', () => {
        resolve();
      });
    });

    expect(() => reconnectingWebSocket.send(JSON.stringify({ hello: 'medplum' }))).not.toThrow();
    await expect(wsServer).toReceiveMessage({ hello: 'medplum' });
    expect(() => reconnectingWebSocket.send(JSON.stringify({ med: 'plum' }))).not.toThrow();
    await expect(wsServer).toReceiveMessage({ med: 'plum' });
  });

  test('Should emit `message` when message received from WebSocket', async () => {
    await wsServer.connected;
    const receivedEvent = await new Promise<MessageEvent>((resolve) => {
      reconnectingWebSocket.addEventListener('message', (event) => {
        resolve(event);
      });
      wsServer.send({ med: 'plum' });
    });
    expect(receivedEvent?.type).toStrictEqual('message');
    expect(receivedEvent?.data).toBeDefined();
    expect(JSON.parse(receivedEvent.data)).toStrictEqual({ med: 'plum' });
  });

  test('Should emit `error` when error received from WebSocket', async () => {
    await wsServer.connected;
    const receivedEvent = await new Promise<ErrorEvent>((resolve) => {
      reconnectingWebSocket.addEventListener('error', (event) => {
        resolve(event as ErrorEvent);
      });
      wsServer.error();
    });
    expect(receivedEvent?.type).toStrictEqual('error');
  });

  test('Should emit `close` when server closes connection', async () => {
    await wsServer.connected;
    const receivedEvent = await new Promise<CloseEvent>((resolve) => {
      reconnectingWebSocket.addEventListener('close', (event) => {
        resolve(event);
      });
      wsServer.close();
    });
    expect(receivedEvent?.type).toStrictEqual('close');
  });
});

describe('SubscriptionEmitter', () => {
  test('getCriteria()', () => {
    const emitter = new SubscriptionEmitter();
    expect(emitter.getCriteria().size).toStrictEqual(0);
    emitter._addCriteria('Communication');
    expect(emitter.getCriteria().size).toStrictEqual(1);

    // Should be able to add again without changing count
    emitter._addCriteria('Communication');
    expect(emitter.getCriteria().size).toStrictEqual(1);

    emitter._addCriteria('DiagnosticReport');
    expect(emitter.getCriteria().size).toStrictEqual(2);

    emitter._removeCriteria('DiagnosticReport');
    expect(emitter.getCriteria().size).toStrictEqual(1);
  });
});

describe('SubscriptionManager', () => {
  describe('Constructor', () => {
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeEach(() => {
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
    });

    afterEach(async () => {
      defaultManager.closeWebSocket();
      await sleep(0);
      WS.clean();
    });

    test('should throw if not passed a `MedplumClient`', () => {
      // @ts-expect-error Invalid value for `medplum`
      expect(() => new SubscriptionManager(undefined, 'wss://example.com/ws/subscriptions-r4')).toThrow(
        OperationOutcomeError
      );
    });

    test('should throw if `wsUrl` is not a URL or URL string', async () => {
      // @ts-expect-error Invalid value for `wsUrl`
      expect(() => new SubscriptionManager(medplum, undefined)).toThrow(OperationOutcomeError);
      // @ts-expect-error Invalid value for `wsUrl`
      expect(() => new SubscriptionManager(medplum, new WebSocket('wss://example.com/ws/subscriptions-r4'))).toThrow(
        OperationOutcomeError
      );
    });

    test('should NOT throw if `wsUrl` is a VALID URL or URL string', async () => {
      const manager1 = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      onTestFinished(() => manager1.closeWebSocket());
      expect(manager1).toBeDefined();
      await wsServer.connected;

      const manager2 = new SubscriptionManager(medplum, new URL('wss://example.com/ws/subscriptions-r4'));
      onTestFinished(() => manager2.closeWebSocket());
      expect(manager2).toBeDefined();
      await wsServer.connected;
    });

    test('should throw if `wsUrl` is an INVALID URL string', () => {
      expect(() => new SubscriptionManager(medplum, 'abc123')).toThrow(OperationOutcomeError);
    });
  });

  describe('addCriteria()', () => {
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeEach(() => {
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
    });

    afterEach(async () => {
      defaultManager.closeWebSocket();
      await sleep(0);
      WS.clean();
    });

    beforeAll(() => {
      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });
    });

    test('should add a criteria and receive messages for that criteria', async () => {
      await wsServer.connected;

      const emitter = defaultManager.addCriteria('Communication');
      expect(emitter).toBeInstanceOf(SubscriptionEmitter);

      const connectPromise = new Promise<string>((resolve) => {
        const handler = (event: SubscriptionEventMap['connect']): void => {
          emitter.removeEventListener('connect', handler);
          resolve(event.payload.subscriptionId);
        };
        emitter.addEventListener('connect', handler);
      });

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const subscriptionId = await connectPromise;

      expect(typeof subscriptionId).toStrictEqual('string');

      const timestamp = new Date().toISOString();
      const resource = { resourceType: 'Communication', id: generateId() } as Communication;
      const sentBundle = {
        resourceType: 'Bundle',
        timestamp,
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'SubscriptionStatus',
              type: 'event-notification',
              subscription: { reference: `Subscription/${subscriptionId}` },
              notificationEvent: [{ eventNumber: '0', timestamp, focus: createReference(resource) }],
            },
          },
          {
            resource,
            fullUrl: `https://example.com/fhir/R4/Communication/${resource.id}`,
          },
        ],
      } as Bundle;

      const receivedBundle = await new Promise<Bundle>((resolve) => {
        const handler = (event: SubscriptionEventMap['message']): void => {
          resolve(event.payload);
          emitter.removeEventListener('message', handler);
        };
        emitter.addEventListener('message', handler);

        wsServer.send(sentBundle);
      });
      expect(receivedBundle).toStrictEqual(sentBundle);
    });

    test('should not bind or create resources while unauthenticated', async () => {
      await wsServer.connected;

      const getProfileSpy = vi.spyOn(medplum, 'getProfile').mockReturnValue(undefined);
      const createSpy = vi.spyOn(medplum, 'createResource');

      const emitter = defaultManager.addCriteria('Communication');
      expect(emitter).toBeInstanceOf(SubscriptionEmitter);

      // Give any async rebind a chance to run — it should be skipped while unauthenticated
      await sleep(50);

      // No Subscription resource is created and no $get-ws-binding-token call is made
      expect(createSpy).not.toHaveBeenCalled();

      getProfileSpy.mockRestore();
      createSpy.mockRestore();
    });

    test('should emit `error` when token or url missing from `Subscription/$get-ws-binding-token` operation', async () => {
      const originalError = console.error;
      console.error = vi.fn();

      const manager1 = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      await wsServer.connected;

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      const criteriaEmitter1 = manager1.addCriteria('Communication');

      const [masterEvent1, criteriaEvent1] = await new Promise<SubscriptionEventMap['error'][]>((resolve, reject) => {
        const promises = [];
        promises.push(
          new Promise<SubscriptionEventMap['error']>((resolve) => {
            manager1.getMasterEmitter().addEventListener('error', (event) => {
              resolve(event);
            });
          })
        );
        promises.push(
          new Promise<SubscriptionEventMap['error']>((resolve) => {
            criteriaEmitter1.addEventListener('error', (event) => {
              resolve(event);
            });
          })
        );

        Promise.all(promises).then(resolve).catch(reject);
      });

      expect(masterEvent1?.type).toStrictEqual('error');
      expect(masterEvent1?.payload).toBeInstanceOf(OperationOutcomeError);
      expect(criteriaEvent1?.type).toStrictEqual('error');
      expect(criteriaEvent1?.payload).toBeInstanceOf(OperationOutcomeError);

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
          ],
        };
      });

      const manager2 = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      await wsServer.connected;

      const criteriaEmitter2 = manager2.addCriteria('Communication');

      const [masterEvent2, criteriaEvent2] = await new Promise<SubscriptionEventMap['error'][]>((resolve, reject) => {
        const promises = [];
        promises.push(
          new Promise<SubscriptionEventMap['error']>((resolve) => {
            manager2.getMasterEmitter().addEventListener('error', (event) => {
              resolve(event);
            });
          })
        );
        promises.push(
          new Promise<SubscriptionEventMap['error']>((resolve) => {
            criteriaEmitter2.addEventListener('error', (event) => {
              resolve(event);
            });
          })
        );

        Promise.all(promises).then(resolve).catch(reject);
      });

      expect(masterEvent2?.type).toStrictEqual('error');
      expect(masterEvent2?.payload).toBeInstanceOf(OperationOutcomeError);
      expect(criteriaEvent2?.type).toStrictEqual('error');
      expect(criteriaEvent2?.payload).toBeInstanceOf(OperationOutcomeError);

      expect(console.error).toHaveBeenCalledTimes(2);
      console.error = originalError;

      manager1.closeWebSocket();
      manager2.closeWebSocket();
    });

    test('should track separate `Subscription` resources for same criteria with different `subscriptionProps`', async () => {
      const originalWarn = console.warn;
      console.warn = vi.fn();

      await wsServer.connected;

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${SECOND_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      defaultManager.addCriteria('Communication');
      medplum.addNextResourceId(SECOND_SUBSCRIPTION_ID);
      defaultManager.addCriteria('Communication', {
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      });

      expect(defaultManager.getCriteriaCount()).toStrictEqual(2);

      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      defaultManager.removeCriteria('Communication', {
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      });
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // Wait for GC timers to fire and finalize unreferenced entries
      await sleep(100);

      console.warn = originalWarn;
      medplum.addNextResourceId(MOCK_SUBSCRIPTION_ID);
    });
  });

  describe('removeCriteria()', () => {
    let wsServer: WS;
    let emitter: SubscriptionEmitter;
    let defaultManager: SubscriptionManager;

    beforeAll(async () => {
      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');

      await wsServer.connected;

      emitter = defaultManager.addCriteria('Communication');
      expect(emitter).toBeInstanceOf(SubscriptionEmitter);

      const connectPromise = new Promise<string>((resolve) => {
        const handler = (event: SubscriptionEventMap['connect']): void => {
          emitter.removeEventListener('connect', handler);
          resolve(event.payload.subscriptionId);
        };
        emitter.addEventListener('connect', handler);
      });

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const subscriptionId = await connectPromise;
      expect(typeof subscriptionId).toStrictEqual('string');
    });

    afterAll(async () => {
      defaultManager.closeWebSocket();
      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });

    test('should not throw when remove has been called on a criteria that is not known', () => {
      const originalWarn = console.warn;
      console.warn = vi.fn();
      expect(() => defaultManager.removeCriteria('DiagnosticReport')).not.toThrow();
      expect(console.warn).toHaveBeenCalledTimes(1);
      console.warn = originalWarn;
    });

    test('should not clean up a criteria if there are outstanding listeners', async () => {
      let success = false;
      const emitter = defaultManager.addCriteria('Communication');
      expect(emitter).toBeInstanceOf(SubscriptionEmitter);

      let receivedDisconnect = false;
      const handler = (): void => {
        emitter.removeEventListener('disconnect', handler);
        if (!success) {
          receivedDisconnect = true;
        }
      };
      emitter.addEventListener('disconnect', handler);

      defaultManager.removeCriteria('Communication');

      expect(wsServer).not.toHaveReceivedMessages([{ type: 'unbind-from-token', payload: { token: 'token-123' } }]);

      emitter.removeEventListener('disconnect', handler);
      success = true;

      if (receivedDisconnect) {
        throw new Error('Received `disconnect` when not expected');
      }
    });

    test('should clean up for a criteria if we are the last subscriber', async () => {
      let success = false;

      const handler = (): void => {
        emitter.removeEventListener('disconnect', handler);
        expect(true).toBeTruthy();
        success = true;
      };
      emitter.addEventListener('disconnect', handler);

      defaultManager.removeCriteria('Communication');

      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: 'token-123' } });

      emitter.removeEventListener('disconnect', handler);
      if (!success) {
        throw new Error('Expected to receive `disconnect` message');
      }
    });
  });

  describe('getCriteriaCount()', () => {
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeAll(() => {
      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      wsServer = new WS('wss://example.com/ws/subscriptions-r4');
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
    });

    afterAll(async () => {
      defaultManager.closeWebSocket();
      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });

    test('should return the correct amount of criteria', async () => {
      const originalWarn = console.warn;
      console.warn = vi.fn();

      await wsServer.connected;

      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);
      defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
      defaultManager.addCriteria('Communication', {
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      });
      expect(defaultManager.getCriteriaCount()).toStrictEqual(2);
      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
      defaultManager.removeCriteria('Communication', {
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      });
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // Wait for GC timers to fire and finalize unreferenced entries
      await sleep(100);

      console.warn = originalWarn;
    });
  });

  describe('closeWebSocket()', () => {
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeEach(() => {
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
    });

    afterEach(async () => {
      defaultManager.closeWebSocket();
      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });

    test('should close websocket and emit `close` when called', async () => {
      await wsServer.connected;

      const criteriaEmitter = defaultManager.addCriteria('Communication');

      const [masterEvent, criteriaEvent] = await new Promise<SubscriptionEventMap['close'][]>((resolve, reject) => {
        const promises = [];
        promises.push(
          new Promise<SubscriptionEventMap['close']>((resolve) => {
            defaultManager.getMasterEmitter().addEventListener('close', (event) => {
              resolve(event);
            });
          })
        );
        promises.push(
          new Promise<SubscriptionEventMap['close']>((resolve) => {
            criteriaEmitter.addEventListener('close', (event) => {
              resolve(event);
            });
          })
        );

        expect(() => defaultManager.closeWebSocket()).not.toThrow();
        Promise.all(promises).then(resolve).catch(reject);
      });

      await wsServer.closed;
      expect(masterEvent?.type).toStrictEqual('close');
      expect(criteriaEvent?.type).toStrictEqual('close');
    });

    test('should not emit close twice', async () => {
      await wsServer.connected;

      const event = await new Promise<SubscriptionEventMap['close']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('close', (event) => {
          resolve(event);
        });
        expect(() => defaultManager.closeWebSocket()).not.toThrow();
      });
      expect(event?.type).toStrictEqual('close');

      await wsServer.closed;

      await new Promise<void>((resolve, reject) => {
        defaultManager.getMasterEmitter().addEventListener('close', () => {
          reject(new Error('Expected not to call'));
        });
        expect(() => defaultManager.closeWebSocket()).not.toThrow();
        setTimeout(() => resolve(), 250);
      });

      await wsServer.closed;
    });
  });

  describe('getMasterEmitter()', () => {
    test('should always get the same emitter', async () => {
      const wsServer = new WS('wss://example.com/ws/subscriptions-r4');
      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      onTestFinished(() => manager.closeWebSocket());
      await wsServer.connected;
      expect(manager.getMasterEmitter()).toStrictEqual(manager.getMasterEmitter());

      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });
  });

  describe('reconnectIfNeeded()', () => {
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeEach(() => {
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
    });

    afterEach(async () => {
      defaultManager.closeWebSocket();
      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });

    test('should be a no-op if WebSocket is connecting', async () => {
      // WebSocket starts in CONNECTING state before the server accepts the connection
      expect(defaultManager.getWebSocket().readyState).toStrictEqual(WebSocket.CONNECTING);

      // Spy on reconnectWebSocket to verify it's not called
      const reconnectSpy = vi.spyOn(defaultManager, 'reconnectWebSocket');

      // Call reconnectIfNeeded - should return immediately without reconnecting
      await defaultManager.reconnectIfNeeded();

      // Verify reconnectWebSocket was NOT called
      expect(reconnectSpy).not.toHaveBeenCalled();

      // WebSocket should still be in CONNECTING state (unchanged)
      expect(defaultManager.getWebSocket().readyState).toStrictEqual(WebSocket.CONNECTING);

      reconnectSpy.mockRestore();
    });
  });

  describe('Scenarios', () => {
    let medplum: MockMedplumClient;
    let wsServer: WS;
    let defaultManager: SubscriptionManager;

    beforeEach(() => {
      medplum = new MockMedplumClient();
      medplum.addNextResourceId(MOCK_SUBSCRIPTION_ID);

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${SECOND_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'token',
              valueString: 'token-123',
            },
            {
              name: 'expiration',
              valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            {
              name: 'websocket-url',
              valueUrl: 'wss://example.com/ws/subscriptions-r4',
            },
          ],
        };
      });

      defaultManager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
    });

    afterEach(async () => {
      defaultManager.closeWebSocket();
      wsServer.close();
      await wsServer.closed;
      WS.clean();
    });

    test("should warn when receiving notification for subscription we aren't expecting", async () => {
      const originalWarn = console.warn;
      console.warn = vi.fn();

      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4');
      onTestFinished(() => manager.closeWebSocket());
      await wsServer.connected;

      const timestamp = new Date().toISOString();
      const resource = { resourceType: 'Communication', id: generateId() } as Communication;
      const sentBundle = {
        resourceType: 'Bundle',
        timestamp,
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'SubscriptionStatus',
              type: 'event-notification',
              subscription: { reference: `Subscription/${MOCK_SUBSCRIPTION_ID}` },
              notificationEvent: [{ eventNumber: '0', timestamp, focus: createReference(resource) }],
            },
          },
          {
            resource,
            fullUrl: `https://example.com/fhir/R4/Communication/${resource.id}`,
          },
        ],
      } as Bundle;

      wsServer.send(sentBundle);

      expect(console.warn).toHaveBeenCalled();
      console.warn = originalWarn;
    });

    test('should emit `heartbeat` event when heartbeat received', async () => {
      await wsServer.connected;

      const timestamp = new Date().toISOString();
      const sentBundle = {
        resourceType: 'Bundle',
        timestamp,
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'SubscriptionStatus',
              status: 'active',
              type: 'heartbeat',
              subscription: { reference: `Subscription/${MOCK_SUBSCRIPTION_ID}` },
            },
          },
        ],
      } as Bundle;

      const receivedBundle = await new Promise<Bundle>((resolve) => {
        const emitter = defaultManager.getMasterEmitter();
        emitter.addEventListener('heartbeat', (event) => {
          resolve(event.payload);
        });
        wsServer.send(sentBundle);
      });

      expect(receivedBundle).toStrictEqual(sentBundle);
    });

    test('should warn and ignore WebSocket messages without a SubscriptionStatus', async () => {
      const originalWarn = console.warn;
      console.warn = vi.fn();

      await wsServer.connected;

      const emitter = defaultManager.addCriteria('Communication');
      const errorListener = vi.fn();
      defaultManager.getMasterEmitter().addEventListener('error', errorListener);
      emitter.addEventListener('error', errorListener);

      // Parseable, but neither a `pong` nor a notification Bundle
      wsServer.send('invalid_json');
      // A Bundle with no SubscriptionStatus entry
      wsServer.send({ resourceType: 'Bundle', type: 'history', entry: [] });

      // The manager should still be alive and processing messages afterwards
      const timestamp = new Date().toISOString();
      const heartbeatBundle = {
        resourceType: 'Bundle',
        timestamp,
        type: 'history',
        entry: [
          {
            resource: {
              resourceType: 'SubscriptionStatus',
              status: 'active',
              type: 'heartbeat',
              subscription: { reference: `Subscription/${MOCK_SUBSCRIPTION_ID}` },
            },
          },
        ],
      } as Bundle;

      const receivedBundle = await new Promise<Bundle>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('heartbeat', (event) => {
          resolve(event.payload);
        });
        wsServer.send(heartbeatBundle);
      });

      expect(receivedBundle).toStrictEqual(heartbeatBundle);
      expect(console.warn).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenNthCalledWith(
        1,
        'Received WebSocket message without a SubscriptionStatus resource; ignoring',
        'invalid_json'
      );
      expect(console.warn).toHaveBeenNthCalledWith(
        2,
        'Received WebSocket message without a SubscriptionStatus resource; ignoring',
        { resourceType: 'Bundle', type: 'history', entry: [] }
      );
      expect(errorListener).not.toHaveBeenCalled();
      console.warn = originalWarn;
    });

    test('should reconnect after WebSocket disconnects and receive messages', async () => {
      // TODO: Figure out why we are getting so many warnings around receiving messages for unknown subscriptions
      // This seems to happen only when running the whole test suite
      // In isolation, this console.warn mock reports 0 calls :thinking-face:
      console.warn = vi.fn();

      const receivedEvent1Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      await wsServer.connected;

      const receivedEvent1 = await receivedEvent1Promise;
      expect(receivedEvent1?.type).toStrictEqual('open');

      const receivedEvent2Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      const emitter = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const receivedEvent2 = await receivedEvent2Promise;
      expect(receivedEvent2.type).toStrictEqual('connect');

      const receivedEvent3Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, MOCK_SUBSCRIPTION_ID, 'Hello, Medplum!');

      const receivedEvent3 = await receivedEvent3Promise;
      expect(receivedEvent3.type).toStrictEqual('message');

      const receivedEvent4Promise = new Promise<SubscriptionEventMap['close']>((resolve) => {
        emitter.addEventListener('close', (event) => {
          resolve(event);
        });
      });
      wsServer.close();

      const receivedEvent4 = await receivedEvent4Promise;
      expect(receivedEvent4?.type).toStrictEqual('close');

      await wsServer.closed;
      WS.clean();

      // Make sure count is still 1 after closing WebSocket
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      const receivedEvent5Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        emitter.addEventListener('open', (event) => {
          resolve(event);
        });
      });

      // Now we we reopen the server, the emitter should emit `open`
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });

      const receivedEvent5 = await receivedEvent5Promise;
      expect(receivedEvent5?.type).toStrictEqual('open');

      await wsServer.connected;

      const receivedEvent6Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        emitter.addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      // Old token should be unbound before new bind
      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: 'token-123' } });
      // Make sure we establish the subscription
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      // Give some time to add subscription to list on client
      await sleep(100);
      // Then send a handshake message
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      // Now check connect was emitted
      const receivedEvent6 = await receivedEvent6Promise;
      expect(receivedEvent6.type).toStrictEqual('connect');
      expect(typeof receivedEvent6?.payload?.subscriptionId).toStrictEqual('string');
      expect(receivedEvent6?.payload?.subscriptionId?.length).toBeGreaterThan(0);

      // Make sure we get notifications for subscription events
      const receivedEvent7Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, MOCK_SUBSCRIPTION_ID, 'Hello, again!');
      const receivedEvent7 = await receivedEvent7Promise;
      expect(receivedEvent7.type).toStrictEqual('message');
    }, 30000);

    test('should emit close when pong not received from server within time limit', async () => {
      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4', {
        pingIntervalMs: 500,
      });
      onTestFinished(() => manager.closeWebSocket());
      const receivedEvent1Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        manager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      await wsServer.connected;

      const receivedEvent1 = await receivedEvent1Promise;
      expect(receivedEvent1?.type).toStrictEqual('open');

      // Wait for ping to be received
      await expect(wsServer).toReceiveMessage({ type: 'ping' });

      const receivedEvent3Promise = new Promise<SubscriptionEventMap['close']>((resolve) => {
        manager.getMasterEmitter().addEventListener('close', (event) => {
          resolve(event);
        });
      });

      const closeEvent = await receivedEvent3Promise;
      expect(closeEvent.type).toStrictEqual('close');
    });

    test('should NOT emit close if server responds with pong', async () => {
      wsServer.on('connection', (socket) => {
        socket.on('message', (msg) => {
          const data = JSON.parse(msg as string) as { type?: string };
          if (data?.type === 'ping') {
            socket.send(JSON.stringify({ type: 'pong' }));
          }
        });
      });

      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4', {
        pingIntervalMs: 500,
      });
      onTestFinished(() => manager.closeWebSocket());
      const receivedEvent1Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        manager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      await wsServer.connected;

      const receivedEvent1 = await receivedEvent1Promise;
      expect(receivedEvent1?.type).toStrictEqual('open');

      // Wait for ping to be received
      await expect(wsServer).toReceiveMessage({ type: 'ping' });

      let receivedClose = false;
      manager.getMasterEmitter().addEventListener('close', () => {
        receivedClose = true;
      });

      // Then wait for potential close
      await sleep(1500);

      expect(receivedClose).toStrictEqual(false);
    });

    test('should reconnect WebSocket and receive messages after closeWebSocket and addCriteria', async () => {
      // This test reproduces the bug where calling closeWebSocket (e.g., when a component
      // using useSubscription unmounts and criteria count goes to 0) prevents future
      // subscriptions from working when addCriteria is called again (e.g., component remounts)

      const receivedEvent1Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      await wsServer.connected;

      const receivedEvent1 = await receivedEvent1Promise;
      expect(receivedEvent1?.type).toStrictEqual('open');

      // Step 1: Add criteria and verify subscription works
      const receivedEvent2Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      const emitter1 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const receivedEvent2 = await receivedEvent2Promise;
      expect(receivedEvent2.type).toStrictEqual('connect');

      // Verify we can receive messages
      const receivedEvent3Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter1.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, MOCK_SUBSCRIPTION_ID, 'Hello, Medplum!');

      const receivedEvent3 = await receivedEvent3Promise;
      expect(receivedEvent3.type).toStrictEqual('message');

      // Step 2: Remove criteria and close WebSocket (simulating component unmount)
      // Note: We listen on masterSubEmitter because removeCriteria removes the criteria entry
      // from the map, so the close event won't be dispatched to emitter1
      const receivedClosePromise = new Promise<SubscriptionEventMap['close']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('close', (event) => {
          resolve(event);
        });
      });

      // Remove criteria and close WebSocket (this is what happens when useSubscription unmounts
      // and the debounce timeout fires - criteria count goes to 0 and closeWebSocket is called)
      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // Close the WebSocket (simulating what the client does when criteria count hits 0)
      defaultManager.closeWebSocket();

      const receivedClose = await receivedClosePromise;
      expect(receivedClose?.type).toStrictEqual('close');

      await wsServer.closed;
      WS.clean();

      // Step 3: Set up a new WebSocket server and add criteria again (simulating component remount)
      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });

      medplum.addNextResourceId(SECOND_SUBSCRIPTION_ID);

      const receivedEvent4Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      // Add criteria again - this should trigger a reconnect
      const emitter2 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      // BUG: Without the fix, the WebSocket won't reconnect because:
      // 1. closeWebSocket() sets shouldReconnect = false on the ReconnectingWebSocket
      // 2. subscribeToCriteria() returns early because ws.readyState is CLOSED
      // The fix should call reconnectWebSocket() when adding criteria to a closed WebSocket

      const receivedEvent4 = await receivedEvent4Promise;
      expect(receivedEvent4?.type).toStrictEqual('open');

      await wsServer.connected;

      const receivedEvent5Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        emitter2.addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      // Verify we receive the bind message for the new subscription
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      await sleep(100);
      sendHandshakeBundle(wsServer, SECOND_SUBSCRIPTION_ID);

      const receivedEvent5 = await receivedEvent5Promise;
      expect(receivedEvent5.type).toStrictEqual('connect');

      // Step 4: Verify we can receive messages on the new subscription
      const receivedEvent6Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter2.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, SECOND_SUBSCRIPTION_ID, 'Hello again after reconnect!');

      const receivedEvent6 = await receivedEvent6Promise;
      expect(receivedEvent6.type).toStrictEqual('message');
    }, 30000);

    test('keeps a criteria added while the WebSocket is closing, and unbinds it on release', async () => {
      await wsServer.connected;
      defaultManager.closeWebSocket();
      expect(defaultManager.getWebSocket().readyState).toStrictEqual(WebSocket.CLOSING);

      defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      defaultManager.removeCriteria('Communication');
      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: 'token-123' } });
      expect(warnSpy).not.toHaveBeenCalledWith(
        'Criteria not known to `SubscriptionManager`. Possibly called remove too many times.'
      );
      warnSpy.mockRestore();
    });

    test('should reconnect WebSocket and refresh subscriptions when profile changes', async () => {
      const receivedEvent1Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('open', (event) => {
          resolve(event);
        });
      });

      await wsServer.connected;

      const receivedEvent1 = await receivedEvent1Promise;
      expect(receivedEvent1?.type).toStrictEqual('open');

      const receivedEvent2Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      const emitter1 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const receivedEvent2 = await receivedEvent2Promise;
      expect(receivedEvent2.type).toStrictEqual('connect');

      const receivedEvent3Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter1.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, MOCK_SUBSCRIPTION_ID, 'Hello, Medplum!');

      const receivedEvent3 = await receivedEvent3Promise;
      expect(receivedEvent3.type).toStrictEqual('message');

      const receivedEvent4Promise = new Promise<SubscriptionEventMap['close']>((resolve) => {
        emitter1.addEventListener('close', (event) => {
          resolve(event);
        });
      });

      medplum.setProfile(undefined);

      const receivedEvent4 = await receivedEvent4Promise;
      expect(receivedEvent4.type).toStrictEqual('close');

      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      await wsServer.closed;
      WS.clean();

      const receivedEvent5Promise = new Promise<SubscriptionEventMap['open']>((resolve) => {
        emitter1.addEventListener('open', (event) => {
          resolve(event);
        });
      });

      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });

      // Set profile to a new profile — triggers reconnect, which reuses the existing
      // Subscription resource (subscriptionId is preserved across reconnects)
      medplum.setProfile({ resourceType: 'Practitioner', id: generateId() });

      const receivedEvent5 = await receivedEvent5Promise;
      expect(receivedEvent5.type).toStrictEqual('open');

      const receivedEvent6Promise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        defaultManager.getMasterEmitter().addEventListener('connect', (event) => {
          resolve(event);
        });
      });

      const emitter2 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      // Old token unbound before new bind on reconnect
      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: 'token-123' } });
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      await sleep(100);
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const receivedEvent6 = await receivedEvent6Promise;
      expect(receivedEvent6.type).toStrictEqual('connect');

      const receivedEvent7Promise = new Promise<SubscriptionEventMap['message']>((resolve) => {
        emitter2.addEventListener('message', (event) => {
          resolve(event);
        });
      });

      await sendSubscriptionMessage(wsServer, medplum, MOCK_SUBSCRIPTION_ID, 'Hello, Medplum!');

      const receivedEvent7 = await receivedEvent7Promise;
      expect(receivedEvent7.type).toStrictEqual('message');
    });

    test('should recreate the Subscription rather than reuse a dropped subscriptionId after reconnect', async () => {
      // Regression: the server drops the Subscription bound to a connection when it
      // closes, so on reconnect refreshAllSubscriptions clears subscriptionId and
      // rebindCriteriaEntry creates a fresh Subscription on the new connection. Reusing
      // the old id would fail $get-ws-binding-token ("Not found") on every reconnect, and
      // the criteria would stop delivering until a full page reload.
      const createResourceSpy = vi.spyOn(medplum, 'createResource');

      await wsServer.connected;

      const firstConnect = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        const handler = (event: SubscriptionEventMap['connect']): void => {
          defaultManager.getMasterEmitter().removeEventListener('connect', handler);
          resolve(event);
        };
        defaultManager.getMasterEmitter().addEventListener('connect', handler);
      });

      const emitter = defaultManager.addCriteria('Communication');
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      expect((await firstConnect).payload.subscriptionId).toStrictEqual(MOCK_SUBSCRIPTION_ID);
      expect(createResourceSpy).toHaveBeenCalledTimes(1);

      // Drop the connection — the server discards the Subscription bound to it.
      const closed = new Promise<SubscriptionEventMap['close']>((resolve) => {
        const handler = (event: SubscriptionEventMap['close']): void => {
          emitter.removeEventListener('close', handler);
          resolve(event);
        };
        emitter.addEventListener('close', handler);
      });
      wsServer.close();
      await closed;
      await wsServer.closed;
      WS.clean();

      // The recreated Subscription is assigned a new id on reconnect.
      medplum.addNextResourceId(SECOND_SUBSCRIPTION_ID);

      const reopened = new Promise<SubscriptionEventMap['open']>((resolve) => {
        const handler = (event: SubscriptionEventMap['open']): void => {
          emitter.removeEventListener('open', handler);
          resolve(event);
        };
        emitter.addEventListener('open', handler);
      });

      const secondConnect = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        const handler = (event: SubscriptionEventMap['connect']): void => {
          defaultManager.getMasterEmitter().removeEventListener('connect', handler);
          resolve(event);
        };
        defaultManager.getMasterEmitter().addEventListener('connect', handler);
      });

      wsServer = new WS('wss://example.com/ws/subscriptions-r4', { jsonProtocol: true });
      await reopened;
      await wsServer.connected;

      // Wait for the recreated subscription to bind on the new connection. An unbind for
      // the old token may precede it depending on close timing, so assert on the bind
      // rather than the exact message sequence.
      await vi.waitFor(
        () => {
          expect(wsServer.messages).toContainEqual({ type: 'bind-with-token', payload: { token: 'token-123' } });
        },
        { timeout: 5000 }
      );
      sendHandshakeBundle(wsServer, SECOND_SUBSCRIPTION_ID);

      // A fresh Subscription was created and bound, not the dropped id reused.
      expect((await secondConnect).payload.subscriptionId).toStrictEqual(SECOND_SUBSCRIPTION_ID);
      expect(createResourceSpy).toHaveBeenCalledTimes(2);
    }, 30000);

    test('should rebind subscription when token is about to expire', async () => {
      console.warn = vi.fn();

      const EXPIRING_TOKEN = 'expiring-token-123';
      const REFRESHED_TOKEN = 'refreshed-token-456';

      let tokenCallCount = 0;
      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        tokenCallCount++;
        return {
          resourceType: 'Parameters',
          parameter: [
            { name: 'token', valueString: tokenCallCount === 1 ? EXPIRING_TOKEN : REFRESHED_TOKEN },
            {
              name: 'expiration',
              // First call: token expires within WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS, triggering rebind
              // Second call: token expires far in the future
              valueDateTime:
                tokenCallCount === 1
                  ? new Date(Date.now() + WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS / 2).toISOString()
                  : new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            { name: 'websocket-url', valueUrl: 'wss://example.com/ws/subscriptions-r4' },
          ],
        };
      });

      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4', {
        pingIntervalMs: 60_000,
      });

      // Wait for this manager's WebSocket to open
      await new Promise<void>((resolve) => {
        manager.getMasterEmitter().addEventListener('open', () => resolve());
      });

      const emitter = manager.addCriteria('Communication');

      // Set up connect listener before sending handshake (events fire synchronously)
      const connectPromise = new Promise<void>((resolve) => {
        emitter.addEventListener('connect', () => resolve());
      });

      // Should receive initial bind with the expiring token
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: EXPIRING_TOKEN } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      await connectPromise;

      // Wait for the token refresh interval to fire and trigger rebind
      await sleep(300);

      // Should have rebound with the refreshed token
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: REFRESHED_TOKEN } });

      expect(tokenCallCount).toBe(2);

      manager.closeWebSocket();
    });

    test('should emit error on master emitter when rebindCriteriaEntry rejects during token refresh', async () => {
      const EXPIRING_TOKEN = 'expiring-token-123';

      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        return {
          resourceType: 'Parameters',
          parameter: [
            { name: 'token', valueString: EXPIRING_TOKEN },
            {
              name: 'expiration',
              // Token expires within the grace period so checkTokenExpirations triggers a rebind
              valueDateTime: new Date(Date.now() + WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS / 2).toISOString(),
            },
            { name: 'websocket-url', valueUrl: 'wss://example.com/ws/subscriptions-r4' },
          ],
        };
      });

      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4', {
        pingIntervalMs: 60_000,
      });

      await new Promise<void>((resolve) => {
        manager.getMasterEmitter().addEventListener('open', () => resolve());
      });

      const emitter = manager.addCriteria('Communication');

      const connectPromise = new Promise<void>((resolve) => {
        emitter.addEventListener('connect', () => resolve());
      });

      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: EXPIRING_TOKEN } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);
      await connectPromise;

      // Mock rebindCriteriaEntry to reject so the outer .catch in checkTokenExpirations fires
      const rebindError = new Error('Unexpected rebind failure');
      vi.spyOn(manager as any, 'rebindCriteriaEntry').mockRejectedValueOnce(rebindError);

      const errorEventPromise = new Promise<SubscriptionEventMap['error']>((resolve) => {
        manager.getMasterEmitter().addEventListener('error', (event) => {
          resolve(event);
        });
      });

      // Wait for the token refresh interval (mocked to 150ms) to fire
      await sleep(300);

      const errorEvent = await errorEventPromise;
      expect(errorEvent.type).toStrictEqual('error');
      expect(errorEvent.payload).toBe(rebindError);

      manager.closeWebSocket();
    });

    test('should restore pending entry when re-subscribing during in-flight subscribe', async () => {
      await wsServer.connected;

      // Defer the first createResource call so we can remove the criteria while the subscribe is in-flight.
      let resolveFirstCreate!: (value: { id: string }) => void;
      const createSpy = vi.spyOn(medplum, 'createResource').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstCreate = resolve as (value: { id: string }) => void;
          })
      );

      // 1. addCriteria kicks off subscribeToCriteria → rebindCriteriaEntry → createResource (deferred)
      const emitter1 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      // 2. Remove while the first subscribe is still in-flight — refCount drops to 0
      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // 3. Re-subscribe — rescues the entry (same emitter), kicks off a fresh subscribe
      const emitter2 = defaultManager.addCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
      expect(emitter2).toBe(emitter1);

      // 4. Resolve the deferred createResource — first rebind detects generation mismatch
      //    and bails, but the second rebind (from step 3) completes normally
      resolveFirstCreate({ id: MOCK_SUBSCRIPTION_ID });
      await sleep(0);

      // The second subscribe chain completes → sends bind-with-token
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });

      // 5. Send handshake → state transitions to 'active'
      const connectPromise = new Promise<SubscriptionEventMap['connect']>((resolve) => {
        emitter2.addEventListener('connect', (event) => resolve(event));
      });

      await sleep(100);
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);

      const connectEvent = await connectPromise;
      expect(connectEvent.type).toStrictEqual('connect');
      expect(connectEvent.payload.subscriptionId).toStrictEqual(MOCK_SUBSCRIPTION_ID);

      // Verify the entry reached 'active' with the correct subscription
      const entriesBySubId = (defaultManager as any).criteriaEntriesBySubscriptionId as Map<
        string,
        { state: CriteriaState; token: string }
      >;
      const entry = entriesBySubId.get(MOCK_SUBSCRIPTION_ID);
      expect(entry).toBeDefined();
      expect(entry?.state).toStrictEqual('active');
      expect(entry?.token).toStrictEqual('token-123');

      createSpy.mockRestore();
    });

    test('should unbind both old and new tokens when removeCriteria races with token refresh', async () => {
      const INITIAL_TOKEN = 'initial-token';
      const REFRESH_TOKEN = 'refresh-token';

      let tokenCallCount = 0;
      medplum.router.addRoute('GET', `fhir/R4/Subscription/${MOCK_SUBSCRIPTION_ID}/$get-ws-binding-token`, () => {
        tokenCallCount++;
        return {
          resourceType: 'Parameters',
          parameter: [
            { name: 'token', valueString: tokenCallCount === 1 ? INITIAL_TOKEN : REFRESH_TOKEN },
            {
              name: 'expiration',
              // First call: token that will trigger refresh on next check
              // Second call: normal long expiry
              valueDateTime:
                tokenCallCount === 1
                  ? new Date(Date.now() + WS_SUB_TOKEN_EXPIRY_GRACE_PERIOD_MS / 2).toISOString()
                  : new Date(Date.now() + ONE_HOUR).toISOString(),
            },
            { name: 'websocket-url', valueUrl: 'wss://example.com/ws/subscriptions-r4' },
          ],
        };
      });

      const manager = new SubscriptionManager(medplum, 'wss://example.com/ws/subscriptions-r4', {
        pingIntervalMs: 60_000,
      });

      await new Promise<void>((resolve) => {
        manager.getMasterEmitter().addEventListener('open', () => resolve());
      });

      // Subscribe and wait until fully active
      const emitter = manager.addCriteria('Communication');
      const connectPromise = new Promise<void>((resolve) => {
        emitter.addEventListener('connect', () => resolve());
      });
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: INITIAL_TOKEN } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);
      await connectPromise;

      // Intercept the refresh's $get-ws-binding-token call with a deferred promise.
      // During a refresh, subscriptionId is already set so createResource is skipped —
      // medplum.get is the first async gap.
      let resolveRefreshGet!: (value: Parameters) => void;
      const getSpy = vi.spyOn(medplum, 'get').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefreshGet = resolve;
          }) as any
      );

      // Trigger the token refresh by advancing past the refresh interval
      await sleep(300);

      // removeCriteria while refresh is in-flight — the INITIAL_TOKEN will be unbound
      // when the GC timer finalizes the unreferenced entry
      manager.removeCriteria('Communication');
      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: INITIAL_TOKEN } });

      // Resolve the deferred $get-ws-binding-token — should detect refCount=0 (stale) and
      // bail without binding or unbinding (the token was never bound, so the server has
      // no active entry for it — unbinding is unnecessary)
      resolveRefreshGet({
        resourceType: 'Parameters',
        parameter: [
          { name: 'token', valueString: REFRESH_TOKEN },
          { name: 'expiration', valueDateTime: new Date(Date.now() + ONE_HOUR).toISOString() },
          { name: 'websocket-url', valueUrl: 'wss://example.com/ws/subscriptions-r4' },
        ],
      });
      await sleep(0);

      // Entry fully removed, nothing left in the lookup
      const entriesBySubId = (manager as any).criteriaEntriesBySubscriptionId as Map<string, unknown>;
      expect(entriesBySubId.size).toStrictEqual(0);

      getSpy.mockRestore();
      manager.closeWebSocket();
    });

    test('should delay unbind and allow re-subscription to rescue entry during grace period', async () => {
      await wsServer.connected;

      const emitter = defaultManager.addCriteria('Communication');

      const connectPromise = new Promise<void>((resolve) => {
        emitter.addEventListener('connect', () => resolve());
      });
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);
      await connectPromise;

      // Remove criteria — refCount drops to 0, no immediate unbind
      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // Verify the entry is marked for GC (refCount 0 with lastUnrefTime set)
      const entriesBySubId = (defaultManager as any).criteriaEntriesBySubscriptionId as Map<
        string,
        { refCount: number; lastUnrefTime?: number }
      >;
      const pendingEntry = entriesBySubId.get(MOCK_SUBSCRIPTION_ID);
      expect(pendingEntry).toBeDefined();
      expect(pendingEntry?.refCount).toStrictEqual(0);
      expect(pendingEntry?.lastUnrefTime).toBeDefined();

      // Re-subscribe within the grace period — should rescue the entry
      const restoredEmitter = defaultManager.addCriteria('Communication');
      expect(restoredEmitter).toBe(emitter);
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
      expect(pendingEntry?.refCount).toStrictEqual(1);
      expect(pendingEntry?.lastUnrefTime).toBeUndefined();

      // Wait past the delay — no unbind should be sent since the entry was rescued
      await sleep(100);

      // Entry should still be active, no unbind sent
      const entry = entriesBySubId.get(MOCK_SUBSCRIPTION_ID);
      expect(entry).toBeDefined();
      expect((entry as any)?.state).toStrictEqual('active');
    });

    test('should finalize unreferenced entry after grace period expires', async () => {
      await wsServer.connected;

      const emitter = defaultManager.addCriteria('Communication');

      const connectPromise = new Promise<void>((resolve) => {
        emitter.addEventListener('connect', () => resolve());
      });
      await expect(wsServer).toReceiveMessage({ type: 'bind-with-token', payload: { token: 'token-123' } });
      sendHandshakeBundle(wsServer, MOCK_SUBSCRIPTION_ID);
      await connectPromise;

      // Remove criteria — refCount drops to 0
      defaultManager.removeCriteria('Communication');
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      // Wait for the GC grace period to expire (mocked to 50ms)
      await sleep(100);

      // Entry should now be fully removed — unbind sent
      await expect(wsServer).toReceiveMessage({ type: 'unbind-from-token', payload: { token: 'token-123' } });

      const entriesBySubId = (defaultManager as any).criteriaEntriesBySubscriptionId as Map<string, unknown>;
      expect(entriesBySubId.has(MOCK_SUBSCRIPTION_ID)).toStrictEqual(false);
    });

    test('should return same emitter with subscriptionProps when restoring pending entry', async () => {
      await wsServer.connected;

      const props: Partial<Subscription> = {
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'create',
          },
        ],
      };

      const emitter = defaultManager.addCriteria('Communication', props);
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);

      defaultManager.removeCriteria('Communication', props);
      expect(defaultManager.getCriteriaCount()).toStrictEqual(0);

      const restoredEmitter = defaultManager.addCriteria('Communication', props);
      expect(restoredEmitter).toBe(emitter);
      expect(defaultManager.getCriteriaCount()).toStrictEqual(1);
    });
  });
});

describe('resourceMatchesSubscriptionCriteria', () => {
  test.each([
    [
      {
        type: 'rest-hook',
        endpoint: 'Bot/123',
      },
      true,
    ],
    [{ type: 'websocket' }, true],
    [{ type: 'email' }, false],
    [{ type: 'message' }, false],
    [{ type: 'sms' }, false],
  ] as [SubscriptionChannel, boolean][])(
    'should return true for a resource that matches the criteria with channel %j',
    async (subChannel, expectedMatch) => {
      const subscription: Subscription = {
        resourceType: 'Subscription',
        status: 'active',
        reason: 'test subscription',
        criteria: 'Communication',
        channel: subChannel,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/fhir-path-criteria-expression',
            valueString: '%previous.status = "in-progress" and %current.status = "completed"',
          },
          {
            url: 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction',
            valueCode: 'update',
          },
        ],
      };

      const result1 = await resourceMatchesSubscriptionCriteria({
        resource: {
          resourceType: 'Communication',
          status: 'in-progress',
        },
        subscription,
        context: { interaction: 'create' },
        getPreviousResource: async () => undefined,
      });
      expect(result1).toBe(false);

      const result2 = await resourceMatchesSubscriptionCriteria({
        resource: {
          resourceType: 'Communication',
          status: 'completed',
        },
        subscription,
        context: { interaction: 'update' },
        getPreviousResource: async () => ({
          resourceType: 'Communication',
          status: 'in-progress',
        }),
      });
      expect(result2).toBe(expectedMatch);
    }
  );

  describe('Account matching logic', () => {
    const ORGANIZATION_ONE = { reference: 'Organization/125' };
    const ORGANIZATION_TWO = { reference: 'Organization/456' };
    const ORGANIZATION_THREE = { reference: 'Organization/789' };
    const ORGANIZATION_FOUR = { reference: 'Organization/999' };

    test.each([
      {
        description:
          'should return true when subscription has meta.account and resource has matching account in meta.accounts even if meta.account differs',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_TWO, ORGANIZATION_ONE],
        },
        shouldMatch: true,
      },
      {
        description:
          'should return true when subscription has meta.accounts and resource has matching account in meta.accounts',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE, ORGANIZATION_TWO] },
        resourceMeta: { accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE] },
        shouldMatch: true,
      },
      {
        description:
          'should return false when subscription has meta.accounts but resource has no matching accounts in meta.accounts',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE, ORGANIZATION_TWO] },
        resourceMeta: { accounts: [ORGANIZATION_THREE, ORGANIZATION_FOUR] },
        shouldMatch: false,
      },
      {
        description:
          'should return true when subscription has meta.accounts and resource has no meta.accounts but matching meta.account',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE, ORGANIZATION_TWO] },
        resourceMeta: { account: ORGANIZATION_TWO },
        shouldMatch: true,
      },
      {
        description:
          'should return false when subscription has meta.accounts and resource has no meta.accounts but non-matching meta.account',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE, ORGANIZATION_TWO] },
        resourceMeta: { account: ORGANIZATION_THREE },
        shouldMatch: false,
      },
      {
        description:
          'should return false when subscription has meta.accounts but resource has neither meta.accounts nor meta.account',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE, ORGANIZATION_TWO] },
        resourceMeta: {},
        shouldMatch: false,
      },
      {
        description:
          'should return true when subscription has meta.accounts with single account and resource has matching meta.account',
        subscriptionMeta: { accounts: [ORGANIZATION_ONE] },
        resourceMeta: { account: ORGANIZATION_ONE },
        shouldMatch: true,
      },
      {
        description: 'should return false when subscription has empty meta.accounts array',
        subscriptionMeta: { accounts: [], account: ORGANIZATION_ONE },
        resourceMeta: { account: ORGANIZATION_TWO },
        shouldMatch: false,
      },
      {
        description: 'should return true when subscription has meta.account and resource has matching meta.account',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: { account: ORGANIZATION_ONE },
        shouldMatch: true,
      },
      {
        description:
          'should return false when subscription has meta.account and resource has non-matching meta.account',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: { account: ORGANIZATION_TWO },
        shouldMatch: false,
      },
      {
        description:
          'should return true when subscription has meta.account and resource has both meta.account and meta.accounts where meta.account NOT in accounts but subscription account matches one in the combined list',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        shouldMatch: true,
      },
      {
        description:
          'should return true when subscription has meta.account and resource has both meta.account and meta.accounts where meta.account NOT in accounts and subscription account matches the resource meta.account',
        subscriptionMeta: { account: ORGANIZATION_TWO },
        resourceMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        shouldMatch: true,
      },
      {
        description:
          'should return false when subscription has meta.account and resource has both meta.account and meta.accounts where meta.account NOT in accounts and no match in combined list',
        subscriptionMeta: { account: ORGANIZATION_FOUR },
        resourceMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        shouldMatch: false,
      },
      {
        description:
          'should return true when resource has meta.account and subscription has both meta.account and meta.accounts where meta.account NOT in accounts but resource account matches one in combined list',
        subscriptionMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        resourceMeta: { account: ORGANIZATION_ONE },
        shouldMatch: true,
      },
      {
        description:
          'should return true when resource has meta.account and subscription has both meta.account and meta.accounts where meta.account NOT in accounts and resource account matches subscription meta.account',
        subscriptionMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        resourceMeta: { account: ORGANIZATION_TWO },
        shouldMatch: true,
      },
      {
        description:
          'should return false when resource has meta.account and subscription has both meta.account and meta.accounts where meta.account NOT in accounts and no match',
        subscriptionMeta: {
          account: ORGANIZATION_TWO,
          accounts: [ORGANIZATION_THREE, ORGANIZATION_ONE],
        },
        resourceMeta: { account: ORGANIZATION_FOUR },
        shouldMatch: false,
      },
      {
        description: 'should return true when neither subscription nor resource have account metadata',
        subscriptionMeta: {},
        resourceMeta: {},
        shouldMatch: true,
      },
      {
        description:
          'should return true when subscription has meta.account and resource has matching account in meta.accounts',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: { accounts: [ORGANIZATION_TWO, ORGANIZATION_ONE] },
        shouldMatch: true,
      },
      {
        description:
          'should return false when subscription has meta.account and resource has non-matching accounts in meta.accounts',
        subscriptionMeta: { account: ORGANIZATION_ONE },
        resourceMeta: { accounts: [ORGANIZATION_TWO, ORGANIZATION_THREE] },
        shouldMatch: false,
      },
    ])('$description', async ({ subscriptionMeta, resourceMeta, shouldMatch }) => {
      const log = vi.fn();

      const subscription: Subscription = {
        id: '123',
        resourceType: 'Subscription',
        status: 'active',
        reason: 'test subscription',
        criteria: 'Communication',
        channel: {
          type: 'rest-hook',
          endpoint: 'Bot/123',
        },
        meta: subscriptionMeta,
      };

      const matches = await resourceMatchesSubscriptionCriteria({
        resource: {
          id: '123',
          resourceType: 'Communication',
          status: 'in-progress',
          meta: resourceMeta,
        },
        subscription,
        context: { interaction: 'create' },
        getPreviousResource: async () => undefined,
        logger: new Logger(log, undefined, LogLevel.DEBUG),
      });

      expect(matches).toStrictEqual(shouldMatch);
      if (!shouldMatch) {
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Subscription suppressed due to mismatched accounts'));
      } else {
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Subscription suppressed'));
      }
    });
  });

  describe('Supported interaction matching logic', () => {
    const SUPPORTED_INTERACTION_URL = 'https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction';

    function buildSubscription(interactions: BackgroundJobInteraction[]): Subscription {
      return {
        resourceType: 'Subscription',
        status: 'active',
        reason: 'test subscription',
        criteria: 'Communication',
        channel: { type: 'rest-hook', endpoint: 'Bot/123' },
        extension: interactions.map((valueCode) => ({ url: SUPPORTED_INTERACTION_URL, valueCode })),
      };
    }

    test.each([
      // No extension → every interaction is supported (including delete)
      { interactions: [], received: 'create', expected: true },
      { interactions: [], received: 'update', expected: true },
      { interactions: [], received: 'delete', expected: true },
      // Single extension → only the declared interaction is supported
      { interactions: ['create'], received: 'create', expected: true },
      { interactions: ['create'], received: 'update', expected: false },
      { interactions: ['create'], received: 'delete', expected: false },
      // Multiple extensions → any declared interaction is supported, others (e.g. delete) are not
      { interactions: ['create', 'update'], received: 'create', expected: true },
      { interactions: ['create', 'update'], received: 'update', expected: true },
      { interactions: ['create', 'update'], received: 'delete', expected: false },
    ] as { interactions: BackgroundJobInteraction[]; received: BackgroundJobInteraction; expected: boolean }[])(
      'interactions=$interactions received=$received → $expected',
      async ({ interactions, received, expected }) => {
        const matches = await resourceMatchesSubscriptionCriteria({
          resource: { id: '123', resourceType: 'Communication', status: 'in-progress' },
          subscription: buildSubscription(interactions),
          context: { interaction: received },
          getPreviousResource: async () => undefined,
        });
        expect(matches).toStrictEqual(expected);
      }
    );
  });
});

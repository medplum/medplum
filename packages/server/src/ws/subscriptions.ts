// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  badRequest,
  createReference,
  deepClone,
  EMPTY,
  forbidden,
  normalizeErrorString,
  OperationOutcomeError,
} from '@medplum/core';
import type { Bundle, Project, Resource, ResourceType, Subscription } from '@medplum/fhirtypes';
import type { Redis } from 'ioredis';
import type { JWTPayload } from 'jose';
import assert from 'node:assert';
import crypto, { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { RawData, WebSocket } from 'ws';
import { getConfig } from '../config/loader';
import { WEBSOCKET_SUB_PUBLISH_CHANNEL } from '../constants';
import type { AdditionalWsBindingClaims } from '../fhir/operations/getwsbindingtoken';
import { getWsBindingTokenAudience } from '../fhir/operations/getwsbindingtoken';
import type { Repository } from '../fhir/repo';
import type { CacheEntry } from '../fhir/repository/resource-cache';
import { getFullUrl } from '../fhir/response';
import { rewriteAttachments, RewriteMode } from '../fhir/rewrite';
import { DEFAULT_HEARTBEAT_MS, heartbeat } from '../heartbeat';
import { globalLogger } from '../logger';
import type { MedplumAccessTokenClaims } from '../oauth/keys';
import { verifyJwt } from '../oauth/keys';
import { getLoginForAccessToken } from '../oauth/utils';
import { setGauge } from '../otel/otel';
import {
  addUserActiveWebSocketSubscription,
  getUserActiveWebSocketSubscriptionCount,
  removeActiveSubscriptions,
  removeUserActiveWebSocketSubscriptions,
  setActiveSubscription,
} from '../pubsub';
import { getCacheRedis, getPubSubRedisSubscriber } from '../redis';
import { readIfPresent } from '../util/not-found';
import { getProjectIdFromUrl } from '../util/url';

interface BaseSubscriptionClientMsg {
  type: string;
  payload: Record<string, unknown>;
}

export interface BindWithTokenMsg extends BaseSubscriptionClientMsg {
  type: 'bind-with-token';
  payload: { token: string };
}

export interface UnbindFromTokenMsg extends BaseSubscriptionClientMsg {
  type: 'unbind-from-token';
  payload: { token: string };
}

export type SubscriptionClientMsg = BindWithTokenMsg | UnbindFromTokenMsg | { type: 'ping' };

export interface WebSocketSubMetadata {
  rawToken: string;
  audience: string;
  criteriaResourceType: ResourceType;
}

export type WebSocketSubToken = MedplumAccessTokenClaims & AdditionalWsBindingClaims;

export type SubEventEntry = [string, SubEventsOptions];
export type SubEventPayload = { resource: WithId<Resource>; events: SubEventEntry[] };

const hostname = os.hostname();
const METRIC_OPTIONS = { attributes: { hostname } };

const wsToSubLookup = new Map<WebSocket, Map<string, WebSocketSubMetadata>>();
const subToWsLookup = new Map<string, Set<WebSocket>>();

let redisSubscriber: Redis | undefined;
let setupSubscriptionHandlerPromise: Promise<void> | undefined;
let heartbeatHandler: (() => void) | undefined;

let subscriptionEventsFired = 0;
let subscriptionMessagesSent = 0;
let subscriptionMessagesReceived = 0;

function ensureSubscriptionHandler(): Promise<void> {
  // On failure, reset so the next bind retries -- otherwise a transient Redis error
  // would permanently prevent subscription events from being delivered
  setupSubscriptionHandlerPromise ??= setupSubscriptionHandler().catch((err) => {
    setupSubscriptionHandlerPromise = undefined;
    redisSubscriber?.disconnect();
    redisSubscriber = undefined;
    throw err;
  });
  return setupSubscriptionHandlerPromise;
}

/**
 * Releases the module-level resources used to deliver WebSocket subscription events.
 * Called during WebSocket server shutdown so that a later initWebSockets starts from a
 * clean state instead of reusing a disconnected Redis subscriber.
 */
export function cleanupR4SubscriptionResources(): void {
  setupSubscriptionHandlerPromise = undefined;
  if (redisSubscriber) {
    redisSubscriber.disconnect();
    redisSubscriber = undefined;
  }
  if (heartbeatHandler) {
    heartbeat.removeEventListener('heartbeat', heartbeatHandler);
    heartbeatHandler = undefined;
  }
}

async function setupSubscriptionHandler(): Promise<void> {
  const subscriber = getPubSubRedisSubscriber();
  redisSubscriber = subscriber;
  subscriber.on('end', () => {
    // Only reset module state if this subscriber is still the current generation --
    // a stale end event from an already-replaced subscriber must not tear down its successor.
    // Clearing the setup promise lets the next bind recreate the connection.
    if (redisSubscriber === subscriber) {
      redisSubscriber = undefined;
      setupSubscriptionHandlerPromise = undefined;
    }
  });
  subscriber.on('message', async (channel: string, events: string) => {
    globalLogger.debug('[WS] redis subscription events', { channel, events });
    let subEventPayload: SubEventPayload;
    try {
      subEventPayload = JSON.parse(events) as SubEventPayload;
    } catch (err) {
      globalLogger.error(`[WS]: Failed to parse subscription event payload: ${normalizeErrorString(err)}`, { channel });
      return;
    }

    const deadSubscriptionIds = await sendSubscriptionEventNotifications(
      subEventPayload.resource,
      subEventPayload.events
    );
    await handleDeadSubscriptions(deadSubscriptionIds);
  });
  await subscriber.subscribe(WEBSOCKET_SUB_PUBLISH_CHANNEL);
}

async function sendSubscriptionEventNotifications(
  resource: WithId<Resource>,
  subEventArgsArr: SubEventEntry[]
): Promise<string[]> {
  const deadSubscriptionIds: string[] = [];
  for (const [subscriptionId, options] of subEventArgsArr) {
    for (const socket of subToWsLookup.get(subscriptionId) ?? EMPTY) {
      if (!(await notifySubscriber(socket, resource, subscriptionId, options))) {
        deadSubscriptionIds.push(subscriptionId);
      }
    }
    subscriptionEventsFired++;
  }
  return deadSubscriptionIds;
}

/**
 * Sends a subscription event notification to one subscriber socket.
 * @param socket - The subscriber socket.
 * @param resource - The resource of the subscription event.
 * @param subscriptionId - The subscription ID.
 * @param options - The subscription event options.
 * @returns False if the access token bound to the subscription is no longer valid.
 */
async function notifySubscriber(
  socket: WebSocket,
  resource: WithId<Resource>,
  subscriptionId: string,
  options: SubEventsOptions
): Promise<boolean> {
  const subMetadata = getSubMetadata(socket, subscriptionId);
  if (!subMetadata) {
    return true;
  }

  let notification: Bundle | undefined;
  try {
    const repo = (await getLoginForAccessToken(undefined, subMetadata.rawToken, { audience: subMetadata.audience }))
      ?.repo;
    if (!repo) {
      globalLogger.info('[WS] Unable to get login for the given access token', { subscriptionId });
      return false;
    }
    notification = await buildSubscriberNotification(repo, resource, subscriptionId, options);
  } catch (err) {
    globalLogger.error('[WS] Error occurred while preparing subscription notification', { err });
    return true;
  }

  if (notification) {
    socket.send(JSON.stringify(notification), { binary: false });
    subscriptionMessagesSent++;
  }
  return true;
}

function getSubMetadata(socket: WebSocket, subscriptionId: string): WebSocketSubMetadata | undefined {
  const subMetadataMap = wsToSubLookup.get(socket);
  if (!subMetadataMap) {
    // We should really never hit this log, this is a true error
    globalLogger.error('[WS] Unable to find sub metadata map for WebSocket');
    return undefined;
  }
  const subMetadata = subMetadataMap.get(subscriptionId);
  if (!subMetadata) {
    // We should really never hit this log, this is a true error
    globalLogger.error('[WS] Unable to find sub metadata entry for WebSocket', { subscriptionId });
  }
  return subMetadata;
}

/**
 * Builds the notification for one subscriber, with the resource as that subscriber may read it.
 * @param repo - The repository of the subscriber's login.
 * @param resource - The resource of the subscription event.
 * @param subscriptionId - The subscription ID.
 * @param options - The subscription event options.
 * @returns The notification bundle, or undefined if the subscriber cannot read the resource.
 */
async function buildSubscriberNotification(
  repo: Repository,
  resource: WithId<Resource>,
  subscriptionId: string,
  options: SubEventsOptions
): Promise<Bundle | undefined> {
  if (!(await canSubscriberReadResource(repo, resource, subscriptionId))) {
    return undefined;
  }
  // removeHiddenFields mutates its input, and one published resource is shared by every
  // socket on this event, so each subscriber filters its own copy.
  const visible = repo.removeHiddenFields(deepClone(resource));
  const bundle = createSubEventNotification(visible, subscriptionId, options);
  return rewriteAttachments(RewriteMode.PRESIGNED_URL, repo, bundle);
}

async function canSubscriberReadResource(
  repo: Repository,
  resource: WithId<Resource>,
  subscriptionId: string
): Promise<boolean> {
  // The worker checks a single membership's stored access policy; each bound token, which may carry
  // narrower SMART scopes, must itself be able to read the resource.
  if (!repo.canPerformInteraction(AccessPolicyInteraction.READ, resource)) {
    globalLogger.debug('[WS] Subscriber cannot read resource, skipping notification', { subscriptionId });
    return false;
  }
  if (resource.resourceType === 'Binary' && resource.securityContext) {
    try {
      await repo.readReference(resource.securityContext);
    } catch {
      globalLogger.debug('[WS] Subscriber cannot read Binary security context, skipping notification', {
        subscriptionId,
      });
      return false;
    }
  }
  return true;
}

async function handleDeadSubscriptions(deadSubscriptionIds: string[]): Promise<void> {
  if (deadSubscriptionIds.length === 0) {
    return;
  }

  for (const subscriptionId of deadSubscriptionIds) {
    purgeSubscriptionFromLookups(subscriptionId);
  }
  try {
    const redis = getCacheRedis();
    const redisKeys = deadSubscriptionIds.map((id) => `Subscription/${id}`);
    const cacheEntries = await redis.mget(...redisKeys);
    const projectToSubsByResourceType = new Map<string, Map<ResourceType, string[]>>();
    for (let i = 0; i < deadSubscriptionIds.length; i++) {
      const cacheEntryStr = cacheEntries[i];
      if (!cacheEntryStr) {
        continue;
      }
      const cacheEntry = JSON.parse(cacheEntryStr) as CacheEntry<Subscription>;
      const criteriaResourceType = cacheEntry.resource.criteria.split('?')[0] as ResourceType;
      let subsByResourceType = projectToSubsByResourceType.get(cacheEntry.projectId);
      if (!subsByResourceType) {
        subsByResourceType = new Map<ResourceType, string[]>();
        projectToSubsByResourceType.set(cacheEntry.projectId, subsByResourceType);
      }
      let subIds = subsByResourceType.get(criteriaResourceType);
      if (!subIds) {
        subIds = [];
        subsByResourceType.set(criteriaResourceType, subIds);
      }
      subIds.push(deadSubscriptionIds[i]);
    }
    for (const [projectId, subIdsByResourceType] of projectToSubsByResourceType) {
      for (const [resourceType, subIds] of subIdsByResourceType) {
        globalLogger.info('[WS] Cleaning up dead subscriptions with invalid token', {
          count: subIds.length,
          projectId,
          resourceType,
        });
      }
      await markInMemorySubscriptionsInactive(projectId, subIdsByResourceType);
    }
  } catch (err) {
    globalLogger.error('[WS] Error marking dead subscriptions inactive', { err });
  }
}

function ensureHeartbeatHandler(): void {
  if (!heartbeatHandler) {
    heartbeatHandler = (): void => {
      for (const [ws, metadata] of wsToSubLookup.entries()) {
        ws.send(JSON.stringify(createSubHeartbeatEvent(metadata)));
        subscriptionMessagesSent++;
      }
      const heartbeatSeconds = DEFAULT_HEARTBEAT_MS / 1000;
      setGauge('medplum.subscription.websocketCount', wsToSubLookup.size, METRIC_OPTIONS);
      setGauge('medplum.subscription.subscriptionCount', subToWsLookup.size, METRIC_OPTIONS);
      setGauge('medplum.subscription.eventsFiredPerSec', subscriptionEventsFired / heartbeatSeconds, METRIC_OPTIONS);
      setGauge('medplum.subscription.messagesSentPerSec', subscriptionMessagesSent / heartbeatSeconds, METRIC_OPTIONS);
      setGauge(
        'medplum.subscription.messagesReceivedPerSec',
        subscriptionMessagesReceived / heartbeatSeconds,
        METRIC_OPTIONS
      );
      subscriptionEventsFired = 0;
      subscriptionMessagesSent = 0;
      subscriptionMessagesReceived = 0;
    };
    heartbeat.addEventListener('heartbeat', heartbeatHandler);
  }
}

function subscribeWsToSubscription(ws: WebSocket, subscriptionId: string, metadata: WebSocketSubMetadata): void {
  let wsSet = subToWsLookup.get(subscriptionId);
  let subEntryMap = wsToSubLookup.get(ws);
  if (!wsSet) {
    wsSet = new Set();
    subToWsLookup.set(subscriptionId, wsSet);
  }
  if (!subEntryMap) {
    subEntryMap = new Map();
    wsToSubLookup.set(ws, subEntryMap);
  }
  wsSet.add(ws);
  subEntryMap.set(subscriptionId, metadata);
}

function unsubscribeWsFromSubscription(ws: WebSocket, subscriptionId: string): void {
  // Check for WebSocket in map for this subscription ID
  const wsSet = subToWsLookup.get(subscriptionId);
  if (wsSet) {
    wsSet.delete(ws);
    // Cleanup entry for this subscriptionId if empty
    if (wsSet.size === 0) {
      subToWsLookup.delete(subscriptionId);
    }
  }

  // Check for subscription in map for this WebSocket
  const subIdSet = wsToSubLookup.get(ws);
  if (subIdSet) {
    subIdSet.delete(subscriptionId);
    // Cleanup entry for this WebSocket if empty
    if (subIdSet.size === 0) {
      wsToSubLookup.delete(ws);
    }
  }
}

function purgeSubscriptionFromLookups(subscriptionId: string): void {
  const wsSet = subToWsLookup.get(subscriptionId);
  if (wsSet) {
    for (const ws of wsSet) {
      const subEntryMap = wsToSubLookup.get(ws);
      if (subEntryMap) {
        subEntryMap.delete(subscriptionId);
        if (subEntryMap.size === 0) {
          wsToSubLookup.delete(ws);
        }
      }
    }
    subToWsLookup.delete(subscriptionId);
  }
}

function unsubscribeWsFromAllSubscriptions(ws: WebSocket): void {
  const subEntries = wsToSubLookup.get(ws);
  if (!subEntries) {
    globalLogger.error('[WS] No entry for given WebSocket in subscription lookup');
    return;
  }
  for (const subscriptionId of subEntries.keys()) {
    if (!subToWsLookup.has(subscriptionId)) {
      globalLogger.error(`[WS] Subscription binding to subscription ${subscriptionId} for this WebSocket is missing`);
      continue;
    }
    const wsSet = subToWsLookup.get(subscriptionId) as Set<WebSocket>;
    wsSet.delete(ws);
    if (wsSet.size === 0) {
      subToWsLookup.delete(subscriptionId);
    }
  }
  wsToSubLookup.delete(ws);
}

const REQUIRED_TOKEN_FIELDS = ['subscription_id', 'login_id', 'membership_id'] as const;

// NOTE(ThatOneBro - 06/13/24): Although many parts of the WebSocket Subscription system are set up for multiple subscribers to one subscription
// The current flow will always mark an unbound subscription as inactive (see `markInMemorySubscriptionsInactive`), which will remove it from the list of active
// Subscriptions for the associated project and it will not be evaluated against resource interactions
//
// In order for this to be possible in the future, we should probably move from Redis Sets to Redis Hashes, where
// Each project entry becomes a map of subscriptions to their current ref count (how many subscribers each has)
// This seems like it is potentially error prone without ensured atomicity of Redis operations between server instances but I'm sure there are existing solutions for this

export async function handleR4SubscriptionConnection(socket: WebSocket, request: IncomingMessage): Promise<void> {
  const redis = getCacheRedis();
  const socketId = randomUUID();
  let onDisconnect: (() => Promise<void>) | undefined;
  let userRef: string | undefined;
  let socketProjectId: string | undefined;

  globalLogger.info('[WS] FHIR subscription socket connected', {
    socketId,
    remoteAddress: request.socket.remoteAddress,
  });

  const verifyWsToken = async (token: string): Promise<WebSocketSubToken | undefined> => {
    let tokenPayload: JWTPayload;
    try {
      const { payload } = await verifyJwt(token);
      tokenPayload = payload;
    } catch (err) {
      globalLogger.warn(`[WS]: Error occurred while verifying client message token: ${normalizeErrorString(err)}`);
      socket.send(JSON.stringify(badRequest('Token failed to validate. Check token expiry.')));
      return undefined;
    }

    for (const field of REQUIRED_TOKEN_FIELDS) {
      if (!tokenPayload?.[field]) {
        socket.send(
          JSON.stringify(badRequest(`Token claims missing ${field}. Make sure you are sending the correct token.`))
        );
        socket.terminate();
        return undefined;
      }
    }
    // A token requested without a project scope is also accepted on a project-scoped URL, where onBind checks its project
    if (
      tokenPayload.aud !== getWsBindingTokenAudience(request.url) &&
      tokenPayload.aud !== getWsBindingTokenAudience()
    ) {
      socket.send(
        JSON.stringify(badRequest('Token is not a WebSocket binding token. Get a new one from $get-ws-binding-token.'))
      );
      return undefined;
    }
    return tokenPayload as WebSocketSubToken;
  };

  const onBind = async (rawToken: string): Promise<void> => {
    const verifiedToken = await verifyWsToken(rawToken);
    if (!verifiedToken) {
      // If no token, this was not a valid token, don't bind
      return;
    }

    await ensureSubscriptionHandler();
    const cacheEntryStr = await redis.get(`Subscription/${verifiedToken.subscription_id}`);
    if (!cacheEntryStr) {
      globalLogger.warn('[WS] Failed to retrieve subscription cache entry when binding to token', {
        subscriptionId: verifiedToken.subscription_id,
      });
      return;
    }
    const cacheEntry = JSON.parse(cacheEntryStr) as CacheEntry<Subscription>;
    const audience = verifiedToken.aud as string;

    // When the socket was opened on a project-scoped URL, the project in the URL must match both the
    // caller's project and the subscription's project, which differ for a subscription in a linked project.
    const urlProjectId = getProjectIdFromUrl(request.url ?? '');
    if (urlProjectId) {
      // A deleted membership or project throws, unlike a revoked login
      const caller = await readIfPresent(() => getLoginForAccessToken(undefined, rawToken, { audience }));
      if (urlProjectId !== cacheEntry.projectId || urlProjectId !== caller?.authState.project.id) {
        globalLogger.warn('[WS] Caller or subscription project does not match the project-scoped URL', {
          socketId,
          subscriptionId: verifiedToken.subscription_id,
          urlProjectId,
        });
        socket.send(JSON.stringify(forbidden));
        return;
      }
    }

    // We can cast here because these criteria are proven to be valid when calling $get-ws-binding-token
    const criteriaResourceType = cacheEntry.resource.criteria.split('?')[0] as ResourceType;
    const subRef = `Subscription/${verifiedToken.subscription_id}`;
    // We know exp is always defined for these tokens
    const expiration = verifiedToken.exp;
    assert(typeof expiration === 'number');
    await addUserActiveWebSocketSubscription(verifiedToken.profile, subRef);
    await setActiveSubscription(cacheEntry.projectId, criteriaResourceType, subRef, {
      criteria: cacheEntry.resource.criteria,
      expiration,
      author: verifiedToken.profile,
      loginId: verifiedToken.login_id,
      membershipId: verifiedToken.membership_id,
    });
    subscribeWsToSubscription(socket, verifiedToken.subscription_id, { rawToken, audience, criteriaResourceType });
    // Send a handshake to notify client that this subscription is active for this connection
    // IMPORTANT: Send handshake BEFORE ensureHeartbeatHandler() to prevent a race condition
    // where the heartbeat fires and delivers a heartbeat message before the handshake.
    socket.send(JSON.stringify(createHandshakeBundle(verifiedToken.subscription_id)));
    subscriptionMessagesSent++;
    ensureHeartbeatHandler();
    if (!userRef) {
      userRef = verifiedToken.profile;
    }
    if (!socketProjectId) {
      socketProjectId = cacheEntry.projectId;
    }
    const userSubCount = await getUserActiveWebSocketSubscriptionCount(verifiedToken.profile);
    globalLogger.info('[WS] Bound to subscription', {
      socketId,
      subscriptionId: verifiedToken.subscription_id,
      user: verifiedToken.profile,
      projectId: socketProjectId,
      userSubscriptions: userSubCount,
    });

    onDisconnect = async (): Promise<void> => {
      const subEntries = wsToSubLookup.get(socket);
      if (!subEntries) {
        globalLogger.warn('[WS] No entry for given WebSocket in subscription lookup');
        return;
      }
      for (const [subscriptionId] of subEntries) {
        globalLogger.info('[WS] Unbound from subscription', {
          socketId,
          subscriptionId,
          user: userRef,
          projectId: socketProjectId,
        });
      }
      const subIdsByResourceType = getSubIdsByResourceType(subEntries);
      unsubscribeWsFromAllSubscriptions(socket);
      await markInMemorySubscriptionsInactive(cacheEntry.projectId, subIdsByResourceType);
    };
  };

  const onUnbind = async (rawToken: string): Promise<void> => {
    const verifiedToken = await verifyWsToken(rawToken);
    if (!verifiedToken) {
      // If no token, this was not a valid token, don't attempt unbind
      return;
    }

    globalLogger.info('[WS] Unbound from subscription', {
      socketId,
      subscriptionId: verifiedToken.subscription_id,
      user: verifiedToken.profile,
      projectId: socketProjectId,
    });
    // Read metadata before unsubscribing, since unsubscribe removes it from the map
    const subMetadata = wsToSubLookup.get(socket)?.get(verifiedToken.subscription_id);
    unsubscribeWsFromSubscription(socket, verifiedToken.subscription_id);
    const cacheEntryStr = await redis.get(`Subscription/${verifiedToken.subscription_id}`);
    if (!cacheEntryStr) {
      globalLogger.warn('[WS] Failed to retrieve subscription cache entry when unbinding from token', {
        subscriptionId: verifiedToken.subscription_id,
      });
      return;
    }
    const cacheEntry = JSON.parse(cacheEntryStr) as CacheEntry<Subscription>;
    const subIdsByResourceType = new Map<ResourceType, string[]>();
    if (subMetadata) {
      subIdsByResourceType.set(subMetadata.criteriaResourceType, [verifiedToken.subscription_id]);
    }
    await markInMemorySubscriptionsInactive(cacheEntry.projectId, subIdsByResourceType);
  };

  socket.on('message', async (data: RawData) => {
    subscriptionMessagesReceived++;
    const rawDataStr = (data as Buffer).toString();
    globalLogger.debug('[WS] received data', { data: rawDataStr });
    let msg: SubscriptionClientMsg;
    try {
      msg = JSON.parse(rawDataStr) as SubscriptionClientMsg;
    } catch (err) {
      globalLogger.error(`[WS]: Failed to parse client message: ${normalizeErrorString(err)}`, { socketId });
      return;
    }
    if (msg.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong' }));
      subscriptionMessagesSent++;
    } else if (['bind-with-token', 'unbind-from-token'].includes(msg.type)) {
      const token = msg?.payload?.token;
      if (!token) {
        globalLogger.error('[WS]: invalid client message - missing token', { data, socket });
        return;
      }

      // It's actually ok to rebind or unbind to the same token...
      // Since it will essentially tell Redis to subscribe or unsubscribe to these channels
      // Which the current client is already subscribed or unsubscribed from
      switch (msg.type) {
        case 'bind-with-token':
          try {
            await onBind(token);
          } catch (err: unknown) {
            globalLogger.error(`[WS]: Error while binding with token: ${normalizeErrorString(err)}`);
          }
          break;
        case 'unbind-from-token':
          try {
            await onUnbind(token);
          } catch (err: unknown) {
            globalLogger.error(`[WS]: Error while unbinding from token: ${normalizeErrorString(err)}`);
          }
          break;
      }
    } else {
      globalLogger.error('[WS]: invalid client message', { data, socket });
    }
  });

  socket.on('close', () => {
    globalLogger.info('[WS] FHIR subscription socket disconnected', {
      socketId,
      user: userRef,
      projectId: socketProjectId,
    });
    onDisconnect?.().catch((err) => globalLogger.error('[WS] onDisconnect failed', err));
  });
}

export type SubStatus = 'requested' | 'active' | 'error' | 'off';
export type SubEventsOptions = { status?: SubStatus; includeResource?: boolean };

export function createSubHeartbeatEvent(subMetadata: Map<string, WebSocketSubMetadata>): Bundle {
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    resourceType: 'Bundle',
    type: 'history',
    timestamp,
    entry: Array.from(subMetadata.keys()).map((subscriptionId) => ({
      resource: {
        resourceType: 'SubscriptionStatus',
        id: crypto.randomUUID(),
        status: 'active',
        type: 'heartbeat',
        subscription: { reference: `Subscription/${subscriptionId}` },
      },
    })),
  };
}

export function createHandshakeBundle(subscriptionId: string): Bundle {
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    resourceType: 'Bundle',
    type: 'history',
    timestamp,
    entry: [
      {
        resource: {
          resourceType: 'SubscriptionStatus',
          id: crypto.randomUUID(),
          status: 'active',
          type: 'handshake',
          subscription: { reference: `Subscription/${subscriptionId}` },
        },
      },
    ],
  };
}

export function createSubEventNotification<T extends WithId<Resource>>(
  resource: T,
  subscriptionId: string,
  options?: SubEventsOptions
): Bundle {
  const merged: { status: SubStatus; includeResource: boolean } = {
    status: 'active',
    includeResource: false,
    ...options,
  };
  const { status, includeResource } = merged;
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    resourceType: 'Bundle',
    type: 'history',
    timestamp,
    entry: [
      {
        resource: {
          id: crypto.randomUUID(),
          resourceType: 'SubscriptionStatus',
          status,
          type: 'event-notification',
          subscription: { reference: `Subscription/${subscriptionId}` },
          notificationEvent: [{ eventNumber: '0', timestamp, focus: createReference(resource) }],
        },
      },
      ...(includeResource
        ? [
            {
              resource,
              fullUrl: getFullUrl(resource.resourceType, resource.id),
            },
          ]
        : []),
    ],
  };
}

export function getSubIdsByResourceType(
  subscriptionEntries: Map<string, WebSocketSubMetadata>
): Map<ResourceType, string[]> {
  const byResourceType = new Map<ResourceType, string[]>();
  for (const [subscriptionId, metadata] of subscriptionEntries) {
    let ids = byResourceType.get(metadata.criteriaResourceType);
    if (!ids) {
      ids = [];
      byResourceType.set(metadata.criteriaResourceType, ids);
    }
    ids.push(subscriptionId);
  }
  return byResourceType;
}

export async function markInMemorySubscriptionsInactive(
  projectId: string,
  subIdsByResourceType: Map<ResourceType, string[]>
): Promise<void> {
  let cacheRedis: Redis | undefined;
  try {
    cacheRedis = getCacheRedis();
  } catch {
    cacheRedis = undefined;
    globalLogger.debug('Attempted to mark subscriptions as inactive when Redis is closed');
  }
  if (!subIdsByResourceType.size) {
    return;
  }

  // Collect all subscription refs and build a per-resource-type map for later cleanup
  const refStrs: string[] = [];
  const refsByResourceType = new Map<ResourceType, string[]>();
  for (const [resourceType, ids] of subIdsByResourceType) {
    const refs = ids.map((id) => `Subscription/${id}`);
    refsByResourceType.set(resourceType, refs);
    refStrs.push(...refs);
  }

  // Remove from project-level active hashes
  for (const [resourceType, refs] of refsByResourceType) {
    try {
      await removeActiveSubscriptions(projectId, resourceType, refs);
    } catch {
      globalLogger.debug('Attempted to mark subscriptions as inactive when Redis is closed');
      return;
    }
  }

  // Read cache entries upfront to collect author refs for per-user set cleanup
  // (must happen before del so the data is still available)
  let authorToRefs: Map<string, string[]> | undefined;

  // Delete individual cache entries first so any concurrent unbind sees them as gone
  if (cacheRedis) {
    const cacheEntries = await cacheRedis.mget(...refStrs);
    authorToRefs = new Map();
    for (let i = 0; i < refStrs.length; i++) {
      const entryStr = cacheEntries[i];
      if (!entryStr) {
        continue;
      }
      const entry = JSON.parse(entryStr) as CacheEntry<Subscription>;
      const author = entry.resource.meta?.author?.reference;
      if (!author) {
        continue;
      }
      let authorRefs = authorToRefs.get(author);
      if (!authorRefs) {
        authorRefs = [];
        authorToRefs.set(author, authorRefs);
      }
      authorRefs.push(refStrs[i]);
    }
    // In the case where we could be deleting a lot of keys at once, we prefer
    // `unlink` due to it essentially being the same command ad `del`, just the nonblocking version
    // Keys are unlinked from keyspace but the actual memory is not reclaimed immediately, and is done separately
    // in a background thread
    // See: https://redis.io/docs/latest/commands/unlink/
    // See: https://support.redislabs.com/hc/en-us/articles/32321430231186-Massive-Key-Deletion-in-Redis-Without-Impacting-Performance
    await cacheRedis.unlink(refStrs);
  }

  // Clean up per-user active sets
  if (authorToRefs) {
    for (const [author, authorRefs] of authorToRefs) {
      try {
        await removeUserActiveWebSocketSubscriptions(author, authorRefs);
      } catch {
        globalLogger.debug('Attempted to remove user subscription tracking when Redis is closed');
      }
    }
  }
}

export async function checkWebSocketSubscriptionLimit(project: WithId<Project>, authorRef: string): Promise<void> {
  const maxUserWsSubs: number =
    project.systemSetting?.find((setting) => setting.name === 'maxUserWebSocketSubscriptions')?.valueInteger ??
    // We know this is defined in defaults so this is safe to cast
    getConfig().defaultMaxUserWebSocketSubscriptions;
  const userSubCount = await getUserActiveWebSocketSubscriptionCount(authorRef);
  if (userSubCount >= maxUserWsSubs) {
    throw new OperationOutcomeError(
      badRequest(`User has exceeded allotted maximum number of concurrent WebSocket subscriptions: ${maxUserWsSubs}`)
    );
  }
}

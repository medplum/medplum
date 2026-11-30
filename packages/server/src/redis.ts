// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { LRUCache, sleep } from '@medplum/core';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { RateLimiterRedis } from 'rate-limiter-flexible';
import type { ServerConfig } from './config/utils';
import { getLogger, globalLogger } from './logger';

/*
 * The `duplicate` method is intentionally omitted to prevent accidental calling of `Redis.quit`
 * which can cause the global instance to fail to shutdown gracefully later on.
 */
export type RedisWithoutDuplicate = Redis & { duplicate: never };

type RedisInstance = { redis: RedisWithoutDuplicate | undefined };

const redisInstances: {
  cache: RedisInstance;
  rateLimit: RedisInstance;
  pubSub: RedisInstance & { subscribers: Set<Redis> };
  backgroundJobs: RedisInstance;
  default: RedisInstance;
} = {
  cache: { redis: undefined },
  rateLimit: { redis: undefined },
  pubSub: { redis: undefined, subscribers: new Set() },
  backgroundJobs: { redis: undefined },
  default: { redis: undefined },
};

const transientErrorTypes = /READONLY|LOADING/;
export function reconnectOnError(err: Error): boolean | 1 | 2 {
  if (transientErrorTypes.test(err.message)) {
    // Reconnect and retry if the connected instance got marked as read-only;
    // this happens during Redis service updates when the cluster fails over
    // between primary and replica instances and the new primary reloads the
    // data set into memory
    return 2;
  }
  getLogger().warn('Unhandled Redis error', err);
  return false; // Do not reconnect on other errors
}

export function initRedis(config: ServerConfig): void {
  redisInstances.default.redis = new Redis({
    ...config.redis,
    reconnectOnError,
  }) as RedisWithoutDuplicate;

  if (config.cacheRedis) {
    redisInstances.cache.redis = new Redis({
      ...config.cacheRedis,
      reconnectOnError,
    }) as RedisWithoutDuplicate;
  }
  if (config.rateLimitRedis) {
    redisInstances.rateLimit.redis = new Redis({
      ...config.rateLimitRedis,
      reconnectOnError,
    }) as RedisWithoutDuplicate;
  }
  if (config.pubSubRedis) {
    redisInstances.pubSub.redis = new Redis({
      ...config.pubSubRedis,
      reconnectOnError,
    }) as RedisWithoutDuplicate;
  }
  if (config.backgroundJobsRedis) {
    redisInstances.backgroundJobs.redis = new Redis({
      ...config.backgroundJobsRedis,
      reconnectOnError,
    }) as RedisWithoutDuplicate;
  }
}

let closing = false;
export async function closeRedis(): Promise<void> {
  try {
    closing = true;

    // Disconnect pub/sub subscribers
    for (const subscriber of redisInstances.pubSub.subscribers) {
      subscriber.disconnect();
      redisInstances.pubSub.subscribers.delete(subscriber);
    }
    redisInstances.pubSub.subscribers.clear();

    let quitAny = false;
    let key: keyof typeof redisInstances;
    // eslint-disable-next-line guard-for-in
    for (key in redisInstances) {
      const redis = redisInstances[key].redis;
      if (redis) {
        redisInstances[key].redis = undefined;
        await redis.quit();
        quitAny = true;
      }
    }
    if (quitAny) {
      await sleep(100);
    }
  } finally {
    closing = false;
  }
}

function getRedisInstance(label: keyof typeof redisInstances): RedisWithoutDuplicate {
  if (closing) {
    throw new Error('Redis is closing, cannot get cache Redis');
  }
  const instance = redisInstances[label].redis ?? redisInstances.default.redis;
  if (!instance) {
    throw new Error(`Redis instance for ${label} not initialized`);
  }
  return instance;
}

/**
 * Gets the `Redis` instance designated for caching operations.
 * Falls back to the default instance if no separate cache Redis is configured.
 *
 * @returns The cache `Redis` instance.
 */
export function getCacheRedis(): RedisWithoutDuplicate {
  return getRedisInstance('cache');
}

/**
 * Gets the `Redis` instance designated for rate limiting operations.
 * Falls back to the default instance if no separate rate limit Redis is configured.
 *
 * @returns The rate limit `Redis` instance.
 */
export function getRateLimitRedis(): RedisWithoutDuplicate {
  return getRedisInstance('rateLimit');
}

const rateLimiters = new WeakMap<Redis, LRUCache<RateLimiterRedis>>();

/**
 * Returns a shared rate limiter for the given Redis client and limit settings.
 *
 * Constructing a `RateLimiterRedis` registers its Lua script on the client: the script is hashed,
 * and the next call sends the full script (`EVAL`) instead of its hash (`EVALSHA`).
 * Limiters hold no per-key state, so they are reused across requests instead.
 *
 * @param client - The Redis client that stores the rate limit counters.
 * @param keyPrefix - The prefix for the rate limit keys.
 * @param points - The maximum number of points per duration.
 * @param duration - The duration in seconds.
 * @returns The rate limiter.
 */
export function getRedisRateLimiter(
  client: Redis,
  keyPrefix: string,
  points: number,
  duration: number
): RateLimiterRedis {
  let limiters = rateLimiters.get(client);
  if (!limiters) {
    limiters = new LRUCache(1000);
    rateLimiters.set(client, limiters);
  }
  const key = `${keyPrefix}|${points}|${duration}`;
  let limiter = limiters.get(key);
  if (!limiter) {
    limiter = new RateLimiterRedis({ keyPrefix, storeClient: client, points, duration });
    limiters.set(key, limiter);
  }
  return limiter;
}

/**
 * Gets the `Redis` instance designated for pub/sub operations (publishing).
 * Falls back to the default instance if no separate pub/sub Redis is configured.
 *
 * @returns The pub/sub `Redis` instance.
 */
export function getPubSubRedis(): RedisWithoutDuplicate {
  return getRedisInstance('pubSub');
}

/**
 * Gets a `Redis` instance for use in subscriber mode.
 * Duplicates from the pub/sub Redis instance if configured, otherwise from the default instance.
 *
 * The synchronous `.disconnect()` on this instance should be called instead of `.quit()` when you want to disconnect.
 *
 * @returns A `Redis` instance to use as a subscriber client.
 */
export function getPubSubRedisSubscriber(): RedisWithoutDuplicate & { quit: never } {
  if (closing) {
    throw new Error('Redis is closing, cannot create subscriber');
  }

  const sourceInstance = redisInstances.pubSub.redis ?? redisInstances.default.redis;
  if (!sourceInstance) {
    throw new Error('Redis not initialized');
  }
  const subscriber = (sourceInstance as Redis).duplicate();
  redisInstances.pubSub.subscribers ??= new Set();
  redisInstances.pubSub.subscribers.add(subscriber);

  const subscriberId = randomUUID();
  const logLifecycleEvent = (event: string, extra?: Record<string, unknown>): void => {
    globalLogger.info('PubSub subscriber lifecycle', {
      subscriberId,
      event,
      status: subscriber.status,
      subscriberCount: redisInstances.pubSub.subscribers?.size ?? 0,
      ...extra,
    });
  };

  subscriber.on('connect', () => logLifecycleEvent('connect'));
  subscriber.on('ready', () => logLifecycleEvent('ready'));
  subscriber.on('reconnecting', (delay: number) => logLifecycleEvent('reconnecting', { delay }));
  subscriber.on('close', () => logLifecycleEvent('close'));
  subscriber.on('wait', () => logLifecycleEvent('wait'));
  subscriber.on('error', (err: Error) => logLifecycleEvent('error', { error: err.message }));
  subscriber.on('end', () => {
    logLifecycleEvent('end');
    redisInstances.pubSub.subscribers?.delete(subscriber);
  });

  logLifecycleEvent('created');

  return subscriber as RedisWithoutDuplicate & { quit: never };
}

/**
 * @returns The amount of active `Redis` subscriber instances.
 */
export function getPubSubRedisSubscriberCount(): number {
  return redisInstances.pubSub.subscribers?.size ?? 0;
}

/**
 * Returns all active Redis instances with their purpose labels.
 * Always includes the default instance first, followed by any purpose-specific instances
 * that are configured separately from the default.
 *
 * @returns An array of `{ label, instance }` for each active Redis instance.
 */
export function getAllRedisInstances(): { label: keyof typeof redisInstances; instance: RedisWithoutDuplicate }[] {
  const results: { label: keyof typeof redisInstances; instance: RedisWithoutDuplicate }[] = [];
  let label: keyof typeof redisInstances;
  // eslint-disable-next-line guard-for-in
  for (label in redisInstances) {
    const instance = redisInstances[label].redis;
    if (instance) {
      results.push({ label, instance });
    }
  }
  return results;
}

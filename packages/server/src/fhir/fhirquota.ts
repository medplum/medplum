// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Logger } from '@medplum/core';
import {
  badRequest,
  deepClone,
  LRUCache,
  OperationOutcomeError,
  setRateLimitReset,
  tooManyRequests,
} from '@medplum/core';
import type { FhirRequest, FhirRouter, HttpMethod, RestInteraction } from '@medplum/fhir-router';
import type { Bundle, Resource } from '@medplum/fhirtypes';
import type { Response } from 'express';
import type Redis from 'ioredis';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import { getConfig } from '../config/loader';
import type { AuthState } from '../oauth/middleware';

export const FHIR_RATE_LIMIT_MEMBERSHIP_PREFIX = 'medplum:rl:fhir:membership:';
export const FHIR_RATE_LIMIT_PROJECT_PREFIX = 'medplum:rl:fhir:project:';
export const FHIR_RATE_LIMIT_ACTIVE_PREFIX = 'medplum:rl:fhir:active:';
export const FHIR_RATE_LIMIT_DURATION = 60;
export const FHIR_RATE_LIMIT_ACTIVE_TTL = 120;

export interface FhirQuotaConfig {
  userLimit: number;
  projectLimit: number;
}

export const FhirQuotaCost = {
  READ: 1,
  HISTORY: 10,
  SEARCH: 20,
  WRITE: 100,
} as const;

/**
 * Resolves the effective per-user FHIR quota for a project membership.
 * Precedence: UserConfiguration `fhirQuota` option, then project `userFhirQuota`, then server default.
 * @param project - The project whose system settings may define a default user quota.
 * @param userConfig - Optional user configuration that may override the quota.
 * @returns The effective per-user FHIR quota points.
 */
export function getUserFhirQuota(
  project: AuthState['project'] | undefined,
  userConfig?: Pick<AuthState['userConfig'], 'option'>
): number {
  const defaultUserLimit = project?.systemSetting?.find((s) => s.name === 'userFhirQuota')?.valueInteger;
  const userSpecificLimit = userConfig?.option?.find((o) => o.id === 'fhirQuota')?.valueInteger;
  return userSpecificLimit ?? defaultUserLimit ?? getConfig().defaultFhirQuota;
}

/**
 * Resolves the project-wide FHIR quota.
 * Uses `totalFhirQuota` when set; otherwise project default user quota × 10 (ignores per-user overrides).
 * @param project - The project whose system settings define the project quota.
 * @returns The effective project-wide FHIR quota points.
 */
export function getProjectFhirQuota(project: AuthState['project'] | undefined): number {
  const perProjectLimit = project?.systemSetting?.find((s) => s.name === 'totalFhirQuota')?.valueInteger;
  return perProjectLimit ?? getUserFhirQuota(project) * 10;
}

export function getFhirQuotaConfig(authState: AuthState): FhirQuotaConfig {
  const { project, userConfig } = authState;
  const userLimit = getUserFhirQuota(project, userConfig);
  // Project fallback uses the project per-user default × 10, not this user's UserConfiguration override.
  const projectLimit = getProjectFhirQuota(project);

  return { userLimit, projectLimit };
}

type InMemoryBlock = {
  result: RateLimiterRes;
  resetTimestamp: number;
};
const blockedUsers = new LRUCache<InMemoryBlock>(1000);

/**
 * Refunds are skipped this close to the end of a counter's window: a refund that reaches Redis after the
 * key expires would start the next window with a negative counter, handing out free quota there.
 */
const REFUND_WINDOW_MARGIN_MS = 1000;

/** A limiter counter that {@link FhirRateLimiter.withPrepaid} charged */
interface PrepaidCharge {
  limiter: RateLimiterRedis;
  key: string;
  /** When the counter's window closes, at the latest */
  windowEnd: number;
}

export function getActiveRateLimitKey(projectId: string, minuteBucket?: number): string {
  const bucket = minuteBucket ?? Math.floor(Date.now() / 60_000);
  return `${FHIR_RATE_LIMIT_ACTIVE_PREFIX}${projectId}:${bucket}`;
}

export class FhirRateLimiter {
  private readonly redis: Redis;
  private readonly limiter: RateLimiterRedis;
  private readonly userKey: string;
  private readonly projectLimiter: RateLimiterRedis;
  private readonly projectKey: string;

  private current?: RateLimiterRes;
  private delta: number;
  private logThreshold: number;
  private readonly enabled: boolean;
  /** Balance of the open {@link FhirRateLimiter.withPrepaid} scope; undefined outside one */
  private prepaidBalance?: number;

  private readonly logger: Logger;

  constructor(redis: Redis, authState: AuthState, userLimit: number, projectLimit: number, logger: Logger) {
    this.redis = redis;
    this.limiter = new RateLimiterRedis({
      keyPrefix: FHIR_RATE_LIMIT_MEMBERSHIP_PREFIX,
      storeClient: redis,
      points: userLimit,
      duration: FHIR_RATE_LIMIT_DURATION,
    });
    this.userKey = authState.membership.id;

    this.projectLimiter = new RateLimiterRedis({
      keyPrefix: FHIR_RATE_LIMIT_PROJECT_PREFIX,
      storeClient: redis,
      points: projectLimit,
      duration: FHIR_RATE_LIMIT_DURATION,
    });
    this.projectKey = authState.project.id;

    this.delta = 0;

    this.logger = logger;
    this.logThreshold = Math.floor(userLimit * 0.1); // Log requests that consume at least 10% of the user's total limit
    this.enabled = authState.project.systemSetting?.find((s) => s.name === 'enableFhirQuota')?.valueBoolean !== false;
  }

  private setState(result: RateLimiterRes, ...others: RateLimiterRes[]): void {
    let min = result.remainingPoints;
    for (const other of others) {
      if (other.remainingPoints < min) {
        min = other.remainingPoints;
        result = other;
      }
    }
    this.current = result;
  }

  getMembershipKey(membershipId: string): string {
    return this.limiter.getKey(membershipId);
  }

  getProjectKey(): string {
    return this.projectLimiter.getKey(this.projectKey);
  }

  attachRateLimitHeader(res: Response): void {
    if (this.current) {
      const t = Math.ceil(this.current.msBeforeNext / 1000);
      res.append('RateLimit', `"fhirInteractions";r=${this.current.remainingPoints};t=${t}`);
    }
  }

  /**
   * Consume rate limit from Redis store
   * @param points - Number of rate limit points to consume
   */
  async consume(points: number): Promise<void> {
    // Draw from the prepaid balance first; only the excess is charged
    if (this.prepaidBalance) {
      const covered = Math.min(points, this.prepaidBalance);
      this.prepaidBalance -= covered;
      points -= covered;
      if (points === 0) {
        return;
      }
    }
    await this.charge(points);
  }

  /**
   * Charges the given points once, then runs the callback with those points as a balance:
   * operations inside the callback draw from the balance, and are only charged once it runs out.
   * Whatever balance is left when the callback exits, however it exits, is refunded.
   * @param points - Number of rate limit points to consume up front.
   * @param callback - The work covered by the up-front charge.
   * @returns The callback result.
   * @throws {OperationOutcomeError} 400 if the points exceed the user or project limit, since waiting can never help.
   * @throws {OperationOutcomeError} 429 if the points exceed the remaining quota; nothing is charged.
   */
  async withPrepaid<T>(points: number, callback: () => Promise<T>): Promise<T> {
    if (this.prepaidBalance !== undefined) {
      throw new Error('Prepaid FHIR quota scopes cannot be nested');
    }
    const limit = Math.min(this.limiter.points, this.projectLimiter.points);
    if (this.enabled && points > limit) {
      throw new OperationOutcomeError(
        badRequest(
          `Request costs ${points} FHIR quota points, more than the limit of ${limit} per ${FHIR_RATE_LIMIT_DURATION} seconds`
        )
      );
    }
    // Open the scope before charging, so that calls overlapping the charge are rejected too
    this.prepaidBalance = 0;
    const charges: PrepaidCharge[] = [];
    const delta = this.delta;
    try {
      await this.charge(points, charges);
    } catch (err) {
      // Nothing was consumed: the charged counters are refunded below
      this.prepaidBalance = undefined;
      this.delta = delta;
      await this.refund(charges, points);
      throw err;
    }
    this.prepaidBalance = points;
    try {
      return await callback();
    } finally {
      const balance = this.prepaidBalance;
      this.prepaidBalance = undefined;
      this.delta -= balance;
      await this.refund(charges, balance);
    }
  }

  /**
   * Charges points to the user and project limiters.
   * @param points - Number of rate limit points to charge.
   * @param charges - Collects the counters charged for a prepaid balance. When given, a charge exceeding the
   * remaining quota is rejected without blocking the user, and the caller must refund the collected charges.
   */
  private async charge(points: number, charges?: PrepaidCharge[]): Promise<void> {
    // If user is already over the limit, just block
    if (this.current && this.current.remainingPoints <= 0) {
      await this.block(points, this.current);
      return;
    }
    await this.consumeImpl(points, charges);
  }

  /**
   * Refunds unused prepaid points to the counters charged for them.
   * A counter is only refunded while its window is open, with {@link REFUND_WINDOW_MARGIN_MS} to spare.
   * @param charges - The counters charged for the points.
   * @param points - The unused points to refund to each counter.
   */
  private async refund(charges: PrepaidCharge[], points: number): Promise<void> {
    if (points === 0) {
      return;
    }
    const results: RateLimiterRes[] = [];
    for (const { limiter, key, windowEnd } of charges) {
      if (Date.now() + REFUND_WINDOW_MARGIN_MS >= windowEnd) {
        continue;
      }
      try {
        results.push(await limiter.reward(key, points));
      } catch (err) {
        // A failed refund overcharges its counter, but must not fail the work it was charged for
        this.logger.error('Error refunding FHIR quota', err as Error);
      }
    }
    const [result, ...others] = results;
    if (result) {
      this.setState(result, ...others);
    }
  }

  private async consumeImpl(points: number, charges?: PrepaidCharge[]): Promise<void> {
    this.delta += points;
    await this.checkInMemoryBlock(points);

    // The limiter being charged, so that a rejection is attributed to it
    let limiter = this.limiter;
    let key = this.userKey;
    let consumedAt = Date.now();
    try {
      const result = await limiter.consume(key, points);
      charges?.push({ limiter, key, windowEnd: consumedAt + result.msBeforeNext });
      if (this.delta > this.logThreshold) {
        this.logger.warn('High rate limit consumption', {
          limit: this.limiter.points,
          used: result.consumedPoints,
          msToReset: result.msBeforeNext,
        });
        this.logThreshold = Number.POSITIVE_INFINITY; // Disable additional logs for this request
      }
      limiter = this.projectLimiter;
      key = this.projectKey;
      consumedAt = Date.now();
      const projectResult = await limiter.consume(key, points);
      charges?.push({ limiter, key, windowEnd: consumedAt + projectResult.msBeforeNext });
      this.setState(result, projectResult);
      this.trackActiveConsumer(result.consumedPoints);
    } catch (err: unknown) {
      if (err instanceof Error) {
        this.logger.error('Error updating FHIR quota', err);

        if (!this.enabled) {
          return;
        }
        throw err;
      } else if (!(err instanceof RateLimiterRes)) {
        this.logger.error('Unhandled rate limiter response', { response: JSON.stringify(err) });
        return;
      }
      const result = err;
      // RateLimiterRedis.consume adds the points to the counter before checking the limit
      charges?.push({ limiter, key, windowEnd: consumedAt + result.msBeforeNext });
      if (charges && this.enabled) {
        // Asking for more than is left is not being over the limit: reject without blocking,
        // so that the refunded quota remains available to a smaller retry
        const used = result.consumedPoints - points;
        this.logger.warn('Insufficient FHIR quota for prepaid request', {
          limit: limiter.points,
          used,
          requested: points,
          msToReset: result.msBeforeNext,
        });
        throw this.rateLimitError(
          new RateLimiterRes(Math.max(limiter.points - used, 0), result.msBeforeNext, used, false)
        );
      }
      this.setState(result);
      this.trackActiveConsumer(result.consumedPoints);
      this.logger.warn('User rate limited', {
        limit: this.limiter.points,
        used: result.consumedPoints,
        msToReset: result.msBeforeNext,
        enabled: this.enabled,
      });
      await this.block(points, result);
    }
  }

  async checkInMemoryBlock(points: number): Promise<void> {
    const userBlock = blockedUsers.get(this.userKey);
    if (userBlock) {
      if (Date.now() <= userBlock.resetTimestamp) {
        await this.block(points, userBlock.result);
      } else {
        blockedUsers.delete(this.userKey);
      }
    }
  }

  private trackActiveConsumer(consumedPoints: number): void {
    const currentBucket = Math.floor(Date.now() / 60_000);
    const currentKey = getActiveRateLimitKey(this.projectKey, currentBucket);
    const nextKey = getActiveRateLimitKey(this.projectKey, currentBucket + 1);

    const pipeline = this.redis.pipeline();
    pipeline.zadd(currentKey, 'GT', consumedPoints, this.userKey);
    pipeline.expire(currentKey, FHIR_RATE_LIMIT_ACTIVE_TTL);
    pipeline.zadd(nextKey, 'GT', consumedPoints, this.userKey);
    pipeline.expire(nextKey, FHIR_RATE_LIMIT_ACTIVE_TTL);
    pipeline.exec().catch((err) => {
      this.logger.error('Error tracking active rate limit consumer', err);
    });
  }

  /**
   * Block the request, either by throwing an error to induce a 429 error response,
   * or by waiting until more quota is available and retrying.
   *
   * @param points - The number of points being consumed.
   * @param result - The over-limit rate limiter result.
   * @throws {OperationOutcomeError} 429 error
   */
  async block(points: number, result: RateLimiterRes): Promise<void> {
    if (!this.enabled) {
      return;
    }

    // Maintain existing reset timestamp
    const resetTimestamp = blockedUsers.get(this.userKey)?.resetTimestamp ?? Date.now() + result.msBeforeNext;
    const liveResult = new RateLimiterRes(
      result.remainingPoints,
      Math.max(0, resetTimestamp - Date.now()),
      result.consumedPoints,
      result.isFirstInDuration
    );

    blockedUsers.set(this.userKey, { result: liveResult, resetTimestamp });
    this.setState(liveResult);
    throw this.rateLimitError(liveResult);
  }

  private rateLimitError(result: RateLimiterRes): OperationOutcomeError {
    const outcome = deepClone(tooManyRequests);
    outcome.issue[0].diagnostics = JSON.stringify({ ...result, limit: this.limiter.points });
    setRateLimitReset(outcome, result.msBeforeNext);
    return new OperationOutcomeError(outcome);
  }

  async recordSearch(num = 1): Promise<void> {
    return this.consume(20 * Math.max(num, 1));
  }

  get unitsConsumed(): number {
    return this.delta;
  }
}

/**
 * Computes the FHIR quota cost of a batch or transaction request as the sum of its entry costs,
 * so that the Bundle can be charged once before any entry is processed.
 * @param router - The FHIR router, used to resolve the interaction of each entry.
 * @param req - The FHIR request.
 * @returns The quota points for the Bundle, or undefined if the request is not a batch or transaction.
 */
export function getBatchFhirQuotaCost(router: FhirRouter, req: FhirRequest): number | undefined {
  const bundle = req.body as Resource | undefined;
  if (!isBatchBundle(bundle) || findInteraction(router, req.method, req.url) !== 'batch') {
    return undefined;
  }
  return getBundleFhirQuotaCost(router, bundle);
}

function isBatchBundle(resource: Resource | undefined): resource is Bundle {
  return resource?.resourceType === 'Bundle' && (resource.type === 'batch' || resource.type === 'transaction');
}

function getBundleFhirQuotaCost(router: FhirRouter, bundle: Bundle): number {
  let points = 0;
  for (const entry of bundle.entry ?? []) {
    const request = entry.request;
    if (!request?.method || !request.url) {
      continue;
    }
    switch (findInteraction(router, request.method, request.url)) {
      case undefined:
        // Unroutable entries fail without touching the repository
        break;
      case 'read':
      case 'vread':
        points += FhirQuotaCost.READ;
        break;
      case 'history-instance':
      case 'history-type':
      case 'history-system':
        points += FhirQuotaCost.HISTORY;
        break;
      case 'search-type':
      case 'search-system':
        points += FhirQuotaCost.SEARCH;
        break;
      case 'create':
        // ifNoneExist is searched when resolving the entry's identity, and again by the conditional create
        points += FhirQuotaCost.WRITE + (request.ifNoneExist ? 2 * FhirQuotaCost.SEARCH : 0);
        break;
      case 'update':
      case 'delete':
      case 'patch':
        // A conditional URL is resolved via search
        points += FhirQuotaCost.WRITE + (request.url.includes('?') ? 2 * FhirQuotaCost.SEARCH : 0);
        break;
      case 'batch':
        if (isBatchBundle(entry.resource)) {
          points += getBundleFhirQuotaCost(router, entry.resource);
        }
        break;
      default:
        // Operations (including GraphQL) have no fixed cost: charge them as a write up front,
        // and any work beyond that once the batch's prepaid balance runs out
        points += FhirQuotaCost.WRITE;
    }
  }
  return points;
}

function findInteraction(router: FhirRouter, method: string, url: string): RestInteraction | undefined {
  try {
    return router.find(method as HttpMethod, url)?.data?.interaction;
  } catch {
    // Invalid URLs (e.g. oversized query strings) are rejected when the request is processed
    return undefined;
  }
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Logger } from '@medplum/core';
import { deepClone, LRUCache, OperationOutcomeError, setRateLimitReset, tooManyRequests } from '@medplum/core';
import type { Response } from 'express';
import type Redis from 'ioredis';
import type { RateLimiterRedis } from 'rate-limiter-flexible';
import { RateLimiterRes } from 'rate-limiter-flexible';
import { getConfig } from '../config/loader';
import type { AuthState } from '../oauth/middleware';
import { getRedisRateLimiter } from '../redis';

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

  private readonly logger: Logger;

  constructor(redis: Redis, authState: AuthState, userLimit: number, projectLimit: number, logger: Logger) {
    this.redis = redis;
    this.limiter = getRedisRateLimiter(redis, FHIR_RATE_LIMIT_MEMBERSHIP_PREFIX, userLimit, FHIR_RATE_LIMIT_DURATION);
    this.userKey = authState.membership.id;

    this.projectLimiter = getRedisRateLimiter(
      redis,
      FHIR_RATE_LIMIT_PROJECT_PREFIX,
      projectLimit,
      FHIR_RATE_LIMIT_DURATION
    );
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
    // If user is already over the limit, just block
    if (this.current && this.current.remainingPoints <= 0) {
      await this.block(points, this.current);
      return;
    }
    await this.consumeImpl(points);
  }

  private async consumeImpl(points: number): Promise<void> {
    this.delta += points;
    await this.checkInMemoryBlock(points);

    // Consume both limits concurrently, so they share one round trip to Redis
    const [userOutcome, projectOutcome] = await Promise.allSettled([
      this.limiter.consume(this.userKey, points),
      this.projectLimiter.consume(this.projectKey, points),
    ]);

    if (userOutcome.status === 'rejected') {
      const userLimited = this.getLimitedResult(userOutcome.reason);
      if (!userLimited) {
        return;
      }
      // A request rejected by the user limit is not charged to the project, so one user cannot exhaust the Project's quota.
      // The project outcome is otherwise ignored: the user limit already decides the response.
      if (projectOutcome.status === 'fulfilled' || projectOutcome.reason instanceof RateLimiterRes) {
        await this.projectLimiter
          .reward(this.projectKey, points)
          .catch((err: Error) => this.logger.error('Error refunding FHIR project quota', err));
      }
      this.trackActiveConsumer(userLimited.consumedPoints);
      await this.reject(points, userLimited);
      return;
    }

    const userResult = userOutcome.value;
    if (this.delta > this.logThreshold) {
      this.logger.warn('High rate limit consumption', {
        limit: this.limiter.points,
        used: userResult.consumedPoints,
        msToReset: userResult.msBeforeNext,
      });
      this.logThreshold = Number.POSITIVE_INFINITY; // Disable additional logs for this request
    }

    if (projectOutcome.status === 'rejected') {
      const projectLimited = this.getLimitedResult(projectOutcome.reason);
      if (!projectLimited) {
        return;
      }
      this.trackActiveConsumer(userResult.consumedPoints);
      await this.reject(points, projectLimited);
      return;
    }

    this.setState(userResult, projectOutcome.value);
    this.trackActiveConsumer(userResult.consumedPoints);
  }

  /**
   * Interprets a rejected rate limiter consume.
   * @param reason - The rejection reason.
   * @returns The over-limit result, or undefined if the consume failed and the request should proceed.
   * @throws {Error} The consume error, when the FHIR quota is enabled.
   */
  private getLimitedResult(reason: unknown): RateLimiterRes | undefined {
    if (reason instanceof RateLimiterRes) {
      return reason;
    }
    if (reason instanceof Error) {
      this.logger.error('Error updating FHIR quota', reason);
      if (!this.enabled) {
        return undefined;
      }
      throw reason;
    }
    this.logger.error('Unhandled rate limiter response', { response: JSON.stringify(reason) });
    return undefined;
  }

  private async reject(points: number, result: RateLimiterRes): Promise<void> {
    this.setState(result);
    this.logger.warn('User rate limited', {
      limit: this.limiter.points,
      used: result.consumedPoints,
      msToReset: result.msBeforeNext,
      enabled: this.enabled,
    });
    await this.block(points, result);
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

    const outcome = deepClone(tooManyRequests);
    outcome.issue[0].diagnostics = JSON.stringify({ ...liveResult, limit: this.limiter.points });
    setRateLimitReset(outcome, liveResult.msBeforeNext);
    throw new OperationOutcomeError(outcome);
  }

  async recordSearch(num = 1): Promise<void> {
    return this.consume(20 * Math.max(num, 1));
  }

  get unitsConsumed(): number {
    return this.delta;
  }
}

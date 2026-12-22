// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getLogger } from '../logger';
import { incrementCounter } from '../otel/otel';
import { LogThrottle } from '../util/logthrottle';
import { generateSecret } from './keys';
import { hashCode, timingSafeEqualStr } from './utils';

const HASH_PREFIX = 'v1:';

/** Shortest secret that may be hashed: 16 random bytes, hex encoded. */
export const MIN_SECRET_LENGTH = 32;

/** Counts verifications that matched a legacy plaintext secret rather than a hash. */
export const LEGACY_SECRET_METRIC = 'medplum.auth.legacySecret.count';

/**
 * Hashes a server-verified secret for storage.
 *
 * This is a single SHA-256, deliberately not bcrypt and not keyed with a pepper. Every secret hashed
 * here has at least 128 random bits, so it cannot be guessed from its hash at any hash speed, and a
 * pepper would add nothing. A slow hash would cost CPU on every client authentication, including
 * basic auth on every FHIR request, and anyone holding a public client ID could trigger it. A fast
 * deterministic hash also lets callers look up a Login by the hash of its code or cookie and
 * compare-and-swap a refresh secret. The version prefix leaves room for another scheme later.
 * @param secret - The plaintext secret, at least `MIN_SECRET_LENGTH` characters.
 * @returns The versioned hash to store.
 */
export function hashSecret(secret: string): string {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error('Secret is too short to hash');
  }
  return HASH_PREFIX + hashCode(secret);
}

/**
 * Generates a new random secret and its hash.
 * @param size - Size of the secret in bytes. 16 for short-lived codes, 32 for long-lived secrets.
 * @returns The plaintext to hand out once, and the hash to store.
 */
export function generateHashedSecret(size: number): { secret: string; hash: string } {
  const secret = generateSecret(size);
  return { secret, hash: hashSecret(secret) };
}

/** Identifies a legacy plaintext secret, so that its use is counted and logged. */
export interface LegacySecretSource {
  /** The kind of secret, recorded on the legacy metric, such as `ClientApplication.secret`. */
  readonly kind: string;
  /** The ID of the resource that holds the secret, logged so that it can be rotated before the plaintext cutover. */
  readonly id: string | undefined;
}

const legacySecretLogThrottle = new LogThrottle(60 * 60 * 1000);

/**
 * Checks a presented secret against what is stored for it.
 *
 * The hash is checked when present. Otherwise the legacy plaintext is compared, and a match is
 * counted and logged so that remaining legacy secrets can be found before plaintext support is removed.
 * Every path hashes and compares, so that timing does not reveal which secrets are stored.
 * @param presented - The secret presented by the caller.
 * @param stored - The stored hash, and the legacy plaintext if the secret predates hashing.
 * @param stored.hash - The stored hash.
 * @param stored.plaintext - The legacy plaintext.
 * @param legacy - Where a legacy plaintext secret comes from, or undefined to not record its use.
 * @returns True if the presented secret matches.
 */
export function verifySecret(
  presented: string | undefined,
  stored: { hash?: string; plaintext?: string },
  legacy: LegacySecretSource | undefined
): boolean {
  const presentedHash = HASH_PREFIX + hashCode(presented ?? '');
  if (presented && stored.hash) {
    return timingSafeEqualStr(stored.hash, presentedHash);
  }
  if (presented && stored.plaintext) {
    if (!timingSafeEqualStr(stored.plaintext, presented)) {
      return false;
    }
    if (legacy) {
      recordLegacySecretUse(legacy);
    }
    return true;
  }
  // Nothing to compare against, so compare anyway to take as long as a mismatch
  timingSafeEqualStr(presentedHash, presentedHash);
  return false;
}

function recordLegacySecretUse({ kind, id }: LegacySecretSource): void {
  incrementCounter(LEGACY_SECRET_METRIC, { attributes: { kind } });
  legacySecretLogThrottle.maybeLog(kind + '|' + id, (suppressed) => {
    getLogger().info('Legacy plaintext secret used', { kind, id, suppressed });
  });
}

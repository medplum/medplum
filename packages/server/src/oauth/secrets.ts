// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { incrementCounter } from '../otel/otel';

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
  return digest(secret);
}

/**
 * Generates a new random secret and its hash.
 * @param size - Size of the secret in bytes. 16 for short-lived codes, 32 for long-lived secrets.
 * @returns The plaintext to hand out once, and the hash to store.
 */
export function generateHashedSecret(size: number): { secret: string; hash: string } {
  const secret = randomBytes(size).toString('hex');
  return { secret, hash: hashSecret(secret) };
}

/**
 * Checks a presented secret against what is stored for it.
 *
 * The hash is checked when present. Otherwise the legacy plaintext is compared, and a match is
 * counted so that remaining legacy secrets can be found before plaintext support is removed.
 * @param presented - The secret presented by the caller.
 * @param stored - The stored hash, and the legacy plaintext if the secret predates hashing.
 * @param stored.hash - The stored hash.
 * @param stored.plaintext - The legacy plaintext.
 * @param kind - The kind of secret, recorded on the legacy metric, such as `ClientApplication.secret`.
 * @returns True if the presented secret matches.
 */
export function verifySecret(
  presented: string | undefined,
  stored: { hash?: string; plaintext?: string },
  kind: string
): boolean {
  if (!presented) {
    return false;
  }
  if (stored.hash) {
    return equals(stored.hash, digest(presented));
  }
  if (stored.plaintext && equals(stored.plaintext, presented)) {
    incrementCounter(LEGACY_SECRET_METRIC, { attributes: { kind } });
    return true;
  }
  return false;
}

function digest(secret: string): string {
  return HASH_PREFIX + createHash('sha256').update(secret).digest('hex');
}

function equals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

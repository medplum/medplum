// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { generateHashedSecret, hashSecret, verifySecret } from './secrets';

describe('Secret hashing', () => {
  test('Hash is versioned and verifies', () => {
    const { secret, hash } = generateHashedSecret(16);
    expect(hash).toMatch(/^v1:[\w-]{43}$/);
    expect(hash).toBe(hashSecret(secret));
    expect(verifySecret(secret, { hash }, undefined)).toBe(true);
    expect(verifySecret(secret + 'x', { hash }, undefined)).toBe(false);
  });

  test('Rejects short secrets', () => {
    expect(() => hashSecret('a'.repeat(31))).toThrow('Secret is too short to hash');
  });

  test('Hash takes precedence over legacy plaintext', () => {
    const { hash } = generateHashedSecret(16);
    const legacy = 'b'.repeat(32);
    expect(verifySecret(legacy, { hash, plaintext: legacy }, undefined)).toBe(false);
    expect(verifySecret(legacy, { plaintext: legacy }, undefined)).toBe(true);
  });

  test('Missing values never match', () => {
    expect(verifySecret(undefined, {}, undefined)).toBe(false);
    expect(verifySecret('', { plaintext: '' }, undefined)).toBe(false);
    expect(verifySecret('c'.repeat(32), {}, undefined)).toBe(false);
  });
});

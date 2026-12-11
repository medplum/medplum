// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { generateHashedSecret, hashSecret, verifySecret } from './secrets';

describe('Secret hashing', () => {
  test('Hash is versioned and verifies', () => {
    const { secret, hash } = generateHashedSecret(16);
    expect(hash).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(hash).toBe(hashSecret(secret));
    expect(verifySecret(secret, { hash }, 'test')).toBe(true);
    expect(verifySecret(secret + 'x', { hash }, 'test')).toBe(false);
  });

  test('Rejects short secrets', () => {
    expect(() => hashSecret('a'.repeat(31))).toThrow('Secret is too short to hash');
  });

  test('Hash takes precedence over legacy plaintext', () => {
    const { hash } = generateHashedSecret(16);
    const legacy = 'b'.repeat(32);
    expect(verifySecret(legacy, { hash, plaintext: legacy }, 'test')).toBe(false);
    expect(verifySecret(legacy, { plaintext: legacy }, 'test')).toBe(true);
  });

  test('Missing values never match', () => {
    expect(verifySecret(undefined, {}, 'test')).toBe(false);
    expect(verifySecret('', { plaintext: '' }, 'test')).toBe(false);
    expect(verifySecret('c'.repeat(32), {}, 'test')).toBe(false);
  });
});

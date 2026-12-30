// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { evalFhirPath } from './parse';

describe('FHIRPath contains operator', () => {
  test('returns an empty collection for an empty right operand', () => {
    expect(evalFhirPath('(1 | 2) contains {}', [])).toStrictEqual([]);
  });

  test('requires a singleton on the right', () => {
    expect(() => evalFhirPath('(1 | 2) contains (1 | 2)', [])).toThrow('Expected singleton');
  });

  test('matches equivalent quantities across units', () => {
    expect(evalFhirPath("(1000 'g' | 2 'kg') contains 1 'kg'", [])).toStrictEqual([true]);
  });

  test('ignores incomparable quantities while looking for a match', () => {
    expect(evalFhirPath("(1 'm' | 2 'kg') contains 2 'kg'", [])).toStrictEqual([true]);
  });

  test('keeps ordinary membership and empty collections distinct', () => {
    expect(evalFhirPath('(1 | 2) contains 2', [])).toStrictEqual([true]);
    expect(evalFhirPath('{} contains 2', [])).toStrictEqual([false]);
    expect(evalFhirPath('{} contains {}', [])).toStrictEqual([]);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { isValidDateParts } from './calendar';

describe('isValidDateParts', () => {
  test.each([
    [2024, 1, 31],
    [2024, 2, 29],
    [2000, 2, 29],
    [2023, 4, 30],
    [2023, 12, 31],
    [4, 2, 29],
  ])('Valid %d-%d-%d', (year, month, day) => {
    expect(isValidDateParts(year, month, day)).toBe(true);
  });

  test.each([
    [2023, 2, 29],
    [1900, 2, 29],
    [2023, 4, 31],
    [2023, 1, 0],
    [2023, 1, 32],
    [2023, 0, 1],
    [2023, 13, 1],
    [2023, 1, 1.5],
    [Number.NaN, 1, 1],
  ])('Invalid %d-%d-%d', (year, month, day) => {
    expect(isValidDateParts(year, month, day)).toBe(false);
  });
});

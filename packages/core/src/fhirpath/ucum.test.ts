// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { parseUcumUnit } from './ucum';

describe('parseUcumUnit', () => {
  test.each([
    ['mg', 1e-3, [1, 0, 0, 0, 0]],
    ['mg/dL', 10, [1, -3, 0, 0, 0]],
    ['mg/kg/d', 1e-3 / 1e3 / 86400, [0, 0, -1, 0, 0]],
    ['mL/(kg.min)', 1e-6 / 1e3 / 60, [-1, 3, -1, 0, 0]],
    ['/min', 1 / 60, [0, 0, -1, 0, 0]],
    ['kg/m2', 1e3, [1, -2, 0, 0, 0]],
    ['10*3/uL', 1e3 / 1e-9, [0, -3, 0, 0, 0]],
    ['mm[Hg]', 133322, [1, -1, -2, 0, 0]],
    ['10*-3', 1e-3, [0, 0, 0, 0, 0]],
    ['mg{total}', 1e-3, [1, 0, 0, 0, 0]],
    ['{days}', 86400, [0, 0, 1, 0, 0]],
    ['{year}', 12, [0, 0, 0, 0, 1]],
  ])('%s', (unit, factor, dimensions) => {
    const result = parseUcumUnit(unit);
    expect((result?.factor as number) / factor).toBeCloseTo(1, 10);
    expect(result?.dimensions).toStrictEqual(dimensions);
  });

  test.each(['{tablets}', 'Cel', '[IU]', 'USD', 'mg/(kg', '[in_i', 'mg/', ''])('unsupported %s', (unit) => {
    expect(parseUcumUnit(unit)).toBeUndefined();
  });
});

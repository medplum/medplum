// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * A small subset of UCUM (https://ucum.org/ucum) for converting FHIRPath quantities.
 *
 * Supports the common clinical units: SI prefixes on g, m, L, s, mol, U, Pa, bar and m[Hg]; mass, length and time
 * customary units; percent and powers of ten; and compound units built with "." and "/", integer exponents
 * and parentheses (mg/dL, g/L, m2, mmol/L, kg/m2).
 *
 * Not supported: special units with offsets (Cel, [degF]), arbitrary units ([IU], [iU]), equivalents (eq),
 * and annotation-only units ({tablets}), which only equal themselves.
 */

/** Dimension exponents, in the order mass (g), length (m), time (s), amount (mol), calendar month. */
export type UcumDimensions = readonly [number, number, number, number, number];

export interface UcumUnit {
  /** Size of the unit in base units (g, m, s, mol, calendar month). */
  readonly factor: number;
  readonly dimensions: UcumDimensions;
}

interface UcumAtom extends UcumUnit {
  /** True if the unit accepts SI prefixes. */
  readonly metric: boolean;
}

const MASS: UcumDimensions = [1, 0, 0, 0, 0];
const LENGTH: UcumDimensions = [0, 1, 0, 0, 0];
const TIME: UcumDimensions = [0, 0, 1, 0, 0];
const AMOUNT: UcumDimensions = [0, 0, 0, 1, 0];
const VOLUME: UcumDimensions = [0, 3, 0, 0, 0];
const PRESSURE: UcumDimensions = [1, -1, -2, 0, 0];
const CALENDAR_MONTH: UcumDimensions = [0, 0, 0, 0, 1];
const DIMENSIONLESS: UcumDimensions = [0, 0, 0, 0, 0];

const PASCAL = 1000; // kg/(m.s2) in grams
const DAY = 86400;
const YEAR = 365.25 * DAY;

const ATOMS: Record<string, UcumAtom> = {
  '1': { factor: 1, dimensions: DIMENSIONLESS, metric: false },
  '%': { factor: 0.01, dimensions: DIMENSIONLESS, metric: false },
  '[ppth]': { factor: 1e-3, dimensions: DIMENSIONLESS, metric: false },
  '[ppm]': { factor: 1e-6, dimensions: DIMENSIONLESS, metric: false },
  '[ppb]': { factor: 1e-9, dimensions: DIMENSIONLESS, metric: false },
  g: { factor: 1, dimensions: MASS, metric: true },
  '[lb_av]': { factor: 453.59237, dimensions: MASS, metric: false },
  '[oz_av]': { factor: 28.349523125, dimensions: MASS, metric: false },
  m: { factor: 1, dimensions: LENGTH, metric: true },
  '[in_i]': { factor: 0.0254, dimensions: LENGTH, metric: false },
  '[ft_i]': { factor: 0.3048, dimensions: LENGTH, metric: false },
  '[yd_i]': { factor: 0.9144, dimensions: LENGTH, metric: false },
  '[mi_i]': { factor: 1609.344, dimensions: LENGTH, metric: false },
  L: { factor: 1e-3, dimensions: VOLUME, metric: true },
  l: { factor: 1e-3, dimensions: VOLUME, metric: true },
  s: { factor: 1, dimensions: TIME, metric: true },
  min: { factor: 60, dimensions: TIME, metric: false },
  h: { factor: 3600, dimensions: TIME, metric: false },
  d: { factor: DAY, dimensions: TIME, metric: false },
  wk: { factor: 7 * DAY, dimensions: TIME, metric: false },
  mo: { factor: YEAR / 12, dimensions: TIME, metric: false },
  a: { factor: YEAR, dimensions: TIME, metric: false },
  mol: { factor: 1, dimensions: AMOUNT, metric: true },
  U: { factor: 1e-6 / 60, dimensions: [0, 0, -1, 1, 0], metric: true }, // enzyme unit, umol/min
  Pa: { factor: PASCAL, dimensions: PRESSURE, metric: true },
  bar: { factor: 1e5 * PASCAL, dimensions: PRESSURE, metric: true },
  'm[Hg]': { factor: 133322 * PASCAL, dimensions: PRESSURE, metric: true },
  "[in_i'Hg]": { factor: 3386.39 * PASCAL, dimensions: PRESSURE, metric: false },
};

/**
 * FHIRPath calendar duration keywords. Weeks and shorter equal their UCUM units. Years and months are
 * calendar units: they convert to each other (1 year = 12 months) but not to any other time unit.
 */
const CALENDAR_UNITS: Record<string, UcumUnit> = {
  year: { factor: 12, dimensions: CALENDAR_MONTH },
  month: { factor: 1, dimensions: CALENDAR_MONTH },
  week: ATOMS.wk,
  day: ATOMS.d,
  hour: ATOMS.h,
  minute: ATOMS.min,
  second: ATOMS.s,
  millisecond: { factor: 1e-3, dimensions: TIME },
};

// Longest first, so "da" is tried before "d"
const PREFIXES: [string, number][] = [
  ['da', 1e1],
  ['Y', 1e24],
  ['Z', 1e21],
  ['E', 1e18],
  ['P', 1e15],
  ['T', 1e12],
  ['G', 1e9],
  ['M', 1e6],
  ['k', 1e3],
  ['h', 1e2],
  ['d', 1e-1],
  ['c', 1e-2],
  ['m', 1e-3],
  ['u', 1e-6],
  ['n', 1e-9],
  ['p', 1e-12],
  ['f', 1e-15],
  ['a', 1e-18],
];

const MAX_CACHE_SIZE = 1000;
const cache = new Map<string, UcumUnit | null>();

/**
 * Returns the calendar unit for a FHIRPath calendar keyword unit such as `{days}`, if any.
 * @param unit - The unit string.
 * @returns The calendar unit, or undefined if the unit is not a calendar keyword.
 */
export function getCalendarUnit(unit: string): UcumUnit | undefined {
  const keyword = /^\{(\w+?)s?\}$/.exec(unit)?.[1];
  return keyword ? CALENDAR_UNITS[keyword] : undefined;
}

/**
 * Parses a UCUM unit, or a FHIRPath calendar keyword such as `{days}`.
 * @param unit - The unit string.
 * @returns The unit, or undefined if the unit is not supported.
 */
export function parseUcumUnit(unit: string): UcumUnit | undefined {
  let result = cache.get(unit);
  if (result === undefined) {
    result = getCalendarUnit(unit) ?? new UnitParser(unit).parse() ?? null;
    if (cache.size >= MAX_CACHE_SIZE) {
      cache.clear();
    }
    cache.set(unit, result);
  }
  return result ?? undefined;
}

/**
 * Returns true if two units measure the same kind of quantity, so values convert between them.
 * @param a - The first unit.
 * @param b - The second unit.
 * @returns True if the units have the same dimensions.
 */
export function isSameDimension(a: UcumUnit, b: UcumUnit): boolean {
  return a.dimensions.every((d, i) => d === b.dimensions[i]);
}

/**
 * Returns true if the unit is a calendar year or month, which only converts to other calendar years and months.
 * @param unit - The unit.
 * @returns True if the unit is a calendar year or month.
 */
export function isCalendarMonthUnit(unit: UcumUnit): boolean {
  return unit.dimensions[4] !== 0;
}

class UnitParser {
  private readonly input: string;
  private pos = 0;

  constructor(input: string) {
    this.input = input;
  }

  parse(): UcumUnit | undefined {
    const result = this.parseTerm();
    return result && this.pos === this.input.length ? result : undefined;
  }

  private parseTerm(): UcumUnit | undefined {
    let result: UcumUnit | undefined = { factor: 1, dimensions: DIMENSIONLESS };
    let divide = false;
    if (this.input[this.pos] === '/') {
      divide = true;
      this.pos++;
    }
    while (result) {
      const component = this.parseComponent();
      if (!component) {
        return undefined;
      }
      result = combine(result, component, divide ? -1 : 1);
      const next = this.input[this.pos];
      if (next !== '.' && next !== '/') {
        return result;
      }
      divide = next === '/';
      this.pos++;
    }
    return undefined;
  }

  private parseComponent(): UcumUnit | undefined {
    if (this.input[this.pos] === '(') {
      this.pos++;
      const inner = this.parseTerm();
      if (!inner || this.input[this.pos] !== ')') {
        return undefined;
      }
      this.pos++;
      return inner;
    }
    const start = this.pos;
    while (this.pos < this.input.length && !'./(){'.includes(this.input[this.pos])) {
      // Square-bracketed names such as [in_i'Hg] may contain any character
      if (this.input[this.pos] === '[') {
        const end = this.input.indexOf(']', this.pos);
        if (end === -1) {
          return undefined;
        }
        this.pos = end;
      }
      this.pos++;
    }
    const symbol = this.input.slice(start, this.pos);
    if (this.input[this.pos] === '{') {
      // An annotation such as mg{total} does not change the unit, but an annotation alone is not supported
      const end = this.input.indexOf('}', this.pos);
      if (end === -1 || !symbol) {
        return undefined;
      }
      this.pos = end + 1;
    }
    return parseSymbol(symbol);
  }
}

function parseSymbol(symbol: string): UcumUnit | undefined {
  const power = /^10[*^]([+-]?\d+)$/.exec(symbol);
  if (power) {
    return { factor: 10 ** Number(power[1]), dimensions: DIMENSIONLESS };
  }
  const exact = ATOMS[symbol];
  if (exact) {
    return exact;
  }
  const match = /^(.*?)([+-]?\d+)?$/.exec(symbol);
  const name = match?.[1];
  if (!name) {
    return undefined;
  }
  const atom = findAtom(name);
  if (!atom) {
    return undefined;
  }
  const exponent = match?.[2] ? Number(match[2]) : 1;
  return combine({ factor: 1, dimensions: DIMENSIONLESS }, atom, exponent);
}

function findAtom(name: string): UcumUnit | undefined {
  const atom = ATOMS[name];
  if (atom) {
    return atom;
  }
  for (const [prefix, factor] of PREFIXES) {
    const rest = name.startsWith(prefix) ? ATOMS[name.slice(prefix.length)] : undefined;
    if (rest?.metric) {
      return { factor: factor * rest.factor, dimensions: rest.dimensions };
    }
  }
  return undefined;
}

function combine(a: UcumUnit, b: UcumUnit, exponent: number): UcumUnit {
  return {
    factor: a.factor * b.factor ** exponent,
    dimensions: a.dimensions.map((d, i) => d + b.dimensions[i] * exponent) as unknown as UcumDimensions,
  };
}

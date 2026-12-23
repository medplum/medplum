// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
export function parseDateString(str: string): string {
  if (str.startsWith('T')) {
    // If a time string,
    // then normalize to full length.
    return str + 'T00:00:00.000Z'.substring(str.length);
  }

  if (str.length <= 10) {
    // If a local date (i.e., "2021-01-01"),
    // then return as-is.
    return str;
  }

  try {
    // Try to normalize to UTC
    return new Date(str).toISOString();
  } catch (_err) {
    // Fallback to original input
    // This happens on unsupported time formats such as "2021-01-01T12"
    return str;
  }
}

type DurationUnit = 'year' | 'month' | 'day' | 'millisecond';

/**
 * Calendar duration keywords and UCUM definite-duration units that can be added to a date or dateTime,
 * as [unit, multiplier]. UCUM 'a' and 'mo' are not calendar durations, so they are not allowed.
 * See: https://hl7.org/fhirpath/#datetime-arithmetic
 */
const DURATION_UNITS: Record<string, [DurationUnit, number]> = {
  year: ['year', 1],
  month: ['month', 1],
  week: ['day', 7],
  wk: ['day', 7],
  day: ['day', 1],
  d: ['day', 1],
  hour: ['millisecond', 3600_000],
  h: ['millisecond', 3600_000],
  minute: ['millisecond', 60_000],
  min: ['millisecond', 60_000],
  second: ['millisecond', 1000],
  s: ['millisecond', 1000],
  millisecond: ['millisecond', 1],
  ms: ['millisecond', 1],
};

/**
 * Adds a time-valued quantity to a date or dateTime.
 * Decimal quantity values are truncated, and a date keeps its original precision.
 * @param value - The date or dateTime string.
 * @param amount - The quantity value, negated for subtraction.
 * @param unit - The quantity unit, either a calendar keyword such as "{days}" or a UCUM unit such as "d".
 * @returns The resulting date or dateTime string.
 */
export function addDuration(value: string, amount: number, unit: string | undefined): string {
  // Calendar keywords are stored as e.g. "{days}"
  const name = unit?.replace(/^\{(.*)\}$/, '$1') ?? '';
  const duration = DURATION_UNITS[name] ?? DURATION_UNITS[name.replace(/s$/, '')];
  if (!duration) {
    throw new Error(`Cannot add a quantity with unit "${unit}" to a date`);
  }

  const isDate = /^\d{4}(-\d{2}(-\d{2})?)?$/.test(value);
  const date = new Date(isDate ? value.padEnd(10, '-01'.repeat(2)) + 'T00:00:00.000Z' : value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date "${value}"`);
  }

  let [kind, n] = [duration[0], Math.trunc(amount) * duration[1]];
  if (isDate) {
    // Convert to the date's precision and drop the remainder, so @2014 - 1 day = @2014.
    // As in fhirpath.js, a month is 30 days and a year is 365 days.
    if (kind === 'millisecond') {
      [kind, n] = ['day', Math.trunc(n / 86_400_000)];
    }
    if (value.length === 7 && kind === 'day') {
      [kind, n] = ['month', Math.trunc(n / 30)];
    }
    if (value.length === 4 && kind !== 'year') {
      [kind, n] = ['year', Math.trunc(kind === 'month' ? n / 12 : n / 365)];
    }
  }

  if (kind === 'year' || kind === 'month') {
    const months = kind === 'year' ? n * 12 : n;
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + months);
    // Clamp to the last day of the month, e.g. Jan 31 + 1 month = Feb 28
    const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, daysInMonth));
  } else if (kind === 'day') {
    date.setUTCDate(date.getUTCDate() + n);
  } else {
    date.setTime(date.getTime() + n);
  }

  if (Number.isNaN(date.getTime())) {
    throw new Error('Date arithmetic overflow');
  }
  return isDate ? date.toISOString().substring(0, value.length) : date.toISOString();
}

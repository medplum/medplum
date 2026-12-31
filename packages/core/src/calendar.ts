// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Returns true if the year, month, and day form a real date in the proleptic Gregorian calendar.
 *
 * Use this instead of a `Date` round trip: `Date.UTC` and `new Date(string)` roll an out of range day or month
 * into the next one (2023-02-29 becomes March 1), and `Date.UTC` reads years 0-99 as 1900-1999.
 *
 * @param year - The full year, e.g. 2024.
 * @param month - The month, 1-12.
 * @param day - The day of the month, 1-31.
 * @returns True if the date exists.
 */
export function isValidDateParts(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12) {
    return false;
  }
  const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && isLeapYear ? 29 : DAYS_IN_MONTH[month - 1];
  return day >= 1 && day <= daysInMonth;
}

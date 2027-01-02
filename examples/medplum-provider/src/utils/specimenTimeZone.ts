// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getTimeZoneOffsetMinutes } from '@medplum/health-gorilla-core';
import { getBrowserTimezone, getTimezoneOptions } from '@medplum/react-scheduling';

const MS_PER_MINUTE = 60_000;

/**
 * Converts a wall-clock time to the instant it is in a time zone.
 * @param wallClock - A date whose browser-local fields are the wall-clock time.
 * @param timeZone - IANA time zone the wall-clock time is in.
 * @returns The instant.
 */
export function wallClockToInstant(wallClock: Date, timeZone: string): Date {
  if (timeZone === getBrowserTimezone()) {
    return wallClock;
  }
  const asUtc = wallClock.getTime() - wallClock.getTimezoneOffset() * MS_PER_MINUTE;
  const offsetAt = (time: number): number => getTimeZoneOffsetMinutes(new Date(time), timeZone) ?? 0;
  // The first pass can land on the wrong side of a daylight saving change, so the offset is read again there
  const estimate = asUtc - offsetAt(asUtc) * MS_PER_MINUTE;
  return new Date(asUtc - offsetAt(estimate) * MS_PER_MINUTE);
}

/**
 * Converts an instant to the wall-clock time it is in a time zone.
 * @param instant - The instant.
 * @param timeZone - IANA time zone to read the instant in.
 * @returns A date whose browser-local fields are the wall-clock time.
 */
export function instantToWallClock(instant: Date, timeZone: string): Date {
  const offset = getTimeZoneOffsetMinutes(instant, timeZone);
  if (offset === undefined || timeZone === getBrowserTimezone()) {
    return instant;
  }
  const shifted = new Date(instant.getTime() + offset * MS_PER_MINUTE);
  return new Date(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    shifted.getUTCHours(),
    shifted.getUTCMinutes(),
    shifted.getUTCSeconds()
  );
}

/**
 * Finds a time zone for a saved dateTime, which carries a UTC offset but not the zone it came from.
 * The browser's zone is preferred, then US zones, then any other zone with the same offset at that time.
 * @param dateTime - The saved FHIR dateTime.
 * @returns A matching IANA time zone, or undefined if the dateTime has no local offset (e.g. `Z`).
 */
export function findTimeZoneForDateTime(dateTime: string): string | undefined {
  const match = /([+-])(\d{2}):(\d{2})$/.exec(dateTime);
  if (!match) {
    return undefined;
  }
  const offset = (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
  const instant = new Date(dateTime);
  const zones = getTimezoneOptions().flatMap((group) => group.items.map((item) => item.value));
  return [getBrowserTimezone(), ...zones].find((zone) => getTimeZoneOffsetMinutes(instant, zone) === offset);
}

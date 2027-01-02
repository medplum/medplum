// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Returns a time zone's UTC offset at a given instant, accounting for daylight saving time.
 * @param date - The instant to get the offset at.
 * @param timeZone - IANA time zone name.
 * @returns The offset in minutes, negative west of UTC. Undefined if the time zone is invalid.
 */
export function getTimeZoneOffsetMinutes(date: Date, timeZone: string): number | undefined {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(date);
  } catch {
    return undefined;
  }

  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? '', 10);
  const wallClock = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const instant = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((wallClock - instant) / 60000);
}

/**
 * Formats a date as local wall-clock time in the given time zone with that zone's UTC offset,
 * e.g. `2026-01-15T10:30:00-05:00`. Health Gorilla passes the dateTime's local time through to the lab,
 * so a UTC (`Z`) value is sent to the lab as UTC.
 * @param date - The instant to format.
 * @param timeZone - IANA time zone name.
 * @returns The formatted dateTime, or `date.toISOString()` if `timeZone` is missing or invalid.
 */
export function formatDateTimeInTimeZone(date: Date, timeZone: string | undefined): string {
  const offset = timeZone ? getTimeZoneOffsetMinutes(date, timeZone) : undefined;
  if (offset === undefined) {
    return date.toISOString();
  }

  const wallClock = new Date(date.getTime() + offset * 60000).toISOString().slice(0, 19);
  const absOffset = Math.abs(offset);
  const hours = String(Math.floor(absOffset / 60)).padStart(2, '0');
  const minutes = String(absOffset % 60).padStart(2, '0');
  return `${wallClock}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import { getSchedulingTimezone } from '@medplum/core';
import type { HealthcareService, HealthcareServiceAvailableTime } from '@medplum/fhirtypes';
import { getTimezoneOffsetMs, getZonedInstant, getZonedParts, isSupportedTimezone } from './timezones';
import type { DateTimeRange } from './types';

const DAY_MS = 24 * 60 * 60_000;
const DAY_CODES: readonly DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface Interval {
  readonly start: number;
  readonly end: number;
}

function clip(interval: Interval, bounds: Interval): Interval | undefined {
  const start = Math.max(interval.start, bounds.start);
  const end = Math.min(interval.end, bounds.end);
  return start < end ? { start, end } : undefined;
}

// Joins the intervals that overlap or touch.
function merge(intervals: readonly Interval[]): Interval[] {
  const merged: { start: number; end: number }[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ start: interval.start, end: interval.end });
    }
  }
  return merged;
}

function localDateTimeAt(midnight: number, time: string): number {
  const [hours, minutes, seconds = 0] = time.split(':').map(Number);
  return midnight + ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

function openHours(
  availability: readonly HealthcareServiceAvailableTime[],
  bounds: Interval,
  timezone: string | undefined
): Interval[] {
  const hours: Interval[] = [];
  const first = getZonedParts(new Date(bounds.start), timezone);
  // Starts a day early, for hours running past midnight into the first day.
  let midnight = Date.UTC(first.year, first.month - 1, first.day) - DAY_MS;
  for (; getZonedInstant(midnight, timezone) < bounds.end; midnight += DAY_MS) {
    const dayOfWeek = DAY_CODES[new Date(midnight).getUTCDay()];
    for (const availableTime of availability) {
      const [startTime, endTime] = availableTime.allDay
        ? ['00:00', '00:00']
        : [availableTime.availableStartTime, availableTime.availableEndTime];
      if (!startTime || !endTime || !availableTime.daysOfWeek?.includes(dayOfWeek)) {
        continue;
      }
      const localStart = localDateTimeAt(midnight, startTime);
      const localEnd = localDateTimeAt(midnight, endTime);
      const start = getZonedInstant(localStart, timezone);
      let end = getZonedInstant(localEnd, timezone);
      // An end at or before the start in the local time zone is on the day after. Compared before resolving,
      // since a clock change can carry the start onto or past the end. The end moves a day on from the local
      // date and time it resolved to, as the server moves it, so an end a clock change carried forward stays
      // carried.
      if (localEnd <= localStart) {
        end = getZonedInstant(end + getTimezoneOffsetMs(new Date(end), timezone) + DAY_MS, timezone);
      }
      const open = clip({ start, end }, bounds);
      if (open) {
        hours.push(open);
      }
    }
  }
  return hours;
}

/**
 * Works out when a visit type is offered over a range of time, from the hours it sets, read in its
 * scheduling timezone. Does not ask whether anyone could take the visit then.
 * @param service - The visit type.
 * @param range - The time to look over.
 * @returns The stretches in order. Empty for a visit type that sets no hours.
 */
export function getServiceOpenTime(service: WithId<HealthcareService>, range: DateTimeRange): DateTimeRange[] {
  const timezone = getSchedulingTimezone(service);
  const bounds = { start: range.start.getTime(), end: range.end.getTime() };
  return merge(
    openHours(service.availableTime ?? [], bounds, timezone && isSupportedTimezone(timezone) ? timezone : undefined)
  ).map(({ start, end }) => ({ start: new Date(start), end: new Date(end) }));
}

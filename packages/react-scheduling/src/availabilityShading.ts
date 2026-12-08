// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import { getSchedulingTimezone } from '@medplum/core';
import type { Appointment, HealthcareService, HealthcareServiceAvailableTime } from '@medplum/fhirtypes';
import { Temporal } from 'temporal-polyfill';
import { isSupportedTimezone } from './timezones';
import type { DateTimeRange } from './types';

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

/**
 * Joins the ranges that overlap or touch, so each stretch is drawn as one block.
 * @param ranges - The ranges, in any order.
 * @returns The joined stretches, in order.
 */
export function mergeRanges(ranges: readonly DateTimeRange[]): DateTimeRange[] {
  const merged: DateTimeRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start.getTime() - b.start.getTime())) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end };
      }
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function openHours(
  availability: readonly HealthcareServiceAvailableTime[],
  bounds: Interval,
  timeZone: string
): Interval[] {
  const hours: Interval[] = [];
  // Starts a day early, for hours running past midnight into the first day.
  let day = Temporal.Instant.fromEpochMilliseconds(bounds.start)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .subtract({ days: 1 });
  for (; day.toZonedDateTime(timeZone).epochMilliseconds < bounds.end; day = day.add({ days: 1 })) {
    const dayOfWeek = DAY_CODES[day.dayOfWeek % 7];
    for (const availableTime of availability) {
      const [startTime, endTime] = availableTime.allDay
        ? ['00:00', '00:00']
        : [availableTime.availableStartTime, availableTime.availableEndTime];
      if (!startTime || !endTime || !availableTime.daysOfWeek?.includes(dayOfWeek)) {
        continue;
      }
      const localStart = Temporal.PlainTime.from(startTime);
      const localEnd = Temporal.PlainTime.from(endTime);
      const start = day.toZonedDateTime({ timeZone, plainTime: localStart });
      let end = day.toZonedDateTime({ timeZone, plainTime: localEnd });
      // An end at or before the start in the local time zone is on the day after. Compared before resolving,
      // since a clock change can carry the start onto or past the end. The day is added to the resolved end,
      // as the server adds it, so an end a clock change carried forward stays carried.
      if (Temporal.PlainTime.compare(localEnd, localStart) <= 0) {
        end = end.add({ days: 1 });
      }
      const open = clip({ start: start.epochMilliseconds, end: end.epochMilliseconds }, bounds);
      if (open) {
        hours.push(open);
      }
    }
  }
  return hours;
}

/**
 * Works out when a visit type is offered over a range of time, from the hours it sets, read in its
 * scheduling timezone, or the viewer's when it names none the runtime can read. Does not ask whether anyone
 * could take the visit then.
 * @param service - The visit type.
 * @param range - The time to look over.
 * @returns The stretches in order. Empty for a visit type that sets no hours.
 */
export function getServiceOpenTime(service: WithId<HealthcareService>, range: DateTimeRange): DateTimeRange[] {
  const timezone = getSchedulingTimezone(service);
  const bounds = { start: range.start.getTime(), end: range.end.getTime() };
  const hours = openHours(
    service.availableTime ?? [],
    bounds,
    timezone && isSupportedTimezone(timezone) ? timezone : Temporal.Now.timeZoneId()
  );
  return mergeRanges(hours.map(({ start, end }) => ({ start: new Date(start), end: new Date(end) })));
}

/**
 * Works out where a visit could go: the times a search offers, joined into stretches, or else the visit type's
 * hours over the range.
 * @param service - The visit type.
 * @param offered - The times a search offers, or undefined when there are none to go by yet, such as before anyone
 *   is named or while the search is out. An empty list shades nothing.
 * @param range - The time to look over for the visit type's hours. Offered times are shaded wherever they fall.
 * @returns The stretches in order.
 */
export function getBookingShading(
  service: WithId<HealthcareService>,
  offered: readonly Appointment[] | undefined,
  range: DateTimeRange
): DateTimeRange[] {
  if (!offered) {
    return getServiceOpenTime(service, range);
  }
  return mergeRanges(
    offered.map((appointment) => ({
      start: new Date(appointment.start as string),
      end: new Date(appointment.end as string),
    }))
  );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import { DAYS_OF_WEEK, getSchedulingTimezone, isDefined, resolveId, serviceTypeOffersService } from '@medplum/core';
import type { Appointment, Coding, HealthcareService, HealthcareServiceAvailableTime, Slot } from '@medplum/fhirtypes';
import type { ScheduleCandidate } from './AppointmentFinder/AppointmentFinder.schedules';
import { getTimezoneOffsetMs, getZonedParts } from './AppointmentFinder/AppointmentFinder.times';
import { getEffectiveAvailability } from './availability';
import { resolveBookingGeometry } from './bookingGeometry';
import { isSupportedTimezone } from './timezones';
import type { DateTimeRange } from './types';

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const DAY_MS = DAY_MINUTES * MINUTE_MS;
const DAY_CODES: readonly DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const BLOCKING: readonly Slot['status'][] = ['busy', 'busy-unavailable', 'busy-tentative'];

// How the server reads a visit type that sets no hours, on a calendar setting none for it.
const ALWAYS_OPEN: readonly HealthcareServiceAvailableTime[] = [{ daysOfWeek: [...DAYS_OF_WEEK], allDay: true }];

/** A calendar a visit could be held on. */
export interface AvailabilityShadingCalendar extends ScheduleCandidate {
  /** The calendar's Slots in range. The busy ones are time it cannot be booked in, the free ones time it can. */
  readonly slots: readonly WithId<Slot>[];
}

/**
 * A calendar as a search on behalf of an appointment being moved reads it: without the Slots the
 * appointment holds, since the time it is leaving is time it can be moved into.
 * @param calendar - The calendar with everything held on it.
 * @param appointment - The appointment being moved.
 * @returns The calendar less the appointment's Slots.
 */
export function withoutAppointment(
  calendar: AvailabilityShadingCalendar,
  appointment: Appointment
): AvailabilityShadingCalendar {
  const held = new Set((appointment.slot ?? []).map((slot) => resolveId(slot)));
  return { ...calendar, slots: calendar.slots.filter((slot) => !held.has(slot.id)) };
}

export interface CalendarOpenTimeInput {
  readonly service: WithId<HealthcareService>;
  /** The days on show. */
  readonly range: DateTimeRange;
  /** Time before this is left out. */
  readonly from?: Date;
}

interface Interval {
  readonly start: number;
  readonly end: number;
}

function clip<T extends Interval>(interval: T, bounds: Interval): T | undefined {
  const start = Math.max(interval.start, bounds.start);
  const end = Math.min(interval.end, bounds.end);
  return start < end ? { ...interval, start, end } : undefined;
}

// `busy` must be in order of start.
function subtract(interval: Interval, busy: readonly Interval[]): Interval[] {
  const free: Interval[] = [];
  let cursor = interval.start;
  for (const taken of busy) {
    if (taken.end <= cursor) {
      continue;
    }
    if (taken.start >= interval.end) {
      break;
    }
    if (taken.start > cursor) {
      free.push({ start: cursor, end: taken.start });
    }
    cursor = Math.max(cursor, taken.end);
  }
  if (cursor < interval.end) {
    free.push({ start: cursor, end: interval.end });
  }
  return free;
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

function supportedTimezone(timezone: string | undefined): string | undefined {
  return timezone && isSupportedTimezone(timezone) ? timezone : undefined;
}

function zoneOffset(time: number, timezone: string | undefined): number {
  return getTimezoneOffsetMs(new Date(time), timezone);
}

// `wallClock` is the clock reading written as though the zone were UTC. A reading a clock change repeats
// is taken the first time round, and one it skips is carried past the change, as the server takes them.
function zonedInstant(wallClock: number, timezone: string | undefined): number {
  const [early, late] = [-DAY_MS, DAY_MS].map((shift) => wallClock - zoneOffset(wallClock + shift, timezone));
  if (early === late) {
    return early;
  }
  const reads = (instant: number): boolean => instant + zoneOffset(instant, timezone) === wallClock;
  return !reads(early) && reads(late) ? late : early;
}

function wallClockAt(midnight: number, time: string): number {
  const [hours, minutes, seconds = 0] = time.split(':').map(Number);
  return midnight + ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

// Days are counted from the one `bounds` opens in, so hours running past midnight from the day before
// are left out, as the server leaves them out.
function openHours(
  availability: readonly HealthcareServiceAvailableTime[],
  bounds: Interval,
  timezone: string | undefined
): Interval[] {
  const hours: Interval[] = [];
  const first = getZonedParts(new Date(bounds.start), timezone);
  let midnight = Date.UTC(first.year, first.month - 1, first.day);
  for (; zonedInstant(midnight, timezone) < bounds.end; midnight += DAY_MS) {
    const dayOfWeek = DAY_CODES[new Date(midnight).getUTCDay()];
    for (const availableTime of availability) {
      const [startTime, endTime] = availableTime.allDay
        ? ['00:00', '00:00']
        : [availableTime.availableStartTime, availableTime.availableEndTime];
      if (!startTime || !endTime || !availableTime.daysOfWeek?.includes(dayOfWeek)) {
        continue;
      }
      const start = zonedInstant(wallClockAt(midnight, startTime), timezone);
      let end = zonedInstant(wallClockAt(midnight, endTime), timezone);
      // An end at or before the start is on the day after. It moves a day on the clock reading it resolved
      // to, as the server moves it, so an end a clock change carried forward stays carried.
      if (end <= start) {
        end = zonedInstant(end + zoneOffset(end, timezone) + DAY_MS, timezone);
      }
      const open = clip({ start, end }, bounds);
      if (open) {
        hours.push(open);
      }
    }
  }
  return hours;
}

function codingKey(coding: Coding): string {
  return `${coding.system ?? ''}|${coding.code ?? ''}`;
}

// A Slot naming service types holds only for a visit type sharing a coding with them; one naming none
// holds for every visit type.
function slotIntervals(
  slots: readonly Slot[],
  statuses: readonly Slot['status'][],
  service: HealthcareService
): Interval[] {
  const codes = new Set((service.type ?? []).flatMap((concept) => (concept.coding ?? []).map(codingKey)));
  return slots
    .filter(
      (slot) =>
        statuses.includes(slot.status) &&
        (!slot.serviceType?.length ||
          slot.serviceType.some((concept) => concept.coding?.some((coding) => codes.has(codingKey(coding)))))
    )
    .map((slot) => ({ start: new Date(slot.start).getTime(), end: new Date(slot.end).getTime() }))
    .filter((interval) => interval.start <= interval.end);
}

// One Slot fills a time, the server's rule at a `slotCapacity` of one.
function busyIntervals(slots: readonly Slot[], service: HealthcareService): Interval[] {
  return merge(slotIntervals(slots, BLOCKING, service));
}

function horizonTime(value: string | undefined, fallback: number): number {
  const time = value ? new Date(value).getTime() : Number.NaN;
  return Number.isNaN(time) ? fallback : time;
}

/**
 * Works out when a calendar could hold a whole visit of a visit type, as `Appointment/$find` does before
 * it narrows start times to the alignment grid: the calendar's hours for the visit type, read in its
 * scheduling timezone and kept inside its Schedule's planning horizon, with its free Slots, less its busy
 * ones, less the visit's buffers at each end of what is left, less anything then too short for the visit.
 * @param calendar - The calendar.
 * @param input - The visit type and the days on show.
 * @returns The stretches in order, each running from the start of the first visit it could hold to the end
 * of the last. Empty for a calendar not offering the visit type, or a visit type with no length.
 */
export function getCalendarOpenTime(
  calendar: AvailabilityShadingCalendar,
  input: CalendarOpenTimeInput
): DateTimeRange[] {
  const { schedule, slots } = calendar;
  const { service, range } = input;
  const { duration, bufferBefore, bufferAfter } = resolveBookingGeometry(service, schedule);
  if (!duration || !serviceTypeOffersService(schedule.serviceType, service)) {
    return [];
  }
  const bounds = {
    start: Math.max(
      range.start.getTime(),
      input.from?.getTime() ?? -Infinity,
      horizonTime(schedule.planningHorizon?.start, -Infinity)
    ),
    end: Math.min(range.end.getTime(), horizonTime(schedule.planningHorizon?.end, Infinity)),
  };
  // The server refuses a calendar that resolves no timezone. Its hours are read on the viewer's clock.
  const timezone = supportedTimezone(getSchedulingTimezone(service, schedule, calendar.actorResource));
  const hours = openHours(getEffectiveAvailability(service, schedule) ?? ALWAYS_OPEN, bounds, timezone);
  const free = slotIntervals(slots, ['free'], service)
    .map((interval) => clip(interval, bounds))
    .filter(isDefined);
  const busy = busyIntervals(slots, service);
  return merge([...hours, ...free])
    .flatMap((open) => subtract(open, busy))
    .map((gap) => ({ start: gap.start + bufferBefore * MINUTE_MS, end: gap.end - bufferAfter * MINUTE_MS }))
    .filter((gap) => gap.end - gap.start >= duration * MINUTE_MS)
    .map((gap) => ({ start: new Date(gap.start), end: new Date(gap.end) }));
}

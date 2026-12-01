// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import { DAYS_OF_WEEK, getSchedulingTimezone, isDefined, resolveId, serviceTypeOffersService } from '@medplum/core';
import type {
  Appointment,
  Coding,
  HealthcareService,
  HealthcareServiceAvailableTime,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import type { ScheduleCandidate } from './AppointmentFinder/AppointmentFinder.schedules';
import { getEffectiveAvailability } from './availability';
import { resolveBookingGeometry } from './bookingGeometry';
import { getEffectiveSchedulingParameterValues } from './parameterValues';
import { getTimezoneOffsetMs, getZonedParts, isSupportedTimezone } from './timezones';
import type { DateTimeRange } from './types';

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const DAY_MS = DAY_MINUTES * MINUTE_MS;
const DAY_CODES: readonly DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const BLOCKING: readonly Slot['status'][] = ['busy', 'busy-unavailable', 'busy-tentative'];

// How the server reads a visit type that sets no hours, on a schedule setting none for it.
const ALWAYS_OPEN: readonly HealthcareServiceAvailableTime[] = [{ daysOfWeek: [...DAYS_OF_WEEK], allDay: true }];

/** A schedule a visit could be held on. */
export interface AvailabilityShadingScheduleCandidate extends ScheduleCandidate {
  /** The schedule's Slots in range. The busy ones are time it cannot be booked in, the free ones time it can. */
  readonly slots: readonly WithId<Slot>[];
}

/**
 * Drops the Slots the given appointment holds on the given schedule candidate.
 * @param candidate - The schedule with everything held on it.
 * @param appointment - The appointment whose Slots to drop.
 * @returns The schedule less the appointment's Slots.
 */
export function withoutAppointment(
  candidate: AvailabilityShadingScheduleCandidate,
  appointment: Appointment
): AvailabilityShadingScheduleCandidate {
  const held = new Set((appointment.slot ?? []).map((slot) => resolveId(slot)));
  return { ...candidate, slots: candidate.slots.filter((slot) => !held.has(slot.id)) };
}

export interface ScheduleOpenTimeInput {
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

// Joins the intervals that overlap or touch, keeping what each was made of.
function merge<T extends Interval>(intervals: readonly T[]): (Interval & { parts: T[] })[] {
  const merged: { start: number; end: number; parts: T[] }[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
      last.parts.push(interval);
    } else {
      merged.push({ start: interval.start, end: interval.end, parts: [interval] });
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
 * Works out when a schedule could hold a whole visit of a visit type, as `Appointment/$find` does before
 * it narrows start times to the alignment grid: the schedule's hours for the visit type, read in its
 * scheduling timezone and kept inside its Schedule's planning horizon, with its free Slots, less its busy
 * ones, less the visit's buffers at each end of what is left, less anything then too short for the visit.
 * @param candidate - The schedule, its actor and its Slots.
 * @param input - The visit type and the days on show.
 * @returns The stretches in order, each running from the start of the first visit it could hold to the end
 * of the last. Empty for a schedule not offering the visit type, or a visit type with no length.
 */
export function getScheduleOpenTime(
  candidate: AvailabilityShadingScheduleCandidate,
  input: ScheduleOpenTimeInput
): DateTimeRange[] {
  const { schedule, slots } = candidate;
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
  // The server refuses a schedule that resolves no timezone. Its hours are read on the viewer's clock.
  const timezone = supportedTimezone(getSchedulingTimezone(service, schedule, candidate.actorResource));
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

export interface BookingShadingInput extends ScheduleOpenTimeInput {
  /**
   * What the visit needs, as the booking form asks for it: every row has to be filled, by any one of the
   * schedules in it.
   */
  readonly rows: readonly (readonly AvailabilityShadingScheduleCandidate[])[];
  readonly color: string;
  /** The zone the calendar is drawn in, whose midnights a block is cut at. Defaults to the browser's. */
  readonly timezone?: string;
}

/** When one schedule could take the visit within a block. */
export interface AvailabilityShadeDetail {
  readonly schedule: WithId<Schedule>;
  readonly start: Date;
  readonly end: Date;
}

/** One colored block behind a day's events. */
export interface AvailabilityShade {
  readonly id: string;
  readonly start: Date;
  readonly end: Date;
  readonly color: string;
  readonly details: readonly AvailabilityShadeDetail[];
}

// Both lists in order and free of overlaps. An overlap a single instant long is kept, since a stretch of
// starts can be a single start.
function intersect(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const both: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i].start, b[j].start);
    const end = Math.min(a[i].end, b[j].end);
    if (start <= end) {
      both.push({ start, end });
    }
    if (a[i].end < b[j].end) {
      i++;
    } else {
      j++;
    }
  }
  return both;
}

/** The times of day a visit may start at: every `interval` minutes from `offset` past midnight in `timezone`. */
export interface StartGrid {
  readonly interval: number;
  readonly offset: number;
  readonly timezone: string;
}

/**
 * Resolves the grid `Appointment/$find` lays a visit type's start times on, with the server's defaults.
 * @param service - The visit type.
 * @param schedule - The Schedule the visit is held on, whose parameters take precedence.
 * @returns The grid.
 */
export function resolveStartGrid(service: WithId<HealthcareService>, schedule?: Schedule): StartGrid {
  const { alignmentInterval, alignmentOffset, alignmentTimezone } = getEffectiveSchedulingParameterValues(
    service,
    schedule
  );
  return {
    // The server refuses more than a day.
    interval: Math.min(Math.round(alignmentInterval ?? 0) || 60, DAY_MINUTES),
    offset: Math.round(alignmentOffset ?? 0),
    timezone: supportedTimezone(alignmentTimezone) ?? 'Etc/UTC',
  };
}

function minuteOfDay(time: number, timezone: string): number {
  const { hour, minute } = getZonedParts(new Date(time), timezone);
  return hour * 60 + minute;
}

function mod(n: number, d: number): number {
  return ((n % d) + d) % d;
}

// More than one step only around a midnight, where the grid begins again whether or not the day before
// ended on a line of it.
const GRID_STEPS = 3;

function firstStartFrom(time: number, grid: StartGrid): number {
  let start = Math.ceil(time / MINUTE_MS) * MINUTE_MS;
  for (let step = 0; step < GRID_STEPS; step++) {
    const minute = minuteOfDay(start, grid.timezone);
    const wait = mod(grid.offset - minute, grid.interval);
    if (wait === 0) {
      break;
    }
    start += Math.min(wait, DAY_MINUTES - minute) * MINUTE_MS;
  }
  return start;
}

function lastStartBy(time: number, grid: StartGrid): number {
  let start = Math.floor(time / MINUTE_MS) * MINUTE_MS;
  for (let step = 0; step < GRID_STEPS; step++) {
    const minute = minuteOfDay(start, grid.timezone);
    const past = mod(minute - grid.offset, grid.interval);
    if (past <= minute) {
      return start - past * MINUTE_MS;
    }
    start -= (minute + 1) * MINUTE_MS;
  }
  return start;
}

// Grid lines count from each midnight in the grid's zone.
function alignedStarts(open: DateTimeRange, durationMs: number, grid: StartGrid): Interval | undefined {
  const start = firstStartFrom(open.start.getTime(), grid);
  const end = lastStartBy(open.end.getTime() - durationMs, grid);
  return start <= end ? { start, end } : undefined;
}

interface BookableSchedule {
  readonly schedule: WithId<Schedule>;
  readonly row: number;
  readonly durationMs: number;
  /** The visit's length and start grid, which schedules have to share to be searched together. */
  readonly geometry: string;
  /** When a visit could start, as stretches from a first start to a last, in order. */
  readonly starts: readonly Interval[];
}

function toBookableSchedule(
  candidate: AvailabilityShadingScheduleCandidate,
  row: number,
  input: BookingShadingInput
): BookableSchedule {
  const { schedule } = candidate;
  const durationMs = (resolveBookingGeometry(input.service, schedule).duration ?? 0) * MINUTE_MS;
  const grid = resolveStartGrid(input.service, schedule);
  return {
    schedule,
    row,
    durationMs,
    geometry: [durationMs, grid.interval, grid.offset, grid.timezone].join('|'),
    starts: getScheduleOpenTime(candidate, input)
      .map((open) => alignedStarts(open, durationMs, grid))
      .filter(isDefined),
  };
}

// A block is drawn in one day's column, so one running past midnight on the calendar's clock is cut there.
function splitByDay(interval: Interval, timezone: string | undefined): Interval[] {
  const pieces: Interval[] = [];
  let start = interval.start;
  while (start < interval.end) {
    const { year, month, day } = getZonedParts(new Date(start), timezone);
    const midnight = zonedInstant(Date.UTC(year, month - 1, day + 1), timezone);
    const end = midnight > start ? Math.min(interval.end, midnight) : interval.end;
    pieces.push({ start, end });
    start = end;
  }
  return pieces;
}

/**
 * Works out where a visit the booking form describes could go: wherever some one schedule from each row
 * is open, all at once, for as long as the visit takes.
 *
 * Each schedule is open where {@link getScheduleOpenTime} says, from the first start on the visit type's
 * alignment grid to the end of a visit begun at the last. Schedules are not joined before the visit's
 * length is asked of them, so two that are each free for half a visit, one after the other, shade nothing.
 * Only schedules resolving the same length and start grid for the visit are combined, as the server
 * refuses to search any others together.
 * @param input - The rows, the visit type and the days on show.
 * @returns The blocks, each within one day of the calendar's clock and listing when each schedule could
 * take the visit in it.
 */
export function computeBookingShading(input: BookingShadingInput): AvailabilityShade[] {
  const { rows } = input;
  const schedules = rows.flatMap((row, index) => row.map((candidate) => toBookableSchedule(candidate, index, input)));

  // A visit can start where every row has a schedule it can start on. Joining each row's starts,
  // narrowing to the starts all rows share, and giving each schedule the shared starts that are its own
  // covers every combination of one schedule per row without walking them.
  const stretches = [...new Set(schedules.map((bookable) => bookable.geometry))].flatMap((geometry) => {
    const alike = schedules.filter((bookable) => bookable.geometry === geometry);
    const shared = rows
      .map((_, row): Interval[] =>
        merge(alike.filter((bookable) => bookable.row === row).flatMap((bookable) => bookable.starts))
      )
      .reduce(intersect);
    return alike.flatMap(({ schedule, starts, durationMs }) =>
      intersect(starts, shared).map(({ start, end }) => ({ start, end: end + durationMs, schedule }))
    );
  });

  return merge(stretches).flatMap((block) =>
    splitByDay(block, input.timezone).map((piece) => ({
      id: `booking-availability-${piece.start}`,
      start: new Date(piece.start),
      end: new Date(piece.end),
      color: input.color,
      details: block.parts
        .map((stretch) => clip(stretch, piece))
        .filter(isDefined)
        .map(({ schedule, start, end }) => ({ schedule, start: new Date(start), end: new Date(end) })),
    }))
  );
}

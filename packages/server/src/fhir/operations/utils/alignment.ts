// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { assertNever } from '@medplum/core';
import { Temporal } from 'temporal-polyfill';
import type { Interval } from '../../../util/date';
import { addMinutes } from '../../../util/date';
import type { SchedulingParameters } from './scheduling-parameters';

export type MidnightAlignment = {
  kind: 'midnight';
  interval: number;
  offset: number;
  timezone: string;
};

// The grid under `alignmentAnchor: availability-start`: every `interval` minutes from the anchor of
// the region a time falls in. Regions are sorted and don't overlap; times outside every region are off
// the grid.
export type AnchoredAlignment = {
  kind: 'availability-start';
  interval: number;
  regions: (Interval & { anchor: Date })[];
};

export type Alignment = MidnightAlignment | AnchoredAlignment;

export function alignmentFromParameters(
  parameters: Pick<SchedulingParameters, 'alignmentInterval' | 'alignmentOffset' | 'alignmentTimezone'>
): MidnightAlignment {
  return {
    kind: 'midnight',
    interval: parameters.alignmentInterval,
    offset: parameters.alignmentOffset,
    timezone: parameters.alignmentTimezone,
  };
}

// JS `%` operator is "remainder", not "modulo", and can return negative numbers.
// See https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/Remainder
function mod(n: number, d: number): number {
  return ((n % d) + d) % d;
}

// Returns the number of minutes since local (or UTC) midnight for a given date.
function minutesSinceMidnight(date: Date, timezone?: string): number {
  if (timezone && timezone !== 'UTC' && timezone !== 'Etc/UTC') {
    const zdt = Temporal.Instant.fromEpochMilliseconds(date.valueOf()).toZonedDateTimeISO(timezone);
    return zdt.hour * 60 + zdt.minute;
  }
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function assertValidAlignment(alignment: Alignment): void {
  if (alignment.interval < 1) {
    throw new Error(`Invalid alignment interval; must be positive, got ${alignment.interval}`);
  }
}

// Returns the number of minutes from the previous grid line to the given date's minute.
// Zero means that minute is on the grid.
function minutesPastGridLine(date: Date, alignment: MidnightAlignment): number {
  return mod(minutesSinceMidnight(date, alignment.timezone) - alignment.offset, alignment.interval);
}

/**
 * Returns true when `date` falls exactly on the alignment grid.
 * With `MidnightAlignment`, the grid for a given day is anchored to local midnight in `timezone`:
 * offset, offset+interval, offset+2*interval, ... With `AnchoredAlignment`, see that type.
 *
 * @param date - a Date to test the alignment of
 * @param alignment - parameters defining the alignment grid
 * @param alignment.interval - minutes between grid entries
 * @param alignment.offset - shift the grid by this amount
 * @param alignment.timezone - anchors the grid to midnight in this timezone
 * @returns boolean
 */
export function isAlignedToGrid(date: Date, alignment: Alignment): boolean {
  assertValidAlignment(alignment);
  if (date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0) {
    return false;
  }
  switch (alignment.kind) {
    case 'midnight':
      return minutesPastGridLine(date, alignment) === 0;
    case 'availability-start': {
      const region = alignment.regions.find((region) => region.start <= date && date < region.end);
      return !!region && mod(date.valueOf() - region.anchor.valueOf(), alignment.interval * 60_000) === 0;
    }
    default:
      return assertNever(alignment);
  }
}

// The first instant of each local day the interval touches. That's usually midnight, but not on a
// day whose midnight a DST transition skips, and the next day starts at its own midnight again.
export function eachDayOfInterval(interval: Interval, timeZone: string): Temporal.ZonedDateTime[] {
  let t = Temporal.Instant.fromEpochMilliseconds(interval.start.valueOf()).toZonedDateTimeISO(timeZone).startOfDay();

  const results: Temporal.ZonedDateTime[] = [];
  while (t.epochMilliseconds < interval.end.valueOf()) {
    results.push(t);
    t = t.add({ days: 1 }).startOfDay();
  }
  return results;
}

// The parts of each local day the interval touches, split at DST transitions. Within a part, wall-clock
// time advances with elapsed time, so stepping through it by elapsed minutes stays on the grid.
function eachWallClockSpan(interval: Interval, timeZone: string): Interval[] {
  return eachDayOfInterval(interval, timeZone).flatMap((dayStart) => {
    const nextDay = dayStart.add({ days: 1 }).startOfDay();
    const spans: Interval[] = [];
    for (let start = dayStart; start.epochMilliseconds < nextDay.epochMilliseconds;) {
      const transition = start.getTimeZoneTransition('next');
      const end = transition && transition.epochMilliseconds < nextDay.epochMilliseconds ? transition : nextDay;
      spans.push({ start: new Date(start.epochMilliseconds), end: new Date(end.epochMilliseconds) });
      start = end;
    }
    return spans;
  });
}

// Given a date that could have a seconds / milliseconds component, return
// the input date if it does not have any, and the start of the next minute
// if it does.
export function advanceToMinuteMark(date: Date): Date {
  const start = new Date(date);
  start.setSeconds(0, 0);
  if (start.valueOf() !== date.valueOf()) {
    return addMinutes(start, 1);
  }
  return start;
}

/**
 * Given an interval and slot duration and alignment information, return
 * intervals for each matching slot timing within that interval
 *
 * @param interval - The interval to find slots within
 * @param options - The alignment and slot parameters
 * @param options.alignment - Parameters defining the alignment grid
 * @param options.durationMinutes - How long each slot should last
 * @param options.maxCount - Maximum number of intervals to find
 * @param options.filter - Only return slots this accepts. Rejected slots do not count
 *   towards `maxCount`.
 * @returns An array of aligned slot intervals
 */
export function findAlignedSlotTimes(
  interval: Interval,
  options: {
    alignment: Alignment;
    durationMinutes: number;
    maxCount?: number;
    filter?: (interval: Interval) => boolean;
  }
): Interval[] {
  const { alignment } = options;
  assertValidAlignment(alignment);
  switch (alignment.kind) {
    case 'midnight':
      return findMidnightSlotTimes(interval, alignment, options);
    case 'availability-start':
      return findAnchoredSlotTimes(interval, alignment, options);
    default:
      return assertNever(alignment);
  }
}

function findMidnightSlotTimes(
  interval: Interval,
  alignment: MidnightAlignment,
  options: Parameters<typeof findAlignedSlotTimes>[1]
): Interval[] {
  const results: Interval[] = [];

  for (const span of eachWallClockSpan(interval, alignment.timezone)) {
    const spanInterval: Interval = {
      start: new Date(Math.max(interval.start.valueOf(), span.start.valueOf())),
      end: new Date(Math.min(interval.end.valueOf(), span.end.valueOf())),
    };

    const firstMinuteStart = advanceToMinuteMark(spanInterval.start);

    // Find how much to shift to the first aligned slot of this span.
    const remainder = minutesPastGridLine(firstMinuteStart, alignment);
    const toAlign = remainder === 0 ? 0 : alignment.interval - remainder;

    let start = addMinutes(firstMinuteStart, toAlign);
    let end = addMinutes(start, options.durationMinutes);

    // `start` values after the end of the current span will be processed in
    // the next span's interval and aligned to its grid.
    //
    // `end` values are allowed to match up to (and including) the end of the
    // search interval, but may not go beyond.
    while (start < spanInterval.end && end <= interval.end) {
      if (!options.filter || options.filter({ start, end })) {
        results.push({ start, end });
        if (options.maxCount && results.length >= options.maxCount) {
          return results;
        }
      }
      start = addMinutes(start, alignment.interval);
      end = addMinutes(start, options.durationMinutes);
    }
  }

  return results;
}

function findAnchoredSlotTimes(
  interval: Interval,
  alignment: AnchoredAlignment,
  options: Parameters<typeof findAlignedSlotTimes>[1]
): Interval[] {
  const step = alignment.interval * 60_000;
  const results: Interval[] = [];

  for (const region of alignment.regions) {
    const from = Math.max(interval.start.valueOf(), region.start.valueOf());
    const to = Math.min(interval.end.valueOf(), region.end.valueOf());
    const anchor = region.anchor.valueOf();
    const stepsFromAnchor = Math.ceil((from - anchor) / step);
    const firstGridLine = anchor + stepsFromAnchor * step;

    for (let ms = firstGridLine; ms < to; ms += step) {
      const start = new Date(ms);
      const end = addMinutes(start, options.durationMinutes);
      if (end > interval.end) {
        break;
      }
      if (!options.filter || options.filter({ start, end })) {
        results.push({ start, end });
        if (options.maxCount && results.length >= options.maxCount) {
          return results;
        }
      }
    }
  }

  return results;
}

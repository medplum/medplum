// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  badRequest,
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  EMPTY,
  extractServiceTypeReferences,
  getExtension,
  getExtensionValue,
  getReferenceString,
  isDefined,
  isReference,
  isResource,
  MEDPLUM_VERSION,
  OperationOutcomeError,
  Operator,
  resolveId,
  SCHEDULING_UNAVAILABLE_REASON_SYSTEM,
  SchedulingBookedByOperationURI,
  SchedulingSlotCapacityURI,
  TIME_UNAVAILABLE_CODE,
  TimezoneExtensionURI,
} from '@medplum/core';
import type {
  Appointment,
  Bundle,
  CodeableConcept,
  HealthcareService,
  Reference,
  Resource,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import assert from 'node:assert';
import { Temporal } from 'temporal-polyfill';
import type { Interval } from '../../../util/date';
import { addMinutes, areIntervalsOverlapping, clamp, earliest, latest } from '../../../util/date';
import type { LayeredDict } from '../../../util/layereddict';
import type { WithPath } from '../../../util/withpath';
import { copyPaths, filterWithPaths, getPath, withPath } from '../../../util/withpath';
import type { Repository } from '../../repo';
import type { AnchoredAlignment } from './alignment';
import { advanceToMinuteMark, alignmentFromParameters, eachDayOfInterval, isAlignedToGrid } from './alignment';
import type { SchedulingParameters, WeekOfMonth, WeekRepeat } from './scheduling-parameters';
import { getHealthcareServiceSchedulingParameters, getScheduleSchedulingParameters } from './scheduling-parameters';
import { uniqueOn } from './terminology';

// Tricky: support zero-based and one-based indexing by including Sunday on both ends.
// (Date#getDay() uses zero-based indexing and Temporal#dayOfWeek uses one-based indexing)
type DayOfWeek = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
const dayNames: DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

// A Monday. Alternating weeks count whole weeks from here, so the count never repeats at a year
// boundary the way ISO week numbers do in 53-week years.
const WEEK_EPOCH = Temporal.PlainDate.from('1970-01-05');

const NTH_OCCURRENCE: Record<Exclude<WeekOfMonth, 'last'>, number> = { first: 1, second: 2, third: 3, fourth: 4 };

function isInSelectedWeek(
  day: Temporal.ZonedDateTime,
  availability: { weeks?: WeekRepeat; weeksOfMonth?: WeekOfMonth[] }
): boolean {
  if (availability.weeks) {
    const weekCount = Math.floor(day.toPlainDate().since(WEEK_EPOCH).days / 7);
    return weekCount % availability.weeks.interval === availability.weeks.offset;
  }
  if (availability.weeksOfMonth) {
    // Days 1-7 hold each weekday's first occurrence, 8-14 its second, and so on
    const occurrence = Math.ceil(day.day / 7);
    for (const weekOfMonth of availability.weeksOfMonth) {
      if (weekOfMonth === 'last' ? day.day + 7 > day.daysInMonth : NTH_OCCURRENCE[weekOfMonth] === occurrence) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function hasMatchingServiceType(slot: Slot, concepts: readonly CodeableConcept[]): boolean {
  const serviceType = slot.serviceType ?? [];
  // Slots without any service type are considered as "wildcard" slots that support
  // any service type codes
  if (serviceType.length === 0) {
    return true;
  }

  // If we didn't get a specific concept to test for, we should only match wildcard slots,
  // which we ruled out above.
  if (concepts.length === 0) {
    return false;
  }

  const codes = new Set(
    concepts.flatMap((concept) =>
      (concept.coding ?? EMPTY).map((coding) => `${coding.system ?? ''}|${coding.code ?? ''}`)
    )
  );

  // Check if there any of the Slot's service type codes match the input code
  for (const codeableConcept of serviceType) {
    if (codeableConcept.coding?.some((c) => codes.has(`${c.system ?? ''}|${c.code ?? ''}`))) {
      return true;
    }
  }
  return false;
}

export { TimezoneExtensionURI };

/**
 * Given a Resource, try to identify a relevant time zone from its extensions.
 * See https://build.fhir.org/ig/HL7/fhir-extensions/StructureDefinition-timezone.html
 *
 * @param resource - The Resource to examing
 * @returns string | undefined - The contents of the timezone extension
 */
export function getTimeZone(resource: Resource): string | undefined {
  return getExtensionValue(resource, TimezoneExtensionURI) as string | undefined;
}

/**
 * Given two intervals, return the interval that overlaps both of them. Returns undefined
 * if the intervals don't overlap at all.
 *
 * @param left - The first interval to consider
 * @param right - The second interval to consider
 * @returns An overlap interval, or undefined if none exists
 */
export function intersectIntervals(left: Interval, right: Interval): Interval | undefined {
  if (!areIntervalsOverlapping(left, right)) {
    return undefined;
  }

  return { start: clamp(left.start, right), end: clamp(left.end, right) };
}

/**
 * Given two intervals, return the interval that overlaps either of them.
 * Returns undefined if the intervals don't overlap at all.
 *
 * @param left - The first interval to consider
 * @param right - The second interval to consider
 * @returns An overlap interval, or undefined if none exists
 */
function mergeIntervals(left: Interval, right: Interval): Interval | undefined {
  if (!areIntervalsOverlapping(left, right, { inclusive: true })) {
    return undefined;
  }

  const start = left.start.valueOf() < right.start.valueOf() ? left.start : right.start;
  const end = left.end.valueOf() > right.end.valueOf() ? left.end : right.end;

  return { start, end };
}

/**
 * Returns intervals of availability from a SchedulingParameters definition and a range of time
 *
 * @param schedulingParameters - The SchedulingParameters definition to evaluate
 * @param interval - The Interval to return availability within
 * @param timeZone - The timezone to apply availability based on
 * @returns An array of intervals of availability
 */
export function resolveAvailability(
  schedulingParameters: LayeredDict<SchedulingParameters>,
  interval: Interval,
  timeZone: string
): Interval[] {
  // Start a day early to include hours running past midnight into the interval
  const days = eachDayOfInterval({ start: addMinutes(interval.start, -24 * 60), end: interval.end }, timeZone);
  return days.flatMap((dayStart) => {
    const dayOfWeek = dayNames[dayStart.dayOfWeek];
    return schedulingParameters
      .get('availability')
      .filter((availability) => availability.dayOfWeek.includes(dayOfWeek) && isInSelectedWeek(dayStart, availability))
      .map((availability) => {
        const [sH, sM, sS] = availability.availableStartTime.split(':').map(Number);
        const [eH, eM, eS] = availability.availableEndTime.split(':').map(Number);
        const start = dayStart.withPlainTime({ hour: sH, minute: sM, second: sS });
        let end = dayStart.withPlainTime({ hour: eH, minute: eM, second: eS });
        if (end.epochMilliseconds <= start.epochMilliseconds) {
          end = end.add({ days: 1 });
        }
        const availableInterval = { start: new Date(start.epochMilliseconds), end: new Date(end.epochMilliseconds) };
        return intersectIntervals(availableInterval, interval);
      })
      .filter(isDefined);
  });
}

/**
 * Normalize a group of intervals for usage in resolution
 * - Sorts intervals by start time
 * - Merges overlapping intervals into a continuous interval
 *
 * @param intervals - The array of intervals to normalize
 * @returns An array of normalized intervals
 */
export function normalizeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length < 2) {
    return intervals;
  }
  const sorted = intervals.concat().sort((a, b) => a.start.valueOf() - b.start.valueOf());
  return sorted.reduce<Interval[]>((acc, interval) => {
    const last = acc.at(-1);

    // base case: push the first interval onto the accumulator.
    if (!last) {
      return [interval];
    }

    // Try to merge the current interval into the last one seen
    const merged = mergeIntervals(last, interval);
    if (merged) {
      // Overlap found: update the last entry with the merged value
      acc[acc.length - 1] = merged;
    } else {
      // No overlap; append interval to end
      acc.push(interval);
    }
    return acc;
  }, []);
}

/**
 * Linearly iterates over two normalized interval lists, returning each interval from listA
 * paired with all overlapping intervals from listB. Each interval in listA is returned exactly
 * once. Intervals in listB may be part of zero, one, or many result lists.
 *
 * @param listA - First normalized (sorted, non-overlapping) list of intervals
 * @param listB - Second normalized (sorted, non-overlapping) list of intervals
 * @returns An array of pairs, each containing an interval from listA and its overlapping intervals from listB
 */
export function pairWithOverlaps(listA: Interval[], listB: Interval[]): [Interval, Interval[]][] {
  const result: [Interval, Interval[]][] = [];
  let indexB = 0;

  for (const a of listA) {
    // Skip intervals in listB that end before a starts
    while (indexB < listB.length && listB[indexB].end <= a.start) {
      indexB++;
    }

    // Collect all overlapping intervals from listB, tracking where to resume for the next `a`
    const overlaps: Interval[] = [];
    let nextStartIndex = indexB;
    for (let i = indexB; i < listB.length && listB[i].start < a.end; i++) {
      overlaps.push(listB[i]);
      if (listB[i].end <= a.end) {
        // This interval is fully consumed by `a`, so future iterations can skip it
        nextStartIndex = i + 1;
      }
    }

    indexB = nextStartIndex;

    result.push([a, overlaps]);
  }

  return result;
}

/**
 * @param availableIntervals - normalized (sorted, non-overlapping) intervals of available time
 * @param blockedIntervals - normalized (sorted, non-overlapping) intervals of blocked time
 * @returns Intervals of remaining available time after blocks are excluded
 */
export function removeAvailability(availableIntervals: Interval[], blockedIntervals: Interval[]): Interval[] {
  if (blockedIntervals.length === 0) {
    return availableIntervals;
  }

  const result: Interval[] = [];

  for (const [available, blocks] of pairWithOverlaps(availableIntervals, blockedIntervals)) {
    let currentStart = available.start;

    for (const blocked of blocks) {
      if (currentStart < blocked.start) {
        result.push({ start: currentStart, end: blocked.start });
      }
      if (blocked.end.valueOf() > currentStart.valueOf()) {
        currentStart = blocked.end;
      }
    }

    if (currentStart < available.end) {
      result.push({ start: currentStart, end: available.end });
    }
  }

  return result;
}

type CapacityEvent = { time: number; capacity: number; entering: boolean };

function occupiesTime(status: Slot['status']): boolean {
  return !(status === 'free' || status === 'entered-in-error');
}

function slotToInterval(slot: Slot, path?: string): Interval {
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  // Proposed slots are not persisted yet and have no id; identify those by path instead.
  const label = slot.id ? `Slot/${slot.id}` : 'Slot';
  // FHIR dateTime type allows leap seconds like "2016-12-31T23:59:60"; In JS this
  // is read as an invalid date whose value is `NaN`. For now we are disallowing
  // using such times as boundaries in scheduling to keep things simple.
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf())) {
    throw new OperationOutcomeError(badRequest(`${label} has invalid start or end time`, path));
  }
  if (end < start) {
    throw new OperationOutcomeError(badRequest(`${label} has end time before start time`, path));
  }
  return { start, end };
}

// Performance optimization: a faster implementation of `intervalsExceedingCapacity`
// for the common case of "slotCapacity=1" (i.e.  no overbooking allowed).
function intervalsExceedingCapacityOne(slots: Slot[]): Interval[] {
  const result: Interval[] = [];
  for (const slot of slots) {
    if (occupiesTime(slot.status)) {
      result.push(slotToInterval(slot));
    }
  }
  return normalizeIntervals(result);
}

// Builds the sorted start/end events for a sweep over `slots`' booked (non-free, non-error) time.
function buildCapacityEvents(slots: Slot[]): CapacityEvent[] {
  const events: CapacityEvent[] = [];
  for (const slot of slots) {
    if (!occupiesTime(slot.status)) {
      continue;
    }
    const { start, end } = slotToInterval(slot);
    const capacity = getSlotCapacity(slot);
    events.push(
      { time: start.valueOf(), capacity, entering: true },
      { time: end.valueOf(), capacity, entering: false }
    );
  }
  return events.sort((a, b) => a.time - b.time);
}

/**
 * Returns the sub-intervals where a prospective booking of capacity `candidateCapacity`
 * cannot be placed among `slots`. A time `t` is excluded if the number of slots covering it
 * is at least as large as the capacity on any of those slots or the `candidateCapacity`.
 *
 * Intervals are half-open `[start, end)`; all deltas at a shared instant apply together, so
 * adjacent bookings yield continuous coverage and a coinciding start/end nets out.
 *
 * @param slots - Existing slots, which may be stamped with a SlotCapacity extension
 * @param candidateCapacity - Capacity (>= 1) of the prospective booking
 * @returns A normalized (sorted, non-overlapping) list of intervals the candidate is barred from
 */
export function intervalsExceedingCapacity(slots: Slot[], candidateCapacity: number): Interval[] {
  if (candidateCapacity < 1) {
    throw new Error(`Invalid capacity; must be at least 1, got ${candidateCapacity}`);
  }

  if (candidateCapacity === 1) {
    return intervalsExceedingCapacityOne(slots);
  }

  // Sweep the booking start/end instants in time order. `open` holds the capacities
  // of the slots covering the current segment — pushed as each booking starts,
  // removed as it ends.
  const events = buildCapacityEvents(slots);
  const open: number[] = [];

  const result: Interval[] = [];
  let blockedStart: number | undefined;
  let i = 0;
  while (i < events.length) {
    // Apply every event at this instant before evaluating the segment [time, next):
    // a booking ending here leaves before one starting here is admitted, so
    // adjacent bookings net out at a shared boundary.
    const time = events[i].time;
    while (i < events.length && events[i].time === time) {
      const event = events[i++];
      if (event.entering) {
        open.push(event.capacity);
      } else {
        const idx = open.indexOf(event.capacity);
        assert(idx >= 0);
        open.splice(idx, 1);
      }
    }

    // Blocked when the concurrent count has reached the strictest applicable limit:
    // the candidate's own capacity and every covering booking's capacity.
    const limit = Math.min(candidateCapacity, ...open);
    const blocked = open.length >= limit;
    if (blocked && blockedStart === undefined) {
      blockedStart = time;
    } else if (!blocked && blockedStart !== undefined) {
      // `open` empties at the final instant, so every opened region closes here.
      result.push({ start: new Date(blockedStart), end: new Date(time) });
      blockedStart = undefined;
    }
  }

  return result;
}

/**
 * The overlap capacity a booked Slot was created under (its stamped `slotCapacity`).
 * Absent or malformed ⇒ 1, so an unstamped busy slot blocks fully (fail closed).
 *
 * @param slot - The Slot to read
 * @returns The capacity (>= 1)
 */
export function getSlotCapacity(slot: Slot): number {
  const value = getExtension(slot, SchedulingSlotCapacityURI)?.valuePositiveInt;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : 1;
}

/**
 * Applies overrides from existing Slots to an availability window
 *
 * @param params - input object
 * @param params.availability - Ranges of available time
 * @param params.slots - Slot resources to consider
 * @param params.range - Interval of time to restrict availability to
 * @param params.serviceType - Service type used to filter service-scoped Slots; Slots without a serviceType apply to all services
 * @param params.capacity - How many bookings may concurrently occupy a time before it is
 *   unavailable (the resolved `slotCapacity`). Defaults to 1 (no overbooking).
 * @returns Updated availability information
 */
export function applyExistingSlots(params: {
  availability: Interval[];
  slots: Slot[];
  range: Interval;
  serviceType?: readonly CodeableConcept[];
  capacity?: number;
}): Interval[] {
  const capacity = params.capacity ?? 1;

  const freeSlotIntervals = params.slots
    .filter((slot) => slot.status === 'free')
    .filter((slot) => hasMatchingServiceType(slot, params.serviceType ?? EMPTY))
    .map((slot) => intersectIntervals(slotToInterval(slot), params.range))
    .filter(isDefined);

  const busySlots = params.slots
    .filter((slot) => occupiesTime(slot.status))
    .filter((slot) => hasMatchingServiceType(slot, params.serviceType ?? EMPTY));

  const blockedIntervals = intervalsExceedingCapacity(busySlots, capacity);
  const allAvailability = normalizeIntervals(params.availability.concat(freeSlotIntervals));
  return removeAvailability(allAvailability, blockedIntervals);
}

/**
 * Builds the grid for `alignmentAnchor: availability-start`. Each entry of recurring hours starts a
 * grid at its start. A free Slot continues the grid of the earliest hours it touches, or starts its
 * own grid if it touches none. Recurring hours take precedence over free Slots, and earlier ones over
 * later ones, so each time has one grid. Every grid starts `bufferBefore` minutes late.
 *
 * The result depends only on the parameters and the free Slots passed in, never on `range`, which
 * only sets the times covered. Callers must pass every free Slot overlapping `range`.
 *
 * @param params - The inputs
 * @param params.parameters - The schedule's SchedulingParameters
 * @param params.slots - The schedule's existing Slots; only free ones matching `serviceType` count
 * @param params.serviceType - The service being scheduled
 * @param params.range - The times the grid is needed for
 * @returns The anchored alignment grid
 */
export function availabilityStartAlignment(params: {
  parameters: LayeredDict<SchedulingParameters & { timezone: string }>;
  slots: Slot[];
  serviceType?: readonly CodeableConcept[];
  range: Interval;
}): AnchoredAlignment {
  const { parameters, range } = params;
  const bufferBefore = parameters.get('bufferBefore');
  const freeSlots = params.slots
    .filter((slot) => slot.status === 'free' && hasMatchingServiceType(slot, params.serviceType ?? EMPTY))
    .map((slot) => slotToInterval(slot))
    // Ties go to the longest Slot, the likeliest to continue recurring hours, so the claiming order
    // never depends on fetch order
    .sort((a, b) => a.start.valueOf() - b.start.valueOf() || b.end.valueOf() - a.end.valueOf());

  // Hours repeat weekly, so the hours a free Slot continues show up in its first 8 days. Hours last at
  // most a day (25 hours when the clocks fall back), so looking two days back finds hours already
  // running when a window starts with their real start time. Hours the lookup cuts short at its own
  // start get a false start time, but they end long before the window. Looking a minute past the end
  // finds hours starting right as the window ends.
  const windows = [
    range,
    ...freeSlots.map((slot) => ({ start: slot.start, end: earliest([slot.end, addMinutes(slot.start, 8 * 24 * 60)]) })),
  ];
  const hours = normalizeIntervals(
    windows.map((window) => ({ start: addMinutes(window.start, -48 * 60), end: addMinutes(window.end, 1) }))
  )
    .flatMap((window) => resolveAvailability(parameters, window, parameters.get('timezone')))
    .sort((a, b) => a.start.valueOf() - b.start.valueOf());

  // Grid times are whole minutes
  const anchorAt = (start: Date): Date => advanceToMinuteMark(addMinutes(start, bufferBefore));
  const freeSlotAnchor = (slot: Interval): Date =>
    anchorAt((hours.find((entry) => areIntervalsOverlapping(entry, slot, { inclusive: true })) ?? slot).start);

  // In priority order: recurring hours, then free Slots, each earliest first
  const sources = [
    ...hours.map((entry) => ({ ...entry, anchor: anchorAt(entry.start) })),
    ...freeSlots.map((slot) => ({ ...slot, anchor: freeSlotAnchor(slot) })),
  ];

  // Each source keeps the times no earlier source claimed
  const regions: AnchoredAlignment['regions'] = [];
  let claimed: Interval[] = [];
  for (const source of sources) {
    // Clip only once anchored: a free Slot's anchor can come from hours long before the range
    const clipped = intersectIntervals(source, range);
    if (!clipped) {
      continue;
    }
    for (const unclaimed of removeAvailability([clipped], claimed)) {
      regions.push({ ...unclaimed, anchor: source.anchor });
    }
    claimed = normalizeIntervals([...claimed, clipped]);
  }
  regions.sort((a, b) => a.start.valueOf() - b.start.valueOf());

  return { kind: 'availability-start', interval: parameters.get('alignmentInterval'), regions };
}

/**
 * Applies the overlap capacity a Slot is created under — the resolved `slotCapacity` for its
 * schedule — so later bookings of other services respect this booking's limit. Buffer
 * (`busy-unavailable`) Slots are left unstamped: buffer time is exclusive, matching the capacity
 * `validateAvailability` admitted them at. Capacity 1 (the default) is left unstamped, keeping
 * ordinary bookings minimal. Any stamp already on the slot is replaced.
 *
 * @param slot - The slot to stamp (mutated in place)
 * @param capacity - The resolved `slotCapacity` for the slot's schedule, if it is known
 */
function stampSlotCapacity(slot: Slot, capacity: number | undefined): void {
  const extension = (slot.extension ?? []).filter((ext) => ext.url !== SchedulingSlotCapacityURI);
  if (capacity !== undefined && capacity > 1 && slot.status !== 'busy-unavailable') {
    extension.push({ url: SchedulingSlotCapacityURI, valuePositiveInt: capacity });
  }
  if (extension.length > 0) {
    slot.extension = extension;
  } else {
    delete slot.extension;
  }
}

/**
 * Builds the Slot resources that an appointment on `schedule` over `interval` must hold: one
 * `busy` Slot for the appointment itself, plus a `busy-unavailable` Slot for each configured
 * buffer. The set is fully determined by the scheduling parameters, so this is the single
 * definition shared by $find (which proposes them) and the write operations (which persist them).
 *
 * @param params - input object
 * @param params.schedule - The Schedule the slots belong to
 * @param params.parameters - Scheduling parameters supplying bufferBefore/bufferAfter
 * @param params.interval - The appointment's own start and end, excluding buffers
 * @returns The Slot resources for this schedule, unpersisted
 */
export function buildAppointmentSlots(params: {
  schedule: WithId<Schedule>;
  parameters: LayeredDict<SchedulingParameters>;
  interval: Interval;
}): Slot[] {
  const { schedule, parameters, interval } = params;
  const start = interval.start.toISOString();
  const end = interval.end.toISOString();

  const busySlot: Slot = {
    resourceType: 'Slot',
    start,
    end,
    schedule: createReference(schedule),
    status: 'busy',
  };

  const slots: Slot[] = [busySlot];

  const bufferBefore = parameters.get('bufferBefore');
  if (bufferBefore) {
    slots.push({
      resourceType: 'Slot',
      start: addMinutes(interval.start, -1 * bufferBefore).toISOString(),
      end: start,
      schedule: createReference(schedule),
      status: 'busy-unavailable',
      comment: 'buffer before appointment',
    });
  }

  const bufferAfter = parameters.get('bufferAfter');
  if (bufferAfter) {
    slots.push({
      resourceType: 'Slot',
      start: end,
      end: addMinutes(interval.end, bufferAfter).toISOString(),
      schedule: createReference(schedule),
      status: 'busy-unavailable',
      comment: 'buffer after appointment',
    });
  }

  const capacity = parameters.get('slotCapacity');
  for (const slot of slots) {
    stampSlotCapacity(slot, capacity);
  }

  return slots;
}

/**
 * Marks the appointment's own `busy` Slots `busy-tentative`, as held by a `pending` Appointment.
 * Buffer Slots stay `busy-unavailable`.
 *
 * @param slots - The Slots to mark, modified in place
 */
export function markSlotsTentative(slots: Slot[]): void {
  for (const slot of slots) {
    if (slot.status === 'busy') {
      slot.status = 'busy-tentative';
    }
  }
}

export function assertAllLoaded<T extends Resource>(
  objects: WithPath<T | Error>[],
  message: string
): asserts objects is WithPath<T>[] {
  const invalid = objects.find((obj) => !isResource(obj));
  if (invalid) {
    throw new OperationOutcomeError(badRequest(message, getPath(invalid)));
  }
}

// Gets SchedulingParameters information for a list of Schedule resources with
// respect to a specific HealthcareService. Loads `Schedule.actor` references
// to look for timezone information.
export async function getSchedulingParametersGroup(
  repo: Repository,
  schedules: WithPath<WithId<Schedule>>[],
  healthcareService: WithPath<WithId<HealthcareService>>
): Promise<Map<WithPath<WithId<Schedule>>, LayeredDict<SchedulingParameters & { timezone: string }>>> {
  if (healthcareService.active === false) {
    throw new OperationOutcomeError(badRequest('HealthcareService is inactive', getPath(healthcareService)));
  }

  schedules.forEach((schedule) => {
    if (schedule.active === false) {
      throw new OperationOutcomeError(badRequest('Schedule is inactive', getPath(schedule)));
    }
    if (schedule.actor.length !== 1) {
      throw new OperationOutcomeError(
        badRequest('Scheduling only supported on schedules with exactly one actor', getPath(schedule))
      );
    }
  });

  const actors = await repo
    .readReferences(schedules.map((schedule) => schedule.actor[0]))
    .then((actors) => copyPaths(schedules, actors, { suffix: '.actor[0]' }));

  const serviceParams = getHealthcareServiceSchedulingParameters(healthcareService);

  const group = new Map<WithPath<WithId<Schedule>>, LayeredDict<SchedulingParameters & { timezone: string }>>(
    schedules.map((schedule, idx) => {
      const actor = actors[idx];
      const actorLoaded = isResource(actor);

      let parameters = getScheduleSchedulingParameters(schedule, healthcareService, serviceParams);

      const timezone = actorLoaded ? getTimeZone(actor) : undefined;
      if (timezone) {
        // Tricky: `timezone` is defined to prefer scheduling-parameter
        // definitions coming from HealthcareService or Schedule extensions
        // over per-actor configuration. We put the actor-based layer at the
        // bottom of the stack with `prepend` to give it lowest priority.
        parameters = parameters.prependLayer(withPath({ timezone }, getPath(actor)));
      }

      return [
        schedule,
        parameters.refine((p): asserts p is SchedulingParameters & { timezone: string } => {
          if (p.timezone === undefined) {
            throw new OperationOutcomeError(
              badRequest(
                actorLoaded ? 'No timezone specified' : 'No timezone specified and schedule.actor could not be read',
                getPath(actor)
              )
            );
          }
        }),
      ];
    })
  );

  // How schedules booked together should share an availability-start grid is undecided
  for (const parameters of group.values()) {
    if (parameters.get('alignmentAnchor') !== 'availability-start') {
      continue;
    }
    if (schedules.length > 1) {
      throw new OperationOutcomeError(
        badRequest(
          "alignmentAnchor 'availability-start' supports only one schedule",
          parameters.getPath('alignmentAnchor')
        )
      );
    }
    if (parameters.get('alignmentOffset') !== 0) {
      throw new OperationOutcomeError(
        badRequest(
          "alignmentOffset must be 0 with alignmentAnchor 'availability-start'",
          parameters.getPath('alignmentOffset')
        )
      );
    }
  }

  return group;
}

// Finds keys that can be used to index into `T` and yield a primitive type
// that can be compared with strict equality.
type PrimitiveKey<T> = {
  [K in keyof T]-?: T[K] extends string | number | boolean | undefined ? K : never;
}[keyof T];

export function assertAllMatch<T extends object>(
  objects: WithPath<T>[],
  attribute: PrimitiveKey<T> & string,
  msg: string
): void {
  if (objects.length <= 1) {
    return;
  }
  const mismatched = objects.find((value) => value[attribute] !== objects[0][attribute]);
  if (mismatched) {
    throw new OperationOutcomeError(
      badRequest(msg, [`${getPath(objects[0])}.${attribute}`, `${getPath(mismatched)}.${attribute}`])
    );
  }
}

export async function slotsOverlappingInterval(
  repo: Repository,
  schedules: (WithId<Schedule> | (Reference<Schedule> & { reference: string }))[],
  interval: Interval,
  tooManyMessage = 'Too many slots found in range; try searching with smaller bounds'
): Promise<WithId<Slot>[]> {
  const results = await repo.searchResources<Slot>({
    resourceType: 'Slot',
    count: DEFAULT_MAX_SEARCH_COUNT,
    filters: [
      {
        code: 'schedule',
        operator: Operator.EQUALS,
        value: schedules.map((schedule) => getReferenceString(schedule)).join(','),
      },
      {
        code: 'status',
        operator: Operator.EQUALS,
        value: 'busy,busy-tentative,busy-unavailable,free',
      },
      { code: 'start', operator: Operator.LESS_THAN, value: interval.end.toISOString() },
      { code: 'end', operator: Operator.GREATER_THAN, value: interval.start.toISOString() },
    ],
  });

  // If we filled a full search page of slots, then there may be slots we
  // didn't fetch that would impact availability. Fail loudly here.
  if (results.length === DEFAULT_MAX_SEARCH_COUNT) {
    throw new OperationOutcomeError(badRequest(tooManyMessage));
  }
  return results;
}

// Ensures that the input slots match our scheduling parameter constraints
function validateSlots(slots: WithPath<Slot>[], parameters: SchedulingParameters): void {
  // A proposal only ever describes the booking itself ('busy') and its buffers
  // ('busy-unavailable'); the checks below only reason about those two, so reject anything
  // else rather than passing it through unexamined. Zero-length slots are rejected for the
  // same reason: they escape the duration checks below but still land in availability.
  for (const slot of slots) {
    if (slot.status !== 'busy' && slot.status !== 'busy-unavailable') {
      throw new OperationOutcomeError(
        badRequest(`Slot status must be 'busy' or 'busy-unavailable', got '${slot.status}'`, getPath(slot))
      );
    }
    const { start, end } = slotToInterval(slot, getPath(slot));
    if (end <= start) {
      throw new OperationOutcomeError(badRequest('Slot must cover a positive duration', getPath(slot)));
    }
  }

  // Expect exactly one 'busy' slot with duration matching parameters.duration
  const busySlots = slots.filter((slot) => slot.status === 'busy');
  if (busySlots.length !== 1) {
    throw new OperationOutcomeError(
      badRequest(
        `Expected exactly one 'busy' slot per schedule`,
        slots.map((slot) => getPath(slot))
      )
    );
  }
  const busySlot = busySlots[0];
  const busyDurationMinutes = (new Date(busySlot.end).getTime() - new Date(busySlot.start).getTime()) / 60_000;
  if (busyDurationMinutes !== parameters.duration) {
    throw new OperationOutcomeError(
      badRequest('Slot duration does not match scheduling parameters duration', getPath(busySlot))
    );
  }

  // The availability-start grid depends on stored free Slots, so validateAvailability checks it instead
  if (
    parameters.alignmentAnchor !== 'availability-start' &&
    !isAlignedToGrid(new Date(busySlot.start), alignmentFromParameters(parameters))
  ) {
    throw new OperationOutcomeError(
      badRequest('Slot start time is not aligned to the scheduling grid', getPath(busySlot))
    );
  }

  const busyStartMs = new Date(busySlot.start).getTime();
  const busyEndMs = new Date(busySlot.end).getTime();

  // If bufferBefore is set, expect one 'busy-unavailable' slot ending at the start of the busy slot
  if (parameters.bufferBefore > 0) {
    const bufferBeforeSlots = slots.filter(
      (slot) => slot.status === 'busy-unavailable' && new Date(slot.end).getTime() === busyStartMs
    );
    if (bufferBeforeSlots.length !== 1) {
      throw new OperationOutcomeError(
        badRequest(
          "Expected exactly one 'busy-unavailable' slot ending at the start of the busy slot (bufferBefore)",
          getPath(busySlot)
        )
      );
    }
    const bufferBeforeSlot = bufferBeforeSlots[0];
    const bufferBeforeDurationMinutes =
      (new Date(bufferBeforeSlot.end).getTime() - new Date(bufferBeforeSlot.start).getTime()) / 60_000;
    if (bufferBeforeDurationMinutes !== parameters.bufferBefore) {
      throw new OperationOutcomeError(
        badRequest(
          `Buffer-before slot duration (${bufferBeforeDurationMinutes} min) does not match scheduling parameters bufferBefore (${parameters.bufferBefore} min)`,
          getPath(bufferBeforeSlot)
        )
      );
    }
  }

  // If bufferAfter is set, expect one 'busy-unavailable' slot starting at the end of the busy slot
  if (parameters.bufferAfter > 0) {
    const bufferAfterSlots = slots.filter(
      (slot) => slot.status === 'busy-unavailable' && new Date(slot.start).getTime() === busyEndMs
    );
    if (bufferAfterSlots.length !== 1) {
      throw new OperationOutcomeError(
        badRequest(
          "Expected exactly one 'busy-unavailable' slot starting at the end of the busy slot (bufferAfter)",
          getPath(busySlot)
        )
      );
    }
    const bufferAfterSlot = bufferAfterSlots[0];
    const bufferAfterDurationMinutes =
      (new Date(bufferAfterSlot.end).getTime() - new Date(bufferAfterSlot.start).getTime()) / 60_000;
    if (bufferAfterDurationMinutes !== parameters.bufferAfter) {
      throw new OperationOutcomeError(
        badRequest(
          `Buffer-after slot duration (${bufferAfterDurationMinutes} min) does not match scheduling parameters bufferAfter (${parameters.bufferAfter} min)`,
          getPath(bufferAfterSlot)
        )
      );
    }
  }
}

/**
 * Validates that every proposed slot can be placed on `schedule`.
 *
 * Each slot is validated at its own capacity: the booking may overlap existing bookings
 * up to the resolved `slotCapacity`, while the buffer around it (`busy-unavailable`) is
 * exclusive and so is validated at capacity 1.
 *
 * @param repo - Repository used to load existing slots
 * @param healthcareService - The service being booked
 * @param schedule - The schedule being booked against
 * @param parameters - Resolved scheduling parameters for `schedule`
 * @param slots - The proposed slots to test, all belonging to `schedule`
 */
async function validateAvailability(
  repo: Repository,
  healthcareService: HealthcareService,
  schedule: WithId<Schedule>,
  parameters: LayeredDict<SchedulingParameters & { timezone: string }>,
  slots: WithPath<Slot>[]
): Promise<void> {
  const intervals = slots.map((slot) => slotToInterval(slot, getPath(slot)));
  const start = earliest(intervals.map((interval) => interval.start));
  const end = latest(intervals.map((interval) => interval.end));
  assert(start && end);
  const fullInterval = { start, end };

  if (schedule.planningHorizon?.start) {
    const horizonStart = new Date(schedule.planningHorizon.start);
    if (fullInterval.start < horizonStart) {
      throw new OperationOutcomeError(
        badRequest('Appointment falls outside schedule planning horizon', getPath(schedule))
      );
    }
  }
  if (schedule.planningHorizon?.end) {
    const horizonEnd = new Date(schedule.planningHorizon.end);
    if (fullInterval.end > horizonEnd) {
      throw new OperationOutcomeError(
        badRequest('Appointment falls outside schedule planning horizon', getPath(schedule))
      );
    }
  }

  const existingSlots = await slotsOverlappingInterval(repo, [schedule], fullInterval);
  if (parameters.get('alignmentAnchor') === 'availability-start') {
    const booking = slots.find((slot) => slot.status !== 'busy-unavailable');
    assert(booking);
    const alignment = availabilityStartAlignment({
      parameters,
      slots: existingSlots,
      serviceType: healthcareService.type,
      range: fullInterval,
    });
    if (!isAlignedToGrid(new Date(booking.start), alignment)) {
      throw new OperationOutcomeError(
        badRequest('Slot start time is not aligned to the scheduling grid', getPath(booking))
      );
    }
  }
  const resolvedAvailability = resolveAvailability(parameters, fullInterval, parameters.get('timezone'));

  // Availability only varies by the capacity it is resolved at, and there are at most
  // two distinct capacities in play (the booking's and the buffers'), so cache it
  // rather than re-sweeping every existing slot once per proposed slot.
  const availabilityByCapacity = new Map<number, Interval[]>();
  const availabilityAtCapacity = (capacity: number): Interval[] => {
    let availability = availabilityByCapacity.get(capacity);
    if (!availability) {
      availability = applyExistingSlots({
        availability: resolvedAvailability,
        slots: existingSlots,
        range: fullInterval,
        serviceType: healthcareService.type,
        capacity,
      });
      availabilityByCapacity.set(capacity, availability);
    }
    return availability;
  };

  const hasAvailability = slots.every((slot, idx) => {
    const interval = intervals[idx];
    // bufferBefore/bufferAfter slots have status "busy-unavailable" and are always
    // treated as having capacity=1.
    const capacity = slot.status === 'busy-unavailable' ? 1 : parameters.get('slotCapacity');
    const availability = availabilityAtCapacity(capacity);
    return availability.some((avail) => avail.start <= interval.start && avail.end >= interval.end);
  });

  if (!hasAvailability) {
    // Include structured JSON in diagnostics so automated tooling can
    // programmatically inspect which slots are blocking the request.
    const blockingSlots = existingSlots
      .filter((slot) => occupiesTime(slot.status))
      .map((slot) => ({
        reference: `Slot/${slot.id}`,
        start: slot.start,
        end: slot.end,
        status: slot.status,
      }));

    const diagnostics = JSON.stringify({
      schedule: `Schedule/${schedule.id}`,
      blockingSlots,
    });

    throw new OperationOutcomeError({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: {
            coding: [{ system: SCHEDULING_UNAVAILABLE_REASON_SYSTEM, code: TIME_UNAVAILABLE_CODE }],
            text: 'Requested time slot is not available',
          },
          diagnostics,
        },
      ],
    });
  }
}

/**
 * Asserts that a Schedule reference has exactly the form `Schedule/<id>`. The latest Schedule is
 * always read, and Slots are found by this form of the reference, so anything else (a version, a
 * trailing segment, a conditional reference) would read a Schedule but miss its Slots.
 * @param ref - The reference to check.
 * @param path - The path to report if the reference is invalid.
 */
export function assertScheduleReference(
  ref: Reference | undefined,
  path: string
): asserts ref is Reference<Schedule> & { reference: string } {
  const [type, id, ...rest] = ref?.reference?.split('/') ?? [];
  if (type !== 'Schedule' || !id || rest.length) {
    throw new OperationOutcomeError(badRequest('Invalid schedule reference; expected Schedule/<id>', path));
  }
}

export async function validateProposedAppointment(
  repo: Repository,
  proposedAppointment: WithPath<Appointment>
): Promise<
  [
    Appointment,
    WithPath<Slot>[],
    HealthcareService,
    Map<WithPath<WithId<Schedule>>, LayeredDict<SchedulingParameters & { timezone: string }>>,
  ]
> {
  const { contained, ...appointment } = proposedAppointment;
  const serviceRefs = extractServiceTypeReferences(appointment.serviceType);
  if (serviceRefs.length === 0) {
    throw new OperationOutcomeError(
      badRequest('Appointment has no service reference', 'Parameters.appointment.serviceType')
    );
  }
  if (serviceRefs.length > 1) {
    throw new OperationOutcomeError(
      badRequest('Appointment has too many service references', 'Parameters.appointment.serviceType')
    );
  }

  const proposedSlots = filterWithPaths(
    contained,
    (r) => isResource<Slot>(r, 'Slot'),
    `${getPath(proposedAppointment)}.contained`
  );
  if (!proposedSlots.length) {
    throw new OperationOutcomeError(
      badRequest('Appointment has no contained Slot resources', 'Parameters.appointment')
    );
  }

  const busySlots = proposedSlots.filter((slot) => slot.status === 'busy');
  assertAllMatch(busySlots, 'start', 'Mismatched slot start times');
  assertAllMatch(busySlots, 'end', 'Mismatched slot end times');

  const scheduleRefs = uniqueOn(
    proposedSlots.map((slot) => withPath(slot.schedule, `${getPath(slot)}.schedule`)),
    (ref) => {
      assertScheduleReference(ref, getPath(ref));
      return ref.reference;
    }
  );

  const [schedules, healthcareService] = await Promise.all([
    repo.readReferences(scheduleRefs).then((schedules) => copyPaths(scheduleRefs, schedules)),
    repo.readReference(serviceRefs[0]).then((service) => withPath(service, 'HealthcareService')),
  ]);
  assertAllLoaded(schedules, 'Schedule load failed');

  const schedulingParameterGroup = await getSchedulingParametersGroup(repo, schedules, healthcareService);

  // Check that scheduling parameters match proposedSlots
  for (const schedule of schedules) {
    const parameters = schedulingParameterGroup.get(schedule);
    assert(parameters);

    const slotsForSchedule = proposedSlots.filter((slot) => resolveId(slot.schedule) === schedule.id);
    validateSlots(slotsForSchedule, parameters.flatten());
  }

  return [appointment, proposedSlots, healthcareService, schedulingParameterGroup];
}

export async function validateAllAvailability(
  repo: Repository,
  allSlots: WithPath<Slot>[],
  healthcareService: HealthcareService,
  schedulingParameterGroup: Map<WithPath<WithId<Schedule>>, LayeredDict<SchedulingParameters & { timezone: string }>>
): Promise<void> {
  const groupedSlots = Object.groupBy(allSlots, (slot) => slot.schedule.reference ?? 'unknown');
  for (const [schedule, parameters] of schedulingParameterGroup.entries()) {
    const refstr = getReferenceString(schedule);
    const slots = groupedSlots[refstr];
    delete groupedSlots[refstr];
    assert(slots);

    await validateAvailability(repo, healthcareService, schedule, parameters, slots);
  }

  // Any unprocessed slots represent some kind of error
  const unprocessedSlots = Object.values(groupedSlots).flat().filter(isDefined);
  if (unprocessedSlots.length) {
    throw new OperationOutcomeError(
      badRequest(
        'Got slots that did not map to scheduling parameters',
        unprocessedSlots.map((slot) => getPath(slot))
      )
    );
  }
}

/**
 * Stamps client-supplied booking Slots with the capacity of the schedule each one names. The
 * rule itself lives in `stampSlotCapacity`; this resolves the capacity to hand it.
 *
 * @param slots - The proposed slots (mutated in place)
 * @param schedulingParameterGroup - Resolved parameters per schedule
 */
function stampBookingCapacity(
  slots: Slot[],
  schedulingParameterGroup: Map<WithPath<WithId<Schedule>>, LayeredDict<SchedulingParameters & { timezone: string }>>
): void {
  const capacityBySchedule = new Map<string, number>();
  for (const [schedule, parameters] of schedulingParameterGroup) {
    capacityBySchedule.set(getReferenceString(schedule), parameters.get('slotCapacity'));
  }

  for (const slot of slots) {
    stampSlotCapacity(slot, slot.schedule.reference ? capacityBySchedule.get(slot.schedule.reference) : undefined);
  }
}

/**
 * Runs `validate` for one of several Appointments booked together, and says which one any error it
 * throws is about. A series' occurrences all share the first's path, so that alone can't.
 *
 * @param appointments - The Appointments booked together.
 * @param idx - The index of the one being validated.
 * @param validate - Validates it.
 * @returns What `validate` returns.
 */
async function aboutAppointment<T>(appointments: Appointment[], idx: number, validate: () => Promise<T>): Promise<T> {
  try {
    return await validate();
  } catch (err) {
    if (appointments.length === 1 || !(err instanceof OperationOutcomeError)) {
      throw err;
    }
    const prefix = `Appointment ${idx + 1} of ${appointments.length} (${appointments[idx].start})`;
    throw new OperationOutcomeError(
      {
        ...err.outcome,
        issue: err.outcome.issue.map((issue) => ({
          ...issue,
          details: { ...issue.details, text: issue.details?.text ? `${prefix}: ${issue.details.text}` : prefix },
        })),
      },
      { cause: err }
    );
  }
}

/**
 * Returns a Repository for writing Slots that does not name a Patient or RelatedPerson on them.
 *
 * Slots are visible to everyone who may search their Schedule, e.g. all patients of a
 * self-scheduling Project. A Patient or RelatedPerson author is replaced with `system`, and one in
 * `onBehalfOf` or the access policy compartment is dropped. Other authors and compartments, such as
 * staff or a tenant Organization, are kept. The caller's access policy rules still apply.
 * @param repo - The caller's Repository, typically transaction-scoped.
 * @returns A Repository with the caller's permissions for writing Slots.
 */
export function getSlotWriterRepo(repo: Repository): Repository {
  const { author, onBehalfOf, accessPolicy } = repo.getConfig();
  return repo.withOverrideConfig({
    author: identifiesPatient(author) ? { reference: 'system' } : author,
    onBehalfOf: identifiesPatient(onBehalfOf) ? undefined : onBehalfOf,
    accessPolicy:
      accessPolicy && identifiesPatient(accessPolicy.compartment)
        ? { ...accessPolicy, compartment: undefined }
        : accessPolicy,
  });
}

function identifiesPatient(reference: Reference | undefined): boolean {
  return isReference(reference, 'Patient') || isReference(reference, 'RelatedPerson');
}

/**
 * Books proposed Appointments all or none, each validated on its own, in one serializable
 * transaction.
 *
 * @param repo - The Repository to operate with.
 * @param proposedAppointments - The proposed Appointments to book, in order.
 * @param customizer - Called with each validated Appointment and its Slots before they are created.
 * @returns A transaction-response Bundle containing every created Appointment, each followed by its Slots.
 */
export async function createProposedAppointments(
  repo: Repository,
  proposedAppointments: WithPath<Appointment>[],
  customizer: (appointment: Appointment, slots: Slot[]) => void
): Promise<Bundle<Appointment | Slot>> {
  const validated = await Promise.all(
    proposedAppointments.map(async (proposedAppointment, idx) => {
      const [appointment, slots, healthcareService, schedulingParametersGroup] = await aboutAppointment(
        proposedAppointments,
        idx,
        () => validateProposedAppointment(repo, proposedAppointment)
      );

      // We will write this attribute later, check that we aren't clobbering something that was submitted
      if (appointment.slot) {
        throw new OperationOutcomeError(
          badRequest('Proposed appointment must not have Slot references', `${getPath(proposedAppointment)}.slot`)
        );
      }

      appointment.extension = [
        ...(appointment.extension ?? []).filter((ext) => ext.url !== SchedulingBookedByOperationURI),
        { url: SchedulingBookedByOperationURI, valueString: MEDPLUM_VERSION },
      ];

      stampBookingCapacity(slots, schedulingParametersGroup);
      customizer(appointment, slots);
      return { appointment, slots, healthcareService, schedulingParametersGroup };
    })
  );

  const createdResources = await repo.withTransaction(
    async (txRepo) => {
      // Sequential: a transaction is pinned to one database connection, and each Appointment's
      // availability is checked against the ones created before it.
      const results: (Appointment | Slot)[] = [];
      const slotRepo = getSlotWriterRepo(txRepo);
      for (const [idx, { appointment, slots, healthcareService, schedulingParametersGroup }] of validated.entries()) {
        await aboutAppointment(proposedAppointments, idx, () =>
          validateAllAvailability(txRepo, slots, healthcareService, schedulingParametersGroup)
        );
        const createdSlots = new Array<WithId<Slot>>(slots.length);
        for (const [i, slot] of slots.entries()) {
          createdSlots[i] = await slotRepo.createResource<Slot>(slot);
        }
        const createdAppointment = await txRepo.createResource<Appointment>({
          ...appointment,
          slot: createdSlots.map((slot) => createReference(slot)),
        });
        results.push(createdAppointment, ...createdSlots);
      }
      return results;
    },
    { serializable: true, resourceTypes: ['Appointment', 'Slot'], source: 'createProposedAppointment' }
  );

  return {
    resourceType: 'Bundle',
    type: 'transaction-response',
    entry: createdResources.map((resource) => ({ resource })),
  };
}

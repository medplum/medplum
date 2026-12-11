// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  extractServiceTypeReferences,
  getAppointmentSite,
  getExtensionValue,
  getReferenceString,
  isDefined,
  serviceTypeIncludesService,
  TimezoneExtensionURI,
} from '@medplum/core';
import type { Appointment, Extension, Slot } from '@medplum/fhirtypes';
import type { BookableActorType } from '../actors';
import { BOOKABLE_ACTOR_TYPES, getNonPatientActors } from '../actors';
import type { ActorSelections, ScheduleCandidate } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getSelectedCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getActorsKey } from '../AppointmentFinder/AppointmentFinder.times';
import {
  formatDayHeading,
  formatZonedTime,
  formatZonedTimeRange,
  getOwnTimezone,
  isViewerTimezone,
} from '../timezones';
import type { DateTimeRange } from '../types';
import type { CalendarFilterValues } from './CalendarFilters';

/** The zones the calendars on show are kept in, and whether any of them is unknown. */
export interface CalendarTimezones {
  /** One entry per calendar whose zone could be read. */
  readonly timezones: string[];
  /** Whether any calendar's actor could not be read, leaving its zone untold. */
  readonly anyUnknown: boolean;
}

/**
 * Reads the zones the calendars on show are drawn for.
 *
 * A calendar's zone is read off its actor alone. A Schedule can also carry a zone per
 * service in its scheduling parameters, but nothing here names a service to pick between
 * them, and while a Schedule holds a single actor the actor's own zone is the one those
 * parameters are likely to agree with anyway.
 *
 * An actor that could not be read is reported as unknown rather than passed over. A
 * caller may be entitled to read a Schedule without being entitled to read its actor,
 * and the grid is drawn either way, so saying nothing would let times kept elsewhere be
 * read as the viewer's own. An actor that was read and simply names no zone is not that
 * case, and is passed over as before.
 *
 * @param candidates - The calendars on show.
 * @returns The zones that could be read, and whether any could not.
 */
export function getCalendarTimezones(candidates: readonly ScheduleCandidate[]): CalendarTimezones {
  const timezones: string[] = [];
  let anyUnknown = false;

  for (const candidate of candidates) {
    if (!candidate.actorResource) {
      anyUnknown = true;
      continue;
    }
    const timezone = getExtensionValue(candidate.actorResource, TimezoneExtensionURI);
    if (typeof timezone === 'string') {
      timezones.push(timezone);
    }
  }

  return { timezones, anyUnknown };
}

/**
 * Sorts appointments by the service type they are for, which is what they are colored by.
 *
 * An appointment naming several services is sorted under the first.
 *
 * @param appointments - The appointments to sort.
 * @returns The appointments, by HealthcareService reference; those naming none are under
 * `undefined`.
 */
export function groupAppointmentsByService(
  appointments: readonly WithId<Appointment>[]
): Map<string | undefined, WithId<Appointment>[]> {
  const groups = new Map<string | undefined, WithId<Appointment>[]>();
  for (const appointment of appointments) {
    const reference = extractServiceTypeReferences(appointment.serviceType)[0]?.reference;
    const group = groups.get(reference) ?? [];
    group.push(appointment);
    groups.set(reference, group);
  }
  return groups;
}

/**
 * Lists the calendars the Calendars checklist leaves ticked.
 * @param candidatesByActorType - The calendars found, by actor type.
 * @param deselectedIds - The ids of the Schedules unticked, by actor type.
 * @returns The ticked calendars.
 */
export function getCheckedCandidates(
  candidatesByActorType: Readonly<Record<BookableActorType, readonly ScheduleCandidate[]>>,
  deselectedIds: Readonly<Record<BookableActorType, ReadonlySet<string>>>
): ScheduleCandidate[] {
  return BOOKABLE_ACTOR_TYPES.flatMap((actorType) =>
    candidatesByActorType[actorType].filter((c) => !deselectedIds[actorType].has(c.schedule.id))
  );
}

/**
 * Lists the calendars the booking form decides on: the ones it names, or every calendar found
 * while it names nobody. A calendar named in several rows is listed once.
 * @param candidatesByActorType - The calendars found for the form's service facility and visit type.
 * @param selections - Who the form names.
 * @returns The calendars to show.
 */
export function getFormCandidates(
  candidatesByActorType: Readonly<Record<BookableActorType, readonly ScheduleCandidate[]>>,
  selections: ActorSelections
): ScheduleCandidate[] {
  const named = new Map(getSelectedCandidates(selections).map((c) => [c.schedule.id, c]));
  if (named.size > 0) {
    return [...named.values()];
  }
  return BOOKABLE_ACTOR_TYPES.flatMap((actorType) => candidatesByActorType[actorType]);
}

/**
 * Reports whether an appointment is what the calendar filters ask for.
 *
 * Sites match by exact reference, with no `partOf` walk. An appointment recording no site
 * matches only when no site is chosen.
 *
 * @param appointment - The appointment to check.
 * @param filters - The chosen sites and service types; empty or absent values match all appointments.
 * @returns Whether the appointment is at one of the chosen sites and for one of the chosen service types.
 */
export function matchesCalendarFilters(appointment: Appointment, filters: CalendarFilterValues): boolean {
  const { serviceFacilities, services } = filters;
  if (serviceFacilities?.length) {
    const site = getAppointmentSite(appointment)?.reference;
    if (!serviceFacilities.some((facility) => getReferenceString(facility) === site)) {
      return false;
    }
  }
  return !services?.length || services.some((service) => serviceTypeIncludesService(appointment.serviceType, service));
}

/**
 * Picks the Slots to draw while a calendar filter is on.
 *
 * A Slot has no link to a Service Facility, and the ones we write name no Visit Type, so the
 * filters can't be matched against a Slot itself. A Slot linked to an appointment is shown
 * only when that appointment is. A Slot linked to no appointment, such as blocked time, is
 * always shown. Only the Slots of listed calendars are passed in, so a block still goes when
 * the filters remove its Schedule's calendar.
 *
 * @param slots - The Slots loaded for the calendars listed.
 * @param loadedAppointments - Every appointment loaded for those calendars, drawn or not.
 * @param drawnAppointments - The appointments the filters leave drawn.
 * @returns The Slots a drawn appointment holds, and the ones no loaded appointment holds.
 */
export function filterSlotsByDrawnAppointments<T extends Slot>(
  slots: readonly T[],
  loadedAppointments: readonly Appointment[],
  drawnAppointments: readonly Appointment[]
): T[] {
  const held = getHeldSlotReferences(loadedAppointments);
  const drawn = getHeldSlotReferences(drawnAppointments);
  return slots.filter((slot) => {
    const reference = getReferenceString(slot);
    return !reference || drawn.has(reference) || !held.has(reference);
  });
}

function getHeldSlotReferences(appointments: readonly Appointment[]): Set<string> {
  return new Set(
    appointments.flatMap((appointment) => (appointment.slot ?? []).map(getReferenceString)).filter(isDefined)
  );
}

/**
 * Says when a visit or a block of time is, as far as it is known, on the clock of the timezone
 * it names for itself, if any.
 * @param period - The appointment or slot being described.
 * @param period.start - When it starts.
 * @param period.end - When it ends.
 * @param period.extension - Where it may name its timezone.
 * @returns The day and the times, naming the end's day too when it is another, or undefined
 * for one holding no time.
 */
export function formatWhen(period: {
  readonly start?: string;
  readonly end?: string;
  readonly extension?: Extension[];
}): string | undefined {
  if (!period.start) {
    return undefined;
  }
  const timezone = getOwnTimezone(period);
  const start = new Date(period.start);
  const end = period.end ? new Date(period.end) : undefined;
  const startDay = formatDayHeading(start, timezone);
  const endDay = end && formatDayHeading(end, timezone);
  if (end && endDay !== startDay) {
    const withTimezone = !isViewerTimezone(timezone);
    return `${startDay} · ${formatZonedTime(start, timezone)} – ${endDay} · ${formatZonedTime(end, timezone, { withTimezone })}`;
  }
  return `${startDay} · ${formatZonedTimeRange(start, end, timezone)}`;
}

/**
 * Whether a proposed time would leave an appointment where it is: the same start and end, held on the
 * same actors, its patients aside.
 * @param appointment - The appointment being moved.
 * @param proposal - Where a form would move it to.
 * @returns True when the move would change nothing.
 */
export function isSamePlacement(appointment: Appointment, proposal: Appointment): boolean {
  const sameInstant = (left: string | undefined, right: string | undefined): boolean =>
    left !== undefined && right !== undefined && new Date(left).getTime() === new Date(right).getTime();
  return (
    sameInstant(appointment.start, proposal.start) &&
    sameInstant(appointment.end, proposal.end) &&
    getActorsKey(getNonPatientActors(appointment)) === getActorsKey(getNonPatientActors(proposal))
  );
}

/** How many hours after an appointment ends it can still be changed. */
export const EDIT_WINDOW_HOURS = 12;

/**
 * Whether the appointment ended long enough ago that it is closed to changes.
 * @param appointment - The appointment to check.
 * @param now - The time to judge from.
 * @returns True once `EDIT_WINDOW_HOURS` have passed since it ended, or since it started when it has no end.
 */
export function isPastEditWindow(appointment: Appointment, now = new Date()): boolean {
  const last = appointment.end ?? appointment.start;
  if (!last) {
    return false;
  }
  return now.getTime() - new Date(last).getTime() >= EDIT_WINDOW_HOURS * 60 * 60 * 1000;
}

/** The statuses `Appointment/:id/$cancel` accepts. It refuses any other with a 400. */
const CANCELABLE_STATUSES: ReadonlySet<Appointment['status']> = new Set(['pending', 'booked']);

/**
 * Whether cancelling the appointment is offered.
 * @param appointment - The appointment to cancel.
 * @returns True when its status is one `Appointment/:id/$cancel` accepts and it is inside its edit window.
 */
export function isCancelable(appointment: Appointment): boolean {
  return CANCELABLE_STATUSES.has(appointment.status) && !isPastEditWindow(appointment);
}

/**
 * The statuses `Appointment/:id/$reschedule` accepts. It refuses any other with a 400.
 *
 * The same statuses a cancellation accepts today, but a guard of its own: what can be
 * called off and what can be moved are separate questions to the server.
 */
const RESCHEDULABLE_STATUSES: ReadonlySet<Appointment['status']> = new Set(['pending', 'booked']);

/**
 * Whether rescheduling the appointment is offered.
 * @param appointment - The appointment to reschedule.
 * @returns True when its status is one `Appointment/:id/$reschedule` accepts and it is inside its edit window.
 */
export function isReschedulable(appointment: Appointment): boolean {
  return RESCHEDULABLE_STATUSES.has(appointment.status) && !isPastEditWindow(appointment);
}

/**
 * The days a form beside the calendar searches: those both drawn and in the view's period. A month view's grid
 * reaches into the months beside it, and a Weekdays view's period keeps the weekend its grid hides.
 * @param range - The days the calendar draws.
 * @param period - The period the calendar shows.
 * @returns The days in both, `end` exclusive, or undefined until the calendar has said.
 */
export function getSearchRange(
  range: DateTimeRange | undefined,
  period: DateTimeRange | undefined
): DateTimeRange | undefined {
  return (
    range &&
    period && {
      start: new Date(Math.max(range.start.getTime(), period.start.getTime())),
      end: new Date(Math.min(range.end.getTime(), period.end.getTime())),
    }
  );
}

/**
 * Names the button paging the calendar on, by how many days it has on show.
 * @param period - The period on show, `end` exclusive.
 * @returns The button's label.
 */
export function getNextRangeLabel(period: DateTimeRange): string {
  const days = Math.round((period.end.getTime() - period.start.getTime()) / (24 * 60 * 60 * 1000));
  if (days <= 1) {
    return 'Next day';
  }
  if (days < 5) {
    return `Next ${days} days`;
  }
  return days <= 7 ? 'Next week' : 'Next month';
}

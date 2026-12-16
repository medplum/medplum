// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { DEFAULT_MAX_SEARCH_COUNT, OperationOutcomeError } from '@medplum/core';
import type { Appointment, HealthcareService } from '@medplum/fhirtypes';
import { useMemo } from 'react';
import { resolveBookingGeometry } from '../bookingGeometry';
import type { DateTimeRange } from '../types';
import type { ActorCombination, ScheduleCandidate } from './AppointmentFinder.schedules';
import { getAppointmentKey } from './AppointmentFinder.times';
import { useProposedAppointments } from './useProposedAppointments';

const MINUTE_MS = 60 * 1000;

const NO_COMBINATIONS: readonly ActorCombination[] = [];

/** What `$find` says about a typed time. */
export interface ManualTimeOffer {
  /** The time `$find` offers with the typed time's start, end and actors, once it has answered. */
  readonly offered: Appointment | undefined;
  /** True once `$find` has answered without offering the time, or a schedule refused it. */
  readonly notOffered: boolean;
}

const UNANSWERED: ManualTimeOffer = { offered: undefined, notOffered: false };
const REFUSED: ManualTimeOffer = { offered: undefined, notOffered: true };

export interface ManualTimeOfferOptions {
  /** The typed time to ask about, or undefined while there is none or it is still being typed. */
  readonly proposal: Appointment | undefined;
  readonly service: WithId<HealthcareService> | undefined;
  /** The actors the typed time is held on. */
  readonly combination: ActorCombination | undefined;
  /** The same actors' candidates, whose schedules set the buffers. */
  readonly candidates: readonly ScheduleCandidate[];
  readonly ignoreAppointment: WithId<Appointment> | undefined;
}

/**
 * Asks `$find` whether it offers a typed time. Its answer covers every rule `$book` applies
 * (hours, alignment, length, buffers, capacity, horizons) without copying one here.
 *
 * Asks about the typed time's own window rather than reading the day search, which covers only
 * the days on show and stops at its count.
 *
 * @param options - The typed time, and what it is booked for and held on.
 * @returns The answer, which says nothing until `$find` answers or when the request fails.
 */
export function useManualTimeOffer(options: ManualTimeOfferOptions): ManualTimeOffer {
  const { proposal, service, combination, candidates, ignoreAppointment } = options;
  const range = useMemo(() => getManualTimeWindow(proposal, service, candidates), [proposal, service, candidates]);
  const answer = useProposedAppointments({
    service,
    combinations: range && combination ? [combination] : NO_COMBINATIONS,
    range: range ?? {},
    // `$find` lists times in order and stops at the count. Only the buffer margin lies before the
    // typed start, so the most it returns never cuts that start off.
    count: DEFAULT_MAX_SEARCH_COUNT,
    ignoreAppointment,
  });

  if (!proposal || answer.requestCount === 0 || answer.loading) {
    return UNANSWERED;
  }
  if (answer.error) {
    return isRefusedBySchedule(answer.error) ? REFUSED : UNANSWERED;
  }
  const key = getAppointmentKey(proposal);
  const offered = answer.appointments.find((appointment) => getAppointmentKey(appointment) === key);
  return { offered, notOffered: !offered };
}

/**
 * The window to ask `$find` about: the typed time, widened by the longest buffers its schedules
 * keep. `$find` trims each schedule's buffers off the availability inside the window it is asked
 * about, so a window of the visit alone would never offer a time that has buffers.
 * @param proposal - The typed time.
 * @param service - The visit type.
 * @param candidates - The schedules it is held on.
 * @returns The window, or undefined while there is nothing to ask about.
 */
function getManualTimeWindow(
  proposal: Appointment | undefined,
  service: WithId<HealthcareService> | undefined,
  candidates: readonly ScheduleCandidate[]
): DateTimeRange | undefined {
  if (!proposal?.start || !proposal.end || !service) {
    return undefined;
  }
  const geometries = candidates.map((candidate) => resolveBookingGeometry(service, candidate.schedule));
  const before = Math.max(0, ...geometries.map((geometry) => geometry.bufferBefore));
  const after = Math.max(0, ...geometries.map((geometry) => geometry.bufferAfter));
  return {
    start: new Date(Date.parse(proposal.start) - before * MINUTE_MS),
    end: new Date(Date.parse(proposal.end) + after * MINUTE_MS),
  };
}

/**
 * Whether `$find` refused because a schedule rules the whole window out: outside its planning
 * horizon, inactive, or not for this visit type. Those refusals name the schedule. Any other
 * failure says nothing about the time, so it isn't read as one.
 * @param error - Why `$find` failed.
 * @returns True when a schedule refused the window.
 */
function isRefusedBySchedule(error: Error): boolean {
  return (
    error instanceof OperationOutcomeError &&
    !!error.outcome.issue?.some(
      (issue) =>
        issue.code === 'invalid' && issue.expression?.some((expression) => expression.startsWith('Parameters.schedule'))
    )
  );
}

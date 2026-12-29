// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { OperationOutcomeError } from '@medplum/core';
import type { Appointment, HealthcareService } from '@medplum/fhirtypes';
import { useMemo } from 'react';
import type { ActorCombination } from './AppointmentFinder.schedules';
import { getAppointmentKey, getDurationMinutes } from './AppointmentFinder.times';
import { useProposedAppointments } from './useProposedAppointments';

const NO_COMBINATIONS: readonly ActorCombination[] = [];

// One object, so the draft holding it keeps its identity between renders.
const NOT_OFFERED: ManualTimeOverride = { kind: 'not-offered' };

/** Why booking a typed time overrides the scheduling rules. */
export type ManualTimeOverride =
  /** Its length isn't the visit type's. Nothing is said about its start, which wasn't checked. */
  | { readonly kind: 'duration'; readonly visitTypeMinutes: number }
  /** It has the visit type's length, but `$find` doesn't offer it. */
  | { readonly kind: 'not-offered' };

export interface ManualTimeOverrideOptions {
  /** The typed time to ask about, or undefined while there is none or it is still being typed. */
  readonly proposal: Appointment | undefined;
  readonly service: WithId<HealthcareService> | undefined;
  /** The actors the typed time is held on. */
  readonly combination: ActorCombination | undefined;
  /** The visit type's own length. `$find` offers no other, so a time of another length isn't asked about. */
  readonly visitTypeDurationMinutes: number | undefined;
  readonly ignoreAppointment: WithId<Appointment> | undefined;
}

/**
 * Says why booking a typed time would override the scheduling rules. A length other than the visit
 * type's is reason enough; for the rest it asks `$find`, whose answer covers every other rule
 * `$book` applies (hours, alignment, buffers, capacity, horizons) without copying one here.
 *
 * Asks about the typed time's own window rather than reading the day search, which covers only
 * the days on show and stops at its count.
 *
 * @param options - The typed time, and what it is booked for and held on.
 * @returns The reason, or undefined when `$find` offers the time or hasn't said either way.
 */
export function useManualTimeOverride(options: ManualTimeOverrideOptions): ManualTimeOverride | undefined {
  const { proposal, service, combination, visitTypeDurationMinutes, ignoreAppointment } = options;
  const durationOverride = useMemo<ManualTimeOverride | undefined>(
    () =>
      proposal && visitTypeDurationMinutes !== undefined && getDurationMinutes(proposal) !== visitTypeDurationMinutes
        ? { kind: 'duration', visitTypeMinutes: visitTypeDurationMinutes }
        : undefined,
    [proposal, visitTypeDurationMinutes]
  );
  const range = useMemo(
    () =>
      !durationOverride && proposal?.start && proposal.end
        ? { start: new Date(proposal.start), end: new Date(proposal.end) }
        : undefined,
    [proposal, durationOverride]
  );
  const answer = useProposedAppointments({
    service,
    combinations: range && combination ? [combination] : NO_COMBINATIONS,
    range: range ?? {},
    // Only a time starting at the window's start fits in a window the visit's own length.
    count: 1,
    ignoreAppointment,
  });

  if (durationOverride) {
    return durationOverride;
  }
  if (!proposal || answer.requestCount === 0 || answer.loading) {
    return undefined;
  }
  if (answer.error) {
    return isRefusedBySchedule(answer.error) ? NOT_OFFERED : undefined;
  }
  const key = getAppointmentKey(proposal);
  return answer.appointments.some((appointment) => getAppointmentKey(appointment) === key) ? undefined : NOT_OFFERED;
}

/**
 * Describes an override as a line of its own.
 * @param override - Why the typed time overrides the scheduling rules.
 * @returns The text.
 */
export function describeManualTimeOverride(override: ManualTimeOverride): string {
  return override.kind === 'duration'
    ? `This visit type is ${Math.round(override.visitTypeMinutes)} min. Booking another length overrides the scheduling rules.`
    : 'Not one of the times offered. Booking it overrides the scheduling rules.';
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

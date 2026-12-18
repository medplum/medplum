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

export interface ManualTimeNotOfferedOptions {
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
 * Asks `$find` whether it offers a typed time. Its answer covers every rule `$book` applies
 * (hours, alignment, length, buffers, capacity, horizons) without copying one here.
 *
 * Asks about the typed time's own window rather than reading the day search, which covers only
 * the days on show and stops at its count.
 *
 * @param options - The typed time, and what it is booked for and held on.
 * @returns True for a length other than the visit type's, or once `$find` has answered without
 *   offering the time or refused to search it.
 */
export function useManualTimeNotOffered(options: ManualTimeNotOfferedOptions): boolean {
  const { proposal, service, combination, visitTypeDurationMinutes, ignoreAppointment } = options;
  const otherLength =
    proposal !== undefined &&
    visitTypeDurationMinutes !== undefined &&
    getDurationMinutes(proposal) !== visitTypeDurationMinutes;
  const range = useMemo(
    () =>
      !otherLength && proposal?.start && proposal.end
        ? { start: new Date(proposal.start), end: new Date(proposal.end) }
        : undefined,
    [proposal, otherLength]
  );
  const answer = useProposedAppointments({
    service,
    combinations: range && combination ? [combination] : NO_COMBINATIONS,
    range: range ?? {},
    // Only a time starting at the window's start fits in a window the visit's own length.
    count: 1,
    ignoreAppointment,
  });

  if (otherLength) {
    return true;
  }
  if (!proposal || answer.requestCount === 0 || answer.loading) {
    return false;
  }
  if (answer.error) {
    return isRefusedBySchedule(answer.error);
  }
  const key = getAppointmentKey(proposal);
  return !answer.appointments.some((appointment) => getAppointmentKey(appointment) === key);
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

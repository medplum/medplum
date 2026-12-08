// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getAppointmentSite } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { useStabilizedCallback } from '@medplum/react-hooks';
import { useCallback, useLayoutEffect, useState } from 'react';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import type { RescheduleDefaults } from '../AppointmentFinder/useRescheduleDefaults';
import { useRescheduleDefaults } from '../AppointmentFinder/useRescheduleDefaults';
import type { BookingPaneGuard } from './useBookingPaneGuard';

export interface ReschedulePaneOptions {
  readonly canBypassSchedulingRules?: boolean;
  /** The guard the move's form reports its answers to, shared with the booking pane. */
  readonly discard: BookingPaneGuard;
  /** Called as a move starts, to make room for it. */
  readonly onStart: () => void;
}

export interface ReschedulePane {
  /** The appointment being moved, as it was when the move began. */
  readonly appointment: WithId<Appointment> | undefined;
  /** What the appointment is held on now, which the draft opens on. Loading until the draft has opened. */
  readonly defaults: RescheduleDefaults;
  /** The move as far as it has been answered. */
  readonly draft: BookingDraft;
  /** Starts moving an appointment, opening the draft on it once its defaults are read. */
  readonly start: (appointment: WithId<Appointment>) => void;
  /** Ends the move without asking, emptying the draft and forgetting what its form reported. */
  readonly close: () => void;
}

/**
 * Holds the move of an appointment in the booking pane's place: which appointment, and the draft its
 * form answers.
 *
 * @param options - Whether a time may be typed, the guard, and what to do as a move starts.
 * @returns The move's state and actions.
 */
export function useReschedulePane(options: ReschedulePaneOptions): ReschedulePane {
  const { canBypassSchedulingRules, discard, onStart } = options;
  const { reset: resetDirty } = discard;
  const [appointment, setAppointment] = useState<WithId<Appointment>>();
  const defaults = useRescheduleDefaults(appointment);
  const draft = useBookingDraft({
    mode: 'reschedule',
    ignoreAppointment: appointment,
    ignoreAppointmentSchedules: defaults.heldSchedules,
    canBypassSchedulingRules,
  });
  const { reset: resetDraft } = draft;

  const [openedFor, setOpenedFor] = useState<string>();
  const opened = appointment !== undefined && openedFor === appointment.id;
  // A visit with no visit type can't be moved, so its form never shows.
  const openableId = appointment && defaults.service && !defaults.loading ? appointment.id : undefined;
  // Stabilized, so it reads the defaults the effect below opens on without rerunning when a reread
  // brings new ones.
  const openDraft = useStabilizedCallback((): void =>
    resetDraft({
      defaultServiceFacility: appointment && getAppointmentSite(appointment),
      defaultService: defaults.service,
      defaultSelections: defaults.selections,
      defaultStart: appointment && getOpeningDay(appointment),
    })
  );
  // The defaults come from reads, and `reset` can't run during render. Before paint, so the empty draft
  // is never shown.
  useLayoutEffect(() => {
    if (openableId && openableId !== openedFor) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- marks the draft opened with the reset
      setOpenedFor(openableId);
      openDraft();
    }
  }, [openableId, openedFor, openDraft]);

  const start = useCallback(
    (moving: WithId<Appointment>): void => {
      onStart();
      setAppointment(moving);
    },
    [onStart]
  );

  const close = useCallback((): void => {
    if (appointment) {
      setAppointment(undefined);
      setOpenedFor(undefined);
      resetDraft({});
      resetDirty();
    }
  }, [appointment, resetDraft, resetDirty]);

  // The form shows loading until the draft has opened, rather than its fields over the empty draft.
  const formDefaults = opened || defaults.error ? defaults : { ...defaults, loading: appointment !== undefined };

  return { appointment, defaults: formDefaults, draft, start, close };
}

/**
 * The day the time search opens on: the day the visit is on now.
 *
 * Floored at today, since a visit can only be moved forwards — opening the calendar on
 * the month a missed visit used to be in would point away from everything on offer.
 *
 * @param appointment - The appointment being moved.
 * @returns The day to open on.
 */
function getOpeningDay(appointment: Appointment): Date {
  const now = new Date();
  const start = appointment.start ? new Date(appointment.start) : undefined;
  return start && start > now ? start : now;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getAppointmentSite } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { useLayoutEffect, useState } from 'react';
import type { BookingDraft, BookingDraftOptions } from './useBookingDraft';
import { useBookingDraft } from './useBookingDraft';
import type { RescheduleDefaults } from './useRescheduleDefaults';
import { useRescheduleDefaults } from './useRescheduleDefaults';

export interface RescheduleDraftOptions extends Pick<BookingDraftOptions, 'searchRange' | 'canBypassSchedulingRules'> {
  /**
   * The appointment being moved, kept current. What it is held on is read once, off the copy given first, so a
   * newer copy leaves the draft's answers alone.
   */
  readonly appointment: WithId<Appointment>;
}

/** The draft of a move, and what it opened on, for {@link AppointmentRescheduleForm}. */
export interface RescheduleDraft {
  /** What the appointment was held on when the move began. Loading until the draft has opened on it. */
  readonly defaults: RescheduleDefaults;
  /** The move as far as it has been answered. */
  readonly draft: BookingDraft;
}

/**
 * Holds the move of an appointment: a draft opened on its site, visit type and actors once they are read. A visit
 * with no visit type, or one whose defaults could not be read, can't be moved, so its draft never opens.
 *
 * Without a `searchRange`, the time search opens on the day the visit is on, or today for one already past.
 *
 * @param options - The appointment, the days to search, and whether a time may be typed.
 * @returns The draft and the defaults it opened on.
 */
export function useRescheduleDraft(options: RescheduleDraftOptions): RescheduleDraft {
  const { appointment, searchRange, canBypassSchedulingRules } = options;
  const [movingFrom] = useState(appointment);
  const defaults = useRescheduleDefaults(movingFrom);
  const draft = useBookingDraft({
    mode: 'reschedule',
    ignoreAppointment: appointment,
    ignoreAppointmentSchedules: defaults.heldSchedules,
    searchRange,
    canBypassSchedulingRules,
  });
  const { reset } = draft;
  const opened = draft.resetCount > 0;
  const { loading, service, selections } = defaults;

  // The defaults arrive from reads, and a draft takes defaults only as it opens or is reset. Before paint, so the
  // fields never show over the empty draft.
  useLayoutEffect(() => {
    if (!opened && !loading && service) {
      reset({
        defaultServiceFacility: getAppointmentSite(movingFrom),
        defaultService: service,
        defaultSelections: selections,
        defaultStart: getOpeningDay(movingFrom),
      });
    }
  }, [opened, loading, service, selections, movingFrom, reset]);

  return { defaults: opened ? defaults : { ...defaults, loading: !defaults.error }, draft };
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

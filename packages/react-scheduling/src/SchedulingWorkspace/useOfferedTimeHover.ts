// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Appointment } from '@medplum/fhirtypes';
import { useCallback, useContext, useRef, useState } from 'react';
import { getAppointmentKey } from '../AppointmentFinder/AppointmentFinder.times';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { SLOT_DURATION_MINUTES } from '../CalendarBase/CalendarBase.utils';
import { useChanged } from '../hooks/useChanged';
import type { CalendarSelection } from '../types';
import { CalendarControlActive } from './CalendarControl';

// A click selects one row of the grid; a drag selects more.
const GRID_ROW_MS = SLOT_DURATION_MINUTES * 60 * 1000;

export interface OfferedTimeHover {
  /**
   * The offered time under the pointer, on the calendar's shading or among the form's times, to preview.
   * Undefined when it is the time already picked.
   */
  readonly previewedAppointment: Appointment | undefined;
  readonly hoverAppointment: (appointment: Appointment | undefined) => void;
  readonly hoverShading: (instant: Date | undefined) => void;
  /**
   * Takes a selection on the calendar. A click on the shading picks the offered time at the pointer's
   * minute, so a time starting between the grid's rows can be picked; any other selection picks at its
   * start, unless it is a whole day.
   */
  readonly selectInterval: (interval: CalendarSelection) => void;
}

/**
 * Follows a draft's offered time under the pointer, and lets a click on the calendar pick a time. The time
 * under the pointer is dropped while the draft's form is hidden (see {@link CalendarControlActive}).
 *
 * @param draft - The draft offering the times.
 * @returns The time to preview, and the handlers feeding it.
 */
export function useOfferedTimeHover(draft: BookingDraft): OfferedTimeHover {
  const { search, chosen, offeredAppointmentAt, pick, pickAt } = draft;
  const shown = useContext(CalendarControlActive);

  const [hovered, setHovered] = useState<Appointment>();
  // The pointer may not move to replace a time held across new results, which may no longer be offered, or
  // across the form hiding, which it left the shading to do.
  const offeredChanged = useChanged(search.timeResultsByDay);
  const shownChanged = useChanged(shown);
  if (hovered && (offeredChanged || shownChanged)) {
    setHovered(undefined);
  }
  // A click reports only the grid row it landed in, which can hold several offered times.
  const shadingMinute = useRef<Date>(undefined);

  const hoverShading = useCallback(
    (instant: Date | undefined): void => {
      shadingMinute.current = instant;
      setHovered(instant && offeredAppointmentAt(instant));
    },
    [offeredAppointmentAt]
  );

  const selectInterval = useCallback(
    (interval: CalendarSelection): void => {
      const minute = shadingMinute.current;
      const click = interval.end.getTime() - interval.start.getTime() <= GRID_ROW_MS;
      const clickInShading = minute && click && interval.start <= minute && minute < interval.end;
      const offered = clickInShading ? offeredAppointmentAt(minute) : undefined;
      if (offered) {
        pick(offered);
      } else if (!interval.allDay) {
        // A drag across rows picks at its start, as anywhere else on the grid, as does a click on the shading
        // with no offered time at its minute.
        pickAt(interval.start);
      }
    },
    [offeredAppointmentAt, pick, pickAt]
  );

  const isChosen = hovered && chosen && getAppointmentKey(hovered) === getAppointmentKey(chosen);
  return {
    previewedAppointment: isChosen ? undefined : hovered,
    hoverAppointment: setHovered,
    hoverShading,
    selectInterval,
  };
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import { useMantineTheme } from '@mantine/core';
import { getReferenceString } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { useCallback, useMemo, useRef, useState } from 'react';
import { getSelectedCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getAppointmentKey } from '../AppointmentFinder/AppointmentFinder.times';
import { floorToNow } from '../AppointmentFinder/useDaySearch';
import { getServiceOpenTime, mergeRanges } from '../availabilityShading';
import { getServiceColor } from '../colors';
import { useChanged } from '../hooks/useChanged';
import type { CalendarSelection, DateTimeRange } from '../types';
import type { BookingPane } from './useBookingPane';

// FullCalendar's default `slotDuration`, which the calendar keeps: a click selects one row.
const GRID_ROW_MS = 30 * 60 * 1000;

export interface BookingShading {
  /** Where the visit could go over the days on show. */
  readonly shading: readonly DateTimeRange[] | undefined;
  /** The visit type's color, the one its appointments are drawn in. */
  readonly shadingColor: MantineColor | undefined;
  /**
   * The offered time under the pointer, on the shading or among the form's times. Undefined when it is
   * the time already picked.
   */
  readonly hoveredAppointment: Appointment | undefined;
  readonly hoverAppointment: (appointment: Appointment | undefined) => void;
  readonly hoverShading: (instant: Date | undefined) => void;
  /**
   * Takes a click on the calendar. On the shading, it picks the offered time at the pointer's minute,
   * so a time starting between the grid's rows can be picked.
   */
  readonly selectInterval: (interval: CalendarSelection) => void;
}

/**
 * Shades the calendar where the booking pane's visit could go, and previews the offered time under
 * the pointer.
 *
 * With no one named, the shading is the visit type's hours. Once anyone is named, it is the times the
 * draft's search offers, and nothing while the ones named can't be searched.
 *
 * @param bookingPane - The booking pane, whose draft is shaded.
 * @param range - The days the calendar draws.
 * @returns The shading, the time to preview, and the handlers feeding them.
 */
export function useBookingShading(bookingPane: BookingPane, range: DateTimeRange | undefined): BookingShading {
  const theme = useMantineTheme();
  const { draft, selectInterval: selectPaneInterval } = bookingPane;
  // Blocking time isn't tied to the visit, so the Block Time tab shows neither.
  const shown = bookingPane.opened && bookingPane.tab === 'appointment';
  const { service, selections, search, chosen, offeredAppointmentAt, pickAt } = draft;

  const named = useMemo(() => getSelectedCandidates(selections).length > 0, [selections]);
  // While a search is out, the visit type's hours show: the most it can come back with.
  const offeredDays =
    named && !search.loadingFirstDays && !search.loadingMoreDays ? search.timeResultsByDay : undefined;

  const shading = useMemo(() => {
    if (!shown || !service || !range) {
      return undefined;
    }
    if (!offeredDays) {
      return getServiceOpenTime(service, { start: floorToNow(range.start), end: range.end });
    }
    return mergeRanges(
      offeredDays.flatMap((day) =>
        day.groups.flatMap((group) =>
          group.appointments.map((appointment) => ({
            start: new Date(appointment.start as string),
            end: new Date(appointment.end as string),
          }))
        )
      )
    );
  }, [shown, service, range, offeredDays]);

  const shadingColor = service && getServiceColor(theme, getReferenceString(service), service);

  const [hovered, setHovered] = useState<Appointment>();
  // A time held across new results could be one no longer offered, as the pointer may not move to replace it.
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
      // A drag picks at its start, as anywhere else on the grid.
      const click = interval.end.getTime() - interval.start.getTime() <= GRID_ROW_MS;
      if (minute && click && interval.start <= minute && minute < interval.end) {
        pickAt(minute);
      } else {
        selectPaneInterval(interval);
      }
    },
    [pickAt, selectPaneInterval]
  );

  const isChosen = hovered && chosen && getAppointmentKey(hovered) === getAppointmentKey(chosen);
  return {
    shading,
    shadingColor,
    hoveredAppointment: isChosen ? undefined : hovered,
    hoverAppointment: setHovered,
    hoverShading,
    selectInterval,
  };
}

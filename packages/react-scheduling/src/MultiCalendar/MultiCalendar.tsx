// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor, MantineThemeColors } from '@mantine/core';
import { useMantineTheme } from '@mantine/core';
import type { WithId } from '@medplum/core';
import type { Appointment, HealthcareServiceAvailableTime, Schedule, Slot } from '@medplum/fhirtypes';
import cx from 'clsx';
import type { ReactNode } from 'react';
import { forwardRef, useMemo } from 'react';
import { AppointmentEvent } from '../CalendarBase/AppointmentEvent';
import type { CalendarHandle, ExtendedEvent, FhirEventSource } from '../CalendarBase/CalendarBase';
import { CalendarBase } from '../CalendarBase/CalendarBase';
import { SlotEvent } from '../CalendarBase/SlotEvent';
import { getSchedulingColor, resolveThemeColor } from '../colors';
import type { CalendarRangeInfo, CalendarSelection, DateTimeRange } from '../types';
import classes from './MultiCalendar.module.css';

export type { CalendarHandle } from '../CalendarBase/CalendarBase';

export interface MultiCalendarSource {
  schedule?: WithId<Schedule>;
  slots: Slot[];
  appointments: Appointment[];
  color?: keyof MantineThemeColors;
  /** False draws the source's events as not clickable, whatever click handlers the calendar has. */
  interactive?: boolean;
  /**
   * Draws the source's appointments as not yet saved, such as a visit a form is about to book:
   * hatched and outlined, apart from any appointment stored as proposed.
   */
  draft?: boolean;
  /**
   * Draws the source's appointments as a time being looked at rather than picked, such as one under the
   * pointer: fainter, and with `draft` dashed too.
   */
  preview?: boolean;
  /** Names each of the source's appointments in place of its patient. */
  label?: string;
}

export interface MultiCalendarProps {
  sources: MultiCalendarSource[];
  onSelectInterval?: (slotInfo: CalendarSelection) => void;
  onSelectSlot?: (slot: Slot, schedule?: WithId<Schedule>) => void;
  onSelectAppointment?: (appointment: Appointment, schedule?: WithId<Schedule>) => void;
  onDoubleClickAppointment?: (appointment: Appointment, schedule?: WithId<Schedule>) => void;
  onRangeChange?: (range: DateTimeRange, info: CalendarRangeInfo) => void;
  selection?: DateTimeRange | null;
  selectedId?: string;
  className?: string;
  availableTime?: HealthcareServiceAvailableTime[];
  /**
   * Stretches of time shaded behind the events, such as when a visit could be booked. Drawn as given, so
   * the caller merges any that overlap. Events with shading behind them are narrowed, so some of it shows
   * beside them. Not drawn in month view. A new array redraws the shading, so keep the same one between
   * renders.
   *
   * With `onSelectInterval`, a click on an event goes to the shading behind it, selecting the grid row there,
   * and does nothing where there is none. Enter opens the event. So does a double click, but its first click
   * still selects any shading behind the event.
   */
  shading?: readonly DateTimeRange[];
  /** A Mantine theme color such as `teal` or `teal.3`, or any CSS color. Defaults to gray. */
  shadingColor?: MantineColor;
  /**
   * Called with the minute under the pointer, not snapped to the grid's rows, each time it changes while the
   * pointer is over `shading`, and with `undefined` once it is not. Shading behind an appointment or slot counts
   * only with `onSelectInterval`, when a click there selects it.
   */
  onHoverShading?: (instant: Date | undefined) => void;
  loading?: boolean;
  /** Placed at the start of the toolbar, before the navigation buttons. */
  toolbarStart?: ReactNode;
  /** Placed at the end of the toolbar, after the view toggle. */
  toolbarEnd?: ReactNode;
}

/**
 * A component that can display appointments and slots from several Schedules, with each
 * schedule's appointments color-coded. Slots are drawn in gray, whichever schedule holds them.
 *
 * If you pass a Schedule as an attribute of a source, it will be passed back
 * to event handlers alongside the interacted Appointment/Slot resources. It may also
 * specify a color override via a Extension
 * ("https://medplum.com/fhir/StructureDefinition/SchedulingColor").
 *
 * @param props - Component props
 * @param ref - Handle for paging the calendar
 * @returns A React Node with the Calendar UI in it
 */
export const MultiCalendar = forwardRef<CalendarHandle, MultiCalendarProps>(function MultiCalendar(props, ref) {
  const theme = useMantineTheme();

  const { sources, className, ...calendarBaseProps } = props;

  const eventSources = useMemo((): FhirEventSource[] => {
    return sources.map(({ draft, preview, ...source }, i) => {
      let colorName = source.color && Object.hasOwn(theme.colors, source.color) ? source.color : undefined;
      colorName ||= getSchedulingColor(source.schedule);

      // Convert color name into a concrete color value we can pass to FullCalendar, and a class
      // that styles can pick the color out by.
      const resolved = resolveThemeColor(theme, colorName, i);
      return {
        ...source,
        color: theme.colors[resolved][7],
        className: cx(`color-${resolved}`, { draft, preview }),
        // Saved events, then the draft, then the preview, so a time previewed from the shading beside an
        // appointment is drawn there, under the pointer.
        columnOrder: (draft ? 1 : 0) + (preview ? 2 : 0),
      };
    });
  }, [sources, theme]);

  // A weekend today has no column in Weekdays, so open on the whole week.
  const today = new Date().getDay();

  return (
    <CalendarBase
      ref={ref}
      eventSources={eventSources}
      nowIndicator
      className={cx(className, classes.wrapper)}
      {...calendarBaseProps}
      eventInnerClass={classes.eventInner}
      eventTimeClass={classes.eventTime}
      eventTitleClass={classes.eventTitle}
      availableTime={props.availableTime}
      eventContent={(info) => {
        const ext = info.event.extendedProps as ExtendedEvent;
        if (ext.type === 'appointment') {
          return <AppointmentEvent appointment={ext.appointment} label={ext.label} info={info} />;
        } else if (ext.type === 'slot') {
          return <SlotEvent slot={ext.slot} schedule={ext.schedule} info={info} />;
        } else {
          // `true` renders unknown event types via FullCalendar's default UI
          return true;
        }
      }}
      eventTimeFormat={{
        hour: 'numeric',
        minute: '2-digit',
        omitZeroMinute: true,
        meridiem: 'lowercase',
      }}
      initialView={today === 0 || today === 6 ? 'timeGridWeek' : 'timeGridWeekdays'}
    />
  );
});

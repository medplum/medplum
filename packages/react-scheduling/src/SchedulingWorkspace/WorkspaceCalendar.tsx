// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineThemeColors } from '@mantine/core';
import { ActionIcon, Indicator, Tooltip, VisuallyHidden } from '@mantine/core';
import { extractServiceTypeReferences } from '@medplum/core';
import type { Appointment, Slot } from '@medplum/fhirtypes';
import { IconCalendarPlus, IconFilter2Search } from '@tabler/icons-react';
import type { JSX, Ref } from 'react';
import { useId, useMemo } from 'react';
import type { CalendarHandle, MultiCalendarSource } from '../MultiCalendar/MultiCalendar';
import { MultiCalendar } from '../MultiCalendar/MultiCalendar';
import type { CalendarRangeInfo, CalendarSelection, DateTimeRange } from '../types';
import { useCalendarControls } from './CalendarControl';
import classes from './SchedulingWorkspace.module.css';

export interface WorkspaceCalendarProps {
  readonly calendarRef: Ref<CalendarHandle>;
  /** What is saved on the calendars on show. */
  readonly sources: MultiCalendarSource[];
  /** The color a service type's appointments are drawn in, by its HealthcareService's reference. */
  readonly serviceColor: (reference: string) => keyof MantineThemeColors;
  readonly loading: boolean;
  readonly onRangeChange: (range: DateTimeRange, info: CalendarRangeInfo) => void;
  /** Takes a click on the calendar while the pane on show takes none. */
  readonly onSelectInterval: (interval: CalendarSelection) => void;
  readonly onSelectAppointment: (appointment: Appointment) => void;
  readonly onSelectSlot: (slot: Slot) => void;
  /** The appointment or Slot open in the pane. */
  readonly selectedId: string | undefined;
  /** The id of the filters sidebar the toolbar's filter toggle opens. */
  readonly filtersId: string;
  readonly filtersOpen: boolean;
  /** How many filters apply, counted on the filter toggle. */
  readonly filterCount: number;
  readonly onToggleFilters: () => void;
  /** The id of the booking pane while it is on show. */
  readonly bookingId: string | undefined;
  readonly onToggleBooking: () => void;
}

/**
 * The workspace's calendar, with toggles for the filters sidebar and the booking pane at either end of
 * its toolbar. Draws what the pane on show controls: its drafts, shading, highlight and pinned appointment,
 * its clicks taking the place of `onSelectInterval`.
 * @param props - The React props.
 * @returns The calendar.
 */
export function WorkspaceCalendar(props: WorkspaceCalendarProps): JSX.Element {
  const { calendarRef, sources, serviceColor, filtersOpen, filterCount, bookingId } = props;
  const appliedFiltersId = useId();
  const controls = useCalendarControls();

  // Drawn from the copy pinned, in place of any loaded, so it stays where it is whatever calendars are on show.
  const { pinned, drafts } = controls;
  const savedSources = useMemo(
    () =>
      pinned
        ? [
            ...sources.map((source) => ({
              ...source,
              appointments: source.appointments.filter((appointment) => appointment.id !== pinned.id),
            })),
            getUnclickableSource(pinned, serviceColor),
          ]
        : sources,
    [sources, pinned, serviceColor]
  );
  // Kept apart from the saved sources, so moving the pointer doesn't filter and group them again. Not clickable:
  // there is nothing booked yet to open.
  const allSources = useMemo(
    () => [
      ...savedSources,
      ...(drafts ?? []).map(({ appointment, label, preview }): MultiCalendarSource => ({
        ...getUnclickableSource(appointment, serviceColor),
        label,
        draft: true,
        preview,
      })),
    ],
    [savedSources, drafts, serviceColor]
  );

  const bookingOpen = bookingId !== undefined;
  const bookingLabel = bookingOpen ? 'Hide Booking' : 'Show Booking';
  const filtersLabel = filtersOpen ? 'Hide Calendar Filters' : 'Show Calendar Filters';
  const appliedFiltersLabel = filterCount > 0 ? `${filterCount} Applied` : undefined;

  return (
    <MultiCalendar
      ref={calendarRef}
      className={classes.multiCalendar}
      sources={allSources}
      onRangeChange={props.onRangeChange}
      shading={controls.shading?.ranges}
      shadingColor={controls.shading?.color}
      onHoverShading={controls.shading?.onHover}
      toolbarStart={
        <>
          <Indicator disabled={!appliedFiltersLabel} color="blue" size={8} offset={5}>
            <Tooltip
              label={appliedFiltersLabel ? `${filtersLabel} · ${appliedFiltersLabel}` : filtersLabel}
              position="bottom"
              openDelay={500}
            >
              <ActionIcon
                className={classes.calendarsToggle}
                variant="default"
                size={32}
                radius="xl"
                c="dimmed"
                aria-label={filtersLabel}
                aria-expanded={filtersOpen}
                aria-controls={props.filtersId}
                aria-describedby={appliedFiltersLabel ? appliedFiltersId : undefined}
                onClick={props.onToggleFilters}
              >
                <IconFilter2Search size={16} />
              </ActionIcon>
            </Tooltip>
          </Indicator>
          {appliedFiltersLabel && <VisuallyHidden id={appliedFiltersId}>{appliedFiltersLabel}</VisuallyHidden>}
        </>
      }
      toolbarEnd={
        <Tooltip label={bookingLabel} position="bottom" openDelay={500}>
          <ActionIcon
            className={classes.calendarsToggle}
            variant="default"
            size={32}
            radius="xl"
            c="dimmed"
            aria-label={bookingLabel}
            aria-expanded={bookingOpen}
            aria-controls={bookingId}
            onClick={props.onToggleBooking}
          >
            <IconCalendarPlus size={16} />
          </ActionIcon>
        </Tooltip>
      }
      loading={props.loading}
      onSelectInterval={controls.clicks ?? props.onSelectInterval}
      onSelectAppointment={props.onSelectAppointment}
      onSelectSlot={props.onSelectSlot}
      selection={controls.highlight ?? null}
      selectedId={props.selectedId}
    />
  );
}

/**
 * Draws one appointment apart from the calendars on show, in its visit type's color, not clickable.
 * @param appointment - The appointment.
 * @param serviceColor - The color a visit type's appointments are drawn in, by its reference.
 * @returns The source.
 */
function getUnclickableSource(
  appointment: Appointment,
  serviceColor: (reference: string) => keyof MantineThemeColors
): MultiCalendarSource {
  const reference = extractServiceTypeReferences(appointment.serviceType)[0]?.reference;
  const color = reference ? serviceColor(reference) : 'gray';
  return { color, slots: [], appointments: [appointment], interactive: false };
}

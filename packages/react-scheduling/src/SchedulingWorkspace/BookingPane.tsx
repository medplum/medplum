// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { isDefined } from '@medplum/core';
import type { Appointment, Location } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useCallback, useContext, useMemo, useState } from 'react';
import type { AppointmentBookingFormProps } from '../AppointmentFinder/AppointmentBookingForm';
import { AppointmentBookingForm } from '../AppointmentFinder/AppointmentBookingForm';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import { formatZonedTime } from '../timezones';
import type { CalendarSelection, DateTimeRange } from '../types';
import type { CalendarDraft } from './CalendarControl';
import {
  CalendarClicks,
  CalendarControlActive,
  CalendarDrafts,
  CalendarFormFilters,
  CalendarShading,
} from './CalendarControl';
import type { CalendarFilterSite } from './CalendarFilters';
import { useBookingShading } from './useBookingShading';
import { useOfferedTimeHover } from './useOfferedTimeHover';

export interface BookingPaneProps extends Pick<
  AppointmentBookingFormProps,
  | 'procedureBinding'
  | 'diagnosisBinding'
  | 'mrnSystem'
  | 'commentMaxLength'
  | 'appointmentExtensions'
  | 'onDirtyChange'
  | 'onBooked'
> {
  /** The service facility the form opens on, read at mount, such as the filters' only one. */
  readonly defaultServiceFacility: CalendarFilterSite | undefined;
  /** The time clicked to open the pane, read at mount: a typed time starts on it, unless it is a whole day. */
  readonly openedOn: CalendarSelection | undefined;
  /** Whether a time may be typed rather than found. */
  readonly canBypassSchedulingRules: boolean | undefined;
  /** Called with a service facility picked in the form, and not when the form's is cleared. */
  readonly onPickServiceFacility: (serviceFacility: WithId<Location>) => void;
  /** The days the calendar draws, shaded where the visit could go. */
  readonly range: DateTimeRange | undefined;
  /** The period the calendar shows, naming the button that pages it on. */
  readonly period: DateTimeRange | undefined;
  /** Pages the calendar on, for more times. */
  readonly onNextRange: () => void;
}

/**
 * The Book Appointment tab: {@link AppointmentBookingForm}, opening on a fresh booking each time it mounts,
 * with the calendar narrowed to the form's facility, visit type and actors, shaded where its visit could
 * go, its chosen time drawn as a draft, and the offered time under the pointer previewed beside it. A
 * click on the calendar picks the offered time holding it.
 * @param props - The React props.
 * @returns The form and its calendar controls.
 */
export function BookingPane(props: BookingPaneProps): JSX.Element {
  const {
    defaultServiceFacility,
    openedOn,
    canBypassSchedulingRules,
    onPickServiceFacility,
    range,
    period,
    onNextRange,
    ...formProps
  } = props;
  // The days both drawn and in the view's period: a month view's grid reaches into the months
  // beside it, and a Weekdays view's period keeps the weekend its grid hides.
  const searchRange = useMemo(
    () =>
      range &&
      period && {
        start: new Date(Math.max(range.start.getTime(), period.start.getTime())),
        end: new Date(Math.min(range.end.getTime(), period.end.getTime())),
      },
    [range, period]
  );
  const draft = useBookingDraft({
    defaultServiceFacility,
    defaultDateTime: openedOn && !openedOn.allDay ? openedOn.start : undefined,
    canBypassSchedulingRules,
    allowRecurring: true,
    searchRange,
    onChangeServiceFacility: (serviceFacility) => {
      if (serviceFacility) {
        onPickServiceFacility(serviceFacility);
      }
    },
  });
  const { pickAt } = draft;
  // Hidden behind the Block Time tab, the pane drops the time under the pointer, which left to change tabs.
  const shown = useContext(CalendarControlActive);
  const [proposal, setProposal] = useState<Appointment>();
  const { shading, shadingColor } = useBookingShading({ draft, formShown: shown, range });

  const pickAtStart = useCallback(
    (interval: CalendarSelection): void => {
      if (!interval.allDay) {
        pickAt(interval.start);
      }
    },
    [pickAt]
  );
  const hover = useOfferedTimeHover({ draft, formShown: shown, onSelectInterval: pickAtStart });
  const { previewedAppointment } = hover;

  const drafts = useMemo(
    (): CalendarDraft[] =>
      [
        proposal && { appointment: proposal, label: 'Draft New Appointment' },
        previewedAppointment && {
          appointment: previewedAppointment,
          label: getPreviewLabel(previewedAppointment),
          preview: true,
        },
      ].filter(isDefined),
    [proposal, previewedAppointment]
  );

  return (
    <>
      <CalendarFormFilters
        serviceFacility={draft.serviceFacility}
        service={draft.service}
        selections={draft.selections}
      />
      <CalendarShading ranges={shading} color={shadingColor} onHover={hover.hoverShading} />
      <CalendarDrafts drafts={drafts} />
      <CalendarClicks onSelect={hover.selectInterval} />
      <AppointmentBookingForm
        {...formProps}
        draft={draft}
        nextRange={period && { label: getNextRangeLabel(period), onClick: onNextRange }}
        onChangeProposal={setProposal}
        onHoverAppointment={hover.hoverAppointment}
        highlightedAppointment={previewedAppointment}
      />
    </>
  );
}

/**
 * Labels a previewed time, time first, as a short visit's one line is cut off after a few words.
 * @param offered - The offered time being previewed.
 * @returns The label.
 */
function getPreviewLabel(offered: Appointment): string {
  return `${formatZonedTime(new Date(offered.start as string))} · Proposed`;
}

/**
 * Names the button paging the calendar on, by how many days it has on show.
 * @param period - The period on show, `end` exclusive.
 * @returns The button's label.
 */
function getNextRangeLabel(period: DateTimeRange): string {
  const days = Math.round((period.end.getTime() - period.start.getTime()) / (24 * 60 * 60 * 1000));
  if (days <= 1) {
    return 'Next day';
  }
  if (days < 5) {
    return `Next ${days} days`;
  }
  return days <= 7 ? 'Next week' : 'Next month';
}

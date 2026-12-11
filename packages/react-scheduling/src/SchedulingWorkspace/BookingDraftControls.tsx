// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { isDefined } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useContext, useMemo } from 'react';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { formatZonedTime } from '../timezones';
import type { DateTimeRange } from '../types';
import type { CalendarDraft } from './CalendarControl';
import {
  CalendarClicks,
  CalendarControlActive,
  CalendarDrafts,
  CalendarFormFilters,
  CalendarShading,
} from './CalendarControl';
import { useBookingShading } from './useBookingShading';
import type { OfferedTimeHover } from './useOfferedTimeHover';

export interface BookingDraftControlsProps {
  readonly draft: BookingDraft;
  /** The time under the pointer, shared with the draft's form. */
  readonly hover: OfferedTimeHover;
  /** The time drawn as the draft's, such as the one chosen. */
  readonly drawn: Appointment | undefined;
  /** Names the time drawn in place of its patient. */
  readonly label: string;
  /** The days the calendar draws, shaded where the visit could go. */
  readonly range: DateTimeRange | undefined;
}

/**
 * Puts a draft's form on the workspace's calendar: the calendar narrowed to its facility, visit type and
 * actors, shaded where its visit could go, the time it holds drawn as a draft, and the offered time under
 * the pointer previewed beside it. A click on the calendar picks a time. Renders nothing.
 * @param props - The React props.
 * @returns The calendar controls.
 */
export function BookingDraftControls(props: BookingDraftControlsProps): JSX.Element {
  const { draft, hover, drawn, label, range } = props;
  const shown = useContext(CalendarControlActive);
  const { shading, shadingColor } = useBookingShading({ draft, formShown: shown, range });
  const { previewedAppointment } = hover;

  const drafts = useMemo(
    (): CalendarDraft[] =>
      [
        drawn && { appointment: drawn, label },
        previewedAppointment && {
          appointment: previewedAppointment,
          // Time first, as a short visit's one line is cut off after a few words.
          label: `${formatZonedTime(new Date(previewedAppointment.start as string))} · Proposed`,
          preview: true,
        },
      ].filter(isDefined),
    [drawn, label, previewedAppointment]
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
    </>
  );
}

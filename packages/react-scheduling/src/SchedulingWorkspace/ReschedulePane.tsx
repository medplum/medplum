// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Stack, Text } from '@mantine/core';
import type { JSX } from 'react';
import type { AppointmentRescheduleFormProps } from '../AppointmentFinder/AppointmentRescheduleForm';
import { AppointmentRescheduleForm } from '../AppointmentFinder/AppointmentRescheduleForm';
import { useRescheduleDraft } from '../AppointmentFinder/useRescheduleDraft';
import type { DateTimeRange } from '../types';
import { BookingDraftControls } from './BookingDraftControls';
import { CalendarPinned } from './CalendarControl';
import { Detail } from './Detail';
import { PaneHeader } from './PaneHeader';
import classes from './SchedulingWorkspace.module.css';
import { formatWhen, getNextRangeLabel, getSearchRange, isSamePlacement } from './SchedulingWorkspace.utils';
import { useOfferedTimeHover } from './useOfferedTimeHover';

export interface ReschedulePaneProps extends Pick<
  AppointmentRescheduleFormProps,
  'appointment' | 'onDirtyChange' | 'onRescheduled'
> {
  /** Whether a time may be typed rather than found. */
  readonly canBypassSchedulingRules: boolean | undefined;
  /** The days the calendar draws, shaded where the visit could move to. */
  readonly range: DateTimeRange | undefined;
  /** The period the calendar shows, naming the button that pages it on. */
  readonly period: DateTimeRange | undefined;
  /** Pages the calendar on, for more times. */
  readonly onNextRange: () => void;
  /** Called when the close button is pressed, to close the pane and the appointment with it. */
  readonly onClose: () => void;
  /** Called when "Back to Appointment Details" is pressed. */
  readonly onBack: () => void;
}

/**
 * Moves a visit, in the booking pane's place: {@link AppointmentRescheduleForm} under a header, over a draft opened
 * on what the visit was held on as the pane mounted and searching the days the calendar shows, with a way back to
 * the visit's details. A newer copy of the visit leaves the draft as it is.
 * The calendar follows the form as it follows the booking form, but leaves the filters' facility alone, and
 * keeps the visit drawn where it is.
 * @param props - The React props.
 * @returns The pane's contents.
 */
export function ReschedulePane(props: ReschedulePaneProps): JSX.Element {
  const { appointment, canBypassSchedulingRules, range, period, onNextRange, onClose, onBack, ...formProps } = props;
  const { defaults, draft } = useRescheduleDraft({
    appointment,
    searchRange: getSearchRange(range, period),
    canBypassSchedulingRules,
  });
  const hover = useOfferedTimeHover(draft);
  const { chosen } = draft;
  const movingTo = chosen && !isSamePlacement(appointment, chosen) ? chosen : undefined;

  return (
    <>
      <CalendarPinned appointment={appointment} />
      {/* Until the draft opens on the visit, the calendar would follow an empty one. */}
      {draft.resetCount > 0 && (
        <BookingDraftControls draft={draft} hover={hover} drawn={movingTo} label="Moving to" range={range} />
      )}
      <PaneHeader title="Reschedule Appointment" closeLabel="Close appointment" onClose={onClose} />
      <div className={classes.paneTabPanel}>
        <AppointmentRescheduleForm
          {...formProps}
          appointment={appointment}
          defaults={defaults}
          draft={draft}
          nextRange={period && { label: getNextRangeLabel(period), onClick: onNextRange }}
          onHoverAppointment={hover.hoverAppointment}
          highlightedAppointment={hover.previewedAppointment}
          summary={
            <Stack gap="xs">
              <Detail label="Moving from" value={formatWhen(appointment)} />
              <Detail
                label="Moving to"
                value={
                  (movingTo && formatWhen(movingTo)) || (
                    <Text c="dimmed" inherit>
                      Pick a time
                    </Text>
                  )
                }
              />
            </Stack>
          }
        >
          <Button variant="default" onClick={onBack}>
            Back to Appointment Details
          </Button>
        </AppointmentRescheduleForm>
      </div>
    </>
  );
}

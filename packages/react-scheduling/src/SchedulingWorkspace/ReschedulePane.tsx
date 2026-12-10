// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button } from '@mantine/core';
import type { JSX } from 'react';
import type { AppointmentRescheduleFormProps } from '../AppointmentFinder/AppointmentRescheduleForm';
import { AppointmentRescheduleForm } from '../AppointmentFinder/AppointmentRescheduleForm';
import { PaneHeader } from './PaneHeader';
import classes from './SchedulingWorkspace.module.css';

export interface ReschedulePaneProps extends Pick<
  AppointmentRescheduleFormProps,
  'appointment' | 'canBypassSchedulingRules' | 'onDirtyChange' | 'onRescheduled'
> {
  /** Called when the close button is pressed, to close the pane and the appointment with it. */
  readonly onClose: () => void;
  /** Called when "Back to Appointment Details" is pressed. */
  readonly onBack: () => void;
}

/**
 * Moves a visit, in the booking pane's place: {@link AppointmentRescheduleForm} under a header, with a way
 * back to the visit's details.
 * @param props - The React props.
 * @returns The pane's contents.
 */
export function ReschedulePane(props: ReschedulePaneProps): JSX.Element {
  const { onClose, onBack, ...formProps } = props;
  return (
    <>
      <PaneHeader title="Reschedule Appointment" closeLabel="Close appointment" onClose={onClose} />
      <div className={classes.paneTabPanel}>
        <AppointmentRescheduleForm {...formProps}>
          <Button variant="default" onClick={onBack}>
            Back to Appointment Details
          </Button>
        </AppointmentRescheduleForm>
      </div>
    </>
  );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert } from '@mantine/core';
import type { WithId } from '@medplum/core';
import type { Appointment, Slot } from '@medplum/fhirtypes';
import { Document } from '@medplum/react';
import { useMedplum } from '@medplum/react-hooks';
import type { Meta } from '@storybook/react';
import type { JSX } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { useBookingPaneGuard } from '../SchedulingWorkspace/useBookingPaneGuard';
import { useReschedulePane } from '../SchedulingWorkspace/useReschedulePane';
import { withFindStub, withFixtures, withMockedDate, withRescheduleStub } from '../stories/decorators';
import {
  ExamRoomBSchedule,
  ImagingBenchFixtures,
  RiveraImagingAppointment,
  RiveraImagingHeldSlots,
  SchedulingFixtures,
} from '../stories/scheduling';
import { addDays, startOfDay } from './AppointmentFinder.times';
import type { AppointmentReschedule } from './AppointmentRescheduleForm';
import { AppointmentRescheduleForm } from './AppointmentRescheduleForm';

const STORY_FIXTURES = [
  ...SchedulingFixtures,
  ...ImagingBenchFixtures,
  ...RiveraImagingHeldSlots,
  RiveraImagingAppointment,
];

/** Times of its own, so moving the pending visit does not release the booked one's. */
const PendingHeldSlots: WithId<Slot>[] = RiveraImagingHeldSlots.map((slot) => ({
  ...slot,
  id: `${slot.id}-pending`,
  status: 'busy-tentative',
}));

/** A visit nobody has confirmed yet, which holds its time tentatively. */
const PendingAppointment: WithId<Appointment> = {
  ...RiveraImagingAppointment,
  id: 'appt-rivera-imaging-tue-pending',
  status: 'pending',
  slot: PendingHeldSlots.map((slot) => ({ reference: `Slot/${slot.id}` })),
};

export default {
  title: 'Medplum/AppointmentRescheduleForm',
  component: AppointmentRescheduleForm,
  decorators: [withRescheduleStub(), withFindStub(), withFixtures(STORY_FIXTURES), withMockedDate],
} as Meta;

/**
 * Moving a booked visit, mounted the way the workspace mounts it: over the draft
 * `useReschedulePane` opens on the visit, with a callback for once it moves.
 *
 * It opens on what the visit is held on now — "Ultrasound Imaging" with Dr. Rivera,
 * Ultrasound 1 and Exam Room A — read off the Slots the appointment holds rather than
 * off its participants, since a participant does not say which of an actor's schedules
 * the visit sits on. The visit type is shown rather than offered: `$reschedule` will not
 * change what a visit is, only when it is and who holds it.
 *
 * Two things to try:
 *
 * - **Reassign.** Swap Exam Room A for Exam Room B, leaving everyone else, and find a
 *   time. The visit's own hour is offered again: `$find` is told to ignore this
 *   appointment, so the Slots it is holding do not block the move. Without that, the
 *   same hour in a different room could never be found — Dr. Rivera is busy then, with
 *   the very visit being moved.
 * - **Reschedule.** Change nothing and pick another day.
 *
 * Nothing else about the visit is asked for. The patient, the status, the visit type and
 * anything clinical on it stay as they are, because `$reschedule` writes the time, the
 * actors, and nothing more.
 *
 * @returns The story.
 */
export const Basic = (): JSX.Element => {
  const [appointment, setAppointment] = useState<WithId<Appointment>>(RiveraImagingAppointment);

  return (
    <Document>
      <RescheduleStory appointment={appointment} onRescheduled={reportReschedule(setAppointment)} />
    </Document>
  );
};

/**
 * The same form over a visit still waiting to be confirmed.
 *
 * A `pending` visit holds its time tentatively, and moving it keeps that: the Slots it
 * takes at the new time are `busy-tentative`, as the ones it gave up were.
 *
 * @returns The story.
 */
export const PendingVisit = (): JSX.Element => {
  const [appointment, setAppointment] = useState<WithId<Appointment>>(PendingAppointment);

  return (
    <Document>
      <RescheduleStory appointment={appointment} onRescheduled={reportReschedule(setAppointment)} />
    </Document>
  );
};
PendingVisit.decorators = [withFixtures([...PendingHeldSlots, PendingAppointment])];

/**
 * A visit with nothing free to move to.
 *
 * "No times are available for this selection" — the same dead end a booking reaches,
 * and the visit stays where it is.
 *
 * @returns The story.
 */
export const NoAvailability = (): JSX.Element => (
  <Document>
    <RescheduleStory appointment={RiveraImagingAppointment} onRescheduled={() => undefined} />
  </Document>
);
NoAvailability.decorators = [withFindStub({ empty: true })];

/**
 * Stands in for the host, which is the only thing a story has to supply.
 * @param setAppointment - Puts the moved visit back on screen, as a host's own data would.
 * @returns The callback.
 */
function reportReschedule(
  setAppointment: (appointment: WithId<Appointment>) => void
): (reschedule: AppointmentReschedule) => void {
  return (reschedule) => {
    const [moved] = reschedule.appointments;
    console.info('Rescheduled', moved.id, `onto ${reschedule.slots.length} slot(s)`);
    setAppointment(moved);
  };
}

interface RescheduleStoryProps {
  readonly appointment: WithId<Appointment>;
  readonly canBypassSchedulingRules?: boolean;
  readonly onRescheduled: (reschedule: AppointmentReschedule) => void;
}

/**
 * Mounts the form the way the workspace does, over the draft `useReschedulePane` opens on the visit, with the
 * search covering the week from the day the visit is on.
 * @param props - The visit, whether a time may be typed, and what to do once it moves.
 * @returns The form, once the move has started.
 */
function RescheduleStory(props: RescheduleStoryProps): JSX.Element | null {
  const { appointment, canBypassSchedulingRules, onRescheduled } = props;
  const day = startOfDay(new Date(appointment.start as string)).getTime();
  const searchRange = useMemo(() => ({ start: new Date(day), end: addDays(new Date(day), 7) }), [day]);
  const discard = useBookingPaneGuard();
  const reschedule = useReschedulePane({ searchRange, canBypassSchedulingRules, discard, onStart: makeRoom });
  const { start } = reschedule;
  useEffect(() => {
    start(appointment);
  }, [start, appointment]);
  return reschedule.appointment ? (
    <AppointmentRescheduleForm
      appointment={appointment}
      defaults={reschedule.defaults}
      draft={reschedule.draft}
      onRescheduled={onRescheduled}
    />
  ) : null;
}

// Nothing to make room for outside the workspace.
const makeRoom = (): void => undefined;

/**
 * Manual moves can overlap occupied time while keeping the stored appointment length.
 * @returns The manual override story.
 */
export const ManualOverride = (): JSX.Element => {
  const medplum = useMedplum();
  const [appointment, setAppointment] = useState<WithId<Appointment>>();
  const [written, setWritten] = useState<AppointmentReschedule>();
  // Read back for `meta.versionId`, which the manual write's `ifMatch` needs.
  useEffect(() => {
    medplum.readResource('Appointment', RiveraImagingAppointment.id).then(setAppointment).catch(console.error);
  }, [medplum]);
  return (
    <Document>
      {written && (
        <Alert color="green" title="Appointment rescheduled" mb="md">
          Same appointment: {written.appointments[0].id}. Reserved {written.slots.length} replacement slots. Start:{' '}
          {written.appointments[0].start}. End: {written.appointments[0].end}.
        </Alert>
      )}
      {appointment && (
        <RescheduleStory
          appointment={appointment}
          canBypassSchedulingRules
          onRescheduled={(result) => {
            setAppointment(result.appointments[0]);
            setWritten(result);
          }}
        />
      )}
    </Document>
  );
};
const ManualConflictSlot: Slot = {
  resourceType: 'Slot',
  id: 'manual-reschedule-conflict',
  schedule: { reference: `Schedule/${ExamRoomBSchedule.id}` },
  status: 'busy',
  start: RiveraImagingAppointment.start as string,
  end: RiveraImagingAppointment.end as string,
};
// Replace Exam Room A with B and enter May 5 at 13:00 Eastern to reassign into this occupied time.
ManualOverride.decorators = [withFixtures([ManualConflictSlot]), withFindStub({ empty: true })];

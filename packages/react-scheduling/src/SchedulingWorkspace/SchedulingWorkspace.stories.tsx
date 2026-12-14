// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { showNotification } from '@mantine/notifications';
import { SchedulingColorURI } from '@medplum/core';
import type { Appointment, HealthcareService } from '@medplum/fhirtypes';
import type { Meta } from '@storybook/react';
import { IconCalendarCancel, IconCalendarCheck, IconCalendarEvent } from '@tabler/icons-react';
import type { JSX } from 'react';
import {
  withBookStub,
  withCancelStub,
  withConfirmStub,
  withFindStub,
  withFixtures,
  withMockedDate,
  withRescheduleStub,
  withValueSets,
} from '../stories/decorators';
import { CancellationReasonValueSets } from '../stories/mockValueSet';
import {
  AppointmentPatientFixtures,
  AuthorizationValueSets,
  CalendarWeekFixtures,
  DIAGNOSIS_VALUE_SET,
  ImagingBenchFixtures,
  inViewerTimezone,
  MainClinic,
  PatientFixtures,
  PROCEDURE_VALUE_SET,
  SchedulingFixtures,
  TelehealthService,
} from '../stories/scheduling';
import type { SchedulingWorkspaceProps } from './SchedulingWorkspace';
import { SchedulingWorkspace } from './SchedulingWorkspace';

/**
 * The clinic as the fixtures keep it: Dr. Rivera in Eastern time, Dr. Okafor in Central.
 *
 * `ImagingBenchFixtures` adds four more providers who declare no zone and hold no
 * appointments. They are here to be *named* rather than watched — a booking form
 * asking for "either of these, and any of those" needs a pool to draw from, and two
 * providers is not one. Their calendars come up empty, which is what deselecting is for.
 */
const ELSEWHERE_FIXTURES = [
  ...SchedulingFixtures,
  ...ImagingBenchFixtures,
  ...CalendarWeekFixtures,
  ...PatientFixtures,
  ...AppointmentPatientFixtures,
];

/**
 * The same clinic, moved onto whatever clock the reader is on, with Telehealth Consult naming the
 * color it is drawn in and its weekday hours, 8:00 to 18:00. The hours are wider than the 9:00 to 17:00
 * the `$find` stub offers times in, so the shading visibly narrows once someone is named.
 */
const LOCAL_FIXTURES = inViewerTimezone(ELSEWHERE_FIXTURES).map((resource) =>
  resource.resourceType === 'HealthcareService' && resource.id === TelehealthService.id
    ? ({
        ...resource,
        extension: [...(resource.extension ?? []), { url: SchedulingColorURI, valueString: 'grape' }],
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
            availableStartTime: '08:00:00',
            availableEndTime: '18:00:00',
          },
        ],
      } satisfies HealthcareService)
    : resource
);

// Fixtures are per story rather than shared here: the two stories differ in nothing but
// the zones theirs declare, and a set installed for both would decide that for both.
export default {
  title: 'Medplum/SchedulingWorkspace',
  component: SchedulingWorkspace,
  decorators: [
    withBookStub(),
    withCancelStub(),
    withConfirmStub(),
    withRescheduleStub(),
    // Cancellation reasons, plus the code value sets for visit types that ask for codes.
    withValueSets({ ...CancellationReasonValueSets, ...AuthorizationValueSets }),
    withFindStub(),
    withMockedDate,
  ],
  parameters: {
    // Default seeding includes a lot of cluttering Slot resources for Dr. Alice Smith; skip it.
    skipDefaultSeeding: true,
  },
} as Meta;

/**
 * `CalendarWeekFixtures` gives providers, devices, and rooms booked and free time
 * across the week `MockDateWrapper` pins "today" to (Mon May 4 2020), so selecting
 * a few Providers/Devices/Rooms rows shows real events on the calendar.
 *
 * The booking form is open on the right, with its times beside it; the filters are behind the
 * toggle at the toolbar's left. Choose "Ultrasound Imaging", then Dr. Maya Rivera: the search
 * covers the days the calendar shows, and "Next week" under the times pages both on. Pick a
 * time, or click inside one on the grid, name a patient ("Jordan"), and book — the appointment
 * opens in the pane and appears on the calendar without a reload, because the booking
 * announces what it wrote and the calendar is listening.
 * The toast naming the visit is this story's, raised from `onBooked`: the workspace reports
 * what was booked and leaves how to say so to whatever is hosting it.
 *
 * Picking a time draws the visit it would book as a draft, hatched and outlined.
 *
 * While booking, the calendar shades where the visit could go, in its visit type's color. Choose
 * **Telehealth Consult**: its hours, 8:00 to 18:00 on weekdays from "now" on, are shaded. Name
 * Dr. Olivia Brown and the shading narrows to the times the search offers, 9:00 to 17:00. Move the pointer
 * across the shading: the time under it is drawn as a fainter, dashed draft, and its button lights up among
 * the form's times. Telehealth visits run 20 minutes, so 9:20 and 9:40 start inside a grid row; clicking
 * the shading picks the time at the pointer's minute. Hovering a time in the form's list previews it on the
 * calendar too. Ultrasound Imaging sets no hours, so it shades nothing until someone is named.
 *
 * Clicking a booked appointment instead — the Tuesday and Wednesday imaging visits, or
 * anything booked from the form — opens its details in the same pane the booking form
 * uses, closing the form; closing the details closes the pane, and clicking open time or the
 * toolbar's toggle puts the form back. A form holding answers on either tab asks first, the
 * way the configuration workspace does.
 * "Cancel Appointment" turns the pane over to a page asking what the visit is being
 * called off for; a reason has to be searched for and picked before it can be confirmed,
 * and "Back to Appointment Details" leaves without touching the visit. Confirming runs it through
 * `Appointment/:id/$cancel`: the pane lands back on the details, now describing a
 * cancelled appointment, showing the reason and with no button left on it, and the event
 * beside it is drawn as cancelled without a reload, because the cancellation announces
 * what it wrote the way booking does.
 *
 * Thursday's infusion on Dr. Chen's calendar (select **Providers → Dr. Wei Chen**) is booked
 * for a visit type asking for procedure codes, diagnosis codes, and a medical necessity
 * attestation, so its details offer all three for editing beside the patient. Booking
 * **Infusion Therapy** from the form asks for the same three.
 *
 * The details offer to move the visit. "Reschedule" opens the form that finds it another time in
 * the booking pane's place, on the visit type and the actors it is held on — for Tuesday's
 * imaging visit, Dr. Rivera, Ultrasound 1 and Exam Room A. Swap the room and its own hour is
 * offered again, since the search is told to ignore the visit being moved. Move it and the
 * details reopen, with the calendar on its new day.
 *
 * Blocked time opens in that pane too: click Exam Room A's "Blocked" block on Thursday to
 * see whose time it holds, when, and why. "Edit" moves it or changes its notes, and
 * "Delete" takes it off the calendar.
 *
 * The imaging visits on Monday, Tuesday and Wednesday record **Uro Associates - Main Clinic**
 * as their site, so their details name it as the service facility. The telehealth visits
 * record none, and their details leave the line out.
 *
 * Eliana Garcia's Tuesday telehealth visit with Dr. Brown is the second of three, weekly, and is
 * marked as recurring; page a week back or forward for the first and third.
 *
 * Appointments are colored by visit type. Telehealth Consult names its color, grape, on its
 * HealthcareService; the others are given one picked from their reference.
 *
 * Monday morning's visits ended before the pinned "now" (12:05 that day), so they are drawn
 * faded: an imaging visit that was seen, and a telehealth visit the patient missed.
 *
 * Everything here is kept on your own clock, so no time names a zone and nothing is
 * said under the calendar. `From A Different Timezone` is the same clinic scheduled
 * somewhere else.
 *
 * Set **appointmentCommentMaxLength** under Controls to cap the notes: the booking form and the
 * details' "Edit" count them against it and take no more. At 50, Tuesday's imaging visit has
 * notes within the cap, and Thursday's infusion has notes already past it, which have to be
 * shortened before its details can be saved.
 *
 * @param args - The props set from the Controls panel.
 * @returns The story.
 */
export const Basic = (args: WorkspaceProps): JSX.Element => <Workspace defaultServiceFacility={MainClinic} {...args} />;
Basic.decorators = [withFixtures(LOCAL_FIXTURES)];
Basic.argTypes = {
  appointmentCommentMaxLength: { control: { type: 'number', min: 1 } },
};
// The workspace's other props are inferred from it too, but this story passes none of them on.
Basic.parameters = { controls: { include: ['appointmentCommentMaxLength'] } };

/**
 * The same workspace when the calendars are not kept on the viewer's clock.
 *
 * Dr. Rivera is scheduled in Eastern time and Dr. Okafor in Central. The line under
 * the grid names the clock it is drawn on — yours — whenever a calendar on show is
 * kept in another. Deselect both providers and the line goes, because the rooms and
 * devices never declared a zone.
 *
 * Tuesday's imaging visit is held in Eastern time and Wednesday's in Central, and each says so:
 * hover either, or click it for its details, and its times are told on its own clock and
 * labelled ET or CT, though the grid still draws it where it falls on yours.
 *
 * In the booking form, choose Ultrasound Imaging and Dr. Maya Rivera.
 * The times are Rivera's Eastern hours, labelled ET, and the form writes the same zone
 * on the one it keeps.
 *
 * A reader on Eastern time is the exception this cannot stage: the calendars are then
 * on their clock after all, and the story reads like `Basic`.
 *
 * @returns The story.
 */
export const FromADifferentTimezone = (): JSX.Element => <Workspace defaultServiceFacility={MainClinic} />;
FromADifferentTimezone.decorators = [withFixtures(ELSEWHERE_FIXTURES)];

/**
 * The workspace when the host lets a user enter a time of their own.
 *
 * Everything in `Basic` still works: a time picked from the search is booked through
 * `$book`, which checks it. What this changes is the form's **Date & Time** field, which
 * becomes editable, with the visit's length under it, whose **Change** link opens a
 * **Custom duration (minutes)** field, for placing a visit the rules would refuse. A time
 * picked from the search fills both; editing either off it makes it a typed time. The field's
 * reset button puts back the length it opened on and closes it.
 *
 * Close the booking pane with its toolbar toggle and click open time: **Date & Time** starts
 * out on the time clicked, unless that time has passed or a whole day was picked in month view.
 * A time typed or clicked that the search offers, at its length, is taken as that offered time:
 * it shows selected in the list and books through `$book`, until its start or length changes.
 *
 * To see a time the search doesn't offer: choose **Ultrasound Imaging** and **Dr. Maya Rivera**,
 * then type one, such as a time after her last one that day, 9:07 when times fall on the half
 * hour, or a Saturday. Any day is checked, not only the ones listed. A line appears under the
 * fields:
 *
 * > Not one of the times offered. Booking it overrides the scheduling rules.
 *
 * This story's search doesn't account for booked visits or blocked time, so a time on its grid
 * counts as offered, clash or not, and is booked through `$book` with no warning. Type the
 * clashes below off the grid to see them.
 *
 * To see a clash: find Dr. Maya Rivera's booked imaging visit for Miles Cooper on the Tuesday.
 * In the booking form, choose **Ultrasound Imaging** and **Dr. Maya Rivera**, then type that
 * Tuesday and *a few minutes after the visit on the calendar starts* into **Date & Time** —
 * read it off the event rather than copying a time from here, since the fixtures are kept on
 * your own clock. A line appears under the fields:
 *
 * > Overlaps an existing appointment on Dr. Maya Rivera's schedule
 *
 * It names the calendar, not the patient on it. **It does not stop you booking**: the
 * point is to show what you are sitting on top of, not to refuse. Book it and a second
 * visit appears over the first.
 *
 * Blocked time reads differently. Name **Exam Room A** as the room, which is closed
 * Thursday for equipment maintenance, and type a time inside it, off the grid:
 *
 * > Overlaps blocked time on Exam Room A's schedule
 *
 * Nothing warns while the fields are incomplete, and the warning is taken down the
 * moment any of them changes, because what was looked up was about a different time.
 *
 * Two things happen out of sight. A typed time the search doesn't offer is written directly as
 * a transaction rather than through `$book`, which would refuse it, and the appointment it writes
 * carries a `SchedulingUnvalidatedBooking` extension — the only durable record that
 * the rules were not applied to it.
 *
 * @returns The story.
 */
export const BypassSchedulingRules = (): JSX.Element => (
  <Workspace defaultServiceFacility={MainClinic} canBypassSchedulingRules />
);
BypassSchedulingRules.decorators = [withFixtures(LOCAL_FIXTURES)];

/**
 * The workspace as a host opens it on one site, such as the facility a user launched
 * scheduling from.
 *
 * The host passes a reference to the Location, and the Service facility filter starts on **Uro Associates
 * - Satellite**: only the calendars held there are listed, only the appointments recording the
 * satellite are drawn, such as Dr. Brown's telehealth visit with Priya Shah on Thursday, and the
 * visit types on offer are the ones the satellite holds. The booking form starts on the satellite
 * too, which is the site the booked appointment records.
 *
 * It is only where the filter starts. Open the filters, take the pill off and choose the main clinic to see its
 * calendars instead, or add the main clinic beside it to see both sites' calendars.
 *
 * @returns The story.
 */
export const AtASite = (): JSX.Element => (
  <Workspace defaultServiceFacility={{ reference: 'Location/satellite-clinic' }} />
);
AtASite.decorators = [withFixtures(LOCAL_FIXTURES)];

/**
 * The workspace as a host opens it without naming a site.
 *
 * Every calendar is held somewhere, so nothing is listed or searched for until a service facility
 * is chosen, and the visit type filter waits on it. The booking form asks for the site first too.
 *
 * @returns The story.
 */
export const NoSiteChosen = (): JSX.Element => <Workspace />;
NoSiteChosen.decorators = [withFixtures(LOCAL_FIXTURES)];

interface WorkspaceProps {
  readonly canBypassSchedulingRules?: boolean;
  readonly defaultServiceFacility?: SchedulingWorkspaceProps['defaultServiceFacility'];
  readonly appointmentCommentMaxLength?: number;
}

/**
 * Fills the viewport under the package banner, which is 72px.
 * @param props - Whether the story lets a time be typed, the site it starts on, and the cap on notes.
 * @returns The workspace as a host would mount it.
 */
function Workspace(props: WorkspaceProps): JSX.Element {
  // The workspace fills whatever it is given, so the story hands it the rest of the
  // viewport rather than a fixed height: the calendar and the booking pane both scroll
  // inside it, and a short host makes each of them look cramped for reasons of its own.
  return (
    <div style={{ height: 'calc(100vh - 72px)', padding: '1em', boxSizing: 'border-box' }}>
      <SchedulingWorkspace
        canBypassSchedulingRules={props.canBypassSchedulingRules}
        defaultServiceFacility={props.defaultServiceFacility}
        appointmentCommentMaxLength={props.appointmentCommentMaxLength}
        procedureBinding={PROCEDURE_VALUE_SET}
        diagnosisBinding={DIAGNOSIS_VALUE_SET}
        onBooked={({ appointments }) => {
          // A series reports every occurrence, in the order they fall.
          const [first] = appointments;
          const series = appointments.length > 1;
          showNotification({
            color: 'green',
            icon: <IconCalendarCheck size={18} />,
            title: series ? `${appointments.length} appointments booked` : 'Appointment booked',
            message: series ? `${describeBooking(first)} · weekly` : describeBooking(first),
          });
        }}
        onCancelled={(appointment) => {
          showNotification({
            color: 'red',
            icon: <IconCalendarCancel size={18} />,
            title: 'Appointment cancelled',
            message: describeBooking(appointment),
          });
        }}
        onRescheduled={({ appointments: [appointment] }) => {
          showNotification({
            color: 'blue',
            icon: <IconCalendarEvent size={18} />,
            title: 'Appointment rescheduled',
            message: describeBooking(appointment),
          });
        }}
      />
    </div>
  );
}

/**
 * Names the visit that was booked, for the notification announcing it.
 * @param appointment - The appointment `$book` wrote.
 * @returns Who it is for and when, as far as each is known.
 */
function describeBooking(appointment: Appointment): string {
  const patient = (appointment.participant ?? []).find((participant) =>
    participant.actor?.reference?.startsWith('Patient/')
  );
  const when = appointment.start
    ? new Date(appointment.start).toLocaleString(undefined, {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : undefined;
  return [patient?.actor?.display, when].filter(Boolean).join(' · ');
}

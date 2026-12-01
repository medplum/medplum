// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { showNotification } from '@mantine/notifications';
import { getReferenceString, SchedulingColorURI } from '@medplum/core';
import type { Appointment, HealthcareServiceAvailableTime } from '@medplum/fhirtypes';
import type { Meta } from '@storybook/react';
import { IconCalendarCancel, IconCalendarCheck, IconCalendarEvent } from '@tabler/icons-react';
import type { JSX } from 'react';
import { riverside, SHADING_WORKSPACE_FIXTURES } from '../stories/availabilityShading';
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
  PatientFixtures,
  PROCEDURE_VALUE_SET,
  SchedulingFixtures,
  TelehealthService,
} from '../stories/scheduling';
import type { SchedulingWorkspaceProps } from './SchedulingWorkspace';
import { SchedulingWorkspace } from './SchedulingWorkspace';

// Prototype: the hours a visit type that sets none is given here, so the booking pane and a reschedule
// have open time to shade. Most of these fixtures predate the shading and say when nothing is offered.
const CLINIC_HOURS: HealthcareServiceAvailableTime[] = [
  { daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
];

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
].map((resource) =>
  resource.resourceType === 'HealthcareService' && !resource.availableTime?.length
    ? { ...resource, availableTime: CLINIC_HOURS }
    : resource
);

/**
 * The same clinic, moved onto whatever clock the reader is on, with Telehealth Consult naming the
 * color it is drawn in.
 */
const LOCAL_FIXTURES = inViewerTimezone(ELSEWHERE_FIXTURES).map((resource) =>
  resource.resourceType === 'HealthcareService' && resource.id === TelehealthService.id
    ? {
        ...resource,
        extension: [...(resource.extension ?? []), { url: SchedulingColorURI, valueString: 'grape' }],
      }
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
    // Offers the times the shading draws: inside each calendar's hours, clear of what is held on it.
    withFindStub({ respectAvailability: true }),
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
 * Click — or drag over — open time on the grid and the booking form opens on the right,
 * headed with the day clicked. Choose "Ultrasound Imaging", then Dr. Maya Rivera, then
 * "Find a time": the search opens on that day rather than today, and the pane widens to
 * lay the times beside the form. Pick one, name a patient ("Jordan"), and book — the
 * pane closes and the appointment appears on the calendar without a reload, because the
 * booking announces what it wrote and the calendar is listening. The toast naming the
 * visit is this story's, raised from `onBooked`: the workspace reports what was booked
 * and leaves how to say so to whatever is hosting it.
 *
 * The grid highlights the time clicked. Picking a time in the search draws the visit it
 * would book as a draft, hatched and outlined, and it stays drawn while other days are
 * searched.
 * Hovering open time marks nothing — a whole-column tint cannot say which time is under
 * the pointer. The calendar never moves itself to keep either in sight; page to a week
 * they are on and they are there.
 *
 * Clicking another time with the form part-filled keeps the answers and moves the time
 * search to the day clicked; a day the search already covers is left as it is.
 *
 * Clicking a booked appointment instead — the Tuesday and Wednesday imaging visits, or
 * anything booked from the form — opens its details in the same pane the booking form
 * uses, closing the form if one was open; clicking open time again puts the form back.
 * A form holding answers on either tab asks first, the way the configuration workspace
 * does; closing it with the ✕ does not.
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
 * The same drawer offers to move the visit. "Reschedule" swaps the details for the form
 * that finds it another time, opened on the visit type and the actors it is held on —
 * for Tuesday's imaging visit, Dr. Rivera, Ultrasound 1 and Exam Room A. Swap the room
 * and find a time and its own hour is offered again, since the search is told to ignore
 * the visit being moved. Move it and the drawer goes back to the details, with the event
 * redrawn at its new time behind them.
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
export const Basic = (args: WorkspaceProps): JSX.Element => <Workspace {...args} />;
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
 * Click open time, choose Ultrasound Imaging and Dr. Maya Rivera, then Find a time.
 * The times are Rivera's Eastern hours, labelled ET, and the form writes the same zone
 * on the one it keeps.
 *
 * A reader on Eastern time is the exception this cannot stage: the calendars are then
 * on their clock after all, and the story reads like `Basic`.
 *
 * @returns The story.
 */
export const FromADifferentTimezone = (): JSX.Element => <Workspace />;
FromADifferentTimezone.decorators = [withFixtures(ELSEWHERE_FIXTURES)];

/**
 * The workspace when the host lets a user enter a time of their own.
 *
 * Everything in `Basic` still works: a time picked from the search is booked through
 * `$book`, which checks it. What this changes is the form's **Date & Time** field, which
 * becomes editable, with the visit's length under it, whose **Change** link opens a
 * **Custom duration (minutes)** field, for placing a visit the rules would refuse. A time
 * picked from the search fills both; editing either makes it a typed time. The field's reset
 * button puts back the length it opened on and closes it.
 *
 * **Date & Time** starts out on the time clicked to open the form, unless that time has
 * passed or a whole day was picked in month view.
 *
 * To see a clash: select **Providers → Dr. Maya Rivera**, and find her booked imaging
 * visit for Miles Cooper on the Tuesday. Click any open time to open the form, choose
 * **Ultrasound Imaging** and **Dr. Maya Rivera**, then type that Tuesday and *the time
 * the visit on the calendar starts* into **Date & Time** — read it off the event rather
 * than copying a time from here, since the fixtures are kept on your own clock. A line
 * appears under the fields:
 *
 * > Overlaps an existing appointment on Dr. Maya Rivera's schedule
 *
 * It names the calendar, not the patient on it. **It does not stop you booking**: the
 * point is to show what you are sitting on top of, not to refuse. Book it and a second
 * visit appears over the first.
 *
 * Blocked time reads differently. Select **Rooms → Exam Room A**, which is closed
 * Thursday for equipment maintenance, and type a time inside it:
 *
 * > Overlaps blocked time on Exam Room A's schedule
 *
 * Nothing warns while the fields are incomplete, and the warning is taken down the
 * moment any of them changes, because what was looked up was about a different time.
 *
 * Two things happen out of sight. A typed time is written directly as a transaction
 * rather than through `$book`, which would refuse it, and the appointment it writes
 * carries a `SchedulingUnvalidatedBooking` extension — the only durable record that
 * the rules were not applied to it.
 *
 * @returns The story.
 */
export const BypassSchedulingRules = (): JSX.Element => <Workspace canBypassSchedulingRules />;
BypassSchedulingRules.decorators = [withFixtures(LOCAL_FIXTURES)];

// The site the Find and Book story's workspace is on, for its `$find` stub: the prototype's availability
// windows are scoped to a site, which a real `$find` request does not carry.
let findAndBookSite: string | undefined = getReferenceString(riverside);

/**
 * A prototype of booking from the form rather than from the grid, on the made-up clinic the availability
 * shading stories use, in the week `MockDateWrapper` pins "today" to (Mon May 4 2020, just after noon).
 *
 * The workspace has two panes, at most one open, and the open one drives the calendar. The booking pane,
 * on the right, is for finding a time and booking it. It is open from the start, on Riverside Clinic,
 * with the time search beside it saying what it still needs. The filters pane, on the left, is for
 * browsing what is booked, as on main. Each has a toggle at its end of the toolbar. Opening one closes
 * the other, and closing the booking pane clears its answers, asking first if there are any. The site is
 * the one answer the panes share: the filters pane can hold several sites and several visit types, and
 * the booking form starts on the first of its sites. With both closed, the filters pane's answers hold.
 *
 * The filters pane shades no availability: that is the booking pane's. A click on the calendar while
 * browsing opens the booking pane on what the filters were showing. Open the filters pane, choose the
 * "Follow-up" visit type, hide Dr. Dalton, and click Tuesday morning: the form opens on Riverside and
 * Follow-up, asking for any one of the providers left on show, with the time clicked picked if it is
 * offered. All that is left is the patient.
 *
 * Choose "New Patient": the calendar shades, in the visit type's color, every stretch in which at least
 * one provider at Riverside is free to take one. Hover a block to see who. Click one with nobody named
 * yet: where a single provider is free the form names them and picks the time, as on Wednesday morning
 * for "Procedures", and where several are a note says to choose one. Name Dr. Alvarez and the
 * shading narrows to their open time, the calendar to their appointments, and time cards appear. Add
 * Dr. Bennett to the same row for either of them; "Add another provider" asks for both at once, and
 * shades only the time they share.
 *
 * Hover a time and the visit it would book is drawn on the calendar, moving as the pointer does. Click
 * one and it stays, as the draft. "Next week" under the cards pages the calendar and the cards together.
 *
 * The shading works the other way round too. Moving the pointer over a shaded block draws the offered
 * time under it and marks that time among the cards, and a click picks it. It follows the pointer to the
 * visit type's own start times rather than the grid's half hours: try "Injections" with Dr. Chen, whose
 * 20 minute visits start every 10.
 *
 * While a visit type is chosen, the pointer goes through the appointments to the shading behind them, as
 * one provider's appointment is no bar to booking another provider then. Hovering one draws the offered
 * time over it, and clicking picks it. A double click opens one, after asking about any answers the form holds.
 *
 * Moving a visit works the same way. Open an appointment and choose Reschedule: its form takes the
 * booking pane's place, with the time search beside it, and drives the calendar. The visit stays drawn
 * where it is, as it was, and its own time counts as open. Name Dr. Alvarez, then hover and click the
 * shading as when booking: the time picked is drawn as the draft, marked "Moving to", and both times are
 * listed above the form. Leaving with a new time or provider picked asks first. Once moved, the visit's
 * details open again and the calendar pages to its new day.
 *
 * @returns The story.
 */
export const FindAndBook = (): JSX.Element => (
  <Workspace
    defaultServiceFacility={riverside}
    onChangeServiceFacility={(site) => {
      findAndBookSite = site && getReferenceString(site);
    }}
  />
);
FindAndBook.decorators = [
  withFindStub({ respectAvailability: true, getServiceFacility: () => findAndBookSite }),
  withFixtures(SHADING_WORKSPACE_FIXTURES),
];

/**
 * The workspace as a host opens it on one site, such as the facility a user launched
 * scheduling from.
 *
 * The host passes a reference to the Location, and the Service facility filter starts on **Uro Associates
 * - Satellite**: only the calendars held there are listed, only the appointments recording the
 * satellite are drawn, such as Dr. Brown's telehealth visit with Priya Shah on Thursday, and the
 * visit types on offer are the ones the satellite holds. Click open time and the booking form starts on the
 * satellite too, which is the site the booked appointment records.
 *
 * It is only where the filter starts. Take the pill off and every calendar and appointment comes
 * back.
 *
 * @returns The story.
 */
export const AtASite = (): JSX.Element => (
  <Workspace defaultServiceFacility={{ reference: 'Location/satellite-clinic' }} />
);
AtASite.decorators = [withFixtures(LOCAL_FIXTURES)];

interface WorkspaceProps {
  readonly canBypassSchedulingRules?: boolean;
  readonly defaultServiceFacility?: SchedulingWorkspaceProps['defaultServiceFacility'];
  readonly onChangeServiceFacility?: SchedulingWorkspaceProps['onChangeServiceFacility'];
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
        onChangeServiceFacility={props.onChangeServiceFacility}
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

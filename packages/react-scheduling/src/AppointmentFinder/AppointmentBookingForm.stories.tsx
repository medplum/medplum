// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, List, Stack, Text } from '@mantine/core';
import { Document } from '@medplum/react';
import type { Meta } from '@storybook/react';
import type { JSX } from 'react';
import { useState } from 'react';
import { withBookStub, withFindStub, withFixtures, withMockedDate, withValueSets } from '../stories/decorators';
import {
  AuthorizationFixtures,
  AuthorizationValueSets,
  DIAGNOSIS_VALUE_SET,
  ImagingBenchFixtures,
  InfusionService,
  IronInfusionService,
  MainClinic,
  MRN_SYSTEM,
  PatientFixtures,
  PROCEDURE_VALUE_SET,
  SchedulingFixtures,
  SubClinicProviderFixtures,
  SurgeryService,
  SurgicalFixtures,
  UltrasoundImagingService,
} from '../stories/scheduling';
import type { DateTimeRange } from '../types';
import type { AppointmentBooking } from './AppointmentBookingForm';
import { AppointmentBookingForm } from './AppointmentBookingForm';
import { addDays, startOfDay } from './AppointmentFinder.times';

const STORY_FIXTURES = [
  ...SchedulingFixtures,
  ...ImagingBenchFixtures,
  ...SurgicalFixtures,
  ...AuthorizationFixtures,
  ...SubClinicProviderFixtures,
  ...PatientFixtures,
];

/**
 * Stands in for the host, which is the only thing a story has to supply.
 * @param booking - What the form wrote.
 */
function reportBooking(booking: AppointmentBooking): void {
  console.info(
    'Booked',
    booking.appointments.map((appointment) => appointment.id),
    `over ${booking.slots.length} slot(s)`
  );
}

// A story's own decorators add to these rather than replacing them, so `$find` is
// stubbed per story: two stubs would both install, and which one answered would be
// an accident of effect ordering.
export default {
  title: 'Medplum/AppointmentBookingForm',
  component: AppointmentBookingForm,
  decorators: [withBookStub(), withValueSets(AuthorizationValueSets), withFixtures(STORY_FIXTURES), withMockedDate],
} as Meta;

/**
 * The whole form, mounted the way a host with no configuration mounts it:
 * `onBooked` and nothing else.
 *
 * With no site handed in, the form asks for a service facility before anything else. Choose
 * "Uro Associates - Main Clinic", then "Ultrasound Imaging", and the three role fields search against it: it is
 * held on practitioners, rooms and devices, and any one of them is enough. So
 * "Find a time" stays unusable until a provider, room or device is named, and says so.
 *
 * Change a resource with a time already picked and the time goes — it was found for
 * resources that no longer stand — while the search stays open and re-runs, so the
 * replacement is one click away.
 *
 * Name a patient and "Book appointment" writes the visit. Two patients here are
 * called Jordan Reyes, which is what the birth date and medical record number under
 * each name are for.
 * @returns The story.
 */
export const Basic = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm onBooked={reportBooking} />
  </Document>
);
Basic.decorators = [withFindStub()];

/**
 * The form as a host with a calendar of its own mounts it: the time search always open beside
 * the form, over the week the host has on show.
 *
 * `finderAlwaysOpen` takes the place of "Find a time". Until a visit type and a provider, room
 * or device are chosen, the column says what is still needed, and picking a time leaves it open.
 *
 * `searchRange` takes the place of the date picker. The story hands it this week, Sunday to
 * Saturday, and the days of it already gone are not searched. Paging is the host's, through
 * `onNextRange`.
 * @returns The story.
 */
export const AlwaysOpenFinder = (): JSX.Element => {
  const [week, setWeek] = useState<DateTimeRange>(() => {
    const today = startOfDay(new Date());
    const sunday = addDays(today, -today.getDay());
    return { start: sunday, end: addDays(sunday, 7) };
  });

  return (
    <Document width={900}>
      <AppointmentBookingForm
        defaultServiceFacility={MainClinic}
        finderAlwaysOpen
        searchRange={week}
        nextRangeLabel="Next week"
        onNextRange={() => setWeek({ start: week.end, end: addDays(week.end, 7) })}
        onBooked={reportBooking}
      />
    </Document>
  );
};
AlwaysOpenFinder.decorators = [withFindStub()];

/**
 * A project whose identifiers carry no `type`, so nothing on an identifier says
 * which one is the medical record number.
 *
 * `mrnSystem` is what names it. Search "Sam" and the number appears under the
 * name; drop the prop and the same patient lists by name and birth date alone.
 * @returns The story.
 */
export const UntypedMedicalRecordNumbers = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm defaultServiceFacility={MainClinic} mrnSystem={MRN_SYSTEM} onBooked={reportBooking} />
  </Document>
);
UntypedMedicalRecordNumbers.decorators = [withFindStub()];

/**
 * A visit that needs a whole team free at once: a surgeon, an anesthesiologist
 * and an operating room.
 *
 * The two directions read differently. A second name in the *same* row is an
 * alternative, so either surgeon will do and the times widen; a second *row* is
 * another person the visit needs, and `$find` intersects their schedules, so the
 * times narrow.
 * @returns The story.
 */
export const SurgicalTeam = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm
      defaultService={SurgeryService}
      defaultServiceFacility={MainClinic}
      onBooked={reportBooking}
    />
  </Document>
);
SurgicalTeam.decorators = [withFindStub()];

/**
 * A visit type the practice designated as requiring prior authorization.
 *
 * "Infusion Therapy" carries `requires-procedure`, `requires-diagnosis` and
 * `requires-medical-necessity` on `HealthcareService.eligibility`, so the booking form asks for a
 * procedure code, a diagnosis code, and the medical necessity attestation, after the patient.
 * "Book appointment" stays unusable until all three are answered.
 *
 * Each is a requirement of its own, so a practice designates the ones it needs. See
 * {@link PartialAuthRequired} for a visit type that names a subset.
 *
 * Both code fields take a code typed over the top as well as one their value set offered, so a
 * practice is never blocked on a code its terminology has not got. Switch the visit type to
 * "Ultrasound Imaging" and the fields go, since only designated visit types are asked, which is
 * what keeps a first visit bookable for a patient with no diagnosis on file.
 * @returns The story.
 */
export const AuthRequired = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm
      defaultService={InfusionService}
      defaultServiceFacility={MainClinic}
      procedureBinding={PROCEDURE_VALUE_SET}
      diagnosisBinding={DIAGNOSIS_VALUE_SET}
      onBooked={reportBooking}
    />
  </Document>
);
AuthRequired.decorators = [withFindStub()];

/**
 * A visit type naming one requirement rather than all three.
 *
 * "Iron Infusion" carries `requires-diagnosis` alone, so the form asks for the diagnosis code and
 * nothing else, and books on that. This is the shape a practice reaches for when the rest is
 * already known: a procedure code set on the `HealthcareService` and applied to every appointment
 * of that type has no business being asked for again at booking.
 *
 * Switch between it and "Infusion Therapy" to see the fields follow the visit type.
 * @returns The story.
 */
export const PartialAuthRequired = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm
      defaultService={IronInfusionService}
      defaultServiceFacility={MainClinic}
      procedureBinding={PROCEDURE_VALUE_SET}
      diagnosisBinding={DIAGNOSIS_VALUE_SET}
      onBooked={reportBooking}
    />
  </Document>
);
PartialAuthRequired.decorators = [withFindStub()];

/**
 * The same visit type, pointed at value sets the project never imported.
 *
 * A terminology gap degrades rather than stopping the booking: both fields say "Suggestions
 * unavailable" and go on taking what a scheduler types, so these visit types stay bookable. The
 * codes captured are then whatever was typed, with no system on them, which is the argument for
 * importing the two value sets before go-live rather than a reason the form waits for it.
 * @returns The story.
 */
export const AuthRequiredMissingValueSets = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm
      defaultService={InfusionService}
      defaultServiceFacility={MainClinic}
      procedureBinding={PROCEDURE_VALUE_SET}
      diagnosisBinding={DIAGNOSIS_VALUE_SET}
      onBooked={reportBooking}
    />
  </Document>
);
AuthRequiredMissingValueSets.decorators = [withFindStub(), withValueSets({})];

/**
 * A fully configured visit type with nothing free.
 *
 * "No times for this selection" is a different dead end from a role field that finds
 * nobody, and the form says which.
 * @returns The story.
 */
export const NoAvailability = (): JSX.Element => (
  <Document>
    <AppointmentBookingForm defaultServiceFacility={MainClinic} onBooked={reportBooking} />
  </Document>
);
NoAvailability.decorators = [withFindStub({ empty: true })];

/**
 * The site filter, which is asymmetric by role and reads as a bug until it is seen
 * deliberately.
 *
 * On the main clinic's second floor sit both Exam Room B and Dr. Ama Osei's only
 * practitioner role. Booking at the clinic, the room field offers Exam Room B — a
 * room is sited by walking `partOf` — while the provider field leaves Dr. Osei out,
 * since a provider is sited only by a role naming the site exactly.
 *
 * The rule lives in the schedule search, not in this component.
 * @returns The story.
 */
export const SiteAsymmetryByRole = (): JSX.Element => (
  <Document>
    <Stack gap="md">
      <Alert color="blue" title="Booking at Uro Associates - Main Clinic">
        <Text size="sm">Both sit on the clinic's second floor, one floor inside the site being booked at:</Text>
        <List size="sm" mt="xs">
          <List.Item>
            <b>Exam Room B</b> is offered in the Room field.
          </List.Item>
          <List.Item>
            <b>Dr. Ama Osei</b> is left out of the Provider field, whose only role names the floor rather than the
            clinic.
          </List.Item>
        </List>
      </Alert>
      <AppointmentBookingForm
        defaultServiceFacility={MainClinic}
        defaultService={UltrasoundImagingService}
        onBooked={reportBooking}
      />
    </Stack>
  </Document>
);
SiteAsymmetryByRole.decorators = [withFindStub()];

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { createReference, getReferenceString, SchedulingUnvalidatedBookingURI } from '@medplum/core';
import type { Appointment, Bundle, Extension, Slot } from '@medplum/fhirtypes';
import type { MockClient } from '@medplum/mock';
import type { JSX } from 'react';
import type { MockInstance } from 'vitest';
import { installBookStub } from '../stories/mockBook';
import { installFindStub } from '../stories/mockFind';
import {
  DrOkaforPractitioner,
  DrOkaforSchedule,
  DrRiveraSchedule,
  ElderJordanPatient,
  MainClinic,
  UltrasoundImagingService,
} from '../stories/scheduling';
import { installAutocompleteTimers, settleAutocomplete } from '../test-utils/asyncAutocomplete';
import {
  bookButton,
  chooseActor,
  chooseFirstOfferedTime,
  chooseImagingService,
  choosePatient,
  chooseRepeat,
  chosenTimeField,
  clickBook,
  durationEditorButton,
  durationField,
  field,
  fillBooking,
  MONDAY_MORNING,
  openDurationEditor,
  patientDetail,
  setupBookingClient,
  typedTimeField,
  typeDuration,
} from '../test-utils/bookingForm';
import type { BookingFormTestProps } from '../test-utils/formsWithDraft';
import { BookingFormWithDraft } from '../test-utils/formsWithDraft';
import { act, fireEvent, renderWithMedplum, screen, within } from '../test-utils/render';
import type { AppointmentBooking } from './AppointmentBookingForm';
import { createActorRequirement, MAX_ACTOR_COMBINATIONS } from './AppointmentFinder.schedules';
import { formatZonedDateTimeInput, getDurationMinutes } from './AppointmentFinder.times';

installAutocompleteTimers();

/** Every mount needs one, and it is the only prop a host must supply. */
const onBooked = vi.fn();

function setup(medplum: MockClient, props?: Partial<BookingFormTestProps>): void {
  const element: JSX.Element = (
    <BookingFormWithDraft onBooked={onBooked} defaultServiceFacility={MainClinic} {...props} />
  );
  renderWithMedplum(element, medplum);
}

/**
 * What the booking reported writing.
 * @returns The booking `onBooked` was handed.
 */
function reportedBooking(): AppointmentBooking {
  const [booking] = onBooked.mock.calls[0] as [AppointmentBooking];
  return booking;
}

/**
 * How many times `$book` was posted.
 *
 * Counted off the URL rather than off the spy: the stub standing in for the
 * server writes the appointment and its slots through the same `post`.
 *
 * @param post - The spy standing in front of the client's `post`.
 * @returns The number of bookings written.
 */
function bookCount(post: MockInstance<MedplumClient['post']>): number {
  return post.mock.calls.filter(([url]) => String(url).includes('$book')).length;
}

/**
 * The offered times shown as chosen.
 * @returns Their buttons.
 */
function pressedTimeButtons(): HTMLElement[] {
  return screen
    .getAllByTestId(/^slot-group-/)
    .flatMap((group) => within(group).getAllByRole('button'))
    .filter((button) => button.getAttribute('data-variant') === 'filled');
}

/** Two weeks of a series, as `$book` would write them. */
const TWO_WEEKS = ['week-1', 'week-2'].map((id): Appointment => ({
  resourceType: 'Appointment',
  id,
  status: 'booked',
  participant: [],
}));

function bookedBundle(appointments: Appointment[]): Bundle {
  return {
    resourceType: 'Bundle',
    type: 'transaction-response',
    entry: appointments.map((resource) => ({ resource })),
  };
}

describe('AppointmentBookingForm', () => {
  let medplum: MockClient;
  let restoreFind: () => void;
  let restoreBook: () => void;

  beforeEach(async () => {
    vi.setSystemTime(MONDAY_MORNING);
    onBooked.mockClear();
    onBooked.mockResolvedValue(undefined);
    medplum = await setupBookingClient();
    restoreFind = installFindStub(medplum);
    restoreBook = installBookStub(medplum);
  });

  afterEach(() => {
    restoreBook();
    restoreFind();
  });

  describe('Mounting the booking form', () => {
    test('Books with nothing supplied but the booking callback', async () => {
      // The zero-configuration case: one prop, every field offered, and a booking
      // written without the host issuing a request of its own.
      setup(medplum);
      expect(field(/patient/i)).toBeInTheDocument();

      await fillBooking();
      await clickBook();

      expect(onBooked).toHaveBeenCalledTimes(1);
      const booking = reportedBooking();
      expect(booking.appointments[0].id).toBeDefined();
      expect(booking.appointments[0].status).toBe('booked');
      // Still reported for hosts written before series, until they have moved off it.
      expect(booking.appointment).toBe(booking.appointments[0]);
      expect(booking.slots.length).toBeGreaterThan(0);
    });
  });

  describe('Booking the appointment', () => {
    test('Persists the booking and reports what was written', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup(medplum);
      await fillBooking();
      await clickBook();

      expect(String(post.mock.calls[0][0])).toContain('Appointment/$book');
      const booking = reportedBooking();
      expect(booking.appointments[0].resourceType).toBe('Appointment');
      expect(booking.slots.every((slot) => slot.resourceType === 'Slot')).toBe(true);
    });

    test('Announces the appointment and every slot it reserved', async () => {
      const notify = vi.spyOn(medplum, 'notifyResourceModified');
      setup(medplum);
      await fillBooking();
      await clickBook();

      // `$book` is a custom operation, so nothing else invalidates the caches a
      // host's own calendar reads from.
      const announced = notify.mock.calls.map(([event]) => event.resourceType);
      expect(announced).toContain('Appointment');
      expect(announced).toContain('Slot');
    });

    test('Reports and announces every appointment of a booked series', async () => {
      // `$book` answers a recurring series with one appointment per occurrence.
      vi.spyOn(medplum, 'post').mockResolvedValue(bookedBundle(TWO_WEEKS));
      const notify = vi.spyOn(medplum, 'notifyResourceModified');
      setup(medplum, { allowRecurring: true });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 2 weeks');
      await chooseFirstOfferedTime();
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      await clickBook();

      expect(onBooked).toHaveBeenCalledWith(expect.objectContaining({ appointments: TWO_WEEKS }));
      expect(notify.mock.calls.map(([event]) => event.id)).toStrictEqual(['week-1', 'week-2']);
      expect(screen.queryByText(/\$book returned/)).not.toBeInTheDocument();
    });

    test('Books a series a week apart through the story stub', async () => {
      // The stories book through this stub, so a series has to come back whole from it.
      setup(medplum, { allowRecurring: true });
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseRepeat('Once a week for 2 weeks');
      await chooseFirstOfferedTime();
      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      await clickBook();

      const [first, second] = reportedBooking().appointments;
      expect(Date.parse(second.start as string) - Date.parse(first.start as string)).toBe(7 * 24 * 60 * 60 * 1000);
    });

    test('Reports a booking the host callback threw over as written', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onBooked.mockRejectedValueOnce(new Error('Calendar refresh failed'));
      const post = vi.spyOn(medplum, 'post');
      setup(medplum);
      await fillBooking();
      await clickBook();

      // The appointment exists by the time `onBooked` runs, so what the host does
      // with it afterwards is not the booking failing. Painting the refusal here
      // would show an error over a time that was taken, and invite a second click.
      expect(bookCount(post)).toBe(1);
      expect(screen.queryByText('Calendar refresh failed')).not.toBeInTheDocument();
      expect(bookButton()).toBeDisabled();
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
    });

    test('Writes a booking once, however many times the button is clicked', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup(medplum);
      await fillBooking();
      await clickBook();

      // Every answer stays on screen, because a refusal needs them; the button is
      // what keeps that from booking the same time a second time.
      expect(bookButton()).toBeDisabled();
      await clickBook();
      expect(bookCount(post)).toBe(1);
    });

    test('Shows a refused booking and keeps every answer', async () => {
      vi.spyOn(medplum, 'post').mockRejectedValue(new Error('Slot is no longer available'));
      setup(medplum);
      await fillBooking();
      const time = (chosenTimeField() as HTMLInputElement).value;
      await clickBook();

      expect(await screen.findByText('Slot is no longer available')).toBeInTheDocument();
      // A refusal is usually somebody else taking the time, and the next attempt
      // is one field away.
      expect(chosenTimeField()?.value).toBe(time);
      expect(screen.getByText('Jordan Reyes')).toBeInTheDocument();
      expect(onBooked).not.toHaveBeenCalled();
    });
  });

  /** Answers everything but the time. */
  async function fillWithoutTime(): Promise<void> {
    await chooseImagingService();
    await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
    await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
  }

  async function typeTime(dateTime: string, minutes: string): Promise<void> {
    fireEvent.change(typedTimeField(), { target: { value: dateTime } });
    await typeDuration(minutes);
  }

  describe('When the host permits a typed time', () => {
    test('Offers nothing to type without the prop', async () => {
      setup(medplum);
      await fillWithoutTime();

      // The times on offer are there; the way past them is not.
      expect(durationEditorButton()).not.toBeInTheDocument();
    });

    test('Fills the fields from a searched time, and books an edit of it as a typed time', async () => {
      const executeBatch = vi
        .spyOn(medplum, 'executeBatch')
        .mockResolvedValue({ resourceType: 'Bundle', type: 'transaction-response', entry: [] });
      setup(medplum, { canBypassSchedulingRules: true });
      // No visit type, no length to show yet.
      expect(screen.queryByText(/min visit/i)).not.toBeInTheDocument();
      await fillWithoutTime();
      expect(typedTimeField()).toHaveValue('');
      await chooseFirstOfferedTime();
      const picked = typedTimeField().value;
      expect(picked).not.toBe('');
      expect(durationField()).toBeNull();
      await openDurationEditor();
      let duration = durationField() as HTMLInputElement;
      expect(duration).toHaveValue('30');
      // Selected as it opens, so typing replaces the length rather than adding to it.
      expect(duration).toHaveFocus();
      expect([duration.selectionStart, duration.selectionEnd]).toEqual([0, 2]);
      // Backspaced to empty, it stays empty, rather than bringing back the length it was cleared of.
      fireEvent.change(duration, { target: { value: '3' } });
      fireEvent.change(duration, { target: { value: '' } });
      expect(duration).toHaveValue('');
      expect(bookButton()).toBeDisabled();

      // Reset puts back the length it opened on and closes the field, keeping the time.
      fireEvent.change(duration, { target: { value: '45' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Reset to 30 min' }));
      });
      expect(durationField()).toBeNull();
      expect(typedTimeField()).toHaveAccessibleDescription(/^30 min visit · Change/);
      expect(typedTimeField()).toHaveValue(picked);

      await openDurationEditor();
      duration = durationField() as HTMLInputElement;
      fireEvent.change(duration, { target: { value: '45' } });
      await clickBook();

      const appointment = executeBatch.mock.calls[0][0].entry?.at(-1)?.resource as Appointment;
      expect(typedTimeField()).toHaveValue(picked);
      expect(getDurationMinutes(appointment)).toBe(45);
    });

    test('Drops a searched time once its field is emptied', async () => {
      setup(medplum, { canBypassSchedulingRules: true });
      await fillBooking();
      expect(bookButton()).toBeEnabled();
      fireEvent.change(typedTimeField(), { target: { value: '' } });
      expect(bookButton()).toBeDisabled();
    });

    test('Writes a typed time directly, never through $book', async () => {
      const executeBatch = vi
        .spyOn(medplum, 'executeBatch')
        .mockResolvedValue({ resourceType: 'Bundle', type: 'transaction-response', entry: [] });
      const post = vi.spyOn(medplum, 'post');
      setup(medplum, { canBypassSchedulingRules: true });
      await fillWithoutTime();
      await typeTime('2026-08-17T14:07', '45');
      await clickBook();

      // `$book` would refuse this: nothing checked the time, and 14:07 for 45 minutes
      // fits neither the alignment grid nor the configured length.
      expect(bookCount(post)).toBe(0);
      expect(executeBatch).toHaveBeenCalledTimes(1);
    });

    test('Says a typed time off the times offered overrides the scheduling rules', async () => {
      setup(medplum, { canBypassSchedulingRules: true });
      await fillWithoutTime();
      await typeTime('2026-08-17T14:07', '45');
      await settleAutocomplete();

      expect(
        screen.getByText('Not one of the times offered. Booking it overrides the scheduling rules.')
      ).toBeInTheDocument();
    });

    test('Still books a searched time through $book', async () => {
      const executeBatch = vi.spyOn(medplum, 'executeBatch');
      const post = vi.spyOn(medplum, 'post');
      setup(medplum, { canBypassSchedulingRules: true });
      await fillBooking();
      await clickBook();

      // Permission to type a time is not a reason to stop checking the ones offered:
      // `$book` validates, stamps capacity, and is safe against a concurrent booking.
      expect(bookCount(post)).toBe(1);
      expect(executeBatch).not.toHaveBeenCalled();
    });

    test('Shows a typed time as the time offered only while its length matches', async () => {
      const executeBatch = vi.spyOn(medplum, 'executeBatch');
      const post = vi.spyOn(medplum, 'post');
      setup(medplum, { canBypassSchedulingRules: true });
      await fillWithoutTime();
      await chooseFirstOfferedTime();
      await typeDuration('45');
      await settleAutocomplete();
      expect(pressedTimeButtons()).toHaveLength(0);

      await typeDuration('30');
      await settleAutocomplete();
      expect(pressedTimeButtons()).toHaveLength(1);
      await clickBook();
      expect(bookCount(post)).toBe(1);
      expect(executeBatch).not.toHaveBeenCalled();
    });

    test('Cannot book while the typed time is incomplete', async () => {
      setup(medplum, { canBypassSchedulingRules: true });
      await fillWithoutTime();
      await typeTime('', '45');

      expect(bookButton()).toBeDisabled();
    });

    describe('With either of two providers in one row', () => {
      async function fillWithEitherProvider(): Promise<void> {
        await chooseImagingService();
        await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
        await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');
        await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      }

      test('Holds a typed time on the first of them only', async () => {
        const executeBatch = vi
          .spyOn(medplum, 'executeBatch')
          .mockResolvedValue({ resourceType: 'Bundle', type: 'transaction-response', entry: [] });
        setup(medplum, { canBypassSchedulingRules: true });
        await fillWithEitherProvider();
        await typeTime('2026-08-17T14:07', '45');
        await clickBook();

        const resources = executeBatch.mock.calls[0][0].entry?.map((entry) => entry.resource) ?? [];
        const slots = resources.filter((resource): resource is Slot => resource?.resourceType === 'Slot');
        const appointment = resources.find((resource) => resource?.resourceType === 'Appointment') as Appointment;
        expect(slots.map((slot) => slot.schedule.reference)).toStrictEqual([getReferenceString(DrRiveraSchedule)]);
        expect(appointment.participant.map((participant) => participant.actor?.reference)).not.toContain(
          getReferenceString(DrOkaforPractitioner)
        );
      });

      test('Warns only about clashes on the provider it is held on', async () => {
        for (const schedule of [DrRiveraSchedule, DrOkaforSchedule]) {
          await medplum.createResource<Slot>({
            resourceType: 'Slot',
            status: 'busy',
            schedule: createReference(schedule),
            start: '2026-08-17T00:00:00Z',
            end: '2026-08-18T12:00:00Z',
          });
        }
        setup(medplum, { canBypassSchedulingRules: true });
        await fillWithEitherProvider();
        await typeTime('2026-08-17T14:07', '45');
        await settleAutocomplete();

        expect(screen.getByText(/Rivera's schedule/)).toBeInTheDocument();
        expect(screen.queryByText(/Okafor's schedule/)).not.toBeInTheDocument();
      });
    });

    describe('Starting from a time the host names', () => {
      // The `$find` stub offers times on the runner's clock, and Dr. Rivera's are read in New York.
      const OFFERED = new Date(2026, 7, 17, 10, 0, 0);

      test('Books it through $book as the offered time when the search offers it', async () => {
        const executeBatch = vi.spyOn(medplum, 'executeBatch');
        const post = vi.spyOn(medplum, 'post');
        setup(medplum, { canBypassSchedulingRules: true, defaultDateTime: OFFERED });
        await fillWithoutTime();

        expect(typedTimeField()).toHaveValue(formatZonedDateTimeInput(OFFERED, 'America/New_York'));
        expect(pressedTimeButtons()).toHaveLength(1);
        await clickBook();
        expect(bookCount(post)).toBe(1);
        expect(executeBatch).not.toHaveBeenCalled();
      });

      test('Starts empty when that time has passed', async () => {
        setup(medplum, { canBypassSchedulingRules: true, defaultDateTime: new Date(2026, 7, 17, 7, 0, 0) });
        await fillWithoutTime();

        expect(typedTimeField()).toHaveValue('');
      });

      test('Proposes nothing while the actors chosen are blocked', async () => {
        const onChangeProposal = vi.fn();
        const providers = Array.from({ length: MAX_ACTOR_COMBINATIONS + 1 }, (_, index) => ({
          schedule: { ...DrRiveraSchedule, id: `provider-${index}` },
          actorResource: undefined,
        }));
        setup(medplum, {
          canBypassSchedulingRules: true,
          defaultDateTime: OFFERED,
          defaultService: UltrasoundImagingService,
          defaultSelections: { Practitioner: [createActorRequirement(providers)] },
          onChangeProposal,
        });
        await settleAutocomplete();

        // The field is disabled for it, so a time held on the first of them would be booked unseen.
        expect(screen.getByText(/Too many combinations/)).toBeInTheDocument();
        expect(typedTimeField()).toBeDisabled();
        expect(onChangeProposal).not.toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'Appointment' }));
      });
    });
  });

  describe('When the host supplies its own extensions', () => {
    const HOST_USER: Extension = {
      url: 'https://example.org/fhir/StructureDefinition/BookedByUser',
      valueString: 'host-user-9f2',
    };

    /**
     * The appointment as it was sent to `$book`.
     * @param post - The spy standing in front of the client's `post`.
     * @returns The appointment in the `$book` parameters.
     */
    function postedAppointment(post: MockInstance<MedplumClient['post']>): Appointment {
      const call = post.mock.calls.find(([url]) => String(url).includes('$book'));
      const parameters = call?.[1] as { parameter: { resource: Appointment }[] };
      return parameters.parameter[0].resource;
    }

    test('Carries them onto a booking made through $book', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup(medplum, { appointmentExtensions: [HOST_USER] });
      await fillBooking();
      await clickBook();

      // `Meta.author` records the machine credential, which a host shares across all of
      // its users. This is how it says which of its people booked the visit.
      expect(postedAppointment(post).extension).toContainEqual(HOST_USER);
    });

    test('Carries them onto a typed booking too, beside the unvalidated marker', async () => {
      const executeBatch = vi
        .spyOn(medplum, 'executeBatch')
        .mockResolvedValue({ resourceType: 'Bundle', type: 'transaction-response', entry: [] });
      setup(medplum, { canBypassSchedulingRules: true, appointmentExtensions: [HOST_USER] });
      await fillWithoutTime();
      await typeTime('2026-08-17T14:07', '45');
      await clickBook();

      const bundle = executeBatch.mock.calls[0][0];
      const appointment = bundle.entry?.[1]?.resource as Appointment;
      expect(appointment.extension).toContainEqual(HOST_USER);
      expect(appointment.extension).toContainEqual({ url: SchedulingUnvalidatedBookingURI, valueBoolean: true });
      expect(Date.parse(appointment.created as string)).toBeGreaterThanOrEqual(MONDAY_MORNING.getTime());
    });

    test('Stamps when the appointment was created', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup(medplum);
      await fillBooking();
      await clickBook();

      // Nothing else sets it: `$book` passes the appointment through apart from its
      // status and slots, and a booking written directly is seen by no operation.
      expect(Date.parse(postedAppointment(post).created as string)).toBeGreaterThanOrEqual(MONDAY_MORNING.getTime());
    });
  });
});

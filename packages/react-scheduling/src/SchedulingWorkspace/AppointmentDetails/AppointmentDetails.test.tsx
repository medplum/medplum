// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  CPT,
  createReference,
  RecurrenceIdExtensionURI,
  RecurrenceTemplateExtensionURI,
  REQUIRES_DIAGNOSIS_CODE,
  REQUIRES_PROCEDURE_CODE,
  SCHEDULING_ELIGIBILITY_SYSTEM,
  SCHEDULING_REQUIREMENT_CODES,
  SchedulingExternalUrlURI,
  SchedulingMedicalNecessityURI,
  ServiceTypeReferenceURI,
  setPrimaryProvider,
  toAppointmentSiteReference,
} from '@medplum/core';
import type {
  Appointment,
  CodeableConcept,
  HealthcareService,
  Parameters,
  Patient,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import type { RenderResult } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { APPOINTMENT_CANCELLATION_REASON_CODE_SYSTEM } from '../../constants';
import { installCancelStub } from '../../stories/mockCancel';
import { installConfirmStub } from '../../stories/mockConfirm';
import { installValueSetStub } from '../../stories/mockValueSet';
import {
  AuthorizationValueSets,
  DIAGNOSIS_VALUE_SET,
  DiagnosisCodes,
  DrOkaforPractitioner,
  DrRiveraPractitioner,
  ElderJordanPatient,
  ExamRoomA,
  MainClinic,
  MilesCooperPatient,
  PatientFixtures,
  PROCEDURE_VALUE_SET,
  ProcedureCodes,
  Ultrasound1Device,
} from '../../stories/scheduling';
import { installAutocompleteTimers, removePill, settleAutocomplete } from '../../test-utils/asyncAutocomplete';
import {
  addRow,
  codePill,
  confirmMedicalNecessity,
  enterCode,
  hasPill,
  medicalNecessityBox,
} from '../../test-utils/bookingForm';
import { act, fireEvent, renderWithMedplum, screen, userEvent, waitFor } from '../../test-utils/render';
import type { AppointmentDetailsProps } from './AppointmentDetails';
import { AppointmentDetails } from './AppointmentDetails';

const SERVICE: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'ultrasound-imaging',
  name: 'Ultrasound Imaging',
};

const AUTHORIZED_SERVICE: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'infusion-therapy',
  name: 'Infusion Therapy',
  eligibility: SCHEDULING_REQUIREMENT_CODES.map((code) => ({
    code: { coding: [{ system: SCHEDULING_ELIGIBILITY_SYSTEM, code }] },
  })),
};

const DIAGNOSIS_SERVICE: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'iron-infusion',
  name: 'Iron Infusion',
  eligibility: [{ code: { coding: [{ system: SCHEDULING_ELIGIBILITY_SYSTEM, code: REQUIRES_DIAGNOSIS_CODE }] } }],
};

const PROCEDURE_SERVICE: WithId<HealthcareService> = {
  resourceType: 'HealthcareService',
  id: 'imaging-with-procedures',
  name: 'Imaging With Procedures',
  eligibility: [{ code: { coding: [{ system: SCHEDULING_ELIGIBILITY_SYSTEM, code: REQUIRES_PROCEDURE_CODE }] } }],
};

const HELD_SCHEDULE: WithId<Schedule> = {
  resourceType: 'Schedule',
  id: 'schedule-dr-rivera',
  active: true,
  actor: [{ reference: 'Practitioner/dr-rivera', display: 'Dr. Maya Rivera' }],
  serviceType: [
    { extension: [{ url: ServiceTypeReferenceURI, valueReference: { reference: `HealthcareService/${SERVICE.id}` } }] },
  ],
};

const HELD_SLOT: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-rivera-tue',
  status: 'busy',
  schedule: { reference: `Schedule/${HELD_SCHEDULE.id}` },
  start: '2020-05-05T17:00:00Z',
  end: '2020-05-05T17:30:00Z',
};

const BOOKED_APPOINTMENT: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera-imaging-tue',
  status: 'booked',
  start: '2020-05-05T17:00:00Z',
  end: '2020-05-05T17:30:00Z',
  serviceType: [
    {
      text: 'Ultrasound Imaging',
      extension: [
        {
          url: ServiceTypeReferenceURI,
          valueReference: { reference: `HealthcareService/${SERVICE.id}` },
        },
      ],
    },
  ],
  comment: 'Bring prior films',
  slot: [{ reference: `Slot/${HELD_SLOT.id}` }],
  participant: [
    { status: 'accepted', actor: { reference: 'Patient/pt-cooper', display: 'Miles Cooper' } },
    { status: 'accepted', actor: { reference: 'Practitioner/dr-rivera', display: 'Dr. Maya Rivera' } },
    { status: 'accepted', actor: { reference: 'Device/ultrasound-1', display: 'Ultrasound 1' } },
  ],
};

const TENTATIVE_SLOT: WithId<Slot> = { ...HELD_SLOT, id: 'slot-rivera-tue-tentative', status: 'busy-tentative' };

/** Held through `$hold`, on time it has not yet firmed up. */
const PENDING_APPOINTMENT: WithId<Appointment> = {
  ...BOOKED_APPOINTMENT,
  id: 'appt-rivera-imaging-tue-pending',
  status: 'pending',
  slot: [{ reference: `Slot/${TENTATIVE_SLOT.id}` }],
};

const AUTHORIZED_APPOINTMENT: WithId<Appointment> = {
  ...BOOKED_APPOINTMENT,
  id: 'appt-rivera-infusion-tue',
  serviceType: [
    {
      text: 'Infusion Therapy',
      extension: [
        { url: ServiceTypeReferenceURI, valueReference: { reference: `HealthcareService/${AUTHORIZED_SERVICE.id}` } },
      ],
    },
    { coding: [ProcedureCodes[0]] },
  ],
  reasonCode: [{ coding: [DiagnosisCodes[0]] }],
  extension: [{ url: SchedulingMedicalNecessityURI, valueBoolean: true }],
};

let medplum: MockClient;
let restoreCancel: () => void;
let restoreConfirm: () => void;
let restoreValueSet: () => void;

beforeEach(async () => {
  // At the visits themselves, well inside the 12 hours they stay open to changes.
  vi.setSystemTime(new Date(BOOKED_APPOINTMENT.start as string));
  medplum = new MockClient();
  await medplum.createResource(SERVICE);
  await medplum.createResource(AUTHORIZED_SERVICE);
  await medplum.createResource(DIAGNOSIS_SERVICE);
  await medplum.createResource(PROCEDURE_SERVICE);
  await medplum.createResource(MilesCooperPatient);
  await medplum.createResource(DrRiveraPractitioner);
  await medplum.createResource(Ultrasound1Device);
  for (const patient of PatientFixtures) {
    await medplum.createResource(patient);
  }
  await medplum.createResource(HELD_SCHEDULE);
  await medplum.createResource(HELD_SLOT);
  await medplum.createResource(BOOKED_APPOINTMENT);
  await medplum.createResource(TENTATIVE_SLOT);
  await medplum.createResource(PENDING_APPOINTMENT);
  restoreCancel = installCancelStub(medplum);
  restoreConfirm = installConfirmStub(medplum);
  restoreValueSet = installValueSetStub(medplum);
  return () => {
    restoreCancel();
    restoreConfirm();
    restoreValueSet();
  };
});

function renderDetails(appointment: WithId<Appointment>, onCancelled?: (a: WithId<Appointment>) => void): RenderResult {
  return renderWithMedplum(
    <AppointmentDetails appointment={appointment} onCancelled={onCancelled} onReschedule={vi.fn()} />,
    medplum
  );
}

/**
 * The button on the details that turns the view over to the cancellation page.
 * @returns The button, or null while the details offer no cancellation.
 */
function cancelButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Cancel Appointment' });
}

function rescheduleButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Reschedule' });
}

/**
 * The button on the cancellation page that posts `$cancel`.
 * @returns The button, or null while that page is not open.
 */
function confirmButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Confirm Cancellation' });
}

/** Opens the cancellation page, which is the only place a reason can be chosen. */
async function openCancellation(): Promise<void> {
  await userEvent.click(cancelButton() as HTMLElement);
}

/**
 * Chooses a reason for the cancellation, which nothing can be cancelled without.
 *
 * Typed rather than picked off the open list: the field asks the server for ten matches at
 * a time, so a reason far down the code system is only offered once it is searched for.
 *
 * @param label - The reason to choose, as the expansion displays it.
 */
async function chooseReason(label = 'Patient: Feeling Better'): Promise<void> {
  await userEvent.type(screen.getByPlaceholderText('Search reasons'), label);
  await userEvent.click(await screen.findByRole('option', { name: label }));
}

describe('AppointmentDetails', () => {
  test('shows saved requirements as details until Edit is clicked', async () => {
    renderDetails(AUTHORIZED_APPOINTMENT);
    await screen.findByText('Miles Cooper');
    expect(screen.getByText(ProcedureCodes[0].display as string)).toBeInTheDocument();
    expect(screen.getByText(DiagnosisCodes[0].display as string)).toBeInTheDocument();
    expect(screen.getByText('Confirmed')).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    const edit = await screen.findByRole('button', { name: 'Edit' });
    await act(async () => {
      fireEvent.click(edit);
    });
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument();
    expect(screen.getByText('Miles Cooper')).toBeInTheDocument();
    expect(cancelButton()).not.toBeInTheDocument();
  });

  test('describes the appointment', async () => {
    renderDetails(BOOKED_APPOINTMENT);

    expect(screen.getByText('Status').nextElementSibling).toHaveTextContent('booked');
    expect(await screen.findByText('Miles Cooper')).toBeInTheDocument();
    expect(await screen.findByText('Ultrasound Imaging')).toBeInTheDocument();
    expect(screen.getByText('Bring prior films')).toBeInTheDocument();
    // Everyone but the patient, named from their own resources rather than the references' displays.
    expect(await screen.findByText('Dr. Maya Rivera')).toBeInTheDocument();
    expect(await screen.findByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument();
    // The day and the times it runs between, in the timezone the browser is in.
    expect(screen.getByText(/Tuesday, May 5/)).toBeInTheDocument();
  });

  test('names only the visit type under the service, not the procedure codes booked with it', async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      serviceType: [
        ...(BOOKED_APPOINTMENT.serviceType ?? []),
        { coding: [{ system: CPT, code: '76700', display: 'Ultrasound, abdominal, real time' }] },
      ],
    });

    expect(await screen.findByText('Ultrasound Imaging')).toBeInTheDocument();
  });

  test('uses only the first visit type referring to a HealthcareService', async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      serviceType: [
        // Carries the extension, but what it refers to is not a HealthcareService.
        {
          text: 'Misfiled visit type',
          extension: [{ url: ServiceTypeReferenceURI, valueReference: { reference: 'Practitioner/dr-rivera' } }],
        },
        ...(BOOKED_APPOINTMENT.serviceType ?? []),
        {
          text: 'Ignored visit type',
          extension: [{ url: ServiceTypeReferenceURI, valueReference: { reference: 'HealthcareService/other' } }],
        },
        { text: 'Abdominal ultrasound' },
      ],
    });

    expect(await screen.findByText('Ultrasound Imaging')).toBeInTheDocument();
    expect(screen.queryByText(/Ignored visit type/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Misfiled visit type/)).not.toBeInTheDocument();
    expect(screen.getByText('Abdominal ultrasound')).toBeInTheDocument();
  });

  test('shows unreferenced service types as procedures when there is no visit type', async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      appointmentType: undefined,
      serviceType: [{ text: 'Office visit' }, { text: 'Follow-up' }],
    });
    await screen.findByText('Miles Cooper');

    expect(screen.getByText('Office visit, Follow-up')).toBeInTheDocument();
    expect(screen.getByText('Procedure codes')).toBeInTheDocument();
    expect(screen.queryByText('Service')).not.toBeInTheDocument();
  });

  test('leaves out what is not on file', async () => {
    renderDetails({
      resourceType: 'Appointment',
      id: 'appt-bare',
      status: 'booked',
      participant: [{ status: 'accepted', actor: { reference: 'Practitioner/dr-unknown' } }],
    });

    expect(screen.queryByText('When')).not.toBeInTheDocument();
    expect(screen.queryByText('Service')).not.toBeInTheDocument();
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();
    expect(screen.queryByText('Repeats')).not.toBeInTheDocument();
    expect(screen.queryByText('Service facility')).not.toBeInTheDocument();
    expect(screen.queryByText('MRN')).not.toBeInTheDocument();
    // With no primary marked, every provider is listed alike.
    expect(screen.getByText('Providers')).toBeInTheDocument();
    expect(screen.queryByText('Primary provider')).not.toBeInTheDocument();
    // A participant whose resource can't be read says so.
    expect(await screen.findByText('[Not found]')).toBeInTheDocument();
  });

  test('names the service facility the visit is held at by the Location it points at', async () => {
    await medplum.createResource(MainClinic);
    renderDetails({
      ...BOOKED_APPOINTMENT,
      supportingInformation: [
        // Another Location, not stamped as the site.
        { reference: 'Location/exam-room-a' },
        { ...toAppointmentSiteReference(MainClinic), display: 'Stale display' },
      ],
    });

    expect(await screen.findByText('Uro Associates - Main Clinic')).toBeInTheDocument();
    expect(screen.getByText('Service facility')).toBeInTheDocument();
    expect(screen.queryByText('Stale display')).not.toBeInTheDocument();
  });

  test("shows the patient's medical record number", async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      participant: [{ status: 'accepted', actor: createReference(ElderJordanPatient) }],
    });

    expect(await screen.findByText('100041')).toBeInTheDocument();
    expect(screen.getByText('MRN')).toBeInTheDocument();
  });

  test('marks a patient who has died', async () => {
    const patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Lee'], family: 'Whitfield' }],
      deceasedBoolean: true,
    });
    renderDetails({ ...BOOKED_APPOINTMENT, participant: [{ status: 'accepted', actor: createReference(patient) }] });

    expect(await screen.findByText('Lee Whitfield (deceased)')).toBeInTheDocument();
  });

  test('names the primary provider apart from the other providers, rooms, and devices', async () => {
    await medplum.createResource(DrOkaforPractitioner);
    await medplum.createResource(ExamRoomA);
    const primary = createReference(DrOkaforPractitioner);
    renderDetails({
      ...BOOKED_APPOINTMENT,
      participant: setPrimaryProvider(
        [
          ...BOOKED_APPOINTMENT.participant,
          { status: 'accepted', actor: primary },
          { status: 'accepted', actor: createReference(ExamRoomA) },
        ],
        primary
      ),
    });

    expect(await screen.findByText('Dr. Maya Rivera')).toBeInTheDocument();
    expect(screen.getByText('Primary provider').parentElement).toHaveTextContent('Dr. Tunde Okafor');
    expect(screen.getByText('Other providers').parentElement).toHaveTextContent('Dr. Maya Rivera');
    expect(screen.getByText('Rooms').parentElement).toHaveTextContent('Exam Room A');
    expect(screen.getByText('Devices').parentElement).toHaveTextContent('Ultrasound 1 (Main Campus)');
    expect(screen.queryByText('With')).not.toBeInTheDocument();
  });

  test('names a participant stored without a display by the resource it points at', async () => {
    await medplum.createResource({
      resourceType: 'Practitioner',
      id: 'dr-okafor',
      name: [{ given: ['Tunde'], family: 'Okafor' }],
    });
    renderDetails({
      ...BOOKED_APPOINTMENT,
      participant: [
        ...BOOKED_APPOINTMENT.participant.slice(0, 1),
        { status: 'accepted', actor: { reference: 'Practitioner/dr-okafor' } },
      ],
    });

    expect(await screen.findByText('Tunde Okafor')).toBeInTheDocument();
    expect(screen.queryByText('Practitioner/dr-okafor')).not.toBeInTheDocument();
  });

  test('cancelling posts $cancel and reports the cancelled appointment', async () => {
    const post = vi.spyOn(medplum, 'post');
    const onCancelled = vi.fn();
    renderDetails(BOOKED_APPOINTMENT, onCancelled);

    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect(post.mock.calls[0][0].toString()).toContain(`Appointment/${BOOKED_APPOINTMENT.id}/$cancel`);
    expect(onCancelled.mock.calls[0][0]).toMatchObject({ id: BOOKED_APPOINTMENT.id, status: 'cancelled' });

    // The appointment is cancelled on the server, and the time it held is gone.
    const stored = await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id);
    expect(stored.status).toBe('cancelled');
  });

  test('announces the cancelled appointment and the times it released', async () => {
    const notify = vi.spyOn(medplum, 'notifyResourceModified');
    const onCancelled = vi.fn();
    renderDetails(BOOKED_APPOINTMENT, onCancelled);

    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Appointment',
        operation: 'update',
        id: BOOKED_APPOINTMENT.id,
        resource: expect.objectContaining({ status: 'cancelled' }),
      })
    );
    expect(notify).toHaveBeenCalledWith({ resourceType: 'Slot', operation: 'delete', id: HELD_SLOT.id });
  });

  test('shows the refusal when $cancel fails', async () => {
    const onCancelled = vi.fn();
    vi.spyOn(medplum, 'post').mockRejectedValue(new Error('Appointment cannot be canceled'));
    renderDetails(BOOKED_APPOINTMENT, onCancelled);

    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByText('Appointment cannot be canceled')).toBeInTheDocument();
    expect(onCancelled).not.toHaveBeenCalled();
    // Still on the page that raised it, with the reason still chosen, to try again.
    expect(confirmButton()).toBeEnabled();
  });

  test('asks for nothing until the cancellation is opened', async () => {
    renderDetails(BOOKED_APPOINTMENT);

    // The details describe the visit and offer to call it off. What it is being called
    // off for is asked on the page that offer leads to, not here.
    expect(screen.queryByPlaceholderText('Search reasons')).not.toBeInTheDocument();
    expect(cancelButton()).toBeEnabled();

    await openCancellation();

    // The visit being called off is described first, and the reason asked under it, at
    // the foot where Cancel Appointment was.
    const reason = screen.getByPlaceholderText('Search reasons');
    const when = screen.getByText('When');
    expect(when.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cancelButton()).not.toBeInTheDocument();
    // The way back sits last, under the button that goes through with it.
    const back = screen.getByRole('button', { name: 'Back to Appointment Details' });
    expect(screen.getByRole('heading', { name: 'Cancel this appointment' })).toBeInTheDocument();
    expect(
      (confirmButton() as HTMLElement).compareDocumentPosition(back) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  test('offers no cancellation until a reason is chosen from the value set', async () => {
    renderDetails(BOOKED_APPOINTMENT);
    await openCancellation();

    expect(confirmButton()).toBeDisabled();

    await userEvent.type(screen.getByPlaceholderText('Search reasons'), 'Feeling');
    const option = await screen.findByRole('option', { name: 'Patient: Feeling Better' });
    expect(screen.queryByRole('option', { name: '+ Create Feeling' })).not.toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();

    await userEvent.click(option);

    expect(confirmButton()).toBeEnabled();
  });

  test('going back leaves the appointment alone, and the reason behind', async () => {
    const post = vi.spyOn(medplum, 'post');
    renderDetails(BOOKED_APPOINTMENT);
    await openCancellation();
    await chooseReason();

    await userEvent.click(screen.getByRole('button', { name: 'Back to Appointment Details' }));

    // Nothing was posted on the way out, and the details are what is back on screen.
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText('Bring prior films')).toBeInTheDocument();

    // Opening it again is the same decision being made from the start, so what was
    // chosen for the cancellation that never happened is not still chosen.
    await openCancellation();
    expect(confirmButton()).toBeDisabled();
  });

  test('sends the chosen reason to $cancel', async () => {
    const post = vi.spyOn(medplum, 'post');
    const onCancelled = vi.fn();
    renderDetails(BOOKED_APPOINTMENT, onCancelled);

    await openCancellation();
    await chooseReason('Provider: Hospitalized');
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    const parameters = post.mock.calls[0][1] as Parameters;
    expect(parameters.parameter).toEqual([
      {
        name: 'cancelationReason',
        valueCodeableConcept: {
          coding: [
            {
              system: APPOINTMENT_CANCELLATION_REASON_CODE_SYSTEM,
              code: 'prov-hosp',
              display: 'Provider: Hospitalized',
            },
          ],
        },
      },
    ]);

    // And it is on the appointment the operation wrote.
    const stored = await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id);
    expect(stored.cancelationReason?.coding?.[0].code).toBe('prov-hosp');
  });

  test('sends edited notes with the cancellation, in place of showing them', async () => {
    const post = vi.spyOn(medplum, 'post');
    const onCancelled = vi.fn();
    renderDetails(BOOKED_APPOINTMENT, onCancelled);
    await openCancellation();

    const notes = screen.getByRole('textbox', { name: 'Notes' });
    expect(notes).toHaveValue('Bring prior films');
    // Only in the field: the detail line it replaces is gone.
    expect(screen.getByText('Bring prior films')).toBe(notes);

    await chooseReason();
    fireEvent.change(notes, { target: { value: '  Patient called in sick  ' } });
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect((post.mock.calls[0][1] as Parameters).parameter).toContainEqual({
      name: 'comment',
      valueString: 'Patient called in sick',
    });
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).comment).toBe('Patient called in sick');
  });

  test('cleared notes are removed, since FHIR has no empty string to send', async () => {
    const post = vi.spyOn(medplum, 'post');
    const onCancelled = vi.fn();
    renderDetails(BOOKED_APPOINTMENT, onCancelled);
    await openCancellation();

    await chooseReason();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: ' ' } });
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect((post.mock.calls[0][1] as Parameters).parameter).toEqual([
      expect.objectContaining({ name: 'cancelationReason' }),
      { name: 'remove', valueCode: 'comment' },
    ]);
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).comment).toBeUndefined();
  });

  test('refuses to cancel over a change made since the form opened, and reloads to it', async () => {
    const post = vi.spyOn(medplum, 'post');
    const notify = vi.spyOn(medplum, 'notifyResourceModified');
    const onCancelled = vi.fn();
    const opened = await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id);
    const { rerender } = renderDetails(opened, onCancelled);
    await openCancellation();
    await chooseReason();

    // Someone else edits the notes, and the newer version reaches the open form.
    const changed = await medplum.updateResource({ ...opened, comment: 'Bring prior films and reports' });
    rerender(<AppointmentDetails appointment={changed} onCancelled={onCancelled} onReschedule={vi.fn()} />);
    await userEvent.click(confirmButton() as HTMLElement);

    // Checked against the version the notes were filled from, not the newer one.
    expect(await screen.findByText('This appointment changed since you opened it')).toBeInTheDocument();
    expect(post.mock.calls[0][3]).toEqual({ headers: { 'If-Match': `W/"${opened.meta?.versionId}"` } });
    expect(onCancelled).not.toHaveBeenCalled();
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).status).toBe('booked');
    // Confirming again would be refused again, so Reload is the only way on.
    expect(confirmButton()).toBeDisabled();

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));

    // Back on the details, which a fresh cancellation would start from.
    expect(await screen.findByRole('button', { name: 'Cancel Appointment' })).toBeInTheDocument();
    expect(confirmButton()).not.toBeInTheDocument();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: 'Appointment', operation: 'update', id: changed.id })
    );
  });

  test('confirming a pending appointment books it through $confirm', async () => {
    const notify = vi.spyOn(medplum, 'notifyResourceModified');
    const onConfirmed = vi.fn();
    renderWithMedplum(<AppointmentDetails appointment={PENDING_APPOINTMENT} onConfirmed={onConfirmed} />, medplum);
    await screen.findByText('Miles Cooper');

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(onConfirmed).toHaveBeenCalled());
    expect(onConfirmed.mock.calls[0][0]).toMatchObject({
      appointments: [{ id: PENDING_APPOINTMENT.id, status: 'booked' }],
      slots: [{ id: TENTATIVE_SLOT.id, status: 'busy' }],
    });

    // The operation firmed up the time as well as the visit, and the client is told of both.
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Appointment',
        operation: 'update',
        id: PENDING_APPOINTMENT.id,
        resource: expect.objectContaining({ status: 'booked' }),
      })
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Slot',
        operation: 'update',
        id: TENTATIVE_SLOT.id,
        resource: expect.objectContaining({ status: 'busy' }),
      })
    );
  });

  test('shows the refusal when $confirm fails', async () => {
    const onConfirmed = vi.fn();
    vi.spyOn(medplum, 'post').mockRejectedValue(new Error('Schedule is inactive'));
    renderWithMedplum(<AppointmentDetails appointment={PENDING_APPOINTMENT} onConfirmed={onConfirmed} />, medplum);
    await screen.findByText('Miles Cooper');

    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('Schedule is inactive')).toBeInTheDocument();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled();
  });

  test('says where a visit falls in the series it was booked in', async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      extension: [
        {
          url: RecurrenceTemplateExtensionURI,
          extension: [{ url: 'occurrenceCount', valuePositiveInt: 4 }],
        },
        { url: RecurrenceIdExtensionURI, valuePositiveInt: 1 },
      ],
    });
    await screen.findByText('Miles Cooper');

    expect(screen.getByText('Repeats')).toBeInTheDocument();
    expect(screen.getByText('Weekly · visit 1 of 4')).toBeInTheDocument();
  });

  test('says where a later visit falls, without the count only the first keeps', async () => {
    // `$book` leaves the series' template on its first occurrence alone.
    renderDetails({ ...BOOKED_APPOINTMENT, extension: [{ url: RecurrenceIdExtensionURI, valuePositiveInt: 3 }] });
    await screen.findByText('Miles Cooper');

    expect(screen.getByText('Weekly · visit 3')).toBeInTheDocument();
  });

  test('shows the reason a cancelled appointment carries', async () => {
    renderDetails({
      ...BOOKED_APPOINTMENT,
      status: 'cancelled',
      cancelationReason: { coding: [{ code: 'pat-fb', display: 'Patient: Feeling Better' }] },
    });
    await screen.findByText('Miles Cooper');

    expect(screen.getByText('Patient: Feeling Better')).toBeInTheDocument();
  });

  test.each(['cancelled', 'fulfilled'] as const)('offers no cancellation for a %s appointment', async (status) => {
    renderDetails({ ...BOOKED_APPOINTMENT, status });
    await screen.findByText('Miles Cooper');

    expect(cancelButton()).not.toBeInTheDocument();
  });

  test('links to the visit in the external system', async () => {
    const url = 'https://foomedical.com/appointments?date=05%2F05%2F2020&mrn=123';
    renderDetails({ ...BOOKED_APPOINTMENT, extension: [{ url: SchedulingExternalUrlURI, valueUrl: url }] });
    await screen.findByText('Miles Cooper');

    const link = screen.getByRole('link', { name: 'View details' });
    expect(link).toHaveAttribute('href', url);
    expect(link).not.toHaveAttribute('target');
  });

  test.each(['javascript:alert(1)', 'http://foomedical.com/appointments', 'not a url'])(
    'offers no external link to %s',
    async (url) => {
      renderDetails({ ...BOOKED_APPOINTMENT, extension: [{ url: SchedulingExternalUrlURI, valueUrl: url }] });
      await screen.findByText('Miles Cooper');

      expect(screen.queryByRole('link', { name: 'View details' })).not.toBeInTheDocument();
    }
  );

  test('asks the host to reschedule a visit $reschedule would accept', async () => {
    const onReschedule = vi.fn();
    renderWithMedplum(<AppointmentDetails appointment={BOOKED_APPOINTMENT} onReschedule={onReschedule} />, medplum);
    await screen.findByText('Miles Cooper');

    await userEvent.click(rescheduleButton() as HTMLElement);

    expect(onReschedule).toHaveBeenCalledTimes(1);
  });

  test('offers no reschedule to a host that gives no way to open one', async () => {
    renderWithMedplum(<AppointmentDetails appointment={BOOKED_APPOINTMENT} />, medplum);
    await screen.findByText('Miles Cooper');

    expect(rescheduleButton()).not.toBeInTheDocument();
  });

  test('offers no reschedule for a visit $reschedule would refuse', async () => {
    renderDetails({ ...BOOKED_APPOINTMENT, status: 'cancelled' });
    await screen.findByText('Miles Cooper');

    expect(rescheduleButton()).not.toBeInTheDocument();
  });
});

describe('AppointmentDetails more than 12 hours after it ended', () => {
  const LATER = new Date('2020-05-06T06:00:00Z');

  test('offers nothing but the link to the visit', async () => {
    vi.setSystemTime(LATER);
    const url = 'https://foomedical.com/appointments?mrn=123';
    renderDetails({ ...PENDING_APPOINTMENT, extension: [{ url: SchedulingExternalUrlURI, valueUrl: url }] });
    await screen.findByText('Miles Cooper');

    expect(screen.getByRole('link', { name: 'View details' })).toHaveAttribute('href', url);
    expect(screen.getByText("Appointments that ended more than 12 hours ago can't be changed.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(rescheduleButton()).not.toBeInTheDocument();
    expect(cancelButton()).not.toBeInTheDocument();
  });
});

describe('AppointmentDetails editing', () => {
  installAutocompleteTimers();

  async function renderEditable(
    appointment: WithId<Appointment>,
    onUpdated?: (a: WithId<Appointment>) => void,
    props?: Partial<AppointmentDetailsProps>
  ): Promise<void> {
    installValueSetStub(medplum, AuthorizationValueSets);
    renderWithMedplum(
      <AppointmentDetails
        appointment={appointment}
        procedureBinding={PROCEDURE_VALUE_SET}
        diagnosisBinding={DIAGNOSIS_VALUE_SET}
        onUpdated={onUpdated}
        {...props}
      />,
      medplum
    );
    const edit = await screen.findByRole('button', { name: 'Edit' });
    await act(async () => {
      fireEvent.click(edit);
    });
    await settleAutocomplete();
  }

  function saveButton(): HTMLElement {
    return screen.getByRole('button', { name: 'Save Changes' });
  }

  /** Swaps the procedure code on file for another: a row takes one code, so the first comes out. */
  async function replaceProcedureCode(): Promise<void> {
    await removePill(codePill(ProcedureCodes[0]));
    await enterCode(/procedure code/i, ProcedureCodes[1]);
  }

  async function clickSave(): Promise<void> {
    await act(async () => {
      fireEvent.click(saveButton());
    });
    await settleAutocomplete();
  }

  /**
   * Reads the `If-Match` an update was sent with. The client fills the method, body, and its own
   * headers into the options it is given, so the options are not compared whole.
   * @param call - The arguments `updateResource` was called with.
   * @returns The `If-Match` header, or undefined when none was sent.
   */
  function ifMatchSent(call: unknown[]): string | undefined {
    const options = call[1] as { headers?: Record<string, string> } | undefined;
    return options?.headers?.['If-Match'];
  }

  test('asks for what the visit type asked for, filled with what is on file', async () => {
    await renderEditable(AUTHORIZED_APPOINTMENT);

    expect(await screen.findByRole('group', { name: 'Procedure codes' })).toBeInTheDocument();
    expect(hasPill(codePill(ProcedureCodes[0]))).toBe(true);
    expect(hasPill(codePill(DiagnosisCodes[0]))).toBe(true);
    expect(medicalNecessityBox()).toBeChecked();
    // Exact match: the procedure code is not appended to the Service line.
    expect(screen.getByText('Infusion Therapy')).toBeInTheDocument();
  });

  test('asks only for what the visit type asked for', async () => {
    await renderEditable({
      ...BOOKED_APPOINTMENT,
      serviceType: [
        {
          text: 'Iron Infusion',
          extension: [
            {
              url: ServiceTypeReferenceURI,
              valueReference: { reference: `HealthcareService/${DIAGNOSIS_SERVICE.id}` },
            },
          ],
        },
      ],
    });

    expect(await screen.findByRole('searchbox', { name: /diagnosis code/i })).toBeInTheDocument();
    expect(screen.queryByRole('searchbox', { name: /procedure code/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();
  });

  test('offers no save until something changes, nor while a required field is empty', async () => {
    await renderEditable(AUTHORIZED_APPOINTMENT);
    await screen.findByRole('group', { name: 'Procedure codes' });

    expect(saveButton()).toBeDisabled();

    await removePill(codePill(ProcedureCodes[0]));
    expect(saveButton()).toBeDisabled();
    expect(screen.getByText('Add at least one procedure code.')).toBeInTheDocument();

    await enterCode(/procedure code/i, ProcedureCodes[1]);
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByText('Before you can save')).not.toBeInTheDocument();
  });

  test('saves the codes, keeping the visit type they were booked under', async () => {
    const onUpdated = vi.fn();
    await medplum.createResource(AUTHORIZED_APPOINTMENT);
    await renderEditable(AUTHORIZED_APPOINTMENT, onUpdated);
    await screen.findByRole('group', { name: 'Procedure codes' });

    await addRow('procedure');
    await enterCode(/procedure 2/i, ProcedureCodes[1]);
    await removePill(codePill(DiagnosisCodes[0]));
    await enterCode(/diagnosis code/i, DiagnosisCodes[1]);
    await clickSave();

    expect(onUpdated).toHaveBeenCalled();
    const stored = await medplum.readResource('Appointment', AUTHORIZED_APPOINTMENT.id);
    expect(stored.serviceType).toEqual([
      AUTHORIZED_APPOINTMENT.serviceType?.[0],
      { coding: [ProcedureCodes[0]] },
      { coding: [ProcedureCodes[1]] },
    ]);
    expect(stored.reasonCode).toEqual([{ coding: [DiagnosisCodes[1]] }]);
    expect(stored.extension).toEqual([{ url: SchedulingMedicalNecessityURI, valueBoolean: true }]);
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  test('keeps every coding and the text of a code it was not asked to change', async () => {
    const procedure = {
      text: 'Infusion, as ordered',
      coding: [ProcedureCodes[0], { system: 'http://example.com/local', code: 'INF-1' }],
    };
    const diagnosis = { coding: [DiagnosisCodes[0], { system: 'http://example.com/local', code: 'ANEMIA' }] };
    const appointment: WithId<Appointment> = {
      ...AUTHORIZED_APPOINTMENT,
      serviceType: [AUTHORIZED_APPOINTMENT.serviceType?.[0] as CodeableConcept, procedure],
      reasonCode: [diagnosis],
    };
    await medplum.createResource(appointment);
    await renderEditable(appointment);
    await screen.findByRole('group', { name: 'Procedure codes' });

    expect(hasPill('INF-1')).toBe(true);
    expect(saveButton()).toBeDisabled();
    await addRow('diagnosis');
    await enterCode(/diagnosis 2/i, DiagnosisCodes[1]);
    await clickSave();

    const stored = await medplum.readResource('Appointment', appointment.id);
    expect(stored.serviceType?.[1]).toEqual(procedure);
    expect(stored.reasonCode).toEqual([diagnosis, { coding: [DiagnosisCodes[1]] }]);
  });

  test('edits one coding of a procedure without touching the other procedures', async () => {
    const appointment: WithId<Appointment> = {
      ...AUTHORIZED_APPOINTMENT,
      serviceType: [
        AUTHORIZED_APPOINTMENT.serviceType?.[0] as CodeableConcept,
        { coding: [ProcedureCodes[0], { system: 'http://example.com/local', code: 'INF-1' }] },
        { coding: [ProcedureCodes[1]] },
      ],
    };
    await medplum.createResource(appointment);
    await renderEditable(appointment);
    await screen.findByRole('group', { name: 'Procedure codes' });

    await removePill('INF-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove procedure 2' }));
    });
    await clickSave();

    const stored = await medplum.readResource('Appointment', appointment.id);
    expect(stored.serviceType?.slice(1)).toEqual([{ coding: [ProcedureCodes[0]] }]);
  });

  test('confirms medical necessity on a visit on file without it, replacing the attestation rather than adding one', async () => {
    const otherExtension = { url: 'http://example.com/StructureDefinition/unrelated', valueString: 'kept' };
    const unconfirmed: WithId<Appointment> = {
      ...AUTHORIZED_APPOINTMENT,
      extension: [otherExtension, { url: SchedulingMedicalNecessityURI, valueBoolean: false }],
    };
    await medplum.createResource(unconfirmed);
    await renderEditable(unconfirmed);
    await screen.findByRole('group', { name: 'Procedure codes' });

    expect(medicalNecessityBox()).not.toBeChecked();
    // Required, as at booking.
    expect(saveButton()).toBeDisabled();

    await confirmMedicalNecessity();
    expect(saveButton()).toBeEnabled();
    await clickSave();

    const stored = await medplum.readResource('Appointment', unconfirmed.id);
    expect(stored.extension).toEqual([otherExtension, { url: SchedulingMedicalNecessityURI, valueBoolean: true }]);
  });

  test('offers no save once medical necessity is unticked', async () => {
    await renderEditable(AUTHORIZED_APPOINTMENT);
    await screen.findByRole('group', { name: 'Procedure codes' });
    await replaceProcedureCode();
    expect(saveButton()).toBeEnabled();
    expect(screen.queryByText('Before you can save')).not.toBeInTheDocument();

    await confirmMedicalNecessity();

    expect(medicalNecessityBox()).not.toBeChecked();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByText('Confirm medical necessity.')).toBeInTheDocument();
  });

  test('writes only what the visit type asks for', async () => {
    // Not this visit type's to change: it asks for no diagnosis codes.
    const reasonCode = [{ text: 'Follow-up on prior imaging' }];
    const appointment: WithId<Appointment> = {
      ...BOOKED_APPOINTMENT,
      id: 'appt-procedures-only',
      serviceType: [
        {
          text: 'Imaging With Procedures',
          extension: [
            {
              url: ServiceTypeReferenceURI,
              valueReference: { reference: `HealthcareService/${PROCEDURE_SERVICE.id}` },
            },
          ],
        },
      ],
      reasonCode,
    };
    await medplum.createResource(appointment);
    await renderEditable(appointment);

    await screen.findByRole('group', { name: 'Procedure codes' });
    expect(screen.queryByRole('searchbox', { name: /diagnosis code/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /medical necessity/i })).not.toBeInTheDocument();

    await enterCode(/procedure code/i, ProcedureCodes[0]);
    await clickSave();

    const stored = await medplum.readResource('Appointment', appointment.id);
    expect(stored.serviceType).toEqual([appointment.serviceType?.[0], { coding: [ProcedureCodes[0]] }]);
    expect(stored.reasonCode).toEqual(reasonCode);
    expect(stored.extension).toBeUndefined();
  });

  test('asks for everything the visit type requires on a visit that has none of it on file', async () => {
    const bare: WithId<Appointment> = {
      ...AUTHORIZED_APPOINTMENT,
      id: 'appt-infusion-bare',
      serviceType: AUTHORIZED_APPOINTMENT.serviceType?.slice(0, 1),
      reasonCode: undefined,
      extension: undefined,
    };
    await medplum.createResource(bare);
    await renderEditable(bare);
    await screen.findByRole('group', { name: 'Procedure codes' });

    expect(hasPill(codePill(ProcedureCodes[0]))).toBe(false);
    expect(medicalNecessityBox()).not.toBeChecked();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByText('Confirm medical necessity.')).toBeInTheDocument();

    expect(screen.getByText('Add at least one diagnosis code.')).toBeInTheDocument();
    await enterCode(/procedure code/i, ProcedureCodes[0]);
    await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
    expect(screen.queryByText('Add at least one diagnosis code.')).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    await confirmMedicalNecessity();
    await clickSave();

    const stored = await medplum.readResource('Appointment', bare.id);
    expect(stored.serviceType).toEqual(AUTHORIZED_APPOINTMENT.serviceType);
    expect(stored.reasonCode).toEqual(AUTHORIZED_APPOINTMENT.reasonCode);
    expect(stored.extension).toEqual(AUTHORIZED_APPOINTMENT.extension);
  });

  test('edits the notes in place of showing them, and clears them', async () => {
    await renderEditable(BOOKED_APPOINTMENT);

    const notes = screen.getByRole('textbox', { name: 'Notes' });
    expect(notes).toHaveValue('Bring prior films');
    // Only in the field: the detail line it replaces is gone.
    expect(screen.getByText('Bring prior films')).toBe(notes);
    expect(saveButton()).toBeDisabled();

    fireEvent.change(notes, { target: { value: '  Bring prior films and referral  ' } });
    await clickSave();
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).comment).toBe(
      'Bring prior films and referral'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: ' ' } });
    await clickSave();
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).comment).toBeUndefined();
  });

  test('caps the notes, holding back a save until notes already past the cap are shortened', async () => {
    // 'Bring prior films' is 17 characters.
    await renderEditable(BOOKED_APPOINTMENT, undefined, { commentMaxLength: 10 });

    const notes = screen.getByRole('textbox', { name: 'Notes' });
    expect(notes).toHaveAttribute('maxlength', '10');
    expect(screen.getByText('17/10')).toBeInTheDocument();
    expect(screen.getByText('Notes are limited to 10 characters.')).toBeInTheDocument();

    fireEvent.change(notes, { target: { value: 'Bring prior films!' } });
    expect(saveButton()).toBeDisabled();

    fireEvent.change(notes, { target: { value: 'Films' } });
    expect(screen.getByText('5/10')).toBeInTheDocument();
    expect(screen.queryByText('Notes are limited to 10 characters.')).not.toBeInTheDocument();
    await clickSave();
    expect((await medplum.readResource('Appointment', BOOKED_APPOINTMENT.id)).comment).toBe('Films');
  });

  test('discards unsaved changes when editing is cancelled', async () => {
    const update = vi.spyOn(medplum, 'updateResource');
    await renderEditable(AUTHORIZED_APPOINTMENT);
    await screen.findByRole('group', { name: 'Procedure codes' });
    await replaceProcedureCode();

    expect(screen.getByRole('heading', { name: 'Edit appointment' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Appointment Details' }));
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await screen.findByRole('group', { name: 'Procedure codes' });
    expect(hasPill(codePill(ProcedureCodes[1]))).toBe(false);
    expect(saveButton()).toBeDisabled();
  });

  test('shows a refused save and keeps what was entered', async () => {
    vi.spyOn(medplum, 'updateResource').mockRejectedValue(new Error('Precondition failed'));
    await renderEditable(AUTHORIZED_APPOINTMENT);
    await screen.findByRole('group', { name: 'Procedure codes' });

    await replaceProcedureCode();
    await clickSave();

    expect(await screen.findByText('Precondition failed')).toBeInTheDocument();
    expect(hasPill(codePill(ProcedureCodes[1]))).toBe(true);
    expect(saveButton()).toBeEnabled();
  });

  test('saves on condition that the appointment is still the version it loaded', async () => {
    const loaded = await medplum.createResource(AUTHORIZED_APPOINTMENT);
    const update = vi.spyOn(medplum, 'updateResource');
    await renderEditable(loaded);
    await screen.findByRole('group', { name: 'Procedure codes' });

    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Bring referral' } });
    await clickSave();

    expect(update).toHaveBeenCalledTimes(1);
    expect(ifMatchSent(update.mock.calls[0])).toBe(`W/"${loaded.meta?.versionId}"`);
  });

  /**
   * Saves notes onto an appointment someone else saved after the form loaded it.
   * @returns The appointment as the form loaded it, and as the other writer left it.
   */
  async function saveOverNewerVersion(): Promise<{ loaded: WithId<Appointment>; written: WithId<Appointment> }> {
    const loaded = await medplum.createResource(AUTHORIZED_APPOINTMENT);
    await renderEditable(loaded);
    await screen.findByRole('group', { name: 'Procedure codes' });

    // As an integration writes back its external system's identifier, seconds after booking.
    const written = await medplum.updateResource({
      ...loaded,
      identifier: [{ system: 'https://external.example.com/appointment-id', value: 'ext-123' }],
    });

    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'Bring referral' } });
    await clickSave();
    expect(await screen.findByText('This appointment changed since you opened it')).toBeInTheDocument();
    return { loaded, written };
  }

  async function clickReload(): Promise<void> {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    });
  }

  test('writes nothing over a version saved elsewhere after it loaded, and reloads to that version', async () => {
    const { loaded, written } = await saveOverNewerVersion();
    const notify = vi.spyOn(medplum, 'notifyResourceModified');

    const stored = await medplum.readResource('Appointment', loaded.id, { cache: 'no-cache' });
    expect(stored.meta?.versionId).toBe(written.meta?.versionId);
    // Saving again would be refused again, so Reload is the only way on.
    expect(saveButton()).toBeDisabled();

    await clickReload();

    expect(notify).toHaveBeenCalledWith({
      resourceType: 'Appointment',
      operation: 'update',
      id: loaded.id,
      resource: stored,
    });
    expect(screen.queryByRole('textbox', { name: 'Notes' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  test('reloading an appointment deleted elsewhere reports it deleted', async () => {
    const { loaded } = await saveOverNewerVersion();
    await medplum.deleteResource('Appointment', loaded.id);
    const notify = vi.spyOn(medplum, 'notifyResourceModified');

    await clickReload();

    expect(notify).toHaveBeenCalledWith({ resourceType: 'Appointment', operation: 'delete', id: loaded.id });
  });

  test('keeps the edits open when the reload fails', async () => {
    await saveOverNewerVersion();
    vi.spyOn(medplum, 'readResource').mockRejectedValueOnce(new Error('Network unavailable'));

    await clickReload();

    expect(await screen.findByText('Network unavailable')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('Bring referral');
  });
});

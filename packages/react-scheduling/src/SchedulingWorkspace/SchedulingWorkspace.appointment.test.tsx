// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, toAppointmentSiteReference } from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { APPOINTMENT_CANCELLATION_REASON_CODE_SYSTEM, APPOINTMENT_CANCELLATION_REASON_VALUE_SET } from '../constants';
import { installCancelStub } from '../stories/mockCancel';
import { installValueSetStub } from '../stories/mockValueSet';
import { DrRiveraPractitioner, MainClinic, MilesCooperPatient, SchedulingFixtures } from '../stories/scheduling';
import { act, renderWithMedplum, screen, userEvent, waitFor, within } from '../test-utils/render';
import { openFilters } from '../test-utils/workspaceFilters';
import { SchedulingWorkspace } from './SchedulingWorkspace';

// The calendar opens on today, so the visit is dated into the week on screen rather than
// into a fixed one the grid would have to be paged to.
const TODAY_AT_TEN = new Date(new Date().setHours(10, 0, 0, 0));

/**
 * A visit on Dr. Rivera's calendar alone.
 */
const APPOINTMENT: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera-imaging',
  status: 'booked',
  start: TODAY_AT_TEN.toISOString(),
  end: new Date(TODAY_AT_TEN.getTime() + 30 * 60 * 1000).toISOString(),
  serviceType: [{ text: 'Ultrasound Imaging' }],
  participant: [
    { status: 'accepted', actor: { reference: 'Patient/pt-cooper', display: 'Miles Cooper' } },
    { status: 'accepted', actor: createReference(DrRiveraPractitioner) },
  ],
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
};

let medplum: MockClient;
let restoreCancel: () => void;
let restoreValueSet: () => void;

beforeEach(async () => {
  // At the visit, so a run late in the day does not find it closed to changes.
  vi.setSystemTime(TODAY_AT_TEN);
  medplum = new MockClient();
  for (const resource of [...SchedulingFixtures, MilesCooperPatient, APPOINTMENT]) {
    await medplum.createResource(resource);
  }
  restoreCancel = installCancelStub(medplum);
  restoreValueSet = installValueSetStub(medplum);
  return () => {
    restoreCancel();
    restoreValueSet();
  };
});

/**
 * The visit as the calendar draws it, once the workspace has loaded it.
 * @returns The event element.
 */
async function appointmentEvent(): Promise<HTMLElement> {
  return waitFor(() => screen.getByText('Miles Cooper'));
}

/** Clicks the visit on the calendar, the way a user opens its details, then moves off it, closing its hover card. */
async function clickAppointment(): Promise<void> {
  const event = await appointmentEvent();
  await userEvent.click(event);
  await userEvent.unhover(event);
}

/**
 * The details, as far as they are open.
 * @returns The pane they are shown in, or null while they are closed.
 */
function details(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Appointment details' });
}

/**
 * The button on the details that turns the pane over to the cancellation page.
 * @returns The button, or null while the pane offers no cancellation.
 */
function cancelButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Cancel Appointment' });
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

describe('SchedulingWorkspace appointment details', () => {
  test('shows no details until an appointment is clicked', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await appointmentEvent();

    expect(details()).not.toBeInTheDocument();
  });

  test('clicking an appointment opens its details, which stay open once it leaves the calendar', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();

    const open = within(details() as HTMLElement);
    expect(await open.findByText('Miles Cooper')).toBeInTheDocument();
    expect(open.getByText('booked')).toBeInTheDocument();
    expect(open.getByText('Ultrasound Imaging')).toBeInTheDocument();

    const isDrawn = (): boolean =>
      [...document.querySelectorAll('.appointment')].some((event) => event.textContent?.includes('Miles Cooper'));
    const hiddenNotice = "None of this appointment's calendars are shown.";

    // The visit is on Dr. Rivera's calendar alone.
    const riveraRow = screen.getByRole('button', { name: /Dr. Maya Rivera/, pressed: true });
    await userEvent.click(riveraRow);
    await waitFor(() => expect(isDrawn()).toBe(false));
    expect(open.getByText(hiddenNotice)).toBeInTheDocument();

    // Someone else checks the patient in, which the calendar loads on showing the calendar again.
    const stored = await medplum.repo.readResource<Appointment>('Appointment', APPOINTMENT.id);
    await medplum.repo.updateResource<Appointment>({ ...stored, status: 'arrived' });
    medplum.invalidateAll();
    await userEvent.click(riveraRow);
    await waitFor(() => expect(open.getByText('arrived')).toBeInTheDocument());
    expect(open.queryByText(hiddenNotice)).not.toBeInTheDocument();

    // Another week is plain from the visit's time, so needs no notice. The pane keeps the copy the
    // calendar last loaded.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(isDrawn()).toBe(false));
    expect(open.getByText('arrived')).toBeInTheDocument();
    expect(open.queryByText(hiddenNotice)).not.toBeInTheDocument();
  });

  test('a search sent before the open appointment is changed does not take its details back', async () => {
    // Once held, the calendar's Appointment searches wait until the test lets them through.
    let hold = false;
    const held: Promise<unknown>[] = [];
    const releases: (() => void)[] = [];
    const searchResources = medplum.searchResources.bind(medplum);
    vi.spyOn(medplum, 'searchResources').mockImplementation(((resourceType, query, options) => {
      const result = searchResources(resourceType, query, options);
      if (resourceType !== 'Appointment' || !hold) {
        return result;
      }
      held.push(result);
      return new Promise((resolve) => {
        releases.push(() => resolve(result));
      });
    }) as typeof medplum.searchResources);
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    const open = within(details() as HTMLElement);
    expect(await open.findByText('booked')).toBeInTheDocument();

    // Showing Dr. Rivera's calendar again searches for the visit, which comes back still booked
    // only after it is checked in.
    hold = true;
    await userEvent.click(screen.getByRole('button', { name: /Dr. Maya Rivera/, pressed: true }));
    await userEvent.click(await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: false }));
    await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: true });
    await Promise.all(held);
    vi.setSystemTime(new Date(TODAY_AT_TEN.getTime() + 60 * 1000));
    await act(async () => {
      await medplum.updateResource({ ...APPOINTMENT, status: 'arrived' });
    });
    await waitFor(() => expect(open.getByText('arrived')).toBeInTheDocument());

    await act(async () => {
      releases.forEach((release) => release());
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    expect(open.getByText('arrived')).toBeInTheDocument();
  });

  test('closing the details leaves the appointment on the calendar', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    await userEvent.click(screen.getByRole('button', { name: 'Close appointment details' }));

    await waitFor(() => expect(details()).not.toBeInTheDocument());
    expect(await appointmentEvent()).toBeInTheDocument();
  });

  test('cancelling from the details runs the appointment through $cancel', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);

    await waitFor(async () => {
      const stored = await medplum.readResource('Appointment', APPOINTMENT.id);
      expect(stored.status).toBe('cancelled');
      // The operation is handed the reason as a coding out of the value set, which is
      // what it writes to the appointment.
      expect(stored.cancelationReason).toStrictEqual({
        coding: [
          {
            system: APPOINTMENT_CANCELLATION_REASON_CODE_SYSTEM,
            code: 'pat-fb',
            display: 'Patient: Feeling Better',
          },
        ],
      });
    });
  });

  test('cancelling redraws the details and the calendar from what came back', async () => {
    // Answered the way a server answers: the appointment comes back cancelled and the
    // client is told nothing else. The cancel stub would instead cancel *through* the
    // client, whose own write announces itself — and that would refresh both views here
    // whether or not the details announced anything, which is the thing under test.
    vi.spyOn(medplum, 'post').mockResolvedValue({ ...APPOINTMENT, status: 'cancelled' });
    const { container } = renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    expect(container.querySelector('.appointment.booked')).toBeInTheDocument();

    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);

    // The pane lands back on the details, describing what is now a cancelled visit with
    // nothing left to press.
    await waitFor(() => expect(within(details() as HTMLElement).getByText('cancelled')).toBeInTheDocument());
    expect(cancelButton()).not.toBeInTheDocument();

    // And the grid drops the visit on the same announcement, without re-fetching, since
    // cancelled appointments are not drawn on the calendar.
    await waitFor(() => expect(container.querySelector('.appointment')).not.toBeInTheDocument());
  });

  test('confirming a pending appointment redraws the details and the calendar as booked', async () => {
    await medplum.updateResource({ ...APPOINTMENT, status: 'pending' });
    // Answered the way a server answers, for the same reason as the cancellation above:
    // the stub's own writes would announce themselves.
    vi.spyOn(medplum, 'post').mockResolvedValue({
      resourceType: 'Bundle',
      type: 'transaction-response',
      entry: [{ resource: { ...APPOINTMENT, status: 'booked' } }],
    });
    const { container } = renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    expect(container.querySelector('.appointment.pending')).toBeInTheDocument();

    await userEvent.click(within(details() as HTMLElement).getByRole('button', { name: 'Confirm' }));

    // Booked now, so there is nothing left to confirm.
    await waitFor(() => expect(within(details() as HTMLElement).getByText('booked')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
    await waitFor(() => expect(container.querySelector('.appointment.booked')).toBeInTheDocument());
  });

  test('a refusal does not outlive the details it was raised in', async () => {
    vi.spyOn(medplum, 'post').mockRejectedValue(new Error('Appointment cannot be canceled'));
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    await openCancellation();
    await chooseReason();
    await userEvent.click(confirmButton() as HTMLElement);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Close appointment details' }));
    await waitFor(() => expect(details()).not.toBeInTheDocument());
    await clickAppointment();
    await openCancellation();

    // Closed is unmounted, so what the pane says now is only about the appointment being
    // opened — and the reason chosen for the cancellation that failed is gone with it,
    // leaving nothing to cancel against.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
  });

  test('cancellation reasons come from the default binding', async () => {
    const expand = vi.spyOn(medplum, 'valueSetExpand');
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();
    await openCancellation();
    await chooseReason();

    expect(expand).toHaveBeenCalledWith(
      expect.objectContaining({ url: APPOINTMENT_CANCELLATION_REASON_VALUE_SET }),
      expect.anything()
    );
  });

  test('a supplied value set is what cancellation reasons are searched in', async () => {
    const expand = vi.spyOn(medplum, 'valueSetExpand');
    renderWithMedplum(
      <SchedulingWorkspace
        defaultServiceFacility={MainClinic}
        appointmentCancellationReasonValueSet="http://example.com/ValueSet/our-reasons"
      />,
      medplum
    );
    openFilters();

    await clickAppointment();
    await openCancellation();
    await userEvent.type(screen.getByPlaceholderText('Search reasons'), 'Ran');

    await waitFor(() =>
      expect(expand).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'http://example.com/ValueSet/our-reasons' }),
        expect.anything()
      )
    );
    // And the binding it replaced is not asked for at all.
    expect(expand).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: APPOINTMENT_CANCELLATION_REASON_VALUE_SET }),
      expect.anything()
    );
  });

  test('clicking an appointment does not start a booking', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await clickAppointment();

    // An event click is not a selection gesture on the grid behind it.
    expect(screen.queryByRole('tab', { name: 'Book Appointment' })).not.toBeInTheDocument();
  });
});

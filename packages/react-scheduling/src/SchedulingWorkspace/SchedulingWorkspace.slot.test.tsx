// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, toAppointmentSiteReference } from '@medplum/core';
import type { Appointment, Slot } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { addDays, formatZonedDateTimeInput } from '../AppointmentFinder/AppointmentFinder.times';
import { DrRiveraPractitioner, DrRiveraSchedule, MainClinic, SchedulingFixtures } from '../stories/scheduling';
import { pillRemoveButton } from '../test-utils/asyncAutocomplete';
import { renderWithMedplum, screen, userEvent, waitFor, within } from '../test-utils/render';
import { SchedulingWorkspace } from './SchedulingWorkspace';
import { formatWhen } from './SchedulingWorkspace.utils';

// The calendar opens on today, so everything is dated into the week on screen.
const TODAY_AT = (hours: number, minutes = 0): string =>
  new Date(new Date().setHours(hours, minutes, 0, 0)).toISOString();

const BLOCKED_SLOT: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-rivera-lunch',
  status: 'busy-unavailable',
  start: TODAY_AT(12),
  end: TODAY_AT(13),
  schedule: createReference(DrRiveraSchedule),
  comment: 'Lunch',
};

const APPOINTMENT: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera',
  status: 'booked',
  start: TODAY_AT(10),
  end: TODAY_AT(11),
  participant: [
    { status: 'accepted', actor: { reference: 'Patient/pt-cooper', display: 'Miles Cooper' } },
    { status: 'accepted', actor: createReference(DrRiveraPractitioner) },
  ],
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
};

let medplum: MockClient;

beforeEach(async () => {
  // At the visit, so a run late in the day does not find it closed to changes.
  vi.setSystemTime(new Date(APPOINTMENT.start as string));
  medplum = new MockClient();
  for (const resource of [...SchedulingFixtures, BLOCKED_SLOT, APPOINTMENT]) {
    await medplum.createResource(resource);
  }
});

const FILTERED_NOTICE = 'The calendar filters hide this blocked time.';

function slotDetails(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Blocked time details' });
}

/**
 * Replaces what a field holds with the given text.
 * @param field - The field to type into.
 * @param text - What it should hold.
 */
async function retype(field: HTMLElement, text: string): Promise<void> {
  await userEvent.clear(field);
  if (text) {
    await userEvent.type(field, text);
  }
}

function appointmentDetails(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Appointment details' });
}

/**
 * Moves the Service Facility filter to another site, taking the pill off first as a user must.
 * @param from - The site the filter is on.
 * @param to - The site to move it to.
 */
async function changeSite(from: string, to: string): Promise<void> {
  await userEvent.click(pillRemoveButton(from));
  await userEvent.click(screen.getByPlaceholderText('Choose a service facility'));
  await userEvent.click(await within(await screen.findByRole('listbox')).findByText(to));
}

describe('SchedulingWorkspace blocked time details', () => {
  test('clicking blocked time opens its details, in the pane appointments use', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    expect(pane.getByText('Status').nextElementSibling).toHaveTextContent('busy-unavailable');
    expect(await pane.findByText('Dr. Maya Rivera')).toBeInTheDocument();
    expect(pane.getByText(formatWhen(BLOCKED_SLOT) as string)).toBeInTheDocument();
    expect(pane.getByText('Lunch')).toBeInTheDocument();
    expect(screen.getByText('Blocked').closest('.slot')).toHaveClass('selected');

    // An appointment takes the pane over, and the selection with it, and blocked time takes it back.
    await userEvent.click(screen.getByText('Miles Cooper'));
    expect(appointmentDetails()).toBeInTheDocument();
    expect(slotDetails()).not.toBeInTheDocument();
    expect(screen.getByText('Miles Cooper', { selector: '.appointment *' }).closest('.appointment')).toHaveClass(
      'selected'
    );
    expect(screen.getByText('Blocked').closest('.slot')).not.toHaveClass('selected');
    await userEvent.click(screen.getByText('Blocked'));
    expect(slotDetails()).toBeInTheDocument();
    expect(appointmentDetails()).not.toBeInTheDocument();

    // It stays open once off the calendar. Another week needs no notice, as its time says why.
    await userEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(screen.queryByText('Blocked')).not.toBeInTheDocument());
    expect(within(slotDetails() as HTMLElement).queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('Blocked');

    const riveraRow = screen.getByRole('button', { name: /Dr. Maya Rivera/, pressed: true });
    await userEvent.click(riveraRow);
    await waitFor(() => expect(screen.queryByText('Blocked')).not.toBeInTheDocument());
    expect(
      within(slotDetails() as HTMLElement).getByText("This blocked time's calendar isn't shown.")
    ).toBeInTheDocument();
    await userEvent.click(riveraRow);
    await screen.findByText('Blocked');
    expect(within(slotDetails() as HTMLElement).queryByRole('alert')).not.toBeInTheDocument();

    // A filter leaves blocked time on a calendar it keeps listed: no appointment holds it. The
    // visit records the main clinic, so it is what the satellite takes off.
    await changeSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');
    await waitFor(() => expect(screen.queryByText('Miles Cooper')).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: true })).toBeInTheDocument();
    expect(await screen.findByText('Blocked')).toBeInTheDocument();
    expect(within(slotDetails() as HTMLElement).queryByRole('alert')).not.toBeInTheDocument();
    await changeSite('Uro Associates - Satellite', 'Uro Associates - Main Clinic');
    await screen.findByText('Miles Cooper');

    await userEvent.click(screen.getByRole('button', { name: 'Close blocked time details' }));
    await waitFor(() => expect(slotDetails()).not.toBeInTheDocument());
    expect(screen.getByText('Blocked').closest('.slot')).not.toHaveClass('selected');
  });

  test('blocked time that began before the week shows on it', async () => {
    await medplum.deleteResource('Slot', BLOCKED_SLOT.id);
    await medplum.createResource<Slot>({
      ...BLOCKED_SLOT,
      id: 'slot-rivera-vacation',
      start: addDays(new Date(), -14).toISOString(),
      end: addDays(new Date(), 14).toISOString(),
      comment: 'Vacation',
    });
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click((await screen.findAllByText('Blocked'))[0]);
    expect(within(slotDetails() as HTMLElement).getByText('Vacation')).toBeInTheDocument();
  });

  test('a filter hiding a visit hides the Slots it holds, saying so on one left open', async () => {
    await medplum.deleteResource('Slot', BLOCKED_SLOT.id);
    const buffer = await medplum.createResource<Slot>({
      resourceType: 'Slot',
      status: 'busy-unavailable',
      start: TODAY_AT(11),
      end: TODAY_AT(11, 15),
      schedule: createReference(DrRiveraSchedule),
      comment: 'buffer after appointment',
    });
    await medplum.updateResource({ ...APPOINTMENT, slot: [createReference(buffer)] });
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));

    // The visit records the main clinic, so the satellite hides it, and its buffer with it.
    await changeSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');
    await waitFor(() => expect(screen.queryByText('Blocked')).not.toBeInTheDocument());
    expect(within(slotDetails() as HTMLElement).getByText(FILTERED_NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Dr. Maya Rivera/, pressed: true })).toBeInTheDocument();
  });

  test('editing moves blocked time and changes its notes', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    const save = (): HTMLElement => pane.getByRole('button', { name: 'Save Changes' });
    // Editing waits until no appointment is found holding the slot.
    await waitFor(() => expect(pane.getByRole('button', { name: 'Edit' })).toBeEnabled());

    // Cancelling leaves the slot as it was.
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    expect(save()).toBeDisabled();
    expect(pane.getByRole('heading', { name: 'Edit blocked time' })).toBeInTheDocument();
    await userEvent.click(pane.getByRole('button', { name: 'Back to Blocked Time' }));
    expect(pane.queryByLabelText('Starts')).not.toBeInTheDocument();
    expect(pane.getByText(formatWhen(BLOCKED_SLOT) as string)).toBeInTheDocument();

    // It cannot end before it starts.
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    await retype(pane.getByLabelText('Ends'), formatZonedDateTimeInput(new Date(TODAY_AT(11))));
    expect(pane.getByText('Must end after it starts.')).toBeInTheDocument();
    expect(save()).toBeDisabled();

    await retype(pane.getByLabelText('Ends'), formatZonedDateTimeInput(new Date(TODAY_AT(13, 30))));
    await retype(pane.getByLabelText('Notes'), 'Long lunch');
    await userEvent.click(save());

    const moved = { start: BLOCKED_SLOT.start, end: TODAY_AT(13, 30) };
    expect(await pane.findByText(formatWhen(moved) as string)).toBeInTheDocument();
    expect(pane.getByText('Long lunch')).toBeInTheDocument();
    const stored = await medplum.readResource('Slot', BLOCKED_SLOT.id);
    expect(new Date(stored.end).getTime()).toBe(new Date(moved.end).getTime());
    expect(stored.comment).toBe('Long lunch');

    // Clearing the notes leaves the comment off.
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    await retype(pane.getByLabelText('Notes'), '');
    await userEvent.click(save());
    await waitFor(() => expect(pane.queryByText('Long lunch')).not.toBeInTheDocument());
    expect(pane.queryByText('Notes')).not.toBeInTheDocument();
    expect((await medplum.readResource('Slot', BLOCKED_SLOT.id)).comment).toBeUndefined();

    // A change made elsewhere since the slot was loaded is refused rather than overwritten.
    const current = await medplum.repo.readResource<Slot>('Slot', BLOCKED_SLOT.id);
    await medplum.repo.updateResource<Slot>({ ...current, comment: 'Staff meeting' });
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    await retype(pane.getByLabelText('Notes'), 'Dentist');
    await userEvent.click(save());
    expect(await pane.findByText('This blocked time changed since you opened it')).toBeInTheDocument();
    expect((await medplum.repo.readResource<Slot>('Slot', BLOCKED_SLOT.id)).comment).toBe('Staff meeting');

    // Reloading shows the newer version, which can then be edited.
    await userEvent.click(pane.getByRole('button', { name: 'Reload' }));
    expect(await pane.findByText('Staff meeting')).toBeInTheDocument();
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    await retype(pane.getByLabelText('Notes'), 'Dentist');
    await userEvent.click(save());
    expect(await pane.findByText('Dentist')).toBeInTheDocument();
    expect((await medplum.readResource('Slot', BLOCKED_SLOT.id)).comment).toBe('Dentist');

    // Reloading one deleted elsewhere takes it off the calendar.
    const latest = await medplum.repo.readResource<Slot>('Slot', BLOCKED_SLOT.id);
    await medplum.repo.updateResource<Slot>({ ...latest, comment: 'Out sick' });
    await userEvent.click(pane.getByRole('button', { name: 'Edit' }));
    await retype(pane.getByLabelText('Notes'), 'Dentist again');
    await userEvent.click(save());
    await pane.findByText('This blocked time changed since you opened it');
    await medplum.repo.deleteResource('Slot', BLOCKED_SLOT.id);
    await userEvent.click(pane.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(slotDetails()).not.toBeInTheDocument());
    expect(screen.queryByText('Blocked')).not.toBeInTheDocument();
  });

  test('deleting blocked time takes it off the calendar, once confirmed', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    await waitFor(() => expect(pane.getByRole('button', { name: 'Delete' })).toBeEnabled());

    // Backing out deletes nothing.
    await userEvent.click(pane.getByRole('button', { name: 'Delete' }));
    expect(pane.getByRole('heading', { name: 'Delete blocked time' })).toBeInTheDocument();
    await userEvent.click(pane.getByRole('button', { name: 'Back to Blocked Time' }));
    expect(pane.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(await medplum.readResource('Slot', BLOCKED_SLOT.id)).toBeDefined();

    // A refusal is shown, and the pane stays open to try again.
    vi.spyOn(medplum, 'deleteResource').mockRejectedValueOnce(new Error('Forbidden'));
    await userEvent.click(pane.getByRole('button', { name: 'Delete' }));
    await userEvent.click(pane.getByRole('button', { name: 'Confirm Delete' }));
    expect(await pane.findByText('Forbidden')).toBeInTheDocument();
    await userEvent.click(pane.getByRole('button', { name: 'Back to Blocked Time' }));
    expect(pane.queryByText('Forbidden')).not.toBeInTheDocument();

    await userEvent.click(pane.getByRole('button', { name: 'Delete' }));
    await userEvent.click(pane.getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => expect(slotDetails()).not.toBeInTheDocument());
    expect(screen.queryByText('Blocked')).not.toBeInTheDocument();
    await expect(medplum.readResource('Slot', BLOCKED_SLOT.id)).rejects.toThrow();
  });

  test('blocked time an appointment holds is left to the appointment', async () => {
    // As `$book` holds a buffer: a Slot of its own, apart from the visit's time.
    await medplum.updateResource<Appointment>({ ...APPOINTMENT, slot: [createReference(BLOCKED_SLOT)] });
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    expect(
      await pane.findByText('This time is held by an appointment. Reschedule or cancel the appointment to change it.')
    ).toBeInTheDocument();
    expect(pane.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(pane.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(pane.getByText('Lunch')).toBeInTheDocument();
  });

  test('blocked time an appointment past its edit window holds offers no reschedule or cancel', async () => {
    const twoDaysAgo = (hours: number): string => new Date(Date.parse(TODAY_AT(hours)) - 48 * 3600_000).toISOString();
    await medplum.updateResource<Appointment>({
      ...APPOINTMENT,
      start: twoDaysAgo(10),
      end: twoDaysAgo(11),
      slot: [createReference(BLOCKED_SLOT)],
    });
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    expect(await pane.findByText('This time is held by an appointment.')).toBeInTheDocument();
  });

  test('blocked time a finished appointment holds offers no reschedule or cancel', async () => {
    await medplum.updateResource<Appointment>({
      ...APPOINTMENT,
      status: 'fulfilled',
      slot: [createReference(BLOCKED_SLOT)],
    });
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    expect(await pane.findByText('This time is held by an appointment.')).toBeInTheDocument();
    expect(pane.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(pane.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });

  test('blocked time stays locked when the check for an appointment fails', async () => {
    vi.spyOn(medplum, 'searchOne').mockRejectedValue(new Error('Forbidden'));
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await userEvent.click(await screen.findByText('Blocked'));
    const pane = within(slotDetails() as HTMLElement);
    expect(await pane.findByText('Forbidden')).toBeInTheDocument();
    expect(pane.getByRole('button', { name: 'Edit' })).toBeDisabled();
    expect(pane.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });
});

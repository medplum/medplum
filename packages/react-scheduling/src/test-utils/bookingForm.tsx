// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { formatDate } from '@medplum/core';
import type { Coding, Patient } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import type { MockInstance } from 'vitest';
import {
  AuthorizationFixtures,
  DiagnosisCodes,
  ElderJordanPatient,
  PatientFixtures,
  ProcedureCodes,
  SchedulingFixtures,
  SubClinicProviderFixtures,
  SurgicalFixtures,
} from '../stories/scheduling';
import { clickAutocompleteOption, removePill, settleAutocomplete, typeInAutocomplete } from './asyncAutocomplete';
import { act, fireEvent, screen, within } from './render';

// Drives the booking form the way a user does, for the tests of both the proposal
// form and the wrapper that books for it. Assertion-free: what each test proves
// differs, reaching the point where it can be proved does not.

/** A Monday, so the stub has weekday hours ahead of it on the default search day. */
export const MONDAY_MORNING = new Date(2026, 7, 17, 8, 0, 0);

export async function setupBookingClient(): Promise<MockClient> {
  const medplum = new MockClient();
  for (const resource of [
    ...SchedulingFixtures,
    ...SurgicalFixtures,
    ...AuthorizationFixtures,
    ...SubClinicProviderFixtures,
    ...PatientFixtures,
  ]) {
    await medplum.createResource(resource);
  }
  return medplum;
}

/**
 * A field of the booking form, by the label above it.
 *
 * Scoped to the booking pane, because the workspace's sidebar carries filters
 * with the same labels as some of the booking form's fields. Falls back to the
 * whole document for the tests that render the form on its own.
 *
 * @param label - Matches the label above the field.
 * @returns The field's search box.
 */
export function field(label: RegExp): HTMLElement {
  const pane = screen.queryByRole('region', { name: 'Book appointment' });
  return within(pane ?? document.body).getByRole('searchbox', { name: label });
}

/**
 * Chooses the imaging visit type, scoped to the field's own dropdown.
 *
 * The workspace names its visit types in the sidebar too, so an unscoped query for
 * the name would match the filter row as well as the option.
 */
export async function chooseImagingService(): Promise<void> {
  const listbox = await searchField(/visit type/i, 'Ultrasound');
  await act(async () => {
    fireEvent.click(within(listbox).getByText('Ultrasound Imaging'));
  });
  await settleAutocomplete();
}

/**
 * Names the visit type a practice designated as needing prior authorization.
 */
export async function chooseAuthorizedService(): Promise<void> {
  const listbox = await searchField(/visit type/i, 'Infusion');
  await act(async () => {
    fireEvent.click(within(listbox).getByText('Infusion Therapy'));
  });
  await settleAutocomplete();
}

/**
 * Gives one of the codes a prior authorization needs, by searching it and taking it off the list.
 *
 * Searching by code is what a scheduler does, and it is what tells two codes apart when their
 * descriptions share a long prefix. See {@link createCode} for the other way in, the code typed
 * over the top of a value set that never carried it.
 *
 * @param label - Matches the label above the field.
 * @param coding - The code to give, as the value set holds it.
 */
export async function enterCode(label: RegExp, coding: Coding): Promise<void> {
  const listbox = await searchField(label, coding.code as string);
  await act(async () => {
    fireEvent.click(within(listbox).getByText(coding.display as string));
  });
  await settleAutocomplete();
}

/**
 * Gives a code by typing it and taking the "+ Create" row, rather than picking one off the list.
 *
 * What a scheduler does for a code their terminology has not got: the value set is a starting
 * point for these fields, not the bounds of what can be billed against.
 *
 * @param label - Matches the label above the field.
 * @param code - The code to type.
 */
export async function createCode(label: RegExp, code: string): Promise<void> {
  await typeInAutocomplete(field(label), code);
  await clickAutocompleteOption(`+ Create ${code}`);
  await settleAutocomplete();
}

/**
 * The box attesting the supporting documentation was verified.
 * @returns The checkbox.
 */
export function medicalNecessityBox(): HTMLElement {
  return screen.getByRole('checkbox', { name: /medical necessity/i });
}

/** Ticks the box attesting the supporting documentation was verified. */
export async function confirmMedicalNecessity(): Promise<void> {
  await act(async () => {
    fireEvent.click(medicalNecessityBox());
  });
  await settleAutocomplete();
}

/** Gives one of each code and the attestation, which is all a designated visit type needs. */
export async function enterAuthorizationDetails(): Promise<void> {
  await enterCode(/procedure code/i, ProcedureCodes[0]);
  await enterCode(/diagnosis code/i, DiagnosisCodes[0]);
  await confirmMedicalNecessity();
}

/**
 * Opens one role's field on everything it has, by focusing: `fireEvent.change` to the
 * value already in the box is not a change.
 *
 * @param role - The field to open.
 * @returns The field's search box.
 */
export async function openRoleField(role: RegExp): Promise<HTMLElement> {
  const input = field(role);
  await act(async () => {
    fireEvent.focus(input);
  });
  await settleAutocomplete();
  return input;
}

/**
 * Searches one field and returns the dropdown that field owns.
 *
 * Several autocompletes are on screen at once and a dropdown stays in the document
 * once opened, so an unscoped query could read — or click — another field's option.
 *
 * @param label - Matches the label above the field.
 * @param query - What to type, which is what the search narrows on.
 * @returns The field's dropdown.
 */
export async function searchField(label: RegExp, query: string): Promise<HTMLElement> {
  const input = field(label);
  await typeInAutocomplete(input, query);

  const listboxId = input.getAttribute('aria-controls');
  const listbox = listboxId && document.getElementById(listboxId);
  if (!listbox) {
    throw new Error(`No dropdown found for ${label.source}`);
  }
  return listbox;
}

/**
 * Adds another row to a field that takes one value per row: a second provider, or a second procedure.
 * @param lowercaseLabel - What one row holds, as the form writes it, e.g. `provider` or `procedure`.
 */
export async function addRow(lowercaseLabel: string): Promise<void> {
  const button = screen.getByRole('button', { name: `Add another ${lowercaseLabel}` });
  await act(async () => {
    fireEvent.click(button);
  });
  await settleAutocomplete();
}

export async function chooseActor(role: RegExp, query: string, name: string): Promise<void> {
  const listbox = await searchField(role, query);
  await act(async () => {
    fireEvent.click(within(listbox).getByText(name));
  });
  await settleAutocomplete();
}

/**
 * Chooses a site in the service facility field, which holds one value at a time.
 * @param query - What to type.
 * @param name - The site to click out of what came back.
 */
export async function chooseSite(query: string, name: string): Promise<void> {
  const listbox = await searchField(/service facility/i, query);
  await act(async () => {
    fireEvent.click(within(listbox).getByText(name));
  });
  await settleAutocomplete();
}

/**
 * Moves the service facility field to another site. Holding one value hides its search
 * box, so the pill comes off first, as it does for a user.
 * @param from - The site chosen now.
 * @param query - What to type for the new one.
 * @param name - The new site, as the field lists it.
 */
export async function changeSite(from: string, query: string, name: string): Promise<void> {
  await removePill(from);
  await chooseSite(query, name);
}

/** Opens the time search, which is what sends the `$find` request. */
export async function openTimeFinder(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /find a time|change time/i }));
  });
  await settleAutocomplete();
}

/**
 * The link beside a typed time's length, which opens the field it is changed in, or null when
 * no time can be typed.
 * @returns The button, or null.
 */
export function durationEditorButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Change duration' });
}

/** Opens the field a typed time's length is changed in. */
export async function openDurationEditor(): Promise<void> {
  await act(async () => {
    fireEvent.click(durationEditorButton() as HTMLElement);
  });
}

/**
 * The field a typed time's length is changed in, or null while it is closed.
 * @returns The field, or null.
 */
export function durationField(): HTMLInputElement | null {
  return screen.queryByLabelText<HTMLInputElement>('Custom duration (minutes)');
}

/**
 * Types a typed time's length into its field, opening it first if need be.
 * @param minutes - The length, as typed.
 */
export async function typeDuration(minutes: string): Promise<void> {
  if (!durationField()) {
    await openDurationEditor();
  }
  fireEvent.change(durationField() as HTMLInputElement, { target: { value: minutes } });
}

/**
 * A day in the time search's calendar.
 * @param dayOfMonth - The number the cell is labelled with.
 * @returns The button for that day.
 */
export function dayCell(dayOfMonth: string): HTMLElement {
  return screen.getByRole('button', { name: dayOfMonth });
}

/**
 * Clicks a day in the time search's calendar.
 * @param dayOfMonth - The number the cell is labelled with.
 */
export async function chooseDay(dayOfMonth: string): Promise<void> {
  await act(async () => {
    fireEvent.click(dayCell(dayOfMonth));
  });
  await settleAutocomplete();
}

/**
 * Drags across the calendar, which asks for the stretch of days the drag covered.
 *
 * Only the two ends are travelled: a drag asks for the days between where it began and
 * where it was let go, so the days passed over on the way change nothing but the band
 * drawn mid-drag, which `CalendarDateInput` proves for itself. Don't restore a step per
 * day here — it costs a render each and settles nothing.
 *
 * One step per act, though, because the day a drag has reached is read back out of
 * state on the next render: a press and a move inside one act would leave the move
 * looking at a drag that had not begun, and the release would ask for a single day.
 * The release goes to the window, where the calendar listens for it — a drag is let go
 * of wherever the pointer has got to, which need not be a day.
 *
 * @param from - The number the cell the drag begins on is labelled with.
 * @param to - The number the cell it is let go on is labelled with.
 */
export async function dragDays(from: string, to: string): Promise<void> {
  await act(async () => {
    fireEvent.pointerDown(dayCell(from));
  });
  await act(async () => {
    fireEvent.pointerOver(dayCell(to));
  });
  await act(async () => {
    fireEvent.pointerUp(window);
  });
  await settleAutocomplete();
}

/**
 * Shift-clicks a day, which moves the nearer end of the days on show to it.
 *
 * Fires only the click, which is what carries the shift: surviving the press that a
 * real shift-click follows (the same press that would otherwise start a drag) is
 * `CalendarDateInput`'s own concern, and is covered by its own tests.
 *
 * @param dayOfMonth - The number the cell is labelled with.
 */
export async function shiftChooseDay(dayOfMonth: string): Promise<void> {
  await act(async () => {
    fireEvent.click(dayCell(dayOfMonth), { shiftKey: true });
  });
  await settleAutocomplete();
}

/** Pages the calendar on to the next month. */
export async function showNextMonth(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /next month/i }));
  });
  await settleAutocomplete();
}

/**
 * Chooses how many weeks in a row to book.
 * @param label - The option to choose, as the field lists it.
 */
export async function chooseRepeat(label: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('textbox', { name: 'Repeat' }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('option', { name: label }));
  });
}

/** Asks for the next couple of days under the ones already on screen. */
export async function showMoreDays(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /show more days/i }));
  });
  await settleAutocomplete();
}

/**
 * Picks the first time on offer, by position: times are read at the site, whose
 * timezone is not the runner's.
 *
 * @returns The label of the time that was picked.
 */
export async function chooseFirstOfferedTime(): Promise<string> {
  const [firstGroup] = await screen.findAllByTestId(/^slot-group-/);
  const [firstTime] = within(firstGroup).getAllByRole('button');
  const label = firstTime.textContent ?? '';
  await act(async () => {
    fireEvent.click(firstTime);
  });
  return label;
}

/** Picks the next time along, for a change of mind about the first. */
export async function chooseSecondOfferedTime(): Promise<void> {
  const [firstGroup] = await screen.findAllByTestId(/^slot-group-/);
  const [, secondTime] = within(firstGroup).getAllByRole('button');
  await act(async () => {
    fireEvent.click(secondTime);
  });
}

/**
 * Matches the pill holding one code.
 *
 * A code pill leads with the code and continues with its description, so it is matched on the code
 * it starts with rather than on the whole of what it reads.
 *
 * @param coding - The code the pill should be holding.
 * @returns A matcher for that pill.
 */
export function codePill(coding: Coding): RegExp {
  return new RegExp(`^${(coding.code as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `);
}

/**
 * Whether a field is holding a value, read off the pill rather than the state: the
 * fields ignore `defaultValue` after mount, so a cleared form could still show one.
 *
 * @param name - The value's label.
 * @returns Whether a pill is showing it.
 */
export function hasPill(name: string | RegExp): boolean {
  return screen.queryAllByText(name).some((node) => node.className.includes('Pill'));
}

/**
 * The field holding the chosen time, or null while no time has been chosen — without
 * `canBypassSchedulingRules` there is no field at all before one is picked, so its absence
 * is an assertion of its own.
 *
 * @returns The field, or null.
 */
export function chosenTimeField(): HTMLInputElement | null {
  return screen.queryByRole<HTMLInputElement>('textbox', { name: /date & time/i });
}

/**
 * The field a time is typed into, which takes the place of the chosen time's read-only one
 * when the user may type a time.
 * @returns The field.
 */
export function typedTimeField(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>(/^Date & Time/);
}

/**
 * Whether one element comes before another in the document.
 *
 * Where a field sits is part of the behaviour: the form asks the criteria, finds the
 * time, then takes the details, and the chosen time belongs above the control that
 * produced it. Only document order carries either.
 *
 * @param first - The element expected to come first.
 * @param second - The element expected to follow it.
 * @returns Whether they are in that order.
 */
export function isBefore(first: Element, second: Element): boolean {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * Every `$find` the form has asked for, in the order it asked.
 * @param get - A spy on the client's `get`.
 * @returns The request urls.
 */
export function findRequests(get: MockInstance<MedplumClient['get']>): string[] {
  return get.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes('Appointment/$find') || url.includes('Appointment/%24find'));
}

/**
 * What the most recent `$find` asked for.
 * @param get - A spy on the client's `get`.
 * @returns The search parameters, or undefined when nothing was asked.
 */
export function lastFindParams(get: MockInstance<MedplumClient['get']>): URLSearchParams | undefined {
  const last = findRequests(get).at(-1);
  return last ? new URL(last, 'https://example.com').searchParams : undefined;
}

/**
 * The `start` the most recent `$find` asked for.
 * @param get - A spy on the client's `get`.
 * @returns The `start` parameter, or undefined when nothing was asked.
 */
export function lastFindStart(get: MockInstance<MedplumClient['get']>): string | undefined {
  return lastFindParams(get)?.get('start') ?? undefined;
}

/**
 * The `end` of the window the last `$find` asked for.
 * @param get - The spy on the client's `get`.
 * @returns The `end` search parameter, or undefined when nothing was searched.
 */
export function lastFindEnd(get: MockInstance<MedplumClient['get']>): string | undefined {
  return lastFindParams(get)?.get('end') ?? undefined;
}

/**
 * The action that finds a time, under whichever of its three labels.
 * @returns The button.
 */
export function finderButton(): HTMLElement {
  return screen.getByRole('button', { name: /find a time|change time|close time finder/i });
}

/**
 * The action that writes the booking.
 * @returns The button.
 */
/** The Book button's label: "Book appointment", or "Book 3 appointments" for a series. */
const BOOK_BUTTON_NAME = /^book (\d+ )?appointments?$/i;

export function bookButton(): HTMLElement {
  return screen.getByRole('button', { name: BOOK_BUTTON_NAME });
}

/**
 * What one patient's option row reads under their name.
 * @param patient - The patient on offer.
 * @param mrn - Their medical record number, for a patient with one on file.
 * @returns The line that tells them apart from a namesake.
 */
export function patientDetail(patient: Patient, mrn?: string): string {
  return [formatDate(patient.birthDate), mrn && `MRN ${mrn}`].filter(Boolean).join(' · ');
}

/**
 * Names the patient the visit is for.
 *
 * Chosen by the line under the name rather than the name itself, because two of
 * the fixtures share one — which is the reason that line is there.
 *
 * @param query - What to type, which is what the search narrows on.
 * @param detail - The birth date and medical record number of the one to pick.
 */
export async function choosePatient(query: string, detail: string): Promise<void> {
  const input = field(/patient/i);
  await typeInAutocomplete(input, query);

  const listboxId = input.getAttribute('aria-controls');
  const listbox = listboxId && document.getElementById(listboxId);
  if (!listbox) {
    throw new Error('No dropdown found for the patient field');
  }
  await act(async () => {
    fireEvent.click(within(listbox).getByText(detail));
  });
  await settleAutocomplete();
}

/** Answers everything a booking needs: a visit type, a provider, a time, a patient. */
export async function fillBooking(): Promise<void> {
  await chooseImagingService();
  await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
  await openTimeFinder();
  await chooseFirstOfferedTime();
  await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
}

/**
 * Answers everything a booking of a designated visit type needs except the fields its
 * eligibility asks for.
 *
 * They are left out so that a test can find the form holding every other answer, which is what
 * proves those fields are the thing blocking it.
 */
export async function fillAuthorizedBooking(): Promise<void> {
  await chooseAuthorizedService();
  await chooseActor(/provider/i, 'chen', 'Dr. Wei Chen');
  await openTimeFinder();
  await chooseFirstOfferedTime();
  await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
}

/** Confirms the booking. */
export async function clickBook(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: BOOK_BUTTON_NAME }));
  });
  await settleAutocomplete();
}

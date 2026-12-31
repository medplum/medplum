// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_THEME } from '@mantine/core';
import { SchedulingColorURI } from '@medplum/core';
import type { Resource } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import type { SinonFakeTimers } from 'sinon';
import { useFakeTimers } from 'sinon';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BOOKABLE_ACTOR_TYPES } from '../actors';
import {
  CalendarWeekFixtures,
  MainClinic,
  SatelliteClinic,
  SchedulingFixtures,
  TelehealthService,
} from '../stories/scheduling';
import { hasPill } from '../test-utils/bookingForm';
import { act, renderWithMedplum, screen, userEvent, waitFor, within } from '../test-utils/render';
import { changeFilterSite, chooseFilter, clearFilter, openFilters } from '../test-utils/workspaceFilters';
import { SchedulingWorkspace } from './SchedulingWorkspace';

async function setupClient(resources: readonly Resource[] = SchedulingFixtures): Promise<MockClient> {
  const medplum = new MockClient();
  for (const resource of resources) {
    await medplum.createResource(resource);
  }
  return medplum;
}

/**
 * A calendar's row in the sidebar, picked out from the slots on the calendar, which name whose
 * time they hold too.
 *
 * @param label - The calendar's row label.
 * @returns The row's button.
 */
function calendarRow(label: string): HTMLElement {
  const row = screen
    .getAllByText(label)
    .map((element) => element.closest('button'))
    .find(Boolean);
  if (!row) {
    throw new Error(`No sidebar row for ${label}`);
  }
  return row;
}

const FILTERED_NOTICE = 'The calendar filters hide this appointment.';

/**
 * The appointment events on the calendar for a patient.
 *
 * @param patient - The patient's name, which is what an appointment event is titled.
 * @returns The events.
 */
function appointmentEvents(patient: string): Element[] {
  return [...document.querySelectorAll('.appointment')].filter((event) => event.textContent?.includes(patient));
}

/**
 * The color a patient's one appointment event is drawn in.
 *
 * @param patient - The patient's name.
 * @returns The color FullCalendar was handed.
 */
function eventColor(patient: string): string | undefined {
  return (appointmentEvents(patient)[0] as HTMLElement | undefined)?.style.getPropertyValue('--fc-event-color');
}

/**
 * The color a service type is keyed in, in the legend below the calendar.
 *
 * @param label - The service type's name.
 * @returns The color its swatch shows, as FullCalendar is handed an event's color.
 */
async function serviceTypeColor(label: string): Promise<string | undefined> {
  await userEvent.hover(screen.getByRole('button', { name: 'Legend' }));
  const row = (await within(await screen.findByRole('dialog')).findByText(label)).closest('.mantine-Group-root');
  const color = /--mantine-color-([a-z]+)-7/.exec(row?.innerHTML ?? '')?.[1];
  return color && DEFAULT_THEME.colors[color][7];
}

describe('SchedulingWorkspace', () => {
  test('deselecting a provider marks its row inactive', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
    const providerRow = screen.getByText('Dr. Maya Rivera').closest('button') as HTMLElement;
    expect(providerRow).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(providerRow);

    expect(providerRow).toHaveAttribute('aria-pressed', 'false');
  });

  test('paints the workspace in the backgroundColor it is given', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} backgroundColor="gray.0" />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
    const root = document.querySelector<HTMLElement>('[style*="--scheduling-workspace-background"]');
    expect(root).toContainElement(screen.getByText('Dr. Maya Rivera'));
    expect(root?.style.getPropertyValue('--scheduling-workspace-background')).toBe('var(--mantine-color-gray-0)');
  });

  test('deselecting a device marks its row inactive', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument());
    const deviceRow = screen.getByText('Ultrasound 1 (Main Campus)').closest('button') as HTMLElement;
    expect(deviceRow).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(deviceRow);

    expect(deviceRow).toHaveAttribute('aria-pressed', 'false');
  });

  test('deselecting a room marks its row inactive', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('Exam Room A')).toBeInTheDocument());
    const roomRow = screen.getByText('Exam Room A').closest('button') as HTMLElement;
    expect(roomRow).toHaveAttribute('aria-pressed', 'true');

    await userEvent.click(roomRow);

    expect(roomRow).toHaveAttribute('aria-pressed', 'false');
  });

  test('collapsing the sidebar hides it, and expanding it keeps what was deselected', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
    const providerRow = calendarRow('Dr. Maya Rivera');
    await userEvent.click(providerRow);

    const toggle = screen.getByRole('button', { name: 'Hide Calendar Filters' });
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')).toContainElement(providerRow);
    await userEvent.click(toggle);
    expect(providerRow).not.toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Show Calendar Filters' }));
    expect(providerRow).toBeVisible();
    expect(providerRow).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: 'Show Calendar Filters' })).toBeNull();
  });

  test('marks the filter toggle with how many filters are applied', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();
    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());

    const toggle = screen.getByRole('button', { name: 'Hide Calendar Filters' });
    const dot = (): Element | null =>
      toggle.closest('.mantine-Indicator-root')?.querySelector('.mantine-Indicator-indicator') ?? null;
    expect(dot()).toBeNull();
    expect(toggle).not.toHaveAccessibleDescription();

    await userEvent.click(calendarRow('Dr. Maya Rivera'));
    await userEvent.click(calendarRow('Exam Room A'));
    expect(dot()).not.toBeNull();
    expect(toggle).toHaveAccessibleDescription('2 Applied');

    await userEvent.click(calendarRow('Dr. Maya Rivera'));
    await userEvent.click(calendarRow('Exam Room A'));
    expect(dot()).toBeNull();
    expect(toggle).not.toHaveAccessibleDescription();

    // An unchecked calendar a site takes off the list stops counting until it is listed again.
    // The site itself never counts: every view has one.
    await userEvent.click(calendarRow('Exam Room A'));
    expect(toggle).toHaveAccessibleDescription('1 Applied');
    await changeFilterSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');
    await waitFor(() => expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument());
    expect(toggle).not.toHaveAccessibleDescription();

    await changeFilterSite('Uro Associates - Satellite', 'Uro Associates - Main Clinic');
    await waitFor(() => expect(calendarRow('Exam Room A')).toHaveAttribute('aria-pressed', 'false'));
    expect(toggle).toHaveAccessibleDescription('1 Applied');
  });

  test('counts the Visit Type filter once however many it holds, and the sites never', async () => {
    const medplum = await setupClient();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();
    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
    const toggle = screen.getByRole('button', { name: 'Hide Calendar Filters' });

    await chooseFilter('Add a service facility', 'Uro Associates - Satellite');
    await waitFor(() => expect(screen.getByText('Satellite Exam Room')).toBeInTheDocument());
    expect(toggle).not.toHaveAccessibleDescription();

    await chooseFilter('All visit types', 'Telehealth Consult');
    expect(toggle).toHaveAccessibleDescription('1 Applied');
    await chooseFilter('Add a visit type', 'Ultrasound Imaging');
    await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
    expect(toggle).toHaveAccessibleDescription('1 Applied');
  });

  test('shows the empty state for sections with no schedules', async () => {
    // A fresh MockClient always seeds its own default provider (Dr. Alice Smith)
    // and its Schedule, but no devices or rooms, so those two sections stay empty
    // without needing any scheduling fixtures.
    const medplum = await setupClient([]);
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => expect(screen.getByText('No devices found')).toBeInTheDocument());
    expect(screen.getByText('No rooms found')).toBeInTheDocument();
  });

  describe('Service facility filter', () => {
    test('lists and searches for no calendars until a site is chosen', async () => {
      const medplum = await setupClient();
      const search = vi.spyOn(medplum, 'search');
      renderWithMedplum(<SchedulingWorkspace />, medplum);
      openFilters();

      expect(await screen.findByText('Choose a service facility to see its calendars.')).toBeInTheDocument();
      expect(screen.queryByText('Dr. Maya Rivera')).not.toBeInTheDocument();
      expect(search.mock.calls.filter(([resourceType]) => resourceType === 'Schedule')).toHaveLength(0);

      await chooseFilter('Choose a service facility', 'Uro Associates - Main Clinic');

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      expect(screen.queryByText('Choose a service facility to see its calendars.')).not.toBeInTheDocument();
    });

    test('changing site narrows the calendars to the ones held there', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Exam Room A')).toBeInTheDocument());

      await changeFilterSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');

      // Exam Room A sits under the main clinic, two `partOf` hops from the satellite.
      await waitFor(() => expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument());
      expect(screen.getByText('Satellite Exam Room')).toBeInTheDocument();
    });

    test('taking the site off drops the calendars it listed', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();
      await waitFor(() => expect(screen.getByText('Exam Room A')).toBeInTheDocument());

      await clearFilter('Uro Associates - Main Clinic');

      expect(await screen.findByText('Choose a service facility to see its calendars.')).toBeInTheDocument();
      expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();
    });

    // Guards a performance regression. The candidate search is keyed on the chosen
    // visit type, so a site change that hands back an equal-but-new object for it fires
    // that search a second time. The fields hold the resource the user picked rather
    // than looking an id up in a list they re-fetched, which is what keeps the identity
    // stable — but nothing about that is visible, so it is worth asserting.
    test('changing site searches the calendars only once', async () => {
      const medplum = await setupClient();
      const search = vi.spyOn(medplum, 'search');
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      // Start by selecting a HealthcareService the satellite also holds, so the site
      // change below leaves it standing and the search has a reason to re-fire.
      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      await chooseFilter('All visit types', 'Telehealth Consult');
      await waitFor(() => expect(screen.getByText('No providers or staff found')).toBeInTheDocument());

      search.mockClear();
      await changeFilterSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');
      await waitFor(() => expect(screen.queryByPlaceholderText('Choose a service facility')).not.toBeInTheDocument());
      await waitFor(() => expect(screen.queryByLabelText(/^Loading /)).not.toBeInTheDocument());

      // The visit type still stands, so this is one site change and nothing else.
      expect(hasPill('Telehealth Consult')).toBe(true);
      // Check we have emitted only a single query per resource type
      expect(search.mock.calls.filter(([resourceType]) => resourceType === 'Schedule')).toHaveLength(
        BOOKABLE_ACTOR_TYPES.length
      );
    });
  });

  describe('Visit Type filter', () => {
    test('starts on All, with every calendar listed', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      // An empty field is what "all of them" reads as, so its placeholder standing —
      // rather than a pill covering it — is what says nothing is filtered.
      expect(screen.getByPlaceholderText('All visit types')).toBeInTheDocument();
      expect(screen.getByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument();
      expect(screen.getByText('Exam Room A')).toBeInTheDocument();
    });

    test('choosing a visit type narrows the calendars to the ones serving it', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());

      // Every fixture Schedule links to imaging, so telehealth leaves nothing behind.
      await chooseFilter('All visit types', 'Telehealth Consult');

      await waitFor(() => expect(screen.getByText('No providers or staff found')).toBeInTheDocument());
      expect(screen.getByText('No devices found')).toBeInTheDocument();
      expect(screen.getByText('No rooms found')).toBeInTheDocument();
    });

    test('choosing the visit type the calendars serve keeps them', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());

      await chooseFilter('All visit types', 'Ultrasound Imaging');

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      expect(screen.getByText('Ultrasound 1 (Main Campus)')).toBeInTheDocument();
    });

    test('going back to All restores the calendars a visit type hid', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      await chooseFilter('All visit types', 'Telehealth Consult');
      await waitFor(() => expect(screen.getByText('No providers or staff found')).toBeInTheDocument());

      await clearFilter('Telehealth Consult');

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      expect(screen.getByText('Exam Room A')).toBeInTheDocument();
    });

    test('a calendar hidden by hand can still be un-hidden after a round trip that dropped it', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      await userEvent.click(screen.getByText('Dr. Maya Rivera').closest('button') as HTMLElement);

      // Out of the list under telehealth, then back under All, still hidden...
      await chooseFilter('All visit types', 'Telehealth Consult');
      await waitFor(() => expect(screen.queryByText('Dr. Maya Rivera')).not.toBeInTheDocument());
      await clearFilter('Telehealth Consult');
      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());

      // ...but a row is drawn for every candidate whatever its state, so it is always
      // there to click back on. A hide can never strand a calendar off the panel.
      const providerRow = screen.getByText('Dr. Maya Rivera').closest('button') as HTMLElement;
      expect(providerRow).toHaveAttribute('aria-pressed', 'false');

      await userEvent.click(providerRow);

      expect(providerRow).toHaveAttribute('aria-pressed', 'true');
    });

    test('a calendar hidden by hand stays hidden across a visit type change', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      await userEvent.click(screen.getByText('Dr. Maya Rivera').closest('button') as HTMLElement);

      await chooseFilter('All visit types', 'Ultrasound Imaging');

      await waitFor(() => {
        expect(screen.getByText('Dr. Maya Rivera').closest('button')).toHaveAttribute('aria-pressed', 'false');
      });
    });
  });

  test('shows an alert when the candidate search fails', async () => {
    const medplum = await setupClient();
    vi.spyOn(medplum, 'search').mockRejectedValue(new Error('Schedule search failed'));

    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();

    await waitFor(() => {
      expect(within(screen.getByRole('alert')).getByText('Schedule search failed')).toBeInTheDocument();
    });
  });

  test('drops a failed search with the site it was for', async () => {
    const medplum = await setupClient();
    vi.spyOn(medplum, 'search').mockRejectedValue(new Error('Schedule search failed'));
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();
    await screen.findByText('Schedule search failed');

    await clearFilter('Uro Associates - Main Clinic');

    expect(await screen.findByText('Choose a service facility to see its calendars.')).toBeInTheDocument();
    expect(screen.queryByText('Schedule search failed')).not.toBeInTheDocument();
  });

  describe('with CalendarWeekFixtures', () => {
    let clock: SinonFakeTimers | undefined;

    afterEach(() => {
      clock?.restore();
      clock = undefined;
    });

    test('the filters narrow the appointments drawn on the calendars they leave listed', async () => {
      clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

      const medplum = await setupClient([...SchedulingFixtures, ...CalendarWeekFixtures]);
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();
      await waitFor(() => expect(appointmentEvents('Liam Jones')).toHaveLength(1));
      expect(appointmentEvents('Miles Cooper')).toHaveLength(1);
      expect(appointmentEvents('Jordan Reyes')).toHaveLength(2);
      expect(screen.getAllByText('Blocked')).toHaveLength(2);

      // Dr. Chen's infusion calendar is the one left listed, and of the two visits on it, Jordan
      // Reyes's naming no service type goes.
      await chooseFilter('All visit types', 'Infusion Therapy');
      await waitFor(() => expect(screen.queryByText('Dr. Maya Rivera')).not.toBeInTheDocument());
      expect(calendarRow('Dr. Wei Chen')).toHaveAttribute('aria-pressed', 'true');
      await waitFor(() => expect(appointmentEvents('Jordan Reyes')).toHaveLength(1));
      expect(appointmentEvents('Miles Cooper')).toHaveLength(0);
      await userEvent.click(screen.getByText('Blocked'));
      const details = screen.getByRole('region', { name: 'Blocked time details' });
      expect(within(details).getByText('buffer after appointment')).toBeInTheDocument();
      await userEvent.click(within(details).getByRole('button', { name: 'Close blocked time details' }));

      await clearFilter('Infusion Therapy');
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
      expect(screen.getAllByText('Blocked')).toHaveLength(2);
      await userEvent.click(appointmentEvents('Liam Jones')[0]);
      const appointmentDetails = screen.getByRole('region', { name: 'Appointment details' });
      expect(within(appointmentDetails).queryByText(FILTERED_NOTICE)).not.toBeInTheDocument();

      // Dr. Brown names no site, so stays listed, but Liam Jones's visit with Dr. Brown records the main
      // clinic, so goes. Exam Room A is held at the main clinic, so goes too.
      await changeFilterSite('Uro Associates - Main Clinic', 'Uro Associates - Satellite');
      await waitFor(() => expect(appointmentEvents('Liam Jones')).toHaveLength(0));
      expect(within(appointmentDetails).getByText(FILTERED_NOTICE)).toBeInTheDocument();
      expect(appointmentEvents('Priya Shah')).toHaveLength(1);
      expect(calendarRow('Dr. Olivia Brown')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();
    });

    test('several sites and several visit types each keep what any one of them would', async () => {
      clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

      const medplum = await setupClient([...SchedulingFixtures, ...CalendarWeekFixtures]);
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={SatelliteClinic} />, medplum);
      openFilters();
      // Miles Cooper's visit records the main clinic, where Exam Room A is held.
      await waitFor(() => expect(appointmentEvents('Priya Shah')).toHaveLength(1));
      expect(appointmentEvents('Miles Cooper')).toHaveLength(0);
      expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();

      await chooseFilter('Add a service facility', 'Uro Associates - Main Clinic');
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
      expect(appointmentEvents('Priya Shah')).toHaveLength(1);
      expect(calendarRow('Exam Room A')).toHaveAttribute('aria-pressed', 'true');
      expect(calendarRow('Satellite Exam Room')).toHaveAttribute('aria-pressed', 'true');

      // Infusion alone leaves Dr. Chen's calendar and one of Jordan Reyes's two visits on it.
      await chooseFilter('All visit types', 'Infusion Therapy');
      await waitFor(() => expect(screen.queryByText('Dr. Maya Rivera')).not.toBeInTheDocument());
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(0));

      // Jordan Reyes's other visit names no service type, so no visit type brings it back.
      await chooseFilter('Add a visit type', 'Ultrasound Imaging');
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
      expect(appointmentEvents('Jordan Reyes')).toHaveLength(1);
      expect(calendarRow('Dr. Maya Rivera')).toHaveAttribute('aria-pressed', 'true');
      expect(calendarRow('Dr. Wei Chen')).toHaveAttribute('aria-pressed', 'true');
    });

    test.each([
      ['the Location', SatelliteClinic],
      ['a reference to it', { reference: 'Location/satellite-clinic' }],
    ])(
      'started on a site given %s, lists only the calendars and appointments held there',
      async (_, defaultServiceFacility) => {
        clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

        const medplum = await setupClient([...SchedulingFixtures, ...CalendarWeekFixtures]);
        const search = vi.spyOn(medplum, 'search');
        const searchResources = vi.spyOn(medplum, 'searchResources');
        const readReference = vi.spyOn(medplum, 'readReference');
        renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={defaultServiceFacility} />, medplum);
        openFilters();

        // An appointment is held back until its service is read, so wait for both before asserting
        // one isn't drawn.
        await waitFor(() => expect(searchResources.mock.calls.some(([type]) => type === 'Appointment')).toBe(true));
        await act(() => Promise.all(searchResources.mock.results.map((result) => result.value)));
        await waitFor(() =>
          expect(readReference.mock.calls.some(([ref]) => ref.reference?.startsWith('HealthcareService/'))).toBe(true)
        );
        await act(() => Promise.allSettled(readReference.mock.results.map((result) => result.value)));
        expect(screen.getByText('Uro Associates - Satellite')).toBeInTheDocument();
        expect(screen.queryByPlaceholderText('Choose a service facility')).not.toBeInTheDocument();
        expect(calendarRow('Satellite Exam Room')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.queryByText('Exam Room A')).not.toBeInTheDocument();
        // Dr. Rivera names no site, so stays listed, but Miles Cooper's visit with her records the main
        // clinic.
        expect(calendarRow('Dr. Maya Rivera')).toHaveAttribute('aria-pressed', 'true');
        expect(appointmentEvents('Miles Cooper')).toHaveLength(0);
        expect(appointmentEvents('Priya Shah')).toHaveLength(1);
        expect(search.mock.calls.filter(([resourceType]) => resourceType === 'Schedule')).toHaveLength(
          BOOKABLE_ACTOR_TYPES.length
        );

        // It is only where the filter starts.
        await changeFilterSite('Uro Associates - Satellite', 'Uro Associates - Main Clinic');
        await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
        expect(calendarRow('Exam Room A')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getAllByText('Blocked')).toHaveLength(2);
      }
    );

    test(`shows the fixtures' booked appointments and blocked slots on the pinned "today"`, async () => {
      // The same frozen "today" Storybook's `MockDateWrapper` uses, so the calendar opens on
      // the same Mon May 4 – Thu May 7 2020 the fixtures are dated within.
      clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

      const medplum = await setupClient([...SchedulingFixtures, ...CalendarWeekFixtures]);
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());

      // The calendar's own Slot/Appointment fetch only starts once it reports its visible
      // range and the selected providers/devices/rooms resolve to Schedules, so this
      // settles a little after the sidebar's provider list does. FullCalendar renders
      // each event's title more than once internally, so these use `getAllByText`
      // rather than asserting on a single match.
      await waitFor(() => expect(screen.getAllByText('Miles Cooper').length).toBeGreaterThan(0));
      expect(screen.getAllByText('Renee Alvarez').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Blocked').length).toBeGreaterThan(0);
      // Dr. Rivera's free Slot is not drawn: it would read as the only time open for booking.
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });

    test("an appointment is drawn once, in its service type's color, while any of its calendars is on show", async () => {
      clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

      // Telehealth names its color; imaging is left to the one picked for it.
      const telehealth = {
        ...TelehealthService,
        extension: [...(TelehealthService.extension ?? []), { url: SchedulingColorURI, valueString: 'grape' }],
      };
      const fixtures = SchedulingFixtures.map((resource) => (resource === TelehealthService ? telehealth : resource));
      renderWithMedplum(
        <SchedulingWorkspace defaultServiceFacility={MainClinic} />,
        await setupClient([...fixtures, ...CalendarWeekFixtures])
      );
      openFilters();

      // Liam Jones's telehealth visit is drawn in grape from the first, never in the color
      // Telehealth would otherwise be given.
      await waitFor(() => expect(appointmentEvents('Liam Jones')).toHaveLength(1));
      expect(eventColor('Liam Jones')).toBe(DEFAULT_THEME.colors.grape[7]);

      // Miles Cooper's visit is held on Dr. Rivera, Ultrasound 1 and Exam Room A, and is
      // still one event, titled and colored by its imaging service type.
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
      const imaging = eventColor('Miles Cooper');
      await waitFor(() => expect(appointmentEvents('Miles Cooper')[0]).toHaveTextContent('Ultrasound Imaging'));
      // The card marks Dr. Rivera as the visit's primary provider.
      const title = within(appointmentEvents('Miles Cooper')[0] as HTMLElement).getByText('Miles Cooper');
      await userEvent.hover(title);
      const card = await waitFor(() => {
        const dropdown = screen
          .getAllByText('Miles Cooper')
          .map((element) => element.closest<HTMLElement>('.mantine-Popover-dropdown'))
          .find(Boolean);
        expect(dropdown).toBeDefined();
        return within(dropdown as HTMLElement);
      });
      expect(await card.findByText('Dr. Maya Rivera')).toBeInTheDocument();
      expect(card.getByText('Primary').closest('.mantine-Group-root')).toHaveTextContent('Dr. Maya Rivera');
      // It names the visit as the event is titled.
      expect((await card.findByText('Ultrasound Imaging')).parentElement).toHaveTextContent(/^Ultrasound Imaging · /);
      await userEvent.unhover(title);
      expect(eventColor('Renee Alvarez')).toBe(imaging);
      expect(imaging).not.toBe(DEFAULT_THEME.colors.grape[7]);
      // The legend keys those colors by service type.
      expect(await serviceTypeColor('Ultrasound Imaging')).toBe(imaging);
      expect(await serviceTypeColor('Telehealth Consult')).toBe(eventColor('Liam Jones'));
      await userEvent.unhover(screen.getByRole('button', { name: 'Legend' }));
      // The Slots it holds are not drawn as blocked time either; the blocks on show are
      // Exam Room A's maintenance and the buffer after Dr. Chen's infusion.
      expect(screen.getAllByText('Blocked')).toHaveLength(2);

      // Hiding a calendar the visit is not held on leaves it alone.
      await userEvent.click(screen.getByText('Dr. Tunde Okafor').closest('button') as HTMLElement);
      await waitFor(() => expect(appointmentEvents('Renee Alvarez')).toHaveLength(1));
      expect(appointmentEvents('Miles Cooper')).toHaveLength(1);

      // Hiding the provider leaves it too: it is still held on the device and the room.
      await userEvent.click(calendarRow('Dr. Maya Rivera'));
      await waitFor(() => expect(calendarRow('Dr. Maya Rivera')).toHaveAttribute('aria-pressed', 'false'));
      expect(appointmentEvents('Miles Cooper')).toHaveLength(1);
      expect(eventColor('Miles Cooper')).toBe(imaging);

      // Hiding the rest takes it off the calendar.
      for (const label of ['Ultrasound 1 (Main Campus)', 'Exam Room A']) {
        await userEvent.click(calendarRow(label));
      }
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(0));
      expect(appointmentEvents('Renee Alvarez')).toHaveLength(1);
    });

    test('a service type still being read holds back only its own appointments, whose time shows as blocked', async () => {
      clock = useFakeTimers({ now: new Date(2020, 4, 4, 12, 5), shouldAdvanceTime: false, toFake: ['Date'] });

      const medplum = await setupClient([...SchedulingFixtures, ...CalendarWeekFixtures]);
      medplum.invalidateAll();
      // Telehealth's read waits until the test lets it through.
      let releaseTelehealth = (): void => undefined;
      const readResource = medplum.readResource.bind(medplum);
      vi.spyOn(medplum, 'readResource').mockImplementation(((resourceType, id, options) => {
        if (resourceType === 'HealthcareService' && id === TelehealthService.id) {
          return new Promise((resolve) => {
            releaseTelehealth = () => resolve(readResource(resourceType, id, options));
          });
        }
        return readResource(resourceType, id, options);
      }) as typeof medplum.readResource);
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      // Imaging is drawn without waiting on Telehealth.
      await waitFor(() => expect(appointmentEvents('Miles Cooper')).toHaveLength(1));
      expect(appointmentEvents('Liam Jones')).toHaveLength(0);
      // Dr. Brown's four telehealth Slots at the main clinic show as blocked beside the two blocks
      // always on show.
      await waitFor(() => expect(screen.getAllByText('Blocked')).toHaveLength(6));

      releaseTelehealth();
      await waitFor(() => expect(appointmentEvents('Liam Jones')).toHaveLength(1));
      expect(screen.getAllByText('Blocked')).toHaveLength(2);
    });
  });

  describe('saying which clock the calendar is drawn on', () => {
    test('warns when a calendar is scheduled somewhere other than the viewer', async () => {
      // The fixtures' providers are scheduled in Eastern and Central time and the runner is not,
      // which is the situation the notice exists for: the grid above it is drawn on the runner's clock.
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      const notice = await screen.findByTestId('calendar-timezone-notice');
      expect(notice).toHaveTextContent('Calendar shown in your local time');
    });

    test('stops warning once every calendar kept elsewhere is deselected', async () => {
      const medplum = await setupClient();
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      openFilters();

      await screen.findByTestId('calendar-timezone-notice');
      await waitFor(() => expect(screen.getByText('Dr. Maya Rivera')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByText('Dr. Tunde Okafor')).toBeInTheDocument());

      await userEvent.click(screen.getByText('Dr. Maya Rivera').closest('button') as HTMLElement);
      await userEvent.click(screen.getByText('Dr. Tunde Okafor').closest('button') as HTMLElement);

      // Neither calendar left on the grid is drawn on another clock, so there is nothing to warn about.
      await waitFor(() => expect(screen.queryByTestId('calendar-timezone-notice')).toBeNull());
    });
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, sleep } from '@medplum/core';
import type { Appointment, Patient, Slot } from '@medplum/fhirtypes';
import { DrAliceSmith, DrAliceSmithSchedule, HomerSimpson, MockClient } from '@medplum/mock';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, renderWithMedplum, screen, userEvent } from '../test-utils/render';
import type { CalendarBaseProps, CalendarHandle } from './CalendarBase';
import { CalendarBase } from './CalendarBase';

describe('CalendarBase', () => {
  // Use today's date to ensure appointments show in visible range
  const now = new Date();
  const baseDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0);

  const createAppointment = (overrides: Partial<Appointment> = {}): WithId<Appointment> => ({
    resourceType: 'Appointment',
    id: 'test-appointment-1',
    status: 'booked',
    start: new Date(baseDate.getTime()).toISOString(),
    end: new Date(baseDate.getTime() + 30 * 60 * 1000).toISOString(),
    participant: [
      {
        actor: createReference(HomerSimpson),
        status: 'accepted',
      },
      {
        actor: createReference(DrAliceSmith),
        status: 'accepted',
      },
    ],
    ...overrides,
  });

  const createSlot = (overrides: Partial<Slot> = {}): WithId<Slot> => ({
    resourceType: 'Slot',
    id: 'test-slot-1',
    status: 'free',
    schedule: createReference(DrAliceSmithSchedule),
    start: new Date(baseDate.getTime()).toISOString(),
    end: new Date(baseDate.getTime() + 30 * 60 * 1000).toISOString(),
    ...overrides,
  });

  const setup = (props: CalendarBaseProps): ReturnType<typeof renderWithMedplum> => {
    return renderWithMedplum(<CalendarBase {...props} />, new MockClient());
  };

  describe('eventSources', () => {
    test('renders appointment with patient name', async () => {
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [createAppointment()],
        slots: [],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/Homer Simpson/)).toBeInTheDocument();
    });

    test("titles an appointment with the patient's own name, not the reference's display", async () => {
      const appointment = createAppointment({
        participant: [{ actor: { reference: 'Patient/123', display: 'Old Name' }, status: 'accepted' }],
      });
      setup({ eventSources: [{ appointments: [appointment], slots: [] }] });
      expect(await screen.findByText('Homer Simpson')).toBeInTheDocument();
      expect(screen.queryByText('Old Name')).not.toBeInTheDocument();
    });

    test('marks a patient who has died', async () => {
      const medplum = new MockClient();
      const patient = await medplum.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Lee'], family: 'Whitfield' }],
        deceasedDateTime: '2026-07-30T15:45:00.000Z',
      });
      const appointment = createAppointment({
        participant: [{ actor: createReference(patient), status: 'accepted' }],
      });
      renderWithMedplum(<CalendarBase eventSources={[{ appointments: [appointment], slots: [] }]} />, medplum);
      expect(await screen.findByText('Lee Whitfield (deceased)')).toBeInTheDocument();
    });

    test('says the patient is loading when the reference has no display', async () => {
      const appointment = createAppointment({
        participant: [{ actor: { reference: 'Patient/123' }, status: 'accepted' }],
      });
      setup({ eventSources: [{ appointments: [appointment], slots: [] }] });
      expect(screen.getByText('Loading…')).toBeInTheDocument();
      expect(await screen.findByText('Homer Simpson')).toBeInTheDocument();
    });

    test("shows the read's error when the patient can't be read and the reference has no display", async () => {
      const appointment = createAppointment({
        participant: [{ actor: { reference: 'Patient/missing' }, status: 'accepted' }],
      });
      setup({ eventSources: [{ appointments: [appointment], slots: [] }] });
      expect(await screen.findByText('[Not found]')).toBeInTheDocument();
    });

    test('renders appointments without a patient', async () => {
      const appointment = {
        ...createAppointment(),
        participant: [
          {
            actor: createReference(DrAliceSmith),
            status: 'accepted' as const,
          },
        ],
      };
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [appointment],
        slots: [],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/No Patient/)).toBeInTheDocument();
    });

    test('renders multiple appointments', async () => {
      const appointment1 = createAppointment({
        id: 'apt-1',
        participant: [{ actor: { reference: 'Patient/1', display: 'Homer Simpson' }, status: 'accepted' }],
      });
      const appointment2 = createAppointment({
        id: 'apt-2',
        start: new Date(baseDate.getTime() + 60 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() + 90 * 60 * 1000).toISOString(),
        participant: [{ actor: { reference: 'Patient/2', display: 'Bob Jones' }, status: 'accepted' }],
      });

      setup({
        eventSources: [
          {
            schedule: DrAliceSmithSchedule,
            appointments: [appointment1, appointment2],
            slots: [],
          },
        ],
      });
      expect(screen.getByText(/Homer Simpson/)).toBeInTheDocument();
      expect(screen.getByText(/Bob Jones/)).toBeInTheDocument();
    });

    test('marks events that have ended as past', async () => {
      const ended = createAppointment({
        id: 'apt-ended',
        start: new Date(baseDate.getTime() - 60 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() - 30 * 60 * 1000).toISOString(),
        participant: [{ actor: { reference: 'Patient/1', display: 'Homer Simpson' }, status: 'accepted' }],
      });
      // Under way: it started at `baseDate`, but has yet to end.
      const current = createAppointment({
        id: 'apt-current',
        participant: [{ actor: { reference: 'Patient/2', display: 'Bob Jones' }, status: 'accepted' }],
      });
      vi.useFakeTimers({ toFake: ['Date'], now: baseDate.getTime() + 15 * 60 * 1000 });
      try {
        setup({ eventSources: [{ appointments: [ended, current], slots: [] }] });
        expect(screen.getByText(/Homer Simpson/).closest('.appointment')).toHaveClass('past');
        expect(screen.getByText(/Bob Jones/).closest('.appointment')).not.toHaveClass('past');
      } finally {
        vi.useRealTimers();
      }
    });

    test('marks the selected appointment or slot', async () => {
      const homer = createAppointment({
        id: 'apt-homer',
        participant: [{ actor: { reference: 'Patient/1', display: 'Homer Simpson' }, status: 'accepted' }],
      });
      const bob = createAppointment({
        id: 'apt-bob',
        start: new Date(baseDate.getTime() + 60 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() + 90 * 60 * 1000).toISOString(),
        participant: [{ actor: { reference: 'Patient/2', display: 'Bob Jones' }, status: 'accepted' }],
      });
      const slot = createSlot({
        start: new Date(baseDate.getTime() + 120 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() + 150 * 60 * 1000).toISOString(),
      });
      const eventSources = [{ schedule: DrAliceSmithSchedule, appointments: [homer, bob], slots: [slot] }];

      const { container, rerender } = setup({ eventSources, selectedId: 'apt-homer' });
      expect(screen.getByText(/Homer Simpson/).closest('.appointment')).toHaveClass('selected');
      expect(screen.getByText(/Bob Jones/).closest('.appointment')).not.toHaveClass('selected');

      rerender(<CalendarBase eventSources={eventSources} selectedId="apt-bob" />);
      expect(screen.getByText(/Homer Simpson/).closest('.appointment')).not.toHaveClass('selected');
      expect(screen.getByText(/Bob Jones/).closest('.appointment')).toHaveClass('selected');

      rerender(<CalendarBase eventSources={eventSources} selectedId={slot.id} />);
      expect(container.querySelector('.slot')).toHaveClass('selected');
      expect(screen.getByText(/Bob Jones/).closest('.appointment')).not.toHaveClass('selected');

      rerender(<CalendarBase eventSources={eventSources} />);
      expect(container.querySelector('.selected')).toBeNull();
    });

    test('renders "free" slots', async () => {
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [],
        slots: [createSlot({ status: 'free' })],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/Available/)).toBeInTheDocument();
    });

    test('renders "busy" slots', async () => {
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [],
        slots: [createSlot({ status: 'busy' })],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/Blocked/)).toBeInTheDocument();
    });

    test("circles today's date in the day headers and in month view", async () => {
      setup({ eventSources: [] });
      const today = String(new Date().getDate());

      const headers = document.querySelectorAll('[aria-current=date] .dayNumber');
      expect(headers).toHaveLength(1);
      expect(headers[0]).toHaveTextContent(today);

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Month');
      const cells = document.querySelectorAll('[aria-current=date] .dayCellTopInner');
      expect(cells).toHaveLength(1);
      expect(cells[0]).toHaveTextContent(today);

      const weekdays = document.querySelectorAll('.todayWeekday');
      expect(weekdays).toHaveLength(1);
      expect(weekdays[0]).toHaveTextContent(new Date().toLocaleDateString('en-US', { weekday: 'short' }));

      await userEvent.click(screen.getByLabelText('Next'));
      expect(document.querySelectorAll('.todayWeekday')).toHaveLength(0);
    });

    test('hides slots in the month view', async () => {
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [createAppointment()],
        slots: [createSlot()],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/Homer Simpson/)).toBeInTheDocument();
      expect(screen.getByText(/Available/)).toBeInTheDocument();

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Month');
      expect(screen.getByText(/Homer Simpson/)).toBeInTheDocument();
      expect(screen.queryByText(/Available/)).not.toBeInTheDocument();

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Week');
      expect(screen.getByText(/Available/)).toBeInTheDocument();
    });

    test('filters out slots backing rendered appointmenst', () => {
      const appointment = createAppointment({ slot: [{ reference: 'Slot/slot-1' }] });
      const source = {
        schedule: DrAliceSmithSchedule,
        appointments: [appointment],
        slots: [createSlot({ id: 'slot-1', status: 'busy', start: appointment.start, end: appointment.end })],
      };
      setup({ eventSources: [source] });
      expect(screen.getByText(/Homer Simpson/)).toBeInTheDocument();
      expect(screen.queryAllByText(/Blocked/)).toHaveLength(0);
    });
  });

  // Week view always lays out columns Sun..Sat regardless of which week is showing,
  // so day-of-week behavior can be asserted by position without depending on "today".
  const getWeekGridCells = (container: HTMLElement): Element[] =>
    Array.from(container.querySelectorAll('[role="cell"][data-date]'));

  describe('CalendarToolbar', () => {
    test('renders toolbar with navigation buttons', async () => {
      setup({ eventSources: [] });

      expect(screen.getByText('Today')).toBeInTheDocument();
      expect(screen.getByLabelText('Next')).toBeInTheDocument();
      expect(screen.getByLabelText('Previous')).toBeInTheDocument();
    });

    test('displays current month/year in title for non-day views', async () => {
      setup({ eventSources: [] });

      // Check for month/year format (e.g., "January 2024")
      const title = screen.getByText(/\w+\s+\d{4}/);
      expect(title).toBeInTheDocument();
    });

    test('jumps to the month picked from the title', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });
      const target = new Date(now.getFullYear(), (now.getMonth() + 6) % 12, 1);

      await userEvent.click(screen.getByRole('button', { name: /\d{4}/ }));
      await userEvent.click(screen.getByRole('button', { name: target.toLocaleString('en-US', { month: 'short' }) }));

      const range = onRangeChange.mock.lastCall?.[0];
      expect(range.start.getTime()).toBeLessThanOrEqual(target.getTime());
      expect(range.end.getTime()).toBeGreaterThan(target.getTime());
    });

    test('jumps to the day picked from the title', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange, initialView: 'timeGridDay' });
      const day = now.getDate() === 15 ? 16 : 15;
      const target = new Date(now.getFullYear(), now.getMonth(), day);

      await userEvent.click(screen.getByRole('button', { name: /\d{4}/ }));
      await userEvent.click(
        screen.getByRole('button', { name: target.toLocaleDateString('en-US', { dateStyle: 'full' }) })
      );

      expect(onRangeChange.mock.lastCall?.[0].start.getTime()).toBe(target.getTime());
      expect(screen.getByLabelText('View')).toHaveValue('timeGridDay');
    });

    test.each([
      ['dayGridMonth', 'Saturday, June 6, 2026', { start: new Date(2026, 5, 1), end: new Date(2026, 6, 1) }],
      ['timeGridWeek', 'Wednesday, May 27, 2026', { start: new Date(2026, 4, 24), end: new Date(2026, 4, 31) }],
      // Weekdays has no weekend columns, so a Saturday or Sunday shows the weekdays of its week.
      ['timeGridWeekdays', 'Saturday, May 30, 2026', { start: new Date(2026, 4, 24), end: new Date(2026, 4, 31) }],
      ['timeGridWeekdays', 'Sunday, May 24, 2026', { start: new Date(2026, 4, 24), end: new Date(2026, 4, 31) }],
    ] as const)(
      '%s shows the period holding %s, picked and marked in the title picker',
      async (initialView, day, period) => {
        const onRangeChange = vi.fn();
        setup({ eventSources: [], onRangeChange, initialView, initialDate: '2026-05-13' });

        await userEvent.click(screen.getByRole('button', { name: 'May 2026' }));
        await userEvent.click(screen.getByRole('button', { name: day }));

        expect(onRangeChange.mock.lastCall?.[1].period).toStrictEqual(period);
        expect(screen.getByLabelText('View')).toHaveValue(initialView);
        expect(screen.getByRole('button', { name: day })).toHaveAttribute('aria-pressed', 'true');
      }
    );

    test('navigates to previous period when clicking prev button', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });

      expect(screen.getByText('Today')).toBeInTheDocument();
      expect(onRangeChange).toHaveBeenCalled();

      const initialCallCount = onRangeChange.mock.calls.length;

      // Navigation should trigger a range change
      await userEvent.click(screen.getByLabelText('Previous'));
      expect(onRangeChange.mock.calls.length).toBeGreaterThan(initialCallCount);
    });

    test('navigates to next period when clicking next button', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });
      expect(screen.getByText('Today')).toBeInTheDocument();
      expect(onRangeChange).toHaveBeenCalled();

      const initialCallCount = onRangeChange.mock.calls.length;

      // Navigation should trigger a range change
      await userEvent.click(screen.getByLabelText('Next'));
      expect(onRangeChange.mock.calls.length).toBeGreaterThan(initialCallCount);
    });

    test('navigates to today when clicking today button', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });

      // First navigate away from today
      await userEvent.click(screen.getByLabelText('Previous'));

      // Then click today
      await userEvent.click(screen.getByText('Today'));

      const today = new Date();
      const range = onRangeChange.mock.lastCall?.[0];
      expect(range.start.getTime()).toBeLessThanOrEqual(today.getTime());
      expect(range.end.getTime()).toBeGreaterThan(today.getTime());
    });

    test('switches to day view and triggers range change', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });

      expect(screen.getByText('Day')).toBeInTheDocument();
      expect(onRangeChange).toHaveBeenCalled();

      const initialCallCount = onRangeChange.mock.calls.length;

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Day');

      // Day view should trigger a range change with different range
      expect(onRangeChange.mock.calls.length).toBeGreaterThan(initialCallCount);
    });

    test('switches between views', async () => {
      setup({ eventSources: [] });
      const select = screen.getByLabelText<HTMLSelectElement>('View');

      // defaults to Week view on first render — time grid has a "Timed" rowheader
      expect(select).toHaveValue('timeGridWeek');
      expect(screen.getByRole('rowheader', { name: 'Timed' })).toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(7);

      // Switch to month view — column headers become day names ("Sunday", "Monday", …)
      await userEvent.selectOptions(select, 'Month');
      expect(select).toHaveValue('dayGridMonth');
      expect(screen.getByRole('columnheader', { name: 'Sunday' })).toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(7);

      // Switch back to week view — time grid returns
      await userEvent.selectOptions(select, 'Week');
      expect(select).toHaveValue('timeGridWeek');
      expect(screen.getByRole('rowheader', { name: 'Timed' })).toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(7);

      // Switch to weekdays view — the week's time grid, Monday to Friday
      await userEvent.selectOptions(select, 'Weekdays');
      expect(select).toHaveValue('timeGridWeekdays');
      expect(screen.getAllByRole('columnheader')).toHaveLength(5);
      expect(
        getWeekGridCells(document.body).map((cell) => new Date(`${cell.getAttribute('data-date')}T00:00`).getDay())
      ).toEqual([1, 2, 3, 4, 5]);

      // Switch to 4 day view — four columns of the time grid
      await userEvent.selectOptions(select, '4 Day');
      expect(select).toHaveValue('timeGridFourDay');
      expect(screen.getAllByRole('columnheader')).toHaveLength(4);

      // Switch to day view — single column (one columnheader for the day), with "Timed" rowheader
      await userEvent.selectOptions(select, 'Day');
      expect(select).toHaveValue('timeGridDay');
      expect(screen.getByRole('rowheader', { name: 'Timed' })).toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(1);
    });

    test('opens a month on its first weekday in the Weekdays view', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 5, 17, 10, 0, 0) });
      try {
        setup({ eventSources: [], initialView: 'timeGridWeekdays' });

        // August 2026 starts on a Saturday, whose week is otherwise Monday to Friday of July.
        await userEvent.click(screen.getByRole('button', { name: /2026/ }));
        await userEvent.click(screen.getByRole('button', { name: 'Aug' }));
        expect(getWeekGridCells(document.body).map((cell) => cell.getAttribute('data-date'))).toEqual([
          '2026-08-03',
          '2026-08-04',
          '2026-08-05',
          '2026-08-06',
          '2026-08-07',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('event interactions', () => {
    test('calls onAppointmentSelect when clicking on an appointment', async () => {
      const onSelectAppointment = vi.fn();
      const onSelectSlot = vi.fn();
      setup({
        eventSources: [
          {
            appointments: [createAppointment()],
            slots: [],
          },
        ],
        onSelectAppointment,
        onSelectSlot,
      });
      await userEvent.click(screen.getByText('Homer Simpson'));
      expect(onSelectAppointment).toHaveBeenCalled();
      expect(onSelectSlot).not.toHaveBeenCalled();
    });

    test('calls onAppointmentDoubleClick when double clicking on an appointment', async () => {
      const onSelectAppointment = vi.fn();
      const onDoubleClickAppointment = vi.fn();
      const onSelectSlot = vi.fn();
      const onDoubleClickSlot = vi.fn();
      setup({
        eventSources: [
          {
            appointments: [createAppointment()],
            slots: [],
          },
        ],
        onSelectAppointment,
        onDoubleClickAppointment,
        onSelectSlot,
        onDoubleClickSlot,
      });

      await userEvent.dblClick(screen.getByText('Homer Simpson'));
      expect(onDoubleClickAppointment).toHaveBeenCalled();
      expect(onDoubleClickSlot).not.toHaveBeenCalled();
      expect(onSelectAppointment).not.toHaveBeenCalled();
      expect(onSelectSlot).not.toHaveBeenCalled();

      // With double clicks, the single-click select is debounced (100ms) so
      // the double-click handler can cancel it before it fires. Wait past the
      // debounce window to confirm the pending select was cancelled, not
      // merely delayed.
      await sleep(150);
      expect(onSelectAppointment).not.toHaveBeenCalled();
    });

    test('calls onSelectSlot after 100ms when clicking on a slot when a double-click handler is registered', async () => {
      const onSelectAppointment = vi.fn();
      const onDoubleClickAppointment = vi.fn();
      const onSelectSlot = vi.fn();
      const onDoubleClickSlot = vi.fn();
      setup({
        eventSources: [
          {
            appointments: [createAppointment()],
            slots: [createSlot()],
          },
        ],
        onSelectAppointment,
        onDoubleClickAppointment,
        onSelectSlot,
        onDoubleClickSlot,
      });

      await userEvent.click(screen.getByText('Available'));
      expect(onDoubleClickAppointment).not.toHaveBeenCalled();
      expect(onDoubleClickSlot).not.toHaveBeenCalled();
      expect(onSelectAppointment).not.toHaveBeenCalled();
      expect(onSelectSlot).not.toHaveBeenCalled();

      await sleep(100);
      expect(onSelectSlot).toHaveBeenCalled();
    });
  });

  describe('onRangeChange', () => {
    test('reports a month view’s own month as its period, inside the weeks on its grid', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange, initialView: 'dayGridMonth', initialDate: '2026-05-15' });

      const [range, { period }] = onRangeChange.mock.lastCall ?? [];
      expect({ range, period }).toStrictEqual({
        range: { start: new Date(2026, 3, 26), end: new Date(2026, 5, 7) },
        period: { start: new Date(2026, 4, 1), end: new Date(2026, 5, 1) },
      });
    });

    test('reports a Weekdays view’s whole week as its period, around the weekdays on its grid', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange, initialView: 'timeGridWeekdays', initialDate: '2026-05-13' });

      const [range, { period }] = onRangeChange.mock.lastCall ?? [];
      expect({ range, period }).toStrictEqual({
        range: { start: new Date(2026, 4, 11), end: new Date(2026, 4, 16) },
        period: { start: new Date(2026, 4, 10), end: new Date(2026, 4, 17) },
      });
    });

    test('calls onRangeChange on initial render', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });
      expect(onRangeChange).toHaveBeenCalled();

      const range = onRangeChange.mock.calls[0][0];
      expect(range.start).toBeInstanceOf(Date);
      expect(range.end).toBeInstanceOf(Date);
      expect(range.end.getTime()).toBeGreaterThan(range.start.getTime());
    });

    test('calls onRangeChange when navigating', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });
      expect(onRangeChange).toHaveBeenCalled();

      const initialCallCount = onRangeChange.mock.calls.length;

      // Navigate to next period
      const nextButton = screen.getByLabelText('Next');
      await userEvent.click(nextButton);

      expect(onRangeChange.mock.calls.length).toBeGreaterThan(initialCallCount);
    });

    test('calls onRangeChange when switching views', async () => {
      const onRangeChange = vi.fn();
      setup({ eventSources: [], onRangeChange });
      expect(onRangeChange).toHaveBeenCalled();

      const initialCallCount = onRangeChange.mock.calls.length;

      // Switch to month view
      await userEvent.selectOptions(screen.getByLabelText('View'), 'Month');
      expect(onRangeChange.mock.calls.length).toBeGreaterThan(initialCallCount);
    });
  });

  describe('availableTime prop', () => {
    test('renders no non-business-hours overlay when availableTime is not provided', async () => {
      const { container } = setup({ eventSources: [] });

      expect(container.querySelectorAll('.nonBusinessHours')).toHaveLength(0);
    });

    test('highlights days outside availableTime, and both sides of the day for partial availability', async () => {
      const { container } = setup({
        availableTime: [{ daysOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }],
        eventSources: [],
      });

      const cells = getWeekGridCells(container);
      expect(cells).toHaveLength(7);

      // DayIndexer order is [sun, mon, tue, wed, thu, fri, sat]
      const overlayCountsByDay = cells.map((cell) => cell.querySelectorAll('.nonBusinessHours').length);

      // Monday has business hours in the middle of the day, so it is bounded by
      // a non-business overlay both before 9am and after 5pm.
      expect(overlayCountsByDay[1]).toBe(2);

      // Every other day of the week has no availableTime entry at all, so the
      // entire day is a single non-business overlay.
      expect(overlayCountsByDay[0]).toBe(1);
      expect(overlayCountsByDay[2]).toBe(1);
      expect(overlayCountsByDay[3]).toBe(1);
      expect(overlayCountsByDay[4]).toBe(1);
      expect(overlayCountsByDay[5]).toBe(1);
      expect(overlayCountsByDay[6]).toBe(1);
    });

    test('does not highlight a day marked allDay', async () => {
      const { container } = setup({
        eventSources: [],
        availableTime: [{ daysOfWeek: ['fri'], allDay: true }],
      });

      const cells = getWeekGridCells(container);
      const overlayCountsByDay = cells.map((cell) => cell.querySelectorAll('.nonBusinessHours').length);

      // Friday is available all day, so it has no non-business overlay.
      expect(overlayCountsByDay[5]).toBe(0);

      // The rest of the week is still fully non-business.
      expect(overlayCountsByDay[0]).toBe(1);
      expect(overlayCountsByDay[1]).toBe(1);
      expect(overlayCountsByDay[2]).toBe(1);
      expect(overlayCountsByDay[3]).toBe(1);
      expect(overlayCountsByDay[4]).toBe(1);
      expect(overlayCountsByDay[6]).toBe(1);
    });

    test('combines multiple availableTime entries across days', async () => {
      const { container } = setup({
        eventSources: [],
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
          { daysOfWeek: ['sat'], allDay: true },
        ],
      });

      const cells = getWeekGridCells(container);
      const overlayCountsByDay = cells.map((cell) => cell.querySelectorAll('.nonBusinessHours').length);

      expect(overlayCountsByDay).toEqual([
        1, // sun: not covered, fully non-business
        2, // mon: bounded before/after business hours
        2, // tue
        2, // wed
        2, // thu
        2, // fri
        0, // sat: allDay
      ]);
    });
  });

  describe('selection', () => {
    // A day the week view is already showing, so the highlight has somewhere to land.
    const visibleDay = (container: HTMLElement, index: number): { start: Date; end: Date } => {
      const date = getWeekGridCells(container)[index].getAttribute('data-date');
      const start = new Date(`${date}T10:00:00`);
      return { start, end: new Date(start.getTime() + 30 * 60 * 1000) };
    };

    const highlightedDays = (container: HTMLElement): number[] =>
      getWeekGridCells(container).flatMap((cell, index) => (cell.querySelector('.selectedRange') ? [index] : []));

    test('draws nothing until there is a selection', async () => {
      const { container } = setup({ eventSources: [], onSelectInterval: vi.fn() });

      expect(highlightedDays(container)).toEqual([]);
    });

    test('highlights an interval it was mounted with', async () => {
      // The week view opens on today, so a highlight there is one the calendar is
      // already showing — and mounting is the first chance it has to draw one.
      const { container } = setup({
        eventSources: [],
        onSelectInterval: vi.fn(),
        selection: { start: baseDate, end: new Date(baseDate.getTime() + 30 * 60 * 1000) },
      });

      expect(container.querySelectorAll('.selectedRange').length).toBeGreaterThan(0);
    });

    test('highlights the interval it is given, without reporting it back', async () => {
      const onSelectInterval = vi.fn();
      const { container, rerender } = setup({ eventSources: [], onSelectInterval });
      const wednesday = visibleDay(container, 3);

      rerender(<CalendarBase eventSources={[]} onSelectInterval={onSelectInterval} selection={wednesday} />);

      expect(highlightedDays(container)).toEqual([3]);
      // The calendar reports a selection it made itself through the same callback as
      // a click, and a host that stored it would hand it straight back.
      expect(onSelectInterval).not.toHaveBeenCalled();
    });

    test('moves the highlight when the selection changes', async () => {
      const onSelectInterval = vi.fn();
      const { container, rerender } = setup({ eventSources: [], onSelectInterval });
      const wednesday = visibleDay(container, 3);
      const friday = visibleDay(container, 5);

      rerender(<CalendarBase eventSources={[]} onSelectInterval={onSelectInterval} selection={wednesday} />);
      rerender(<CalendarBase eventSources={[]} onSelectInterval={onSelectInterval} selection={friday} />);

      // Moved, not added: one time is chosen at a time.
      expect(highlightedDays(container)).toEqual([5]);
      expect(onSelectInterval).not.toHaveBeenCalled();
    });

    test('takes the highlight down when the selection is cleared', async () => {
      const onSelectInterval = vi.fn();
      const { container, rerender } = setup({ eventSources: [], onSelectInterval });
      const wednesday = visibleDay(container, 3);

      rerender(<CalendarBase eventSources={[]} onSelectInterval={onSelectInterval} selection={wednesday} />);
      rerender(<CalendarBase eventSources={[]} onSelectInterval={onSelectInterval} selection={undefined} />);

      expect(highlightedDays(container)).toEqual([]);
    });

    test('shows a selection even without an onSelectInterval handler', async () => {
      const { container, rerender } = setup({ eventSources: [] });
      const wednesday = visibleDay(container, 3);

      rerender(<CalendarBase eventSources={[]} selection={wednesday} />);

      // A `selection` prop should be respected on its own — the host isn't required
      // to also wire up click-to-select just to get a highlight rendered.
      expect(highlightedDays(container)).toEqual([3]);
    });
  });

  describe('shading', () => {
    // A Wednesday, so the week on show also holds the Thursday a block runs into.
    const initialDate = new Date(2030, 0, 2);
    const at = (day: number, hour: number, minute = 0): Date => new Date(2030, 0, day, hour, minute);
    const morning = { start: at(2, 10), end: at(2, 12) };

    // jsdom has no layout: each block is 200px tall, starting 100px down.
    const layOut = (block: Element): void => {
      vi.spyOn(block, 'getBoundingClientRect').mockReturnValue({ top: 100, height: 200 } as DOMRect);
    };

    // jsdom has no `elementsFromPoint` either: list what is under the pointer, topmost first.
    const underPointer = (...elements: Element[]): void => {
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: () => [...elements, document.body],
      });
    };

    afterEach(() => {
      Reflect.deleteProperty(document, 'elementsFromPoint');
    });

    test('draws the shading in its color, alongside the non-business hours, in the time-grid views only', async () => {
      const { container } = setup({
        eventSources: [],
        initialDate,
        shading: [morning],
        shadingColor: 'teal',
        availableTime: [{ daysOfWeek: ['wed'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }],
      });
      const block = screen.getByTestId('shading');
      expect(block.style.getPropertyValue('--shading-color')).toBe('var(--mantine-color-teal-filled)');
      expect(block.closest('[role="cell"][data-date]')).toHaveAttribute('data-date', '2030-01-02');
      expect(container.querySelectorAll('.nonBusinessHours').length).toBeGreaterThan(0);

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Month');
      expect(screen.queryByTestId('shading')).not.toBeInTheDocument();

      await userEvent.selectOptions(screen.getByLabelText('View'), 'Day');
      expect(screen.getByTestId('shading')).toBeInTheDocument();
    });

    test('reports the minute under the pointer as it moves or the grid scrolls, and undefined over an event or off the calendar', () => {
      const onHoverShading = vi.fn();
      const appointment = createAppointment({ start: at(2, 10).toISOString(), end: at(2, 10, 30).toISOString() });
      setup({
        eventSources: [{ appointments: [appointment], slots: [] }],
        initialDate,
        shading: [morning],
        onHoverShading,
      });
      const calendar = screen.getByTestId('calendar');
      const block = screen.getByTestId('shading');
      layOut(block);

      underPointer(block);
      fireEvent.mouseMove(calendar, { clientY: 150 }); // A quarter of the way through two hours.
      fireEvent.mouseMove(calendar, { clientY: 151 }); // The same minute.
      fireEvent.mouseMove(calendar, { clientY: 300 }); // The bottom edge reads as the block's last minute.
      underPointer(screen.getByText('Homer Simpson'), block);
      fireEvent.mouseMove(calendar, { clientY: 110 });
      underPointer(block);
      fireEvent.mouseMove(calendar, { clientY: 110 });
      vi.mocked(block.getBoundingClientRect).mockReturnValue({ top: 0, height: 200 } as DOMRect);
      fireEvent.scroll(block); // Up by 100px, under a pointer that stays put.
      fireEvent.mouseLeave(calendar);

      expect(onHoverShading.mock.calls).toEqual([
        [at(2, 10, 30)],
        [at(2, 11, 59)],
        [undefined],
        [at(2, 10, 6)],
        [at(2, 11, 6)],
        [undefined],
      ]);
    });

    test('rechecks a still pointer when the shading changes or comes back, and reports nothing while it is removed', () => {
      const onHoverShading = vi.fn();
      const { rerender } = setup({ eventSources: [], initialDate, shading: [morning], onHoverShading });
      const calendar = screen.getByTestId('calendar');
      const block = screen.getByTestId('shading');
      layOut(block);
      underPointer(block);
      fireEvent.mouseMove(calendar, { clientY: 150 });

      underPointer(); // The afternoon's shading leaves none under the pointer.
      const afternoon = { start: at(2, 14), end: at(2, 16) };
      rerender(
        <CalendarBase
          eventSources={[]}
          initialDate={initialDate}
          shading={[afternoon]}
          onHoverShading={onHoverShading}
        />
      );
      expect(onHoverShading.mock.calls).toEqual([[at(2, 10, 30)], [undefined]]);

      rerender(<CalendarBase eventSources={[]} initialDate={initialDate} onHoverShading={onHoverShading} />);
      underPointer(block);
      fireEvent.mouseMove(calendar, { clientY: 150 });
      expect(onHoverShading).toHaveBeenCalledTimes(2);

      rerender(
        <CalendarBase eventSources={[]} initialDate={initialDate} shading={[morning]} onHoverShading={onHoverShading} />
      );
      expect(onHoverShading.mock.calls.slice(2)).toEqual([[at(2, 10, 30)]]);
    });

    // The US spring-forward. Skipped in the runner's default UTC; run with `TZ=America/New_York npm test`.
    const springForward = new Date(2030, 2, 10);
    test.runIf(springForward.getTimezoneOffset() !== new Date(2030, 2, 11).getTimezoneOffset())(
      'reads the rows by wall-clock time on a day the clocks change',
      () => {
        const onHoverShading = vi.fn();
        setup({
          eventSources: [],
          initialDate: springForward,
          shading: [{ start: springForward, end: new Date(2030, 2, 11) }],
          onHoverShading,
        });
        layOut(screen.getByTestId('shading'));
        underPointer(screen.getByTestId('shading'));

        fireEvent.mouseMove(screen.getByTestId('calendar'), { clientY: 200 }); // Halfway down the day's 24 rows.

        expect(onHoverShading).toHaveBeenCalledWith(new Date(2030, 2, 10, 12));
      }
    );

    test('reads each day of shading that runs past midnight from its own times', () => {
      const onHoverShading = vi.fn();
      setup({ eventSources: [], initialDate, shading: [{ start: at(2, 20), end: at(3, 4) }], onHoverShading });
      const calendar = screen.getByTestId('calendar');
      const [evening, night] = screen.getAllByTestId('shading');
      layOut(evening);
      layOut(night);

      underPointer(evening);
      fireEvent.mouseMove(calendar, { clientY: 150 });
      underPointer(night);
      fireEvent.mouseMove(calendar, { clientY: 150 });

      // A quarter of the way through each day's four hours.
      expect(onHoverShading.mock.calls).toEqual([[at(2, 21)], [at(3, 1)]]);
    });

    test('marks the appointments and slots with shading behind them, until the shading is removed', () => {
      const appointment = (id: string, start: Date, end: Date): Appointment =>
        createAppointment({ id, start: start.toISOString(), end: end.toISOString() });
      const slot = createSlot({ status: 'busy', start: at(2, 11).toISOString(), end: at(2, 11, 30).toISOString() });
      const eventSources = [
        {
          appointments: [
            appointment('partly', at(2, 9, 30), at(2, 10, 30)),
            appointment('touching', at(2, 12), at(2, 13)),
            appointment('another-day', at(3, 10), at(3, 11)),
          ],
          slots: [slot],
        },
      ];
      const { container, rerender } = setup({ eventSources, initialDate, shading: [morning] });
      const marked = (selector: string): boolean[] =>
        [...container.querySelectorAll(selector)].map((event) => event.classList.contains('overShading'));

      expect(marked('.appointment')).toEqual([true, false, false]);
      expect(marked('.slot')).toEqual([true]);

      rerender(<CalendarBase eventSources={eventSources} initialDate={initialDate} />);
      expect(marked('.appointment, .slot')).toEqual([false, false, false, false]);
    });

    describe('behind events, with onSelectInterval', () => {
      const appointment = createAppointment({ start: at(2, 10).toISOString(), end: at(2, 11).toISOString() });
      const slot = createSlot({ status: 'busy', start: at(2, 11).toISOString(), end: at(2, 12).toISOString() });
      const handlers = {
        onSelectInterval: vi.fn(),
        onSelectAppointment: vi.fn(),
        onSelectSlot: vi.fn(),
        onHoverShading: vi.fn(),
      };

      beforeEach(() => vi.clearAllMocks());

      const setupBehindEvents = (props?: Partial<CalendarBaseProps>): Element => {
        setup({
          eventSources: [{ appointments: [appointment], slots: [slot] }],
          initialDate,
          shading: [morning],
          ...handlers,
          ...props,
        });
        const block = screen.getByTestId('shading');
        layOut(block);
        return block;
      };

      // Presses at a height on the page. The block's two hours run from 100px to 300px.
      const press = async (target: Element, clientY: number, keys = '[MouseLeft]'): Promise<void> => {
        await userEvent.pointer([
          { target, coords: { clientY } },
          { target, keys, coords: { clientY } },
        ]);
      };

      test('hovers and selects the grid row behind an appointment or slot, opening neither', async () => {
        const block = setupBehindEvents();
        const appointmentEvent = screen.getByText('Homer Simpson');
        const slotEvent = screen.getByText('Blocked');

        underPointer(appointmentEvent, block);
        await press(appointmentEvent, 175); // 10:45
        underPointer(slotEvent, block);
        await press(slotEvent, 210); // 11:06

        expect(handlers.onHoverShading.mock.calls).toEqual([[at(2, 10, 45)], [at(2, 11, 6)]]);
        expect(handlers.onSelectInterval.mock.calls).toEqual([
          [{ start: at(2, 10, 30), end: at(2, 11), allDay: false }],
          [{ start: at(2, 11), end: at(2, 11, 30), allDay: false }],
        ]);
        expect(handlers.onSelectAppointment).not.toHaveBeenCalled();
        expect(handlers.onSelectSlot).not.toHaveBeenCalled();
      });

      test('does nothing on a click where no shading is behind the event', async () => {
        setupBehindEvents();
        const event = screen.getByText('Homer Simpson');
        underPointer(event);

        await press(event, 50);

        expect(handlers.onSelectInterval).not.toHaveBeenCalled();
        expect(handlers.onSelectAppointment).not.toHaveBeenCalled();
      });

      test('opens an appointment or slot on a double click, once, or on Enter', async () => {
        underPointer();
        setupBehindEvents();
        const event = screen.getByText('Homer Simpson');

        await press(event, 50, '[MouseLeft][MouseLeft]');
        expect(handlers.onSelectAppointment.mock.calls).toEqual([[appointment, undefined]]);

        act(() => event.closest<HTMLElement>('[role="button"]')?.focus());
        await userEvent.keyboard('{Enter}');
        expect(handlers.onSelectAppointment).toHaveBeenCalledTimes(2);

        await press(screen.getByText('Blocked'), 50, '[MouseLeft][MouseLeft]');
        expect(handlers.onSelectSlot.mock.calls).toEqual([[slot, undefined]]);
      });

      test('gives a double click to its own handler where there is one', async () => {
        underPointer();
        const onDoubleClickAppointment = vi.fn();
        setupBehindEvents({ onDoubleClickAppointment });

        await press(screen.getByText('Homer Simpson'), 50, '[MouseLeft][MouseLeft]');
        await press(screen.getByText('Blocked'), 50, '[MouseLeft][MouseLeft]');

        expect(onDoubleClickAppointment).toHaveBeenCalledTimes(1);
        expect(handlers.onSelectAppointment).not.toHaveBeenCalled();
        expect(handlers.onSelectSlot).toHaveBeenCalledTimes(1);
      });

      test('selects behind an event that is not interactive, which a double click still leaves closed', async () => {
        const block = setupBehindEvents({
          eventSources: [{ appointments: [appointment], slots: [], interactive: false }],
        });
        const event = screen.getByText('Homer Simpson');
        underPointer(event, block);

        await press(event, 110, '[MouseLeft][MouseLeft]');

        expect(handlers.onSelectInterval.mock.calls).toEqual([
          [{ start: at(2, 10), end: at(2, 10, 30), allDay: false }],
        ]);
        expect(handlers.onSelectAppointment).not.toHaveBeenCalled();
      });

      test('opens on a single click with no shading on the calendar', async () => {
        setup({ eventSources: [{ appointments: [appointment], slots: [] }], initialDate, shading: [], ...handlers });

        await userEvent.click(screen.getByText('Homer Simpson'));

        expect(handlers.onSelectAppointment).toHaveBeenCalledTimes(1);
        expect(handlers.onSelectInterval).not.toHaveBeenCalled();
      });
    });

    test('opens nothing on a click or double click', async () => {
      const handlers = {
        onSelectAppointment: vi.fn(),
        onSelectSlot: vi.fn(),
        onDoubleClickAppointment: vi.fn(),
        onDoubleClickSlot: vi.fn(),
      };
      setup({ eventSources: [], initialDate, shading: [morning], ...handlers });

      await userEvent.dblClick(screen.getByTestId('shading'));
      await sleep(150); // Past the click's debounce.

      for (const handler of Object.values(handlers)) {
        expect(handler).not.toHaveBeenCalled();
      }
    });
  });

  describe('gotoDate', () => {
    test('pages to the week holding the date it is given', async () => {
      const onRangeChange = vi.fn();
      const ref = createRef<CalendarHandle>();
      renderWithMedplum(<CalendarBase ref={ref} eventSources={[]} onRangeChange={onRangeChange} />, new MockClient());
      const threeWeeksOut = new Date(baseDate.getTime() + 21 * 24 * 60 * 60 * 1000);

      act(() => ref.current?.gotoDate(threeWeeksOut));

      const range = onRangeChange.mock.lastCall?.[0];
      expect(range.start.getTime()).toBeLessThanOrEqual(threeWeeksOut.getTime());
      expect(range.end.getTime()).toBeGreaterThan(threeWeeksOut.getTime());
    });

    test('stays put in the 4 Day view when the date is already on screen', async () => {
      const onRangeChange = vi.fn();
      const ref = createRef<CalendarHandle>();
      renderWithMedplum(
        <CalendarBase ref={ref} eventSources={[]} onRangeChange={onRangeChange} initialView="timeGridFourDay" />,
        new MockClient()
      );
      const initialStart = onRangeChange.mock.lastCall?.[0].start.getTime();
      const twoDaysOut = new Date(baseDate.getTime() + 2 * 24 * 60 * 60 * 1000);

      act(() => ref.current?.gotoDate(twoDaysOut));

      expect(onRangeChange.mock.lastCall?.[0].start.getTime()).toBe(initialStart);
    });

    test('leaves Weekdays for Week only when the date is on a weekend', async () => {
      const ref = createRef<CalendarHandle>();
      renderWithMedplum(<CalendarBase ref={ref} eventSources={[]} initialView="timeGridWeekdays" />, new MockClient());
      const select = screen.getByLabelText('View');

      act(() => ref.current?.gotoDate(new Date(2030, 0, 2))); // A Wednesday
      expect(select).toHaveValue('timeGridWeekdays');
      expect(getWeekGridCells(document.body).map((cell) => cell.getAttribute('data-date'))).toContain('2030-01-02');

      act(() => ref.current?.gotoDate(new Date(2030, 0, 5))); // A Saturday
      expect(select).toHaveValue('timeGridWeek');
      expect(getWeekGridCells(document.body).map((cell) => cell.getAttribute('data-date'))).toContain('2030-01-05');
    });
  });
});

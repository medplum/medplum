// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Bundle, Slot } from '@medplum/fhirtypes';
import type { MockClient } from '@medplum/mock';
import type { JSX, ReactNode, Ref } from 'react';
import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import type { CalendarHandle } from '../MultiCalendar/MultiCalendar';
import { installFindStub } from '../stories/mockFind';
import { MainClinic } from '../stories/scheduling';
import { installAutocompleteTimers } from '../test-utils/asyncAutocomplete';
import { chooseActor, chooseImagingService, MONDAY_MORNING, setupBookingClient } from '../test-utils/bookingForm';
import { act, fireEvent, renderWithMedplum, screen, within } from '../test-utils/render';
import { openFilters } from '../test-utils/workspaceFilters';
import { SchedulingWorkspace } from './SchedulingWorkspace';

installAutocompleteTimers();

/** What the stubbed calendar reports being dragged out: noon to one on the Tuesday. */
const TUESDAY_NOON = { start: new Date(2026, 7, 18, 12, 0), end: new Date(2026, 7, 18, 13, 0) };

const CALENDAR_WEEK = { start: new Date(2026, 7, 16), end: new Date(2026, 7, 22, 23, 59, 59) };

/*
 * FullCalendar needs real layout to select against, which jsdom has none of. As in
 * SchedulingWorkspace.booking.test.tsx, the calendar is stood up as a button reporting
 * a drag, plus a line per Slot it was handed and a readout of what it highlights.
 */
vi.mock('../MultiCalendar/MultiCalendar', () => ({
  MultiCalendar: forwardRef(function MultiCalendar(
    props: {
      sources?: { slots: Slot[] }[];
      onSelectInterval?: (interval: { start: Date; end: Date }) => void;
      onRangeChange?: (range: { start: Date; end: Date }, info: { period: { start: Date; end: Date } }) => void;
      selection?: { start: Date; end: Date } | null;
      toolbarStart?: ReactNode;
      toolbarEnd?: ReactNode;
    },
    ref: Ref<CalendarHandle>
  ): JSX.Element {
    const { onRangeChange } = props;
    useEffect(() => onRangeChange?.(CALENDAR_WEEK, { period: CALENDAR_WEEK }), [onRangeChange]);
    const [pagedTo, setPagedTo] = useState<Date>();
    useImperativeHandle(ref, () => ({ gotoDate: setPagedTo, next: () => undefined }), []);

    return (
      <div>
        {props.toolbarStart}
        {props.toolbarEnd}
        <button
          type="button"
          onClick={() =>
            props.onSelectInterval?.({ start: new Date(TUESDAY_NOON.start), end: new Date(TUESDAY_NOON.end) })
          }
        >
          drag tuesday noon
        </button>
        {(props.sources ?? [])
          .flatMap((source) => source.slots)
          .map((slot) => (
            <div key={slot.id}>
              slot {slot.schedule.reference} {slot.status}
            </div>
          ))}
        <div data-testid="marked-time">
          {props.selection ? `${props.selection.start.toISOString()}/${props.selection.end.toISOString()}` : 'none'}
        </div>
        <div data-testid="paged-to">{pagedTo?.toISOString() ?? 'none'}</div>
      </div>
    );
  }),
}));

const FILTERED_NOTICE = 'The calendar filters hide this blocked time.';

async function dragCalendar(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'drag tuesday noon' }));
  });
}

async function chooseTab(name: 'Book Appointment' | 'Block Time'): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('tab', { name }));
  });
}

function pane(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Book appointment' });
}

function markedTime(): string {
  return screen.getByTestId('marked-time').textContent ?? '';
}

describe('SchedulingWorkspace blocking', () => {
  let medplum: MockClient;
  let restoreFind: () => void;

  beforeEach(async () => {
    vi.setSystemTime(MONDAY_MORNING);
    medplum = await setupBookingClient();
    restoreFind = installFindStub(medplum);
    vi.spyOn(medplum, 'executeBatch');
  });

  afterEach(() => {
    restoreFind();
  });

  test('Blocks the time dragged out on only the calendar named, and draws it', async () => {
    const onBlocked = vi.fn();
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} onBlocked={onBlocked} />, medplum);

    await chooseTab('Block Time');
    await dragCalendar();
    expect(screen.getByLabelText(/^Start/)).toHaveValue('2026-08-18T12:00');
    expect(screen.getByLabelText(/^End/)).toHaveValue('2026-08-18T13:00');

    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/^Comment/), { target: { value: 'Lunch' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Block Time on 1 Calendar' }));
    });

    const bundle = vi.mocked(medplum.executeBatch).mock.calls[0][0] as Bundle<Slot>;
    expect(bundle.entry?.map((entry) => entry.resource)).toStrictEqual([
      expect.objectContaining({
        schedule: { reference: 'Schedule/schedule-dr-rivera' },
        status: 'busy-unavailable',
        comment: 'Lunch',
      }),
    ]);
    const [slot] = onBlocked.mock.calls[0][0] as WithId<Slot>[];
    expect(slot.schedule.reference).toBe('Schedule/schedule-dr-rivera');

    // The form is done with, and the block is on the calendar without a reload, open in the pane.
    expect(pane()).not.toBeInTheDocument();
    expect(markedTime()).toBe('none');
    expect(screen.getByText('slot Schedule/schedule-dr-rivera busy-unavailable')).toBeInTheDocument();
    const details = screen.getByRole('region', { name: 'Blocked time details' });
    expect(within(details).getByText('Lunch')).toBeInTheDocument();
    expect(within(details).queryByText(FILTERED_NOTICE)).not.toBeInTheDocument();
  });

  test('Opens a block over several calendars on one drawn, listing the others', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    openFilters();
    const rivera = await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: true });
    await act(async () => {
      fireEvent.click(rivera);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Show Booking' }));
    });
    await chooseTab('Block Time');
    await dragCalendar();
    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await chooseActor(/Room/, 'exam', 'Exam Room A');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Block Time on 2 Calendars' }));
    });

    // Dr. Rivera's calendar is hidden, so the room's Slot opens, the one drawn.
    const details = (): HTMLElement => screen.getByRole('region', { name: 'Blocked time details' });
    expect(screen.getByText('slot Schedule/schedule-exam-room-a busy-unavailable')).toBeInTheDocument();
    expect(within(details()).queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(details()).getByRole('button', { name: 'Dr. Maya Rivera' }));
    });
    expect(within(details()).getByText("This blocked time's calendar isn't shown.")).toBeInTheDocument();
    expect(within(details()).getByRole('button', { name: 'Exam Room A' })).toBeInTheDocument();
  });

  test('Pages to a block written in another week', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await chooseTab('Block Time');
    await dragCalendar();
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/^Start/), { target: { value: '2026-08-25T12:00' } });
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/^End/), { target: { value: '2026-08-25T13:00' } });
    });
    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Block Time on 1 Calendar' }));
    });

    expect(screen.getByRole('region', { name: 'Blocked time details' })).toBeInTheDocument();
    expect(screen.getByTestId('paged-to')).toHaveTextContent(new Date(2026, 7, 25, 12, 0).toISOString());
  });

  test('Stays on a week that a block from an earlier week reaches into', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);

    await chooseTab('Block Time');
    await dragCalendar();
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/^Start/), { target: { value: '2026-08-10T12:00' } });
    });
    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Block Time on 1 Calendar' }));
    });

    expect(screen.getByRole('region', { name: 'Blocked time details' })).toBeInTheDocument();
    expect(screen.getByTestId('paged-to')).toHaveTextContent('none');
  });

  test('Draws a block written under a filter, with no notice', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={{ reference: 'Location/main-clinic' }} />, medplum);

    await chooseTab('Block Time');
    await dragCalendar();
    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Block Time on 1 Calendar' }));
    });

    // No appointment holds it, so the filter leaves it on its calendar.
    expect(await screen.findByText('slot Schedule/schedule-dr-rivera busy-unavailable')).toBeInTheDocument();
    const details = screen.getByRole('region', { name: 'Blocked time details' });
    expect(within(details).queryByText(FILTERED_NOTICE)).not.toBeInTheDocument();
  });

  test('Keeps each tab’s answers across a switch, highlighting only the block, and sets its time from a click', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    await chooseImagingService();

    await chooseTab('Block Time');
    await chooseActor(/Provider/, 'riv', 'Dr. Maya Rivera');
    await dragCalendar();
    expect(screen.getByLabelText(/^Start/)).toHaveValue('2026-08-18T12:00');
    await act(async () => {
      fireEvent.change(screen.getByLabelText(/^End/), { target: { value: '2026-08-18T15:00' } });
    });
    expect(markedTime()).toBe(`${TUESDAY_NOON.start.toISOString()}/${new Date(2026, 7, 18, 15).toISOString()}`);

    await chooseTab('Book Appointment');
    expect(markedTime()).toBe('none');
    expect(within(pane() as HTMLElement).getByText('Ultrasound Imaging')).toBeInTheDocument();

    // A new click puts the block's times back to the time clicked, keeping the calendars named.
    await chooseTab('Block Time');
    await dragCalendar();
    expect(screen.getByLabelText(/^End/)).toHaveValue('2026-08-18T13:00');
    expect(markedTime()).toBe(`${TUESDAY_NOON.start.toISOString()}/${TUESDAY_NOON.end.toISOString()}`);
    expect(screen.getByRole('button', { name: 'Block Time on 1 Calendar' })).toBeEnabled();
  });

  test('Starts Block Time on the time clicked to open the pane', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Hide Booking' }));
    });
    expect(pane()).not.toBeInTheDocument();

    await dragCalendar();
    await chooseTab('Block Time');
    expect(screen.getByLabelText(/^Start/)).toHaveValue('2026-08-18T12:00');
    expect(screen.getByLabelText(/^End/)).toHaveValue('2026-08-18T13:00');
    expect(markedTime()).toBe(`${TUESDAY_NOON.start.toISOString()}/${TUESDAY_NOON.end.toISOString()}`);
  });
});

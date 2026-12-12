// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  getExtensionValue,
  ReadablePromise,
  SchedulingColorURI,
  SchedulingMedicalNecessityURI,
  toAppointmentSiteReference,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type { Appointment, Slot } from '@medplum/fhirtypes';
import type { MockClient } from '@medplum/mock';
import type { JSX, ReactNode, Ref } from 'react';
import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import type { MockInstance } from 'vitest';
import type { AppointmentBooking } from '../AppointmentFinder/AppointmentBookingForm';
import { addDays, formatZonedDateTimeInput } from '../AppointmentFinder/AppointmentFinder.times';
import type { AppointmentReschedule } from '../AppointmentFinder/AppointmentRescheduleForm';
import type { CalendarHandle } from '../MultiCalendar/MultiCalendar';
import { installBookStub } from '../stories/mockBook';
import { installFindStub } from '../stories/mockFind';
import { installRescheduleStub } from '../stories/mockReschedule';
import { installValueSetStub } from '../stories/mockValueSet';
import {
  AuthorizationValueSets,
  buildProposedAppointment,
  DIAGNOSIS_VALUE_SET,
  DiagnosisCodes,
  ElderJordanPatient,
  InfusionService,
  MainClinic,
  MilesCooperPatient,
  PROCEDURE_VALUE_SET,
  ProcedureCodes,
  RiveraImagingAppointment,
  RiveraImagingHeldSlots,
  SatelliteClinic,
  UltrasoundImagingService,
} from '../stories/scheduling';
import { installAutocompleteTimers, removePill, settleAutocomplete } from '../test-utils/asyncAutocomplete';
import {
  addRow,
  chooseActor,
  chooseFirstOfferedTime,
  chooseImagingService,
  choosePatient,
  chooseRepeat,
  chooseSecondOfferedTime,
  chooseSite,
  clickBook,
  codePill,
  durationEditorButton,
  enterAuthorizationDetails,
  enterCode,
  fillAuthorizedBooking,
  fillBooking,
  hasPill,
  isBefore,
  lastFindEnd,
  lastFindParams,
  lastFindStart,
  MONDAY_MORNING,
  patientDetail,
  setupBookingClient,
  typedTimeField,
} from '../test-utils/bookingForm';
import { act, fireEvent, renderWithMedplum, screen, within } from '../test-utils/render';
import { formatZonedTime } from '../timezones';
import { SchedulingWorkspace } from './SchedulingWorkspace';
import { formatWhen } from './SchedulingWorkspace.utils';

// A separate file from SchedulingWorkspace.test.tsx, whose own fixtures block installs
// sinon's fake timers: these tests drive autocompletes, which need vitest's.
installAutocompleteTimers();

// What the stubbed calendar reports being clicked on: inside the clinic's hours on Tuesday and
// Thursday, after them on Tuesday, and Thursday as a whole day, as month view reports it.
const TUESDAY_MORNING = new Date(2026, 7, 18, 9, 0, 0);
const TUESDAY_NIGHT = new Date(2026, 7, 18, 22, 0, 0);

/** The week the stubbed grid stands for, which is the week every click below lands in. */
const CALENDAR_WEEK = { start: new Date(2026, 7, 16), end: new Date(2026, 7, 22, 23, 59, 59) };

/** A visit already on Dr. Rivera's calendar that week, for the grid to offer a click on. */
const BOOKED_VISIT: WithId<Appointment> = {
  resourceType: 'Appointment',
  id: 'appt-rivera-tue',
  status: 'booked',
  start: new Date(2026, 7, 18, 11, 0, 0).toISOString(),
  end: new Date(2026, 7, 18, 11, 30, 0).toISOString(),
  serviceType: [{ text: 'Ultrasound Imaging' }],
  participant: [
    { status: 'accepted', actor: { reference: 'Patient/pt-cooper', display: 'Miles Cooper' } },
    { status: 'accepted', actor: { reference: 'Practitioner/dr-rivera', display: 'Dr. Maya Rivera' } },
  ],
  supportingInformation: [toAppointmentSiteReference(MainClinic)],
};

/** Time blocked off on Dr. Rivera's calendar that week, for the grid to offer a click on. */
const BLOCKED_TIME: WithId<Slot> = {
  resourceType: 'Slot',
  id: 'slot-rivera-tue-lunch',
  schedule: { reference: 'Schedule/schedule-dr-rivera' },
  status: 'busy-unavailable',
  start: new Date(2026, 7, 18, 12, 0, 0).toISOString(),
  end: new Date(2026, 7, 18, 12, 30, 0).toISOString(),
};

/** {@link BOOKED_VISIT}, booked for a visit type asking for codes, with them given. */
const AUTHORIZED_VISIT: WithId<Appointment> = {
  ...BOOKED_VISIT,
  id: 'appt-rivera-infusion-tue',
  serviceType: [...toServiceTypeCodeableConcepts(InfusionService), { coding: [ProcedureCodes[0]] }],
  reasonCode: [{ coding: [DiagnosisCodes[0]] }],
  extension: [{ url: SchedulingMedicalNecessityURI, valueBoolean: true }],
};

const CLICK_TARGETS = {
  'tuesday morning': TUESDAY_MORNING,
  'tuesday night': TUESDAY_NIGHT,
  'thursday all day': new Date(2026, 7, 20),
};

type ClickTarget = keyof typeof CLICK_TARGETS;

// Times offered on Tuesday morning at the site, overlapping, so a grid row holds more than one of them.
const OFFERED_9_00 = '2026-08-18T13:00:00.000Z';
const OFFERED_9_15 = '2026-08-18T13:15:00.000Z';
const OFFERED_11_00 = '2026-08-18T15:00:00.000Z';

/** Where the stubbed pointer rests on the shading: past 9:15, in the 9:00 row. */
const SHADING_POINTER = '2026-08-18T13:20:00.000Z';
const SHADING_SELECTIONS = {
  'click shading row': { start: OFFERED_9_00, end: '2026-08-18T13:30:00.000Z' },
  'drag over shading': { start: OFFERED_9_00, end: '2026-08-18T15:30:00.000Z' },
};

/*
 * FullCalendar's selection is pointer-driven and needs real layout to hit-test against,
 * which jsdom has none of. So the calendar is stood up as two buttons that report a click
 * on a known day, leaving the real grid's own behaviour to Storybook. Everything under
 * test here — what opens the pane, what it pre-fills, what closes it — belongs to the
 * workspace either way.
 */
vi.mock('../MultiCalendar/MultiCalendar', () => ({
  MultiCalendar: forwardRef(function MultiCalendar(
    props: {
      sources?: {
        schedule?: { id?: string };
        appointments: Appointment[];
        slots?: Slot[];
        interactive?: boolean;
        draft?: boolean;
        preview?: boolean;
        label?: string;
      }[];
      shading?: readonly { start: Date; end: Date }[];
      shadingColor?: string;
      onHoverShading?: (instant: Date | undefined) => void;
      onSelectInterval?: (interval: { start: Date; end: Date; allDay?: boolean }) => void;
      onSelectAppointment?: (appointment: Appointment) => void;
      onSelectSlot?: (slot: Slot) => void;
      onRangeChange?: (range: { start: Date; end: Date }, info: { period: { start: Date; end: Date } }) => void;
      selection?: { start: Date; end: Date } | null;
      selectedId?: string;
      toolbarStart?: ReactNode;
      toolbarEnd?: ReactNode;
    },
    ref: Ref<CalendarHandle>
  ): JSX.Element {
    // The real grid announces the week it opened on, and nothing is loaded onto the
    // calendar until it does, and announces each week it is paged to. Its grid starts a day
    // before the week, as a month view's starts before its month, and stops a day short of it,
    // as a Weekdays view's leaves out the Saturday.
    const { onRangeChange } = props;
    const [week, setWeek] = useState(CALENDAR_WEEK);
    useEffect(
      () => onRangeChange?.({ start: addDays(week.start, -1), end: addDays(week.end, -1) }, { period: week }),
      [onRangeChange, week]
    );
    const [pagedTo, setPagedTo] = useState<Date>();
    useImperativeHandle(
      ref,
      () => ({
        gotoDate: setPagedTo,
        next: () => setWeek((w) => ({ start: addDays(w.start, 7), end: addDays(w.end, 7) })),
      }),
      []
    );

    return (
      <div>
        {props.toolbarStart}
        {props.toolbarEnd}
        {Object.entries(CLICK_TARGETS).map(([name, target]) => (
          <button
            key={name}
            type="button"
            // A new Date per click, as the real calendar reports them: handing back one
            // instance would make every same-day click look identical by reference and
            // hide whether the day is actually being compared.
            onClick={() =>
              props.onSelectInterval?.({
                start: new Date(target),
                end: new Date(target),
                allDay: name.endsWith('all day'),
              })
            }
          >
            click {name}
          </button>
        ))}
        {/* Stand in for the pointer moving onto the shading, then clicking the grid row under it or dragging from it. */}
        <button type="button" onClick={() => props.onHoverShading?.(new Date(SHADING_POINTER))}>
          hover shading
        </button>
        {Object.entries(SHADING_SELECTIONS).map(([name, selection]) => (
          <button
            key={name}
            type="button"
            onClick={() => props.onSelectInterval?.({ start: new Date(selection.start), end: new Date(selection.end) })}
          >
            {name}
          </button>
        ))}
        {/* Stands in for the shading the real grid draws behind the events. */}
        <div data-testid="shading" data-color={props.shadingColor}>
          {props.shading?.map((range) => `${range.start.toISOString()}/${range.end.toISOString()}`).join(',') || 'none'}
        </div>
        {(props.sources ?? [])
          .filter((source) => source.interactive !== false)
          .flatMap((source) => source.appointments)
          .map((appointment) => (
            <button key={appointment.id} type="button" onClick={() => props.onSelectAppointment?.(appointment)}>
              click appointment {appointment.id}
            </button>
          ))}
        {(props.sources ?? [])
          .flatMap((source) => source.slots ?? [])
          .map((slot) => (
            <button key={slot.id} type="button" onClick={() => props.onSelectSlot?.(slot)}>
              click slot {slot.id}
            </button>
          ))}
        {/* Stands in for the columns the real grid draws, one per calendar. */}
        <div data-testid="calendars">
          {(props.sources ?? [])
            .map((source) => source.schedule?.id)
            .filter(Boolean)
            .join(',')}
        </div>
        {/* Stands in for the highlight the real grid draws over the interval it is given. */}
        <div data-testid="marked-time">{props.selection ? props.selection.start.toISOString() : 'none'}</div>
        <div data-testid="selected-id">{props.selectedId ?? 'none'}</div>
        {/* Stands in for the real grid paging to the day it is given. */}
        <div data-testid="paged-to">{pagedTo?.toISOString() ?? 'none'}</div>
        {/* Stand in for the events the real grid draws for appointments not yet booked. */}
        <DraftTimes
          testId="proposed-time"
          sources={(props.sources ?? []).filter((source) => source.draft && !source.preview)}
        />
        <DraftTimes testId="previewed-time" sources={(props.sources ?? []).filter((source) => source.preview)} />
        {/* Stands in for the saved appointments the real grid draws but won't open, such as one being moved. */}
        <DraftTimes
          testId="unclickable-time"
          sources={(props.sources ?? []).filter((source) => source.interactive === false && !source.draft)}
        />
      </div>
    );
  }),
}));

function DraftTimes(props: {
  readonly testId: string;
  readonly sources: { appointments: Appointment[]; label?: string }[];
}): JSX.Element {
  return (
    <div data-testid={props.testId} data-label={props.sources.map((source) => source.label).join(',')}>
      {props.sources
        .flatMap((source) => source.appointments)
        .map((appointment) => new Date(appointment.start as string).toISOString())
        .join(',') || 'none'}
    </div>
  );
}

/**
 * Clicks open time on the calendar, the way a user opens the booking form.
 * @param target - Which of the stubbed instants to report a click on.
 */
async function clickCalendar(target: ClickTarget = 'tuesday morning'): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: `click ${target}` }));
  });
}

function bookingPaneHeading(): HTMLElement | null {
  return screen.queryByRole('tab', { name: 'Book Appointment' });
}

/**
 * The details of the appointment that is open, as far as any is.
 * @returns The pane they are shown in, or null while none is open.
 */
function detailsPane(): HTMLElement | null {
  return screen.queryByRole('region', { name: 'Appointment details' });
}

/** Clicks the booked visit on the calendar, the way a user opens its details. */
async function clickBookedVisit(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: `click appointment ${BOOKED_VISIT.id}` }));
  });
}

/**
 * The proposal that was booked, as `$book` was asked for it.
 * @param post - A spy on the client's `post`.
 * @returns The appointment inside the `$book` request.
 */
function bookedProposal(post: MockInstance<MockClient['post']>): Appointment {
  const call = post.mock.calls.find(([url]) => String(url).includes('Appointment/$book'));
  const parameters = call?.[1] as { parameter: { resource: Appointment }[] };
  return parameters.parameter[0].resource;
}

/**
 * The days the last `$find` asked about, at the site.
 * @param get - A spy on the client's `get`.
 * @returns Its first and last day, as `YYYY-MM-DD`.
 */
function findDays(get: MockInstance<MockClient['get']>): string[] {
  // `end` is the midnight closing the last day.
  const start = new Date(lastFindStart(get) as string);
  const end = new Date(Date.parse(lastFindEnd(get) as string) - 1);
  return [start, end].map((instant) => formatZonedDateTimeInput(instant, 'America/New_York').slice(0, 10));
}

function toggle(name: 'Show Booking' | 'Hide Booking' | 'Show Calendar Filters' | 'Hide Calendar Filters'): void {
  fireEvent.click(screen.getByRole('button', { name }));
}

function discardDialog(): HTMLElement | null {
  return screen.queryByRole('dialog', { name: 'Discard unsaved changes?' });
}

async function answer(button: 'Keep editing' | 'Discard changes'): Promise<void> {
  await act(async () => {
    fireEvent.click(within(discardDialog() as HTMLElement).getByRole('button', { name: button }));
  });
}

/**
 * What the calendar is marking.
 * @returns The marked instant, or 'none' while the calendar is marking nothing.
 */
function markedTime(): string {
  return screen.getByTestId('marked-time').textContent ?? '';
}

/**
 * What the calendar draws as not yet booked.
 * @returns The proposed appointments' starts, or 'none' while there are none.
 */
function proposedTime(): string {
  return screen.getByTestId('proposed-time').textContent ?? '';
}

/**
 * The calendars drawn.
 * @returns Their Schedules' ids, in the order they are drawn.
 */
function calendars(): string[] {
  return (screen.getByTestId('calendars').textContent ?? '').split(',').filter(Boolean);
}

describe('SchedulingWorkspace booking', () => {
  let medplum: MockClient;
  let restoreFind: () => void;
  let restoreBook: () => void;
  let restoreValueSets: () => void;

  beforeEach(async () => {
    vi.setSystemTime(MONDAY_MORNING);
    medplum = await setupBookingClient();
    restoreFind = installFindStub(medplum);
    restoreBook = installBookStub(medplum);
    restoreValueSets = installValueSetStub(medplum, AuthorizationValueSets);
  });

  afterEach(() => {
    restoreValueSets();
    restoreBook();
    restoreFind();
  });

  function setup(
    onBooked?: (booking: AppointmentBooking) => void,
    onUpdated?: (appointment: WithId<Appointment>) => void
  ): void {
    renderWithMedplum(
      <SchedulingWorkspace
        defaultServiceFacility={MainClinic}
        procedureBinding={PROCEDURE_VALUE_SET}
        diagnosisBinding={DIAGNOSIS_VALUE_SET}
        onBooked={onBooked}
        onUpdated={onUpdated}
      />,
      medplum
    );
  }

  test.each([false, true])(
    'forwards manual rescheduling permission through appointment details (%s)',
    async (canBypassSchedulingRules) => {
      for (const slot of RiveraImagingHeldSlots) {
        await medplum.updateResource(slot);
      }
      const appointment = await medplum.updateResource({
        ...RiveraImagingAppointment,
        start: BOOKED_VISIT.start,
        end: BOOKED_VISIT.end,
      });
      renderWithMedplum(
        <SchedulingWorkspace defaultServiceFacility={MainClinic} canBypassSchedulingRules={canBypassSchedulingRules} />,
        medplum
      );
      await settleAutocomplete();
      // The visit is on several calendars, so the stand-in grid draws it once per calendar.
      fireEvent.click(screen.getAllByRole('button', { name: `click appointment ${appointment.id}` })[0]);
      fireEvent.click(screen.getByRole('button', { name: 'Reschedule' }));
      await settleAutocomplete();
      expect(durationEditorButton() !== null).toBe(canBypassSchedulingRules);
    }
  );

  test('Opens on the booking pane, and keeps at most one of the two panes open', async () => {
    setup();
    expect(bookingPaneHeading()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide Booking' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Show Calendar Filters' })).toHaveAttribute('aria-expanded', 'false');

    toggle('Show Calendar Filters');
    expect(bookingPaneHeading()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide Calendar Filters' })).toBeInTheDocument();

    vi.setSystemTime(new Date(2026, 7, 17, 9, 10));
    toggle('Show Booking');
    expect(bookingPaneHeading()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show Calendar Filters' })).toBeInTheDocument();
    // The Block Time tab opens on the next half hour.
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
    });
    expect(markedTime()).toBe(new Date(2026, 7, 17, 9, 30).toISOString());

    toggle('Hide Booking');
    expect(bookingPaneHeading()).not.toBeInTheDocument();
  });

  test('Opens the closed pane on the Book Appointment tab when the calendar is clicked', async () => {
    setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
    });
    toggle('Hide Booking');

    await clickCalendar();

    expect(screen.getByRole('tab', { name: 'Book Appointment' })).toHaveAttribute('aria-selected', 'true');
    expect(markedTime()).toBe('none');
  });

  test('Starts on the site the workspace was opened on', async () => {
    renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={SatelliteClinic} />, medplum);
    await settleAutocomplete();

    const pane = screen.getByRole('region', { name: 'Book appointment' });
    expect(within(pane).getByText('Uro Associates - Satellite')).toBeInTheDocument();
  });

  test('Asks before closing a form holding answers, then clears all but the site', async () => {
    setup();
    await chooseImagingService();

    toggle('Hide Booking');
    await answer('Keep editing');
    expect(hasPill('Ultrasound Imaging')).toBe(true);

    toggle('Hide Booking');
    await answer('Discard changes');
    expect(bookingPaneHeading()).not.toBeInTheDocument();

    toggle('Show Booking');
    await settleAutocomplete();
    const pane = screen.getByRole('region', { name: 'Book appointment' });
    expect(within(pane).getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
    expect(hasPill('Ultrasound Imaging')).toBe(false);
  });

  test('Searches the days the calendar shows, and pages them with the button under the times', async () => {
    const get = vi.spyOn(medplum, 'get');
    setup();
    await chooseImagingService();
    await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

    // From today, as `$find` treats the start as a floor, to the end of the week on show.
    expect(findDays(get)).toStrictEqual(['2026-08-17', '2026-08-21']);

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Next week' }));
    });

    expect(findDays(get)).toStrictEqual(['2026-08-23', '2026-08-28']);
  });

  test('Searches for a weekly series of the length asked for', async () => {
    const get = vi.spyOn(medplum, 'get');
    setup();

    await chooseImagingService();
    await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
    expect(lastFindParams(get)?.has('occurrence-count')).toBe(false);

    await chooseRepeat('Once a week for 3 weeks');
    expect(lastFindParams(get)?.get('occurrence-count')).toBe('3');
  });

  test('Books the appointment and opens it in place of the form', async () => {
    const post = vi.spyOn(medplum, 'post');
    const onBooked = vi.fn();
    setup(onBooked);

    await fillBooking();
    await clickBook();

    expect(post.mock.calls.some(([url]) => String(url).includes('Appointment/$book'))).toBe(true);
    expect(bookingPaneHeading()).not.toBeInTheDocument();
    // Selected and brought on screen, so it isn't lost among the week's other visits or
    // left in a week off screen.
    const [booked] = (onBooked.mock.calls[0][0] as AppointmentBooking).appointments;
    expect(within(detailsPane() as HTMLElement).getByText('Jordan Reyes')).toBeInTheDocument();
    expect(screen.getByTestId('selected-id')).toHaveTextContent(booked.id);
    expect(screen.getByTestId('paged-to')).toHaveTextContent(new Date(booked.start as string).toISOString());
  });

  test('Reports the booking it wrote to the host', async () => {
    const onBooked = vi.fn();
    setup(onBooked);

    await fillBooking();
    await clickBook();

    // The form closes on success, and the appointment does not always turn up on the
    // calendar to speak for itself — it may fall outside the visible range, or onto a
    // schedule that is deselected. So the host is told what was booked, and announces
    // it however it announces things.
    expect(onBooked).toHaveBeenCalledTimes(1);
    const booking = onBooked.mock.calls[0][0] as AppointmentBooking;
    expect(booking.appointments[0].participant).toContainEqual(
      expect.objectContaining({ actor: expect.objectContaining({ display: 'Jordan Reyes' }) })
    );
  });

  test('Picks the offered time holding the instant clicked, and nothing outside the times offered', async () => {
    setup();
    await chooseImagingService();
    await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

    await clickCalendar('tuesday night');
    expect(proposedTime()).toBe('none');

    await clickCalendar('tuesday morning');
    expect(proposedTime()).toBe(TUESDAY_MORNING.toISOString());

    // Month view's whole day holds no instant to pick at.
    await clickCalendar('thursday all day');
    expect(proposedTime()).toBe(TUESDAY_MORNING.toISOString());
  });

  describe('Starting a typed time from the click', () => {
    async function openTypedTime(target: ClickTarget): Promise<void> {
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} canBypassSchedulingRules />, medplum);
      toggle('Hide Booking');
      await clickCalendar(target);
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
    }

    test('Starts on the time clicked', async () => {
      await openTypedTime('tuesday morning');
      expect(typedTimeField()).toHaveValue(formatZonedDateTimeInput(TUESDAY_MORNING, 'America/New_York'));
    });

    test('Warns when the time clicked is not offered', async () => {
      await openTypedTime('tuesday night');
      await settleAutocomplete();

      expect(
        screen.getByText('Not one of the times offered. Booking it overrides the scheduling rules.')
      ).toBeInTheDocument();
    });

    test('Starts empty for a whole day picked in month view', async () => {
      await openTypedTime('thursday all day');

      expect(typedTimeField()).toHaveValue('');
    });
  });

  describe('Drawing the time being booked', () => {
    test('Draws the time chosen in the form as a proposal', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup();
      expect(proposedTime()).toBe('none');

      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseSecondOfferedTime();
      const proposed = proposedTime();

      await choosePatient('Jordan', patientDetail(ElderJordanPatient, '100041'));
      await clickBook();

      // Drawn at the instant that got booked, not merely somewhere else.
      expect(proposed).toBe(new Date(bookedProposal(post).start as string).toISOString());
      expect(proposedTime()).toBe('none');
    });

    test('Takes the proposal down when the form drops the time', async () => {
      setup();
      await clickCalendar('tuesday morning');
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseSecondOfferedTime();
      expect(proposedTime()).not.toBe('none');

      // Another provider drops the time, and a proposal left on it would be pointing at
      // a time nobody has chosen.
      await chooseActor(/provider/i, 'oka', 'Dr. Tunde Okafor');

      expect(proposedTime()).toBe('none');
    });

    test('Hides the proposal on the Block Time tab, and draws it again on coming back', async () => {
      setup();
      await clickCalendar('tuesday morning');
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseSecondOfferedTime();
      const proposed = proposedTime();
      expect(screen.getByTestId('proposed-time')).toHaveAttribute('data-label', 'Draft New Appointment');

      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      expect(proposedTime()).toBe('none');

      // The form stays mounted behind the Block Time tab, so its time is still there to draw.
      fireEvent.click(screen.getByRole('tab', { name: 'Book Appointment' }));
      expect(proposedTime()).toBe(proposed);
    });
  });

  describe('Shading where the visit could go', () => {
    beforeEach(async () => {
      await medplum.updateResource({
        ...UltrasoundImagingService,
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'],
            availableStartTime: '09:00:00',
            availableEndTime: '12:00:00',
          },
        ],
        extension: [...(UltrasoundImagingService.extension ?? []), { url: SchedulingColorURI, valueString: 'grape' }],
      });
      restoreFind();
      restoreFind = installFindStub(medplum, {
        appointments: [OFFERED_9_00, OFFERED_9_15, OFFERED_11_00].map((start) =>
          buildProposedAppointment({
            start,
            scheduleReferences: ['Schedule/schedule-dr-rivera'],
            actorReferences: ['Practitioner/dr-rivera'],
            serviceId: UltrasoundImagingService.id,
          })
        ),
      });
    });

    function shading(): string {
      return screen.getByTestId('shading').textContent ?? '';
    }

    function previewedTime(): string {
      return screen.getByTestId('previewed-time').textContent ?? '';
    }

    function timeButton(label: RegExp): HTMLElement {
      return screen.getByRole('button', { name: label });
    }

    test("Shades the visit type's hours until someone is named, then the times offered", async () => {
      setup();
      expect(shading()).toBe('none');

      await chooseImagingService();
      expect(shading()).toBe(
        ['17', '18', '19', '20', '21']
          .map((day) => `2026-08-${day}T13:00:00.000Z/2026-08-${day}T16:00:00.000Z`)
          .join(',')
      );
      expect(screen.getByTestId('shading')).toHaveAttribute('data-color', 'grape');

      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      expect(shading()).toBe(`${OFFERED_9_00}/2026-08-18T13:45:00.000Z,${OFFERED_11_00}/2026-08-18T15:30:00.000Z`);

      fireEvent.click(screen.getByRole('button', { name: 'hover shading' }));
      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      expect(shading()).toBe('none');
      expect(previewedTime()).toBe('none');

      // The pointer left the shading to change tabs, so nothing is under it on coming back.
      fireEvent.click(screen.getByRole('tab', { name: 'Book Appointment' }));
      expect(previewedTime()).toBe('none');
    });

    test('Previews the offered time under the pointer, and a click there, not a drag, picks it to the minute', async () => {
      setup();
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');

      fireEvent.click(screen.getByRole('button', { name: 'hover shading' }));
      expect(previewedTime()).toBe(OFFERED_9_15);
      expect(timeButton(/^9:15/)).toHaveAttribute('data-variant', 'light');

      // Both start at 9:00, which is offered too.
      fireEvent.click(screen.getByRole('button', { name: 'drag over shading' }));
      expect(proposedTime()).toBe(OFFERED_9_00);
      fireEvent.click(screen.getByRole('button', { name: 'click shading row' }));
      expect(proposedTime()).toBe(OFFERED_9_15);
      expect(previewedTime()).toBe('none');
    });

    test('Previews a time hovered in the form beside the one picked', async () => {
      setup();
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseFirstOfferedTime();

      fireEvent.mouseEnter(timeButton(/^9:15/));
      expect(previewedTime()).toBe(OFFERED_9_15);
      expect(proposedTime()).toBe(OFFERED_9_00);
      expect(screen.getByTestId('previewed-time')).toHaveAttribute(
        'data-label',
        `${formatZonedTime(new Date(OFFERED_9_15))} · Proposed`
      );

      fireEvent.mouseLeave(timeButton(/^9:15/));
      expect(previewedTime()).toBe('none');
    });

    test('Drops a time hovered in the form once the Block Time tab hides it', async () => {
      setup();
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      fireEvent.mouseEnter(timeButton(/^9:15/));
      expect(previewedTime()).toBe(OFFERED_9_15);

      // Changing tabs moves the pointer off the time without the form seeing it leave.
      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      expect(previewedTime()).toBe('none');
      fireEvent.click(screen.getByRole('tab', { name: 'Book Appointment' }));
      expect(previewedTime()).toBe('none');
    });
  });

  describe('Visit types that require information supporting prior authorization', () => {
    test('Will not book one until its codes are given', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup();

      await fillAuthorizedBooking();
      await clickBook();

      expect(post.mock.calls.some(([url]) => String(url).includes('Appointment/$book'))).toBe(false);
      // Still open, with every other answer kept, so the codes are one field away.
      expect(bookingPaneHeading()).toBeInTheDocument();
    });

    test('Sends the codes to the server on the appointment itself', async () => {
      const post = vi.spyOn(medplum, 'post');
      setup();

      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();

      // On the appointment rather than beside it, so that the write that books the visit is the
      // same write that records what it was authorized for.
      const proposal = bookedProposal(post);
      expect(proposal.reasonCode).toEqual([{ coding: [DiagnosisCodes[0]] }]);
      expect(proposal.serviceType?.slice(1)).toEqual([{ coding: [ProcedureCodes[0]] }]);
      expect(getExtensionValue(proposal, SchedulingMedicalNecessityURI)).toBe(true);
    });

    test('Reports what was booked with the codes on it', async () => {
      const onBooked = vi.fn();
      setup(onBooked);

      await fillAuthorizedBooking();
      await enterAuthorizationDetails();
      await clickBook();

      // The host reads the codes off the appointment it is handed, so nothing extra is threaded
      // through the components between here and the form to carry them.
      const [booking] = onBooked.mock.calls[0] as [AppointmentBooking];
      expect(booking.appointments[0].reasonCode?.[0]?.coding?.[0]?.code).toBe(DiagnosisCodes[0].code);
      expect(booking.appointments[0].serviceType?.at(-1)?.coding?.[0]?.code).toBe(ProcedureCodes[0].code);
    });
  });

  describe('One pane at a time', () => {
    beforeEach(async () => {
      await medplum.createResource(BOOKED_VISIT);
    });

    /** Renders and waits for the visit the grid offers a click on to be loaded onto it. */
    async function setupWithVisit(): Promise<void> {
      setup();
      await settleAutocomplete();
    }

    test('Opening an appointment puts its details where the booking form was', async () => {
      await setupWithVisit();
      expect(bookingPaneHeading()).toBeInTheDocument();

      await clickBookedVisit();

      // The details take the pane over rather than opening beside or above it, so the
      // part-filled form is gone and the time it was holding is no longer marked.
      expect(detailsPane()).toBeInTheDocument();
      expect(bookingPaneHeading()).not.toBeInTheDocument();
      expect(markedTime()).toBe('none');
    });

    test('Caps the notes both when booking and when editing', async () => {
      renderWithMedplum(
        <SchedulingWorkspace defaultServiceFacility={MainClinic} appointmentCommentMaxLength={50} />,
        medplum
      );
      await settleAutocomplete();
      expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveAttribute('maxlength', '50');

      await clickBookedVisit();
      const details = detailsPane() as HTMLElement;
      await act(async () => {
        fireEvent.click(within(details).getByRole('button', { name: 'Edit' }));
      });
      expect(within(details).getByRole('textbox', { name: 'Notes' })).toHaveAttribute('maxlength', '50');
    });

    test('Asks before an appointment replaces a booking form holding answers', async () => {
      await setupWithVisit();
      await chooseImagingService();

      await clickBookedVisit();
      expect(discardDialog()).toBeInTheDocument();
      await answer('Keep editing');

      expect(hasPill('Ultrasound Imaging')).toBe(true);
      expect(detailsPane()).not.toBeInTheDocument();
    });

    test('Opens the appointment once the answers are discarded', async () => {
      await setupWithVisit();
      await chooseImagingService();

      await clickBookedVisit();
      await answer('Discard changes');

      expect(detailsPane()).toBeInTheDocument();
      expect(bookingPaneHeading()).not.toBeInTheDocument();
    });

    test('Asks for answers on the Block tab too', async () => {
      await setupWithVisit();
      fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      fireEvent.change(screen.getByLabelText(/^Comment/), { target: { value: 'Lunch' } });

      await clickBookedVisit();

      expect(discardDialog()).toBeInTheDocument();
    });

    test('Asks before a blocked time replaces a booking form holding answers', async () => {
      await medplum.createResource(BLOCKED_TIME);
      await setupWithVisit();
      await chooseImagingService();

      const slot = await screen.findByRole('button', { name: `click slot ${BLOCKED_TIME.id}` });
      await act(async () => {
        fireEvent.click(slot);
      });

      expect(discardDialog()).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Blocked time details' })).not.toBeInTheDocument();
    });

    test('Asks nothing once the form holding answers was closed', async () => {
      await setupWithVisit();
      await chooseImagingService();
      toggle('Hide Booking');
      await answer('Discard changes');

      await clickBookedVisit();

      expect(discardDialog()).not.toBeInTheDocument();
      expect(detailsPane()).toBeInTheDocument();
    });

    test('Clicking open time puts the booking form back over the details', async () => {
      await setupWithVisit();
      await clickBookedVisit();
      expect(detailsPane()).toBeInTheDocument();

      await clickCalendar();

      expect(bookingPaneHeading()).toBeInTheDocument();
      expect(detailsPane()).not.toBeInTheDocument();
    });
  });

  describe('The calendar following the booking form', () => {
    test("Shows the calendars found for the form's visit type, then only the ones it names", async () => {
      setup();
      await chooseImagingService();
      expect(calendars()).toStrictEqual([
        'schedule-dr-rivera',
        'schedule-dr-okafor',
        'schedule-exam-room-a',
        'schedule-exam-room-b',
        'schedule-ultrasound-1',
        'schedule-ultrasound-2',
      ]);

      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      await chooseActor(/room/i, 'exam', 'Exam Room A');

      expect(calendars()).toStrictEqual(['schedule-dr-rivera', 'schedule-exam-room-a']);
    });

    test("Drops the last visit type's calendars once the form's visit type changes", async () => {
      setup();
      await settleAutocomplete();
      expect(calendars()).not.toStrictEqual([]);

      const search = medplum.search.bind(medplum);
      vi.spyOn(medplum, 'search').mockImplementation(((resourceType, query, options) =>
        resourceType === 'Schedule'
          ? Promise.reject(new Error('Schedules unavailable'))
          : search(resourceType, query, options)) as typeof medplum.search);
      await chooseImagingService();

      expect(calendars()).toStrictEqual([]);
    });

    test('Leaves the Block Time tab to the filters, keeping the booking answers', async () => {
      setup();
      await chooseImagingService();
      await chooseActor(/provider/i, 'riv', 'Dr. Maya Rivera');
      expect(calendars()).toStrictEqual(['schedule-dr-rivera']);

      await act(async () => {
        fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      });
      await settleAutocomplete();
      expect(calendars()).toContain('schedule-dr-okafor');

      await act(async () => {
        fireEvent.click(screen.getByRole('tab', { name: 'Book Appointment' }));
      });
      await settleAutocomplete();
      expect(calendars()).toStrictEqual(['schedule-dr-rivera']);
    });

    test('Ignores the Calendars checklist until details replace the booking pane', async () => {
      await medplum.createResource(BOOKED_VISIT);
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      fireEvent.click(await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: true }));
      expect(calendars()).not.toContain('schedule-dr-rivera');

      toggle('Show Booking');
      await settleAutocomplete();
      expect(calendars()).toContain('schedule-dr-rivera');

      await clickBookedVisit();
      expect(calendars()).not.toContain('schedule-dr-rivera');
      expect(
        within(detailsPane() as HTMLElement).getByText("None of this appointment's calendars are shown.")
      ).toBeInTheDocument();
    });

    test("Draws the appointments at the form's site whatever their visit type", async () => {
      await medplum.createResource({ ...BOOKED_VISIT, serviceType: [{ text: 'Telehealth Consult' }] });
      setup();
      await chooseImagingService();

      expect(screen.getByRole('button', { name: `click appointment ${BOOKED_VISIT.id}` })).toBeInTheDocument();
    });

    test("Keeps the filters' calendars until the form has a facility, then makes it the filters' only value", async () => {
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      await settleAutocomplete();
      await chooseSite('sat', 'Uro Associates - Satellite');
      await chooseImagingService();
      const filtered = calendars();
      expect(filtered).not.toStrictEqual([]);

      toggle('Show Booking');
      await settleAutocomplete();
      let pane = screen.getByRole('region', { name: 'Book appointment' });
      expect(within(pane).queryByText('Uro Associates - Main Clinic')).not.toBeInTheDocument();
      expect(calendars()).toStrictEqual(filtered);

      await chooseSite('sat', 'Uro Associates - Satellite');
      expect(calendars()).toContain('schedule-satellite-room');
      expect(calendars()).not.toContain('schedule-exam-room-a');

      toggle('Show Calendar Filters');
      await answer('Discard changes');
      const filters = screen.getByRole('group', { name: 'Filter calendars' });
      expect(within(filters).getByText('Uro Associates - Satellite')).toBeInTheDocument();
      expect(within(filters).queryByText('Uro Associates - Main Clinic')).not.toBeInTheDocument();
      expect(within(filters).queryByText('Ultrasound Imaging')).not.toBeInTheDocument();

      toggle('Show Booking');
      await settleAutocomplete();
      pane = screen.getByRole('region', { name: 'Book appointment' });
      expect(within(pane).getByText('Uro Associates - Satellite')).toBeInTheDocument();
    });

    test("Leaves the filters and their calendars as they were once the form's facility is cleared", async () => {
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      await settleAutocomplete();
      await chooseImagingService();
      const filtered = calendars();

      toggle('Show Booking');
      await settleAutocomplete();
      await removePill('Uro Associates - Main Clinic');
      expect(calendars()).toStrictEqual(filtered);

      toggle('Show Calendar Filters');
      await answer('Discard changes');
      const filters = screen.getByRole('group', { name: 'Filter calendars' });
      expect(within(filters).getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(within(filters).getByText('Ultrasound Imaging')).toBeInTheDocument();
    });

    test('Opens the form with no facility when the filters hold none', async () => {
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      await settleAutocomplete();
      await removePill('Uro Associates - Main Clinic');

      toggle('Show Booking');
      await settleAutocomplete();
      const pane = screen.getByRole('region', { name: 'Book appointment' });
      expect(within(pane).queryByText('Uro Associates - Main Clinic')).not.toBeInTheDocument();
      expect(within(pane).getByText('Choose a service facility first.')).toBeInTheDocument();
    });

    test('Counts no filters on the toggle while the form decides the calendar', async () => {
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      fireEvent.click(await screen.findByRole('button', { name: /Dr. Maya Rivera/, pressed: true }));
      const filtersToggle = (): HTMLElement => screen.getByRole('button', { name: /Calendar Filters/ });
      expect(filtersToggle()).toHaveAccessibleDescription('1 Applied');

      toggle('Show Booking');
      await settleAutocomplete();
      expect(filtersToggle()).not.toHaveAccessibleDescription();

      await act(async () => {
        fireEvent.click(screen.getByRole('tab', { name: 'Block Time' }));
      });
      expect(filtersToggle()).toHaveAccessibleDescription('1 Applied');
    });

    test('Searches no calendars again when the pane hands back the same facility and visit type', async () => {
      setup();
      await settleAutocomplete();
      toggle('Show Calendar Filters');
      await settleAutocomplete();
      await chooseImagingService();
      toggle('Show Booking');
      await settleAutocomplete();
      await chooseImagingService();

      const search = vi.spyOn(medplum, 'search');
      toggle('Hide Booking');
      await answer('Discard changes');
      await settleAutocomplete();

      expect(search.mock.calls.filter(([resourceType]) => resourceType === 'Schedule')).toStrictEqual([]);
    });
  });

  describe("Rescheduling in the booking pane's place", () => {
    const HELD_SCHEDULES = ['schedule-dr-rivera', 'schedule-ultrasound-1', 'schedule-exam-room-a'];
    const offered = (start: string): Appointment =>
      buildProposedAppointment({
        start,
        scheduleReferences: HELD_SCHEDULES.map((id) => `Schedule/${id}`),
        actorReferences: ['Practitioner/dr-rivera', 'Device/ultrasound-1', 'Location/exam-room-a'],
        serviceId: UltrasoundImagingService.id,
      });
    let moving: WithId<Appointment>;

    beforeEach(async () => {
      for (const slot of RiveraImagingHeldSlots) {
        await medplum.updateResource(slot);
      }
      moving = await medplum.updateResource({
        ...RiveraImagingAppointment,
        start: BOOKED_VISIT.start,
        end: BOOKED_VISIT.end,
      });
      await medplum.createResource(BOOKED_VISIT);
      restoreFind();
      restoreFind = installFindStub(medplum, {
        appointments: [OFFERED_9_00, OFFERED_9_15, OFFERED_11_00].map(offered),
      });
      return installRescheduleStub(medplum);
    });

    function reschedulePane(): HTMLElement | null {
      return screen.queryByRole('region', { name: 'Reschedule appointment' });
    }

    /**
     * Where the summary over the submit button says the visit moves to.
     * @returns The line under its "Moving to" label.
     */
    function movingTo(): Element | null {
      return within(reschedulePane() as HTMLElement).getByText('Moving to').nextElementSibling;
    }

    async function openReschedule(): Promise<void> {
      fireEvent.click(screen.getByRole('button', { name: 'Reschedule' }));
      await settleAutocomplete();
    }

    async function startReschedule(onRescheduled?: (reschedule: AppointmentReschedule) => void): Promise<void> {
      renderWithMedplum(
        <SchedulingWorkspace defaultServiceFacility={MainClinic} onRescheduled={onRescheduled} />,
        medplum
      );
      await settleAutocomplete();
      // The visit is on several calendars, so the stand-in grid draws it once per calendar.
      fireEvent.click(screen.getAllByRole('button', { name: `click appointment ${moving.id}` })[0]);
      await openReschedule();
    }

    async function closeReschedulePane(): Promise<void> {
      await act(async () => {
        fireEvent.click(within(reschedulePane() as HTMLElement).getByRole('button', { name: 'Close appointment' }));
      });
    }

    test("Opens in the booking pane's place, closing the filters and the details", async () => {
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      await settleAutocomplete();
      fireEvent.click(screen.getAllByRole('button', { name: `click appointment ${moving.id}` })[0]);
      toggle('Show Calendar Filters');
      await openReschedule();

      expect(detailsPane()).not.toBeInTheDocument();
      expect(bookingPaneHeading()).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show Calendar Filters' })).toHaveAttribute('aria-expanded', 'false');
      const pane = within(reschedulePane() as HTMLElement);
      expect(pane.getByRole('heading', { name: 'Reschedule Appointment' })).toBeInTheDocument();
    });

    test('Keeps the visit drawn where it is, neither selected nor clickable', async () => {
      await startReschedule();

      expect(screen.getByTestId('unclickable-time').textContent).toBe(BOOKED_VISIT.start);
      expect(screen.getByTestId('selected-id')).toHaveTextContent('none');
      expect(screen.queryByRole('button', { name: `click appointment ${moving.id}` })).not.toBeInTheDocument();
    });

    test('Lists where the visit moves from and to over the button that moves it', async () => {
      await startReschedule();
      const pane = within(reschedulePane() as HTMLElement);
      expect(pane.getByText('Moving from').nextElementSibling).toHaveTextContent(formatWhen(moving) as string);
      expect(movingTo()).toHaveTextContent('Pick a time');
      const submit = pane.getByRole('button', { name: 'Reschedule appointment' });
      expect(isBefore(pane.getByText('Moving to'), submit)).toBe(true);

      await chooseFirstOfferedTime();
      expect(movingTo()).toHaveTextContent(formatWhen(offered(OFFERED_9_00)) as string);
    });

    test('Picks a time from the shading, drawn and listed as where the visit moves to', async () => {
      await startReschedule();
      expect(screen.getByTestId('shading')).not.toHaveTextContent('none');

      fireEvent.click(screen.getByRole('button', { name: 'hover shading' }));
      fireEvent.click(screen.getByRole('button', { name: 'click shading row' }));

      expect(proposedTime()).toBe(OFFERED_9_15);
      expect(screen.getByTestId('proposed-time')).toHaveAttribute('data-label', 'Moving to');
      expect(movingTo()).toHaveTextContent(formatWhen(offered(OFFERED_9_15)) as string);
    });

    test('Keeps calendar clicks from opening the booking pane while the visit is still being read', async () => {
      renderWithMedplum(<SchedulingWorkspace defaultServiceFacility={MainClinic} />, medplum);
      await settleAutocomplete();
      fireEvent.click(screen.getAllByRole('button', { name: `click appointment ${moving.id}` })[0]);
      // Holds the visit type's read, so the draft never opens on the visit.
      const read = medplum.readReference.bind(medplum);
      vi.spyOn(medplum, 'readReference').mockImplementation((reference, options) =>
        reference.reference === `HealthcareService/${UltrasoundImagingService.id}`
          ? new ReadablePromise(new Promise<never>(() => {}))
          : read(reference, options)
      );
      await openReschedule();
      expect(screen.getByTestId('shading')).toHaveTextContent('none');

      await clickCalendar();
      expect(reschedulePane()).toBeInTheDocument();
      expect(bookingPaneHeading()).not.toBeInTheDocument();
    });

    test("Follows the form's facility, leaving the filters' own", async () => {
      await startReschedule();
      expect(calendars()).toStrictEqual(['schedule-dr-rivera', 'schedule-exam-room-a', 'schedule-ultrasound-1']);

      await removePill('Uro Associates - Main Clinic');
      await chooseSite('sat', 'Uro Associates - Satellite');
      expect(calendars()).toStrictEqual([
        'schedule-dr-rivera',
        'schedule-dr-okafor',
        'schedule-satellite-room',
        'schedule-ultrasound-1',
        'schedule-ultrasound-2',
      ]);

      await closeReschedulePane();
      await answer('Discard changes');
      toggle('Show Calendar Filters');
      await settleAutocomplete();
      const filters = screen.getByRole('group', { name: 'Filter calendars' });
      expect(within(filters).getByText('Uro Associates - Main Clinic')).toBeInTheDocument();
      expect(within(filters).queryByText('Uro Associates - Satellite')).not.toBeInTheDocument();
    });

    test('Leaves without asking until a new time is picked', async () => {
      await startReschedule();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Back to Appointment Details' }));
      });
      expect(discardDialog()).not.toBeInTheDocument();
      expect(detailsPane()).toBeInTheDocument();

      await openReschedule();
      await closeReschedulePane();
      expect(discardDialog()).not.toBeInTheDocument();
      expect(reschedulePane()).not.toBeInTheDocument();
      expect(detailsPane()).not.toBeInTheDocument();
    });

    test('Asks before a picked time is lost to closing, another appointment or the booking pane', async () => {
      await startReschedule();
      await chooseFirstOfferedTime();

      await closeReschedulePane();
      await answer('Keep editing');
      expect(reschedulePane()).toBeInTheDocument();

      await clickBookedVisit();
      await answer('Keep editing');
      expect(reschedulePane()).toBeInTheDocument();

      toggle('Show Booking');
      await answer('Keep editing');
      expect(reschedulePane()).toBeInTheDocument();
      expect(bookingPaneHeading()).not.toBeInTheDocument();

      toggle('Show Booking');
      await answer('Discard changes');
      expect(reschedulePane()).not.toBeInTheDocument();
      expect(bookingPaneHeading()).toBeInTheDocument();
    });

    test("Reopens the moved visit's details on its new day, and reports the move", async () => {
      const onRescheduled = vi.fn();
      await startReschedule(onRescheduled);
      await chooseFirstOfferedTime();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Reschedule appointment' }));
      });
      await settleAutocomplete();

      expect(onRescheduled).toHaveBeenCalledTimes(1);
      const [moved] = (onRescheduled.mock.calls[0][0] as AppointmentReschedule).appointments;
      expect(moved.id).toBe(moving.id);
      expect(moved.start).toBe(OFFERED_9_00);
      expect(reschedulePane()).not.toBeInTheDocument();
      expect(detailsPane()).toBeInTheDocument();
      expect(screen.getByTestId('selected-id')).toHaveTextContent(moving.id);
      expect(screen.getByTestId('paged-to')).toHaveTextContent(OFFERED_9_00);
    });

    test('Searches the days the calendar shows, and pages them with the button under the times', async () => {
      const get = vi.spyOn(medplum, 'get');
      await startReschedule();
      // From today, as `$find` treats the start as a floor, to the end of the week on show.
      expect(findDays(get)).toStrictEqual(['2026-08-17', '2026-08-21']);

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Next week' }));
      });
      expect(findDays(get)).toStrictEqual(['2026-08-23', '2026-08-28']);
    });

    test('Pages a calendar showing only days gone by to today', async () => {
      // The week on show ends on Friday, and the visit late that day is still open to changes after midnight.
      moving = await medplum.updateResource({
        ...moving,
        start: new Date(2026, 7, 21, 18, 0).toISOString(),
        end: new Date(2026, 7, 21, 18, 30).toISOString(),
      });
      vi.setSystemTime(new Date(2026, 7, 22, 2, 0));
      await startReschedule();

      expect(new Date(screen.getByTestId('paged-to').textContent ?? '').toDateString()).toBe('Sat Aug 22 2026');
    });

    test('Stays open on a newer copy of the visit, keeping the time picked', async () => {
      const onRescheduled = vi.fn();
      await startReschedule(onRescheduled);
      await chooseFirstOfferedTime();
      await act(async () => {
        moving = await medplum.updateResource({ ...moving, comment: 'Bring prior imaging' });
      });
      await settleAutocomplete();
      expect(reschedulePane()).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Reschedule appointment' }));
      });
      await settleAutocomplete();
      const [moved] = (onRescheduled.mock.calls[0][0] as AppointmentReschedule).appointments;
      expect(moved.start).toBe(OFFERED_9_00);
    });

    test('Closes once the visit is deleted, forgetting the time picked', async () => {
      await startReschedule();
      await chooseFirstOfferedTime();
      await act(async () => {
        await medplum.deleteResource('Appointment', moving.id);
      });
      expect(reschedulePane()).not.toBeInTheDocument();

      await clickCalendar();
      expect(discardDialog()).not.toBeInTheDocument();
      expect(bookingPaneHeading()).toBeInTheDocument();
    });
  });

  describe('Editing a visit from its details', () => {
    beforeEach(async () => {
      await medplum.createResource(MilesCooperPatient);
      await medplum.createResource(AUTHORIZED_VISIT);
    });

    function saveButton(): HTMLElement {
      return within(detailsPane() as HTMLElement).getByRole('button', { name: 'Save Changes' });
    }

    async function clickEdit(): Promise<void> {
      await act(async () => {
        fireEvent.click(within(detailsPane() as HTMLElement).getByRole('button', { name: 'Edit' }));
      });
      await settleAutocomplete();
    }

    test("Saves the codes against the workspace's value sets, and reports the appointment written", async () => {
      const onUpdated = vi.fn();
      setup(undefined, onUpdated);
      await settleAutocomplete();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: `click appointment ${AUTHORIZED_VISIT.id}` }));
      });
      await settleAutocomplete();
      await clickEdit();

      // The stub serves only the workspace's value sets, so finding a code proves the bindings reached the pane.
      await addRow('diagnosis');
      await enterCode(/diagnosis 2/i, DiagnosisCodes[1]);
      await act(async () => {
        fireEvent.click(saveButton());
      });
      await settleAutocomplete();

      expect(onUpdated).toHaveBeenCalledTimes(1);
      const [updated] = onUpdated.mock.calls[0] as [WithId<Appointment>];
      expect(updated.reasonCode).toEqual([{ coding: [DiagnosisCodes[0]] }, { coding: [DiagnosisCodes[1]] }]);
      expect(within(detailsPane() as HTMLElement).queryByRole('button', { name: 'Save Changes' })).toBeNull();

      // An edit only against the written appointment: against the one first opened, removing this code changes nothing.
      await clickEdit();
      await removePill(codePill(DiagnosisCodes[1]));
      expect(saveButton()).toBeEnabled();
    });
  });
});

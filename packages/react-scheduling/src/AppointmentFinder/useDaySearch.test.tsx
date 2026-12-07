// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ReadablePromise } from '@medplum/core';
import type { Appointment, Bundle } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import type { JSX, ReactNode } from 'react';
import { UltrasoundImagingService, buildFindBundle, buildProposedAppointment } from '../stories/scheduling';
import { act, fireEvent, render, screen, waitFor } from '../test-utils/render';
import type { DateTimeRange } from '../types';
import type { ActorCombination } from './AppointmentFinder.schedules';
import { addDays, formatZonedDateTimeInput, getActorsKey, startOfDay } from './AppointmentFinder.times';
import { useDaySearch } from './useDaySearch';

const medplum = new MockClient();

// A day the search opens on, fixed so "how many days" never depends on the clock.
const DAY = new Date('2026-08-10T12:00:00Z');

/**
 * A combination over one made-up provider, enough to be one `$find` request.
 * @param index - Tells one from another.
 * @returns The combination.
 */
function combinationOf(index: number): ActorCombination {
  const actors = [{ reference: `Practitioner/p-${index}` }];
  return {
    key: getActorsKey(actors),
    label: `Provider ${index}`,
    actors,
    schedules: [{ reference: `Schedule/p-${index}` }],
  };
}

const medplumWrapper = ({ children }: { children: ReactNode }): JSX.Element => (
  <MedplumProvider medplum={medplum}>{children}</MedplumProvider>
);

function Harness(props: {
  readonly combinations: readonly ActorCombination[];
  readonly occurrenceCount?: number;
  readonly searchRange?: DateTimeRange;
  readonly timezone?: string;
}): JSX.Element {
  const search = useDaySearch({
    service: UltrasoundImagingService,
    combinations: props.combinations,
    timezone: props.timezone ?? 'UTC',
    defaultStart: DAY,
    occurrenceCount: props.occurrenceCount,
    searchRange: props.searchRange,
  });
  return (
    <div>
      <div data-testid="loading">{search.loadingFirstDays || search.loadingMoreDays ? 'loading' : 'idle'}</div>
      <div data-testid="searched">{search.searchedCombinationCount}</div>
      <div data-testid="total">{search.totalCombinationCount}</div>
      <div data-testid="more">{search.hasMoreCombinations ? 'yes' : 'no'}</div>
      <div data-testid="window-error">{search.windowError}</div>
      <div data-testid="range">
        {search.searchRangePassed ? 'passed' : ''}
        {search.searchRangeCut ? 'cut' : ''}
      </div>
      <button type="button" onClick={search.searchMoreCombinations}>
        Search more options
      </button>
      <button type="button" onClick={search.showMoreDays}>
        Show more days
      </button>
    </div>
  );
}

/**
 * Answers every `$find` with one time, so nothing depends on the fixtures.
 * @returns The spy standing in for `$find`.
 */
function respond(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(medplum, 'get').mockImplementation((url) => {
    const [schedule] = new URL(url.toString()).searchParams.getAll('schedule');
    const bundle: Bundle<Appointment> = buildFindBundle([
      buildProposedAppointment({
        start: '2026-08-10T15:00:00.000Z',
        scheduleReferences: [schedule],
        actorReferences: [schedule.replace('Schedule/', 'Practitioner/')],
      }),
    ]);
    return new ReadablePromise(Promise.resolve(bundle as never));
  });
}

async function settle(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('idle'));
}

async function click(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
  await settle();
}

/**
 * The schedules each `$find` was asked about, in the order they were asked.
 * @param get - The spy standing in for `$find`.
 * @returns One schedule reference per request.
 */
function schedulesAsked(get: ReturnType<typeof vi.spyOn>): string[] {
  return get.mock.calls.map((call: unknown[]) => new URL(String(call[0])).searchParams.get('schedule') as string);
}

/**
 * The stretch of days each `$find` was asked about, as whole days.
 * @param get - The spy standing in for `$find`.
 * @returns One `start/end` pair per request, to the day.
 */
function daysAsked(get: ReturnType<typeof vi.spyOn>): string[] {
  return get.mock.calls.map((call: unknown[]) => {
    const { searchParams } = new URL(String(call[0]));
    return `${searchParams.get('start')?.slice(0, 10)}/${searchParams.get('end')?.slice(0, 10)}`;
  });
}

describe('useDaySearch combination rounds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('Asks about every combination at once while they fit in one round', async () => {
    const get = respond();

    render(<Harness combinations={[combinationOf(1), combinationOf(2)]} />, medplumWrapper);
    await settle();

    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('searched')).toHaveTextContent('2');
    expect(screen.getByTestId('more')).toHaveTextContent('no');
  });

  test('Holds back the combinations past the first round', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} />, medplumWrapper);
    await settle();

    // One of five providers and one of five rooms is twenty-five requests. A round
    // is asked and the rest are offered, rather than all of them going out at once.
    expect(get).toHaveBeenCalledTimes(6);
    expect(schedulesAsked(get)).toStrictEqual([
      'Schedule/p-0',
      'Schedule/p-1',
      'Schedule/p-2',
      'Schedule/p-3',
      'Schedule/p-4',
      'Schedule/p-5',
    ]);
    expect(screen.getByTestId('searched')).toHaveTextContent('6');
    expect(screen.getByTestId('total')).toHaveTextContent('9');
    expect(screen.getByTestId('more')).toHaveTextContent('yes');
  });

  test('Taking in another round searches the days over, so no day is left behind', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} />, medplumWrapper);
    await settle();
    get.mockClear();

    await click('Search more options');

    // Every combination, not only the three that are new: the days already on show
    // were searched for the first round alone, so they are asked about again.
    expect(schedulesAsked(get)).toHaveLength(9);
    expect(screen.getByTestId('searched')).toHaveTextContent('9');
    expect(screen.getByTestId('more')).toHaveTextContent('no');
  });

  test('Taking in another round keeps the days reached into, and asks about them again', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} />, medplumWrapper);
    await settle();
    // Read the two stretches off the requests rather than naming days: the search opens
    // on today whenever the day it was handed has already gone by.
    const [opened] = daysAsked(get);
    get.mockClear();

    await click('Show more days');
    const [extension] = daysAsked(get);
    get.mockClear();

    await click('Search more options');

    // Widening the actors is not narrowing the days: the stretch paged into stays, and
    // the whole of it goes out as one window. Asked about the newest days alone, the
    // added combinations would never be searched over the earlier ones, which would go
    // on showing the narrower round's times with no sign that they were narrower.
    const asked = daysAsked(get);
    const wholeStretch = `${opened.split('/')[0]}/${extension.split('/')[1]}`;
    expect(asked).toHaveLength(9);
    expect(new Set(asked)).toStrictEqual(new Set([wholeStretch]));
  });

  test('Taking in another round asks about the days first picked when every day is too many for a series', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} occurrenceCount={3} />, medplumWrapper);
    await settle();
    const [opened] = daysAsked(get);

    // A day and four more stretches of two: nine days, past the week a series is searched over.
    for (let press = 0; press < 4; press++) {
      await click('Show more days');
    }
    get.mockClear();

    await click('Search more options');

    // Asked as one window they would be refused, and the search left with nothing to offer.
    expect(screen.getByTestId('window-error')).toBeEmptyDOMElement();
    expect(new Set(daysAsked(get))).toStrictEqual(new Set([opened]));
    expect(screen.getByTestId('searched')).toHaveTextContent('9');
  });

  test('Reaching further into the days keeps the round it is searching', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} />, medplumWrapper);
    await settle();
    get.mockClear();

    await click('Show more days');

    expect(get).toHaveBeenCalledTimes(6);
    expect(screen.getByTestId('searched')).toHaveTextContent('6');
  });
});

describe('useDaySearch over days the caller decides', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // Two months from today, more than any one search answers.
  function twoMonths(): DateTimeRange {
    const today = startOfDay(new Date());
    return { start: today, end: addDays(today, 61) };
  }

  function isoDay(date: Date): string {
    return formatZonedDateTimeInput(date).slice(0, 10);
  }

  test('Asks about the first month of a longer range, which is as many days as one search answers', async () => {
    const get = respond();
    const range = twoMonths();

    render(<Harness combinations={[combinationOf(1)]} searchRange={range} />, medplumWrapper);
    await settle();

    expect(daysAsked(get)).toStrictEqual([`${isoDay(range.start)}/${isoDay(addDays(range.start, 31))}`]);
    expect(screen.getByTestId('window-error')).toBeEmptyDOMElement();
    // `$find` refuses a page larger than this.
    expect(new URL(String(get.mock.calls[0][0])).searchParams.get('_count')).toBe('1000');
    expect(screen.getByTestId('range')).toHaveTextContent('cut');
  });

  test('Asks about the first week of a longer range for a series', async () => {
    const get = respond();
    const range = twoMonths();

    render(<Harness combinations={[combinationOf(1)]} searchRange={range} occurrenceCount={3} />, medplumWrapper);
    await settle();

    expect(daysAsked(get)).toStrictEqual([`${isoDay(range.start)}/${isoDay(addDays(range.start, 7))}`]);
    expect(screen.getByTestId('window-error')).toBeEmptyDOMElement();
  });

  test('Asks about a day fewer where the site’s clocks go back, rather than an hour too many', async () => {
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    const get = respond();
    // New York's clocks go back on November 1st, so its 31 days from here run 31 days and an hour.
    const range = { start: new Date(2026, 9, 25), end: new Date(2026, 11, 6) };

    render(
      <Harness combinations={[combinationOf(1)]} searchRange={range} timezone="America/New_York" />,
      medplumWrapper
    );
    await settle();

    expect(screen.getByTestId('window-error')).toBeEmptyDOMElement();
    expect(daysAsked(get)).toStrictEqual(['2026-10-25/2026-11-24']);
  });

  test('Asks nothing about a range already gone, and says so', async () => {
    const get = respond();
    const today = startOfDay(new Date());

    render(
      <Harness combinations={[combinationOf(1)]} searchRange={{ start: addDays(today, -7), end: today }} />,
      medplumWrapper
    );
    await settle();

    expect(get).not.toHaveBeenCalled();
    expect(screen.getByTestId('range')).toHaveTextContent('passed');
  });
});

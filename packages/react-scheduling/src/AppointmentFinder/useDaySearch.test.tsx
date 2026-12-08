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

function today(): DateTimeRange {
  const start = startOfDay(new Date());
  return { start, end: addDays(start, 1) };
}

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
  readonly searchRange: DateTimeRange | undefined;
  readonly timezone?: string;
}): JSX.Element {
  const search = useDaySearch({
    service: UltrasoundImagingService,
    combinations: props.combinations,
    timezone: props.timezone ?? 'UTC',
    occurrenceCount: props.occurrenceCount,
    searchRange: props.searchRange,
  });
  return (
    <div>
      <div data-testid="loading">{search.loading ? 'loading' : 'idle'}</div>
      <div data-testid="searched">{search.searchedCombinationCount}</div>
      <div data-testid="total">{search.totalCombinationCount}</div>
      <div data-testid="more">{search.hasMoreCombinations ? 'yes' : 'no'}</div>
      <div data-testid="window-error">{search.windowError}</div>
      <div data-testid="range">{search.searchRangeCoverage ?? 'none'}</div>
      <button type="button" onClick={search.searchMoreCombinations}>
        Search more options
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

    render(<Harness combinations={[combinationOf(1), combinationOf(2)]} searchRange={today()} />, medplumWrapper);
    await settle();

    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('searched')).toHaveTextContent('2');
    expect(screen.getByTestId('more')).toHaveTextContent('no');
  });

  test('Holds back the combinations past the first round', async () => {
    const get = respond();
    const combinations = Array.from({ length: 9 }, (_, index) => combinationOf(index));

    render(<Harness combinations={combinations} searchRange={today()} />, medplumWrapper);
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

    render(<Harness combinations={combinations} searchRange={today()} />, medplumWrapper);
    await settle();
    get.mockClear();

    await click('Search more options');

    // Every combination, not only the three that are new: the days already on show
    // were searched for the first round alone, so they are asked about again.
    expect(schedulesAsked(get)).toHaveLength(9);
    expect(screen.getByTestId('searched')).toHaveTextContent('9');
    expect(screen.getByTestId('more')).toHaveTextContent('no');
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
    expect(screen.getByTestId('range')).toHaveTextContent('start');
  });

  test('Asks about the first week of a longer range for a series', async () => {
    const get = respond();
    const range = twoMonths();

    render(<Harness combinations={[combinationOf(1)]} searchRange={range} occurrenceCount={3} />, medplumWrapper);
    await settle();

    expect(daysAsked(get)).toStrictEqual([`${isoDay(range.start)}/${isoDay(addDays(range.start, 7))}`]);
    expect(screen.getByTestId('window-error')).toBeEmptyDOMElement();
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

  test('Asks nothing until the caller names the days', async () => {
    const get = respond();

    render(<Harness combinations={[combinationOf(1)]} searchRange={undefined} />, medplumWrapper);
    await settle();

    expect(get).not.toHaveBeenCalled();
    expect(screen.getByTestId('range')).toHaveTextContent('none');
  });
});

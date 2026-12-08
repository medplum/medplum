// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { DEFAULT_MAX_SEARCH_COUNT } from '@medplum/core';
import type { Appointment, HealthcareService, Reference } from '@medplum/fhirtypes';
import { useCallback, useMemo, useState } from 'react';
import type { SchedulingActorResource } from '../actors';
import type { DateTimeRange } from '../types';
import type { ActorCombination } from './AppointmentFinder.schedules';
import type { AppointmentDay, DateRange } from './AppointmentFinder.times';
import {
  addDays,
  endOfDay,
  getDayCount,
  getZonedDayRange,
  groupAppointmentsByDay,
  MAX_FIND_WINDOW_DAYS,
  MAX_RECURRING_FIND_WINDOW_DAYS,
  startOfDay,
} from './AppointmentFinder.times';
import { useProposedAppointments } from './useProposedAppointments';

// A start every five minutes around the clock. Four days or more reach the `$find` cap, which still holds a
// 15-minute grid open around the clock for a week.
const TIMES_PER_DAY = 288;

/**
 * How many actor combinations one round of the search covers.
 *
 * Each one is a `$find` request of its own, and the product grows by
 * multiplication: one of five providers and one of five rooms is twenty-five
 * ways of holding the visit. Nobody reads twenty-five lists of times, and firing
 * them all costs the server twenty-five availability resolutions to answer a
 * question the first few usually settle. So a round is asked, and the rest are
 * asked for.
 */
const COMBINATION_WAVE = 6;

const NO_COMBINATIONS: readonly ActorCombination[] = [];

const NO_DAYS: DateRange = {};

export interface UseDaySearchOptions {
  /** The service being booked. No search runs without one. */
  readonly service: WithId<HealthcareService> | undefined;
  /** The sets of actors to search for. No search runs while this is empty. */
  readonly combinations: readonly ActorCombination[];
  /** The zone a day is read in, so a day breaks where the site says it does. */
  readonly timezone: string | undefined;
  /**
   * The days to search, `end` exclusive, such as the days a calendar beside the form shows. Followed as
   * it changes. Days already gone are left out, and no more days are asked about than `$find` answers at
   * once. No search runs without one.
   */
  readonly searchRange: DateTimeRange | undefined;
  /**
   * The actors' own resources, keyed by reference, for whichever of them the caller has
   * already read, so a group can be headed by the actor itself rather than by whatever
   * `$find` copied off the Schedule.
   */
  readonly actorResources?: ReadonlyMap<string, SchedulingActorResource>;
  /**
   * An appointment whose own times are not to count as taken, for a search run on
   * behalf of an appointment being moved. See {@link useProposedAppointments}.
   */
  readonly ignoreAppointment?: Reference<Appointment> | WithId<Appointment>;
  /** How many weekly occurrences to find a series of. See {@link useProposedAppointments}. */
  readonly occurrenceCount?: number;
}

/**
 * How much of a caller's `searchRange` is searched: `'all'` of it, only its `'start'` when it holds
 * more days than `$find` answers at once, or none because every day of it has `'passed'`.
 */
export type SearchRangeCoverage = 'all' | 'start' | 'passed';

export interface UseDaySearchResult {
  /** The days searched, from now on, which are the days listed. Undefined without a `searchRange`. */
  readonly selectedDayRange: DateTimeRange | undefined;
  /** How much of the caller's `searchRange` is searched. Undefined without one. */
  readonly searchRangeCoverage: SearchRangeCoverage | undefined;
  /** The days searched, grouped by day and actor set, days that offered nothing included. */
  readonly timeResultsByDay: readonly AppointmentDay[];
  /** Whether any day searched offered a time at all. */
  readonly hasTimes: boolean;
  /** True while the search is out, when there is nothing yet to show. */
  readonly loading: boolean;
  /** Set only when every combination's `$find` failed. */
  readonly findRequestError: Error | undefined;
  /** How many of the actor combinations the times on show were searched for. */
  readonly searchedCombinationCount: number;
  /** How many ways of holding the visit the current selections come to in all. */
  readonly totalCombinationCount: number;
  /** Whether any combination has yet to be searched. */
  readonly hasMoreCombinations: boolean;
  /** Takes in another round of actor combinations. */
  readonly searchMoreCombinations: () => void;
  /** Asks again about every day searched, for times that may have been taken since. */
  readonly refresh: () => void;
  /** A window `$find` will not answer, caught before the request is made. */
  readonly windowError: string | undefined;
  /**
   * Goes back to the first round of combinations, for a change that makes the times found wrong — a
   * different service, or a different set of actors — rather than for a change of days.
   */
  readonly reset: () => void;
}

/**
 * Searches the days a caller decides for the times they offer.
 *
 * Owns the window being asked about, the `$find` request it costs, and the grouping the caller
 * renders.
 *
 * @param options - The service, actors and zone to search against, and the days to search.
 * @returns The days searched with their times, load and error state, and the ways in.
 */
export function useDaySearch(options: UseDaySearchOptions): UseDaySearchResult {
  const { service, combinations, timezone, searchRange, actorResources, ignoreAppointment, occurrenceCount } = options;

  const [combinationLimit, setCombinationLimit] = useState(COMBINATION_WAVE);

  // Keyed by day, so bounds that drift within their days, as `new Date()` does, ask nothing new.
  const firstDay = searchRange && startOfDay(searchRange.start).getTime();
  const lastDay = searchRange && startOfDay(new Date(searchRange.end.getTime() - 1)).getTime();
  const fitted = useMemo(
    () =>
      firstDay !== undefined && lastDay !== undefined
        ? fitSearchRange(new Date(firstDay), new Date(lastDay), occurrenceCount)
        : undefined,
    [firstDay, lastDay, occurrenceCount]
  );
  const selectedDayRange = fitted?.days;
  const searchRangeCoverage = fitted?.coverage;

  const searchedCombinations = useMemo(
    () => (searchRangeCoverage === 'passed' ? NO_COMBINATIONS : combinations.slice(0, combinationLimit)),
    [searchRangeCoverage, combinations, combinationLimit]
  );

  // Derived rather than held, because the zone is not always known when the days are: a search opened
  // straight from the calendar has no service named yet.
  const siteWindow = useMemo(
    () => (selectedDayRange ? toSiteWindow(selectedDayRange, timezone) : NO_DAYS),
    [selectedDayRange, timezone]
  );

  const search = useProposedAppointments({
    service,
    combinations: searchedCombinations,
    range: siteWindow,
    count:
      siteWindow.start &&
      siteWindow.end &&
      Math.min(TIMES_PER_DAY * getDayCount(siteWindow.start, siteWindow.end), DEFAULT_MAX_SEARCH_COUNT),
    ignoreAppointment,
    occurrenceCount,
  });
  const { refresh, loading, error: findRequestError, windowError } = search;

  const { timeResultsByDay, hasTimes } = useMemo(() => {
    const grouped = selectedDayRange
      ? groupAppointmentsByDay(loading ? [] : search.appointments, timezone, selectedDayRange, actorResources)
      : [];
    return { timeResultsByDay: grouped, hasTimes: grouped.some((day) => day.groups.length > 0) };
  }, [loading, search.appointments, timezone, selectedDayRange, actorResources]);

  const reset = useCallback((): void => setCombinationLimit(COMBINATION_WAVE), []);

  const searchMoreCombinations = useCallback((): void => {
    setCombinationLimit((limit) => limit + COMBINATION_WAVE);
  }, []);

  const searchedCombinationCount = searchedCombinations.length;
  const totalCombinationCount = combinations.length;

  return useMemo(
    () => ({
      selectedDayRange,
      searchRangeCoverage,
      timeResultsByDay,
      hasTimes,
      loading,
      findRequestError,
      windowError,
      searchedCombinationCount,
      totalCombinationCount,
      hasMoreCombinations: totalCombinationCount > searchedCombinationCount,
      searchMoreCombinations,
      refresh,
      reset,
    }),
    [
      selectedDayRange,
      searchRangeCoverage,
      timeResultsByDay,
      hasTimes,
      loading,
      findRequestError,
      windowError,
      searchedCombinationCount,
      totalCombinationCount,
      searchMoreCombinations,
      refresh,
      reset,
    ]
  );
}

/**
 * `$find` treats `start` as a hard floor, so a day already under way starts from now
 * rather than midnight: the calendar hands back local midnight, and asking from there
 * would offer times that have already passed.
 * @param date - Any instant during the day.
 * @returns The later of that instant and now.
 */
export function floorToNow(date: Date): Date {
  const now = new Date();
  return date > now ? date : now;
}

/**
 * Fits the days a caller decided into one search: from now on, and no more of them than `$find`
 * answers at once.
 * @param firstDay - Local midnight of the first day.
 * @param lastDay - Local midnight of the last day.
 * @param occurrenceCount - How many weekly occurrences the search is for. Above 1, fewer days fit.
 * @returns The days to search, and how much of the caller's days they cover.
 */
function fitSearchRange(
  firstDay: Date,
  lastDay: Date,
  occurrenceCount = 1
): { days: DateTimeRange; coverage: SearchRangeCoverage } {
  const from = floorToNow(firstDay);
  const maxDays = occurrenceCount > 1 ? MAX_RECURRING_FIND_WINDOW_DAYS : MAX_FIND_WINDOW_DAYS;
  const maxLast = addDays(startOfDay(from), maxDays - 1);
  const last = lastDay < maxLast ? lastDay : maxLast;
  const days = { start: from, end: endOfDay(last > from ? last : from) };
  if (lastDay < startOfDay(from)) {
    return { days, coverage: 'passed' };
  }
  return { days, coverage: last < lastDay ? 'start' : 'all' };
}

/**
 * Bounds a stretch of days by the site's midnights, for `$find` to answer.
 * @param days - The days to ask about, on the viewer's calendar.
 * @param timezone - The site's IANA timezone. Defaults to the browser's.
 * @returns The window, both ends closed, as `$find` requires.
 */
function toSiteWindow(days: DateTimeRange, timezone?: string): DateTimeRange {
  return { start: getZonedDayRange(days.start, timezone).start, end: getZonedDayRange(days.end, timezone).end };
}

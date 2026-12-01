// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, WithId } from '@medplum/core';
import { getReferenceString, isDefined, isError, normalizeErrorString } from '@medplum/core';
import type { Appointment, Bundle, HealthcareService, Reference } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react-hooks';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActorCombination } from './AppointmentFinder.schedules';
import type { DateRange } from './AppointmentFinder.times';
import { getFindWindowError } from './AppointmentFinder.times';

/** `$find`'s own default page size, applied per combination. */
const DEFAULT_COUNT = 20;

/**
 * Separates the request urls packed into the effect's dependency.
 *
 * A newline cannot survive `URL.toString()`, so no url can contain one.
 */
const URL_SEPARATOR = '\n';

export interface UseProposedAppointmentsOptions {
  /** The service being booked, as a reference or the resource itself. */
  readonly service: Reference<HealthcareService> | WithId<HealthcareService> | undefined;
  /** The sets of actors to search for, from `getActorCombinations`. */
  readonly combinations: readonly ActorCombination[];
  /** The days to search. Both ends are needed; `$find` refuses an open range. */
  readonly range: DateRange;
  /** Times to ask for per combination. Defaults to 20. */
  readonly count?: number;
  /**
   * An appointment whose own times are not to count as taken.
   *
   * For searching on behalf of an appointment that already exists: the times it holds
   * are the times it is being moved off, and left standing they would block every
   * search that keeps any of the actors it is held on.
   */
  readonly ignoreAppointment?: Reference<Appointment> | WithId<Appointment>;
  /**
   * How many weekly occurrences to find a series of. Above 1, each time offered is the
   * first occurrence of a series, and the days searched may span at most a week.
   */
  readonly occurrenceCount?: number;
}

export interface UseProposedAppointmentsResult {
  /**
   * Every time offered, never persisted — `$find` proposes.
   */
  readonly appointments: readonly Appointment[];
  /** How many `$find` requests the current combinations take. */
  readonly requestCount: number;
  readonly loading: boolean;
  /** Set only when every combination failed. */
  readonly error: Error | undefined;
  /** A window `$find` will not answer, caught before the request is made. */
  readonly windowError: string | undefined;
  /** Asks `$find` again, bypassing the client's cache of the last answers. */
  readonly refresh: () => void;
}

/**
 * Searches for the times an appointment could be held at.
 *
 * A window `$find` would refuse is caught here rather than sent: this is the layer that
 * decides whether the request is made, so it is the layer that says why it was not.
 *
 * @param options - The service, actor combinations, days, and page size.
 * @returns The times offered, plus load and error state.
 */
export function useProposedAppointments(options: UseProposedAppointmentsOptions): UseProposedAppointmentsResult {
  const { service, combinations, range, count = DEFAULT_COUNT, ignoreAppointment, occurrenceCount = 1 } = options;
  const medplum = useMedplum();
  const [answered, setAnswered] = useState<SearchState>(NOTHING_ASKED);
  const [refreshCount, setRefreshCount] = useState(0);
  const invalidatedRefresh = useRef(refreshCount);
  const refresh = useCallback((): void => setRefreshCount((n) => n + 1), []);

  const { start, end } = range;
  const windowError = getFindWindowError(range, occurrenceCount);
  const serviceReference = service && getReferenceString(service);
  const ignoreReference = ignoreAppointment && getReferenceString(ignoreAppointment);
  const urls =
    serviceReference && start && end && !windowError
      ? combinations.map((combination) =>
          buildFindUrl(medplum, combination, { serviceReference, start, end, count, ignoreReference, occurrenceCount })
        )
      : [];
  const urlsKey = urls.join(URL_SEPARATOR);

  const stale = answered.key !== urlsKey || answered.refreshCount !== refreshCount;

  useEffect(() => {
    if (!urlsKey) {
      return undefined;
    }

    const controller = new AbortController();
    const requests = urlsKey.split(URL_SEPARATOR);
    if (invalidatedRefresh.current !== refreshCount) {
      invalidatedRefresh.current = refreshCount;
      for (const url of requests) {
        medplum.invalidateUrl(url);
      }
    }

    Promise.allSettled(
      requests.map(async (url) => medplum.get<Bundle<Appointment>>(url, { signal: controller.signal }))
    )
      .then((results) => {
        if (controller.signal.aborted) {
          return;
        }
        const failure = results.find((result) => result.status === 'rejected');
        setAnswered(
          failure && results.every((result) => result.status === 'rejected')
            ? { key: urlsKey, refreshCount, appointments: [], error: toError(failure.reason) }
            : { key: urlsKey, refreshCount, appointments: collectAppointments(results), error: undefined }
        );
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setAnswered({ key: urlsKey, refreshCount, appointments: [], error: toError(reason) });
        }
      });

    return () => controller.abort();
  }, [medplum, urlsKey, refreshCount]);

  return {
    // Times already found stay on screen while a narrower search runs, but a
    // search with nobody to search for has none to show.
    appointments: urls.length === 0 ? NOTHING_ASKED.appointments : answered.appointments,
    requestCount: urls.length,
    loading: urls.length > 0 && stale,
    error: stale ? undefined : answered.error,
    windowError,
    refresh,
  };
}

/** What one search returned, stamped with the urls it answers. */
interface SearchState {
  readonly key: string;
  readonly refreshCount: number;
  readonly appointments: readonly Appointment[];
  readonly error: Error | undefined;
}

const NOTHING_ASKED: SearchState = { key: '', refreshCount: 0, appointments: [], error: undefined };

function toError(reason: unknown): Error {
  return isError(reason) ? reason : new Error(normalizeErrorString(reason), { cause: reason });
}

/** What every combination's `$find` request asks, whoever it is asked of. */
interface FindSearch {
  readonly serviceReference: string;
  readonly start: Date;
  readonly end: Date;
  readonly count: number;
  readonly ignoreReference?: string;
  readonly occurrenceCount: number;
}

function buildFindUrl(medplum: MedplumClient, combination: ActorCombination, search: FindSearch): string {
  const { serviceReference, start, end, count, ignoreReference, occurrenceCount } = search;
  const url = medplum.fhirUrl('Appointment', '$find');
  url.searchParams.set('start', start.toISOString());
  url.searchParams.set('end', end.toISOString());
  url.searchParams.set('service-type-reference', serviceReference);
  for (const schedule of combination.schedules) {
    if (schedule.reference) {
      url.searchParams.append('schedule', schedule.reference);
    }
  }
  if (ignoreReference) {
    url.searchParams.set('ignore-appointment', ignoreReference);
  }
  if (occurrenceCount > 1) {
    url.searchParams.set('occurrence-count', occurrenceCount.toString());
  }
  url.searchParams.set('_count', count.toString());
  return url.toString();
}

/**
 * Unions what the combinations found, in the order they were asked.
 * @param results - What each combination returned.
 * @returns The times offered, each combination's own ascending.
 */
function collectAppointments(results: readonly PromiseSettledResult<Bundle<Appointment>>[]): Appointment[] {
  return results
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => (result.value.entry ?? []).map((entry) => entry.resource).filter(isDefined));
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useDebouncedValue } from '@mantine/hooks';
import type { WithId } from '@medplum/core';
import { deepEquals, getReferenceString, getSchedulingTimezone, isDefined } from '@medplum/core';
import type { Appointment, HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react-hooks';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SchedulingActorValue } from '../actors';
import { resolveBookingGeometry } from '../bookingGeometry';
import { useChanged } from '../hooks/useChanged';
import type { AppointmentActorSelectionsProps } from './AppointmentActorSelections';
import type { ActorSelections, SelectionBlocker } from './AppointmentFinder.schedules';
import {
  getActorCombinations,
  getFirstCombinationCandidates,
  getSelectedActorResources,
  getSelectedCandidates,
  getSelectionError,
  getUnsatisfiableRows,
} from './AppointmentFinder.schedules';
import {
  formatZonedDateTimeInput,
  getAppointmentActors,
  getDurationMinutes,
  parseZonedDateTimeInput,
  startOfDay,
} from './AppointmentFinder.times';
import type { AppointmentProposalMode } from './AppointmentProposalForm';
import { isServiceKeptAtLocation } from './AppointmentServiceSelect.utils';
import { buildElevatedBooking } from './buildElevatedBooking';
import type { BookingConflict } from './findConflicts';
import { findBookingConflicts } from './findConflicts';
import type { UseDaySearchResult } from './useDaySearch';
import { floorToNow, useDaySearch } from './useDaySearch';
import { getRescheduleDurationMinutes } from './writeElevatedReschedule';

// The site decides which visit types and actors can be asked for, and the visit type which
// actors. Unanswered rather than answered wrongly, so each reads as a prompt.
const NO_SERVICE_FACILITY_BLOCKER: SelectionBlocker = {
  message: 'Choose a service facility first.',
  severity: 'incomplete',
};
const NO_SERVICE_BLOCKER: SelectionBlocker = { message: 'Choose a visit type first.', severity: 'incomplete' };

// Long enough that typing a time does not search on every keystroke, short enough
// that the warning is there before the user reaches the book button.
const CONFLICT_DEBOUNCE_MS = 400;

/** What a draft opens with. */
export interface BookingDraftDefaults {
  /**
   * Pre-fills where the visit is, for a host that already knows. Without one, the form
   * asks for it before anything else: every visit is held at a service facility.
   */
  readonly defaultServiceFacility?: Reference<Location> | WithId<Location>;
  /** Pre-fills the visit type, for a deep link or a reschedule. */
  readonly defaultService?: WithId<HealthcareService>;
  /**
   * Pre-fills who and what the visit is held on, for a host that already knows — the
   * actors an appointment being moved is currently held on, say.
   *
   * Read when the draft opens: the fields own what they are asked for afterwards.
   */
  readonly defaultSelections?: ActorSelections;
  /**
   * The day the time search opens on. Defaults to today.
   *
   * As an option, a later value on a day the search doesn't cover moves the search there,
   * dropping a time found on the old day and keeping every other answer.
   */
  readonly defaultStart?: Date;
  /**
   * Where a typed time starts out, such as the time clicked on a calendar, for those who
   * may bypass scheduling rules. Read when the draft opens, and ignored if it has passed by
   * then or when rescheduling, which starts from the visit's own time.
   */
  readonly defaultDateTime?: Date;
}

/** What a draft opens with, and what it is for. */
export interface BookingDraftOptions extends BookingDraftDefaults {
  /** What the proposal is for. Defaults to booking a new visit. */
  readonly mode?: AppointmentProposalMode;
  /**
   * An appointment whose own times are not to count as taken.
   *
   * For a draft on behalf of an appointment that already exists: without it, the time it
   * holds blocks every search that keeps any of the actors holding it, and moving a visit to
   * a different room at the same hour finds nothing.
   */
  readonly ignoreAppointment?: WithId<Appointment>;
  /**
   * References to the Schedules `ignoreAppointment` is held on now, ineligible ones included.
   *
   * A typed time that keeps all of these, the start, and the length would change nothing,
   * so it is not proposed. Defaults to the schedules the draft opens on.
   */
  readonly ignoreAppointmentSchedules?: readonly string[];
  /** Called with the visit type as it changes. */
  readonly onChangeService?: (service: WithId<HealthcareService> | undefined) => void;
  /**
   * Allows manual entry of a time and length, bypassing `$find`. Rescheduling starts from
   * the length of `ignoreAppointment`.
   */
  readonly canBypassSchedulingRules?: boolean;
  /**
   * Asks how many weeks in a row to book the visit, searching for a weekly series of up
   * to six. Only offered when booking: `$reschedule` moves a single visit.
   */
  readonly allowRecurring?: boolean;
}

/**
 * Options for a draft booking a new visit, the only kind {@link AppointmentBookingForm} writes:
 * `$book` takes neither a move nor an appointment whose times are not to count as taken.
 */
export type NewBookingDraftOptions = BookingDraftOptions & {
  readonly mode?: 'book';
  readonly ignoreAppointment?: undefined;
};

/** A draft booking a new visit, opened on {@link NewBookingDraftOptions}. */
export type NewBookingDraft = BookingDraft & {
  readonly mode: 'book';
  readonly ignoreAppointment: undefined;
};

/** A time and length as typed. */
export interface TypedTime {
  /** A `YYYY-MM-DDTHH:MM` wall-clock value, read in the visit's timezone. */
  readonly dateTime: string;
  /** How long the visit runs, or undefined while the length is emptied out. */
  readonly durationMinutes: number | undefined;
}

/** A booking as far as it has been answered, and the ways to answer more of it. */
export interface BookingDraft {
  /** What the proposal is for. */
  readonly mode: AppointmentProposalMode;
  /** The appointment being moved, if any, whose own times do not count as taken. */
  readonly ignoreAppointment: WithId<Appointment> | undefined;
  /** Where the visit is held. */
  readonly serviceFacility: Reference<Location> | WithId<Location> | undefined;
  /** The visit type. */
  readonly service: WithId<HealthcareService> | undefined;
  /** True when the visit type is shown rather than asked for. */
  readonly fixedService: boolean;
  /** Who and what the visit is held on, as asked for. */
  readonly selections: ActorSelections;
  /** Why a row of actors cannot be searched, by actor type. */
  readonly actorErrors: AppointmentActorSelectionsProps['errors'];
  /** Change to remount a field, which is the only way to clear what it shows. */
  readonly fieldKeys: { readonly service: number; readonly actors: number };
  /** Whether a weekly series can be asked for. */
  readonly offersRecurring: boolean;
  /** How many weeks in a row were asked for. */
  readonly occurrenceCount: number;
  /** The count searched for and booked: 1 while a series is not on offer. */
  readonly effectiveOccurrenceCount: number;
  /** What is still owed before a time can be searched for, if anything. */
  readonly blockedBy: SelectionBlocker | undefined;
  /** The IANA timezone the times are written in, once there is a visit type. */
  readonly timezone: string | undefined;
  /** The time search: the days on show, the times they offer, and the ways to move it. */
  readonly search: UseDaySearchResult;
  /** The month the day picker is turned to. */
  readonly month: Date | undefined;
  /** The time that would be booked, picked from the search or typed. */
  readonly chosen: Appointment | undefined;
  /** True when the chosen time was typed. */
  readonly manual: boolean;
  /** The chosen time, when it was picked from the search. */
  readonly picked: Appointment | undefined;
  /** Who the chosen time holds. */
  readonly chosenActors: readonly SchedulingActorValue[];
  /** Goes up with each time picked from the search. */
  readonly pickCount: number;
  /** Goes up each time the time on screen is proposed, typed or prefilled. */
  readonly proposalCount: number;
  /** Whether a time may be typed rather than found. */
  readonly offersManualTime: boolean;
  /** The time and length on screen: typed, else the picked time's, else the ones opened on. */
  readonly effectiveDateTime: string;
  readonly effectiveDurationMinutes: number | undefined;
  /** The length to go back to while the length is being changed. */
  readonly durationResetTo: number | undefined;
  /** What a typed time runs into. */
  readonly conflicts: readonly BookingConflict[];
  /** Whether the draft holds answers beyond the ones it opened with. */
  readonly dirty: boolean;
  /** Changes the site, dropping the actors, the chosen time, and a visit type it does not offer. */
  readonly setServiceFacility: (serviceFacility: WithId<Location> | undefined) => void;
  /** Changes the visit type, dropping the actors and the chosen time. */
  readonly setService: (service: WithId<HealthcareService> | undefined) => void;
  /** Changes the actors, dropping the chosen time. */
  readonly setSelections: (selections: ActorSelections) => void;
  /** Changes how many weeks in a row to book. */
  readonly setOccurrenceCount: (occurrenceCount: number) => void;
  /** Turns the day picker to a month. */
  readonly setMonth: (month: Date) => void;
  /** Chooses an offered time. */
  readonly pick: (time: Appointment) => void;
  /** Drops the chosen time and asks again about every day on show. */
  readonly refresh: () => void;
  /** Takes a typed time and length, and proposes them. */
  readonly enterManualTime: (dateTime: string, durationMinutes: number | undefined) => void;
  /** Starts changing the length, holding the one on screen to go back to. */
  readonly customizeDuration: () => void;
  /** Puts back the length the visit had before it was changed. */
  readonly resetDuration: () => void;
}

/**
 * Holds what a booking form is asked: where, what for, with whom, and when, with the time
 * search that answers the last of them.
 *
 * A draft opened without a `mode` or `ignoreAppointment` books a new visit, and is typed as
 * one, so it can be given to {@link AppointmentBookingForm}.
 *
 * @param options - What the draft opens with, and what it is for.
 * @returns The draft.
 */
export function useBookingDraft(options: NewBookingDraftOptions): NewBookingDraft;
export function useBookingDraft(options: BookingDraftOptions): BookingDraft;
export function useBookingDraft(options: BookingDraftOptions): BookingDraft {
  const medplum = useMedplum();
  const {
    mode = 'book',
    defaultServiceFacility,
    defaultService,
    defaultSelections,
    ignoreAppointment,
    ignoreAppointmentSchedules,
    defaultStart,
    defaultDateTime,
    onChangeService,
    canBypassSchedulingRules,
    allowRecurring,
  } = options;

  const [serviceFacility, setServiceFacility] = useState<Reference<Location> | WithId<Location> | undefined>(
    defaultServiceFacility
  );
  const [service, setService] = useState<WithId<HealthcareService> | undefined>(defaultService);
  const [selections, setSelections] = useState<ActorSelections>(defaultSelections ?? {});
  const [month, setMonth] = useState<Date | undefined>(defaultStart);
  const [chosen, setChosen] = useState<Appointment | undefined>(undefined);
  // The fields ignore `defaultValue` after mount, so remounting is the only way to
  // clear their pills. Counters, so a field is never remounted out from under a pick.
  const [actorFieldsKey, setActorFieldsKey] = useState(0);
  const [serviceFieldKey, setServiceFieldKey] = useState(0);
  const [manualChoice, setManualChoice] = useState<Appointment | undefined>(undefined);
  // The time and length as typed, held together, so a length emptied out stays empty rather
  // than bringing a default back.
  const [typed, setTyped] = useState<TypedTime | undefined>(undefined);
  // Set while the length is being changed, holding the length to reset to: the one on screen
  // when the change began, which the first keystroke would otherwise move off a picked time's.
  // Goes with the typed time, as a length changed from the default is part of it.
  const [durationResetTo, setDurationResetTo] = useState<number>();
  const [conflicts, setConflicts] = useState<readonly BookingConflict[]>([]);
  const [occurrenceCount, setOccurrenceCount] = useState(1);
  const [pickCount, setPickCount] = useState(0);
  const [proposalCount, setProposalCount] = useState(0);
  const [initial] = useState({ serviceFacility, service, selections });

  const manual = chosen !== undefined && chosen === manualChoice;
  // A time picked from the search fills the fields, so adjusting it starts from there.
  const picked = manual ? undefined : chosen;

  // Settles once the time and length fields stop moving; only the conflict lookup waits.
  const [debouncedChoice] = useDebouncedValue(manualChoice, CONFLICT_DEBOUNCE_MS);

  const selectionError = useMemo(() => getSelectionError(selections), [selections]);
  const blockedBy = getBlocker(serviceFacility, service, selectionError);

  // `$find` refuses a series search that ignores an appointment. Derived, so a count picked
  // before the field went away stops applying with it.
  const offersRecurring = !!allowRecurring && mode === 'book' && !ignoreAppointment;
  const effectiveOccurrenceCount = offersRecurring ? occurrenceCount : 1;

  // A move is measured against the visit type but never writes it: changing it would leave
  // the visit's required codes, its authorization, and whatever was applied when it was
  // booked keyed to a type it no longer has — a new booking, not a move. Shown rather than
  // asked, unless the appointment records no visit type at all: there is nothing to
  // contradict then, and the search needs one before it can run.
  const fixedService = mode === 'reschedule' && defaultService !== undefined;

  // The time search says it is blocked; this says which rows blocked it.
  const actorErrors = useMemo(() => {
    const unsatisfiable = getUnsatisfiableRows(selections);
    return unsatisfiable && { [unsatisfiable.actorType]: unsatisfiable.message };
  }, [selections]);

  const searching = !blockedBy;

  const combinations = useMemo(() => (searching ? getActorCombinations(selections) : []), [searching, selections]);

  const candidates = useMemo(() => getSelectedCandidates(selections), [selections]);
  const scheduleKey = useMemo(
    () => toScheduleKey(candidates.map((candidate) => getReferenceString(candidate.schedule))),
    [candidates]
  );
  // A typed time is held the way the first `$find` result would be: one actor per row.
  const manualCandidates = useMemo(() => getFirstCombinationCandidates(selections), [selections]);
  const manualScheduleKey = useMemo(
    () => toScheduleKey(manualCandidates.map((candidate) => getReferenceString(candidate.schedule))),
    [manualCandidates]
  );
  // What the visit is held on now, so a move that keeps it can be told apart. The schedules
  // the form opens on can leave out ones that are no longer eligible, which a move drops.
  const [openingScheduleKey] = useState(() =>
    ignoreAppointmentSchedules ? toScheduleKey(ignoreAppointmentSchedules) : manualScheduleKey
  );

  // `$find` applies each Schedule's own parameters, so the actors in one search need not
  // agree on a timezone. The first one is taken as the exemplar for what to display:
  // the times themselves are real instants either way, only their labelling is at stake.
  const timezone = useMemo(() => {
    const [first] = candidates;
    return service ? getSchedulingTimezone(service, first?.schedule, first?.actorResource) : undefined;
  }, [service, candidates]);

  const clearManualTime = useCallback((): void => {
    setManualChoice(undefined);
    setTyped(undefined);
    setDurationResetTo(undefined);
    setConflicts([]);
  }, []);

  // All actor resources, keyed by their reference.
  const actorResources = useMemo(() => getSelectedActorResources(selections), [selections]);

  const daySearch = useDaySearch({
    service,
    combinations,
    timezone,
    defaultStart,
    actorResources,
    ignoreAppointment,
    occurrenceCount: effectiveOccurrenceCount,
  });
  const { reset: resetDaySearch } = daySearch;

  // Compared by day, so a host building `new Date()` each render moves nothing.
  // A day already gone opens the search on today, so it is on show whenever today is.
  const defaultStartMoved = useChanged(defaultStart && startOfDay(defaultStart).getTime());
  if (defaultStartMoved && defaultStart && !daySearch.isDayOnShow(floorToNow(defaultStart))) {
    setMonth(defaultStart);
    daySearch.chooseDayRange(defaultStart);
  }

  // Whatever moves the count moves what was found under it, the field going away included:
  // a proposal carries the series it was found for, and a typed time books a single visit.
  // Adjusted during render, so no time found under the old count is ever offered under the new.
  const occurrenceCountChanged = useChanged(effectiveOccurrenceCount);
  if (occurrenceCountChanged) {
    setChosen(undefined);
    clearManualTime();
    resetDaySearch();
  }

  const chosenActors = getAppointmentActors(chosen, actorResources);

  const dirty =
    serviceFacility !== initial.serviceFacility ||
    service !== initial.service ||
    !deepEquals(selections, initial.selections) ||
    occurrenceCount !== 1 ||
    typed !== undefined ||
    picked !== undefined;

  const chooseResources = useCallback(
    (next: ActorSelections): void => {
      setSelections(next);
      // A chosen time is a proposal carrying the Slots it was found for. Booked after
      // a resource changes it would hold whoever is named inside the proposal, and
      // `$book` cannot catch that: the proposal is internally consistent.
      setChosen(undefined);
      // A different calendar can configure a different length, and nobody asked for
      // the one that happened to be on screen. The typed time goes with it: it was
      // proposed against these schedules, and a field still holding it would read as
      // a time that is going to be booked. A move keeps both, since changing who holds
      // it is often all a move is; it is proposed again against the new schedules below.
      if (mode === 'reschedule') {
        setManualChoice(undefined);
        setConflicts([]);
      } else {
        clearManualTime();
      }
      resetDaySearch();
    },
    [mode, clearManualTime, resetDaySearch]
  );

  function chooseService(next: WithId<HealthcareService> | undefined): void {
    setService(next);
    onChangeService?.(next);
    clearResources();
  }

  function chooseServiceFacility(next: WithId<Location> | undefined): void {
    setServiceFacility(next);
    clearResources();
    // A fixed visit type is not the site's to drop: the appointment is on file for it
    // whatever site is being searched, and a site that cannot hold it simply offers no
    // actors. Dropping it would put the field back, editable. With no site at all, any visit
    // type is kept, unoffered, for the next site to be checked against.
    if (!fixedService && service && !isServiceKeptAtLocation(service, next)) {
      setService(undefined);
      onChangeService?.(undefined);
      setServiceFieldKey((key) => key + 1);
    }
  }

  /**
   * Clears every named resource, deliberately: a resource can be schedulable for more
   * than one visit type, so some would survive a narrower check. Both the site and the
   * visit type change which actors are offered, and re-asking is easier to explain than
   * a partial clear.
   */
  function clearResources(): void {
    setSelections({});
    setChosen(undefined);
    clearManualTime();
    setActorFieldsKey((key) => key + 1);
    resetDaySearch();
  }

  function chooseTime(next: Appointment): void {
    setChosen(next);
    // The fields show the picked time, so a typed one goes.
    clearManualTime();
    setPickCount((count) => count + 1);
  }

  function refresh(): void {
    setChosen(undefined);
    daySearch.refresh();
  }

  const configuredDurationMinutes = useMemo(
    () => (service ? resolveBookingGeometry(service, manualCandidates[0]?.schedule).duration : undefined),
    [service, manualCandidates]
  );

  // A series is only ever found by the search: a typed time books a single visit.
  const offersManualTime = !!canBypassSchedulingRules && effectiveOccurrenceCount === 1;

  const storedDurationMinutes = ignoreAppointment ? getRescheduleDurationMinutes(ignoreAppointment) : undefined;
  const openingDurationMinutes = mode === 'reschedule' ? storedDurationMinutes : configuredDurationMinutes;
  const shownDurationMinutes = picked ? getDurationMinutes(picked) : openingDurationMinutes;
  // State holds the edit rather than the value, so a different visit type falls back to
  // its own default instead of keeping the last length typed.
  const effectiveDurationMinutes = typed ? typed.durationMinutes : shownDurationMinutes;
  // A move starts from where the visit is now, so only what changes needs typing.
  const storedStart = mode === 'reschedule' && ignoreAppointment?.start ? new Date(ignoreAppointment.start) : undefined;
  const [bookingStart] = useState(() => upcoming(defaultDateTime));
  const openingTime = mode === 'reschedule' ? storedStart : bookingStart;
  const shownStart = picked?.start ? new Date(picked.start) : openingTime;
  const effectiveDateTime = typed?.dateTime ?? (shownStart ? formatZonedDateTimeInput(shownStart, timezone) : '');

  // Proposes the time and length on screen, typed or prefilled, against whichever schedules
  // are chosen, so a reassignment needs nothing retyped. A searched time is never replaced,
  // and nothing is proposed while the form is blocked and the field with it.
  const reproposeKey = offersManualTime && !blockedBy && (mode === 'book' || storedStart) ? scheduleKey : undefined;
  const [reproposedKey, setReproposedKey] = useState<string>();
  if (reproposeKey !== reproposedKey) {
    setReproposedKey(reproposeKey);
    if (reproposeKey !== undefined && (!chosen || manual)) {
      proposeManualTime(effectiveDateTime, effectiveDurationMinutes);
    }
  }

  // Reconcile permission changes before rendering, so a revoked choice cannot be submitted.
  if (!canBypassSchedulingRules && manualChoice) {
    setChosen((current) => (current === manualChoice ? undefined : current));
    clearManualTime();
  }

  /**
   * Records the typed time and length and proposes them.
   *
   * @param dateTime - A `YYYY-MM-DDTHH:MM` wall-clock value, read in the visit's timezone.
   * @param durationMinutes - How long the visit runs.
   */
  function enterManualTime(dateTime: string, durationMinutes: number | undefined): void {
    setTyped({ dateTime, durationMinutes });
    proposeManualTime(dateTime, durationMinutes);
  }

  function customizeDuration(): void {
    setDurationResetTo(effectiveDurationMinutes);
  }

  /**
   * Puts back the length the visit had before it was changed, and hides the field it was changed in.
   */
  function resetDuration(): void {
    setDurationResetTo(undefined);
    // Re-entered at the time on screen rather than cleared: editing the length already turned a
    // picked time into a typed one, and with nothing typed the field would fall back to the time
    // the form opened on.
    if (durationResetTo !== undefined && effectiveDurationMinutes !== durationResetTo) {
      enterManualTime(effectiveDateTime, durationResetTo);
    }
  }

  /**
   * Proposes a time and length, or takes the proposal back down while they are incomplete
   * or would change nothing.
   *
   * @param dateTime - A `YYYY-MM-DDTHH:MM` wall-clock value, read in the visit's timezone.
   * @param durationMinutes - How long the visit runs.
   */
  function proposeManualTime(dateTime: string, durationMinutes: number | undefined): void {
    // Stale the moment the fields move: what was looked up was about a different time.
    setConflicts([]);

    const start = parseZonedDateTimeInput(dateTime, timezone);
    // Moving a visit to exactly where it already is would rewrite its Slots for nothing.
    const unchanged =
      manualScheduleKey === openingScheduleKey &&
      start?.getTime() === storedStart?.getTime() &&
      durationMinutes === storedDurationMinutes;
    if (!start || !durationMinutes || durationMinutes <= 0 || !service || manualCandidates.length === 0 || unchanged) {
      setManualChoice(undefined);
      // The fields show a searched time too, so emptying them drops it.
      setChosen(undefined);
      return;
    }

    const proposal = buildElevatedBooking({
      service,
      schedules: manualCandidates.map((candidate) => candidate.schedule),
      start,
      durationMinutes,
    });
    setManualChoice(proposal);
    setChosen(proposal);
    setProposalCount((count) => count + 1);
  }

  // Only a typed time needs this. A time the search offered was found by intersecting
  // the very Slots this would search, so it cannot conflict with them.
  //
  // A keystroke moves the proposal and nothing else here, so debouncing that one value
  // holds the search off until typing settles while a change of visit type or of actors
  // still looks up at once.
  useEffect(() => {
    if (
      chosen !== debouncedChoice ||
      !debouncedChoice?.start ||
      !debouncedChoice.end ||
      !service ||
      manualCandidates.length === 0
    ) {
      // Nothing to look up; whatever was found last was cleared by the change that got here.
      return () => {};
    }

    let active = true;
    const range = { start: new Date(debouncedChoice.start), end: new Date(debouncedChoice.end) };
    findBookingConflicts({
      medplum,
      service,
      candidates: manualCandidates,
      range,
      ignoredSlotReferences: ignoreAppointment?.slot?.map(getReferenceString).filter(isDefined),
    })
      .then((found) => {
        if (active) {
          setConflicts(found);
        }
      })
      .catch(() => {
        // Saying nothing beats refusing a booking this user is allowed to make.
        if (active) {
          setConflicts([]);
        }
      });

    return () => {
      active = false;
    };
  }, [medplum, chosen, debouncedChoice, service, manualCandidates, ignoreAppointment]);

  return {
    mode,
    ignoreAppointment,
    serviceFacility,
    service,
    fixedService,
    selections,
    actorErrors,
    fieldKeys: { service: serviceFieldKey, actors: actorFieldsKey },
    offersRecurring,
    occurrenceCount,
    effectiveOccurrenceCount,
    blockedBy,
    timezone,
    search: daySearch,
    month,
    chosen,
    manual,
    picked,
    chosenActors,
    pickCount,
    proposalCount,
    offersManualTime,
    effectiveDateTime,
    effectiveDurationMinutes,
    durationResetTo,
    conflicts,
    dirty,
    setServiceFacility: chooseServiceFacility,
    setService: chooseService,
    setSelections: chooseResources,
    setOccurrenceCount,
    setMonth,
    pick: chooseTime,
    refresh,
    enterManualTime,
    customizeDuration,
    resetDuration,
  };
}

/**
 * Packs schedule references into one comparable value, whatever order they come in.
 * @param references - The schedule references.
 * @returns The key.
 */
function toScheduleKey(references: readonly string[]): string {
  return [...references].sort((a, b) => a.localeCompare(b)).join(',');
}

/**
 * @param date - An instant, if any.
 * @returns The instant while it is still ahead, otherwise undefined.
 */
function upcoming(date: Date | undefined): Date | undefined {
  return date && date.getTime() > Date.now() ? date : undefined;
}

/**
 * The first thing the form still needs before it can search, in the order it asks for them.
 *
 * @param serviceFacility - The chosen site, if any.
 * @param service - The chosen visit type, if any.
 * @param selectionError - Why the chosen actors cannot be searched, if they cannot.
 * @returns What blocks the search, or undefined when nothing does.
 */
function getBlocker(
  serviceFacility: Reference<Location> | Location | undefined,
  service: HealthcareService | undefined,
  selectionError: SelectionBlocker | undefined
): SelectionBlocker | undefined {
  if (!serviceFacility) {
    return NO_SERVICE_FACILITY_BLOCKER;
  }
  if (!service) {
    return NO_SERVICE_BLOCKER;
  }
  return selectionError;
}

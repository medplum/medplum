// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TextInputProps } from '@mantine/core';
import {
  ActionIcon,
  Alert,
  Anchor,
  Button,
  Divider,
  Group,
  Input,
  Loader,
  NumberInput,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import type { SchedulingRequirement, WithId } from '@medplum/core';
import {
  createReference,
  deepEquals,
  getAppointmentSite,
  getDisplayString,
  getReferenceString,
  getSchedulingRequirements,
  getSchedulingTimezone,
  isDefined,
  isResource,
  normalizeErrorString,
  REQUIRES_DIAGNOSIS_CODE,
  REQUIRES_MEDICAL_NECESSITY_CODE,
  REQUIRES_PROCEDURE_CODE,
  SchedulingMedicalNecessityURI,
  toAppointmentSiteReference,
} from '@medplum/core';
import type { Appointment, Extension, HealthcareService, Location, Patient, Reference } from '@medplum/fhirtypes';
import { CalendarDateInput, ResourceName } from '@medplum/react';
import { useMedplum } from '@medplum/react-hooks';
import { IconAlertCircle, IconArrowBackUp, IconCalendarSearch } from '@tabler/icons-react';
import type { JSX, ReactNode, Ref, RefObject } from 'react';
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SchedulingActorType, SchedulingActorValue } from '../actors';
import { getActorType, getActorTypeLabel } from '../actors';
import { resolveBookingGeometry } from '../bookingGeometry';
import { BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA } from '../constants';
import { useChanged } from '../hooks/useChanged';
import { MonthPickerButton } from '../MonthPickerButton/MonthPickerButton';
import { ServiceFacilityInput } from '../ServiceFacilityInput';
import type { DateTimeRange } from '../types';
import { AppointmentActorSelections } from './AppointmentActorSelections';
import { AppointmentDayTimes } from './AppointmentDayTimes';
import classes from './AppointmentFinder.module.css';
import type { BookingRequirementValues } from './AppointmentFinder.requirements';
import {
  DEFAULT_DIAGNOSIS_VALUE_SET,
  DEFAULT_PROCEDURE_VALUE_SET,
  EMPTY_REQUIREMENT_VALUES,
  hasRequiredValues,
} from './AppointmentFinder.requirements';
import type { ActorSelections, ScheduleCandidate, SelectionBlocker } from './AppointmentFinder.schedules';
import {
  createActorRequirement,
  getActorCombinations,
  getFirstCombinationCandidates,
  getSelectedActorResources,
  getSelectedCandidates,
  getSelectionError,
  getUnsatisfiableRows,
} from './AppointmentFinder.schedules';
import {
  formatTimezoneLabel,
  formatZonedDateTimeInput,
  getAppointmentActors,
  getDurationMinutes,
  getLaterOccurrenceStarts,
  getNativeInputType,
  isViewerTimezone,
  MAX_FIND_WINDOW_DAYS,
  parseZonedDateTimeInput,
  startOfDay,
} from './AppointmentFinder.times';
import { AppointmentNotesInput } from './AppointmentNotesInput';
import { AppointmentPatientInput } from './AppointmentPatientInput';
import { AppointmentServiceSelect } from './AppointmentServiceSelect';
import { isServiceKeptAtLocation } from './AppointmentServiceSelect.utils';
import { BookingRequirementFields } from './BookingRequirementFields';
import { buildElevatedBooking } from './buildElevatedBooking';
import type { BookingConflict } from './findConflicts';
import { describeConflict, findBookingConflicts } from './findConflicts';
import { floorToNow, useDaySearch } from './useDaySearch';
import { getRescheduleDurationMinutes } from './writeElevatedReschedule';

// The visit type decides which actors can be asked for at all, so nothing below it
// is answerable yet. Unanswered, not answered wrongly, so it reads as a prompt.
const NO_SERVICE_BLOCKER: SelectionBlocker = { message: 'Choose a visit type first.', severity: 'incomplete' };

// No month-wide scan exists, so every day is offered and the search answers.
const NO_MARKED_DATES: Date[] = [];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Prototype. What a host can ask of a mounted form. */
export interface AppointmentProposalFormActions {
  /**
   * Picks the offered time covering an instant, as clicking it in the search would: the one starting
   * latest, where several overlap.
   * @returns False when no offered time covers the instant.
   */
  readonly pickAt: (instant: Date) => boolean;
  /** The offered time `pickAt` would pick for an instant, for a host to show before it is picked. */
  readonly timeAt: (instant: Date) => Appointment | undefined;
  /**
   * Names actors of one type, any one of which will do, in place of any of that type already named. Given
   * an instant, picks the offered time covering it once the search for them answers, if one does. For a
   * host that knows who the viewer means before the form has anyone named.
   */
  readonly pickWith: (actorType: SchedulingActorType, candidates: readonly ScheduleCandidate[], instant?: Date) => void;
}

// Long enough that typing a time does not search on every keystroke, short enough
// that the warning is there before the user reaches the book button.
const CONFLICT_DEBOUNCE_MS = 400;

/** Joins names the way a sentence listing all of them would. */
const listAll = new Intl.ListFormat('en', { type: 'conjunction' });

// `Appointment/$find` searches a weekly series of two to six occurrences.
const OCCURRENCE_OPTIONS = [
  { value: '1', label: 'Does not repeat' },
  ...[2, 3, 4, 5, 6].map((count) => ({ value: count.toString(), label: `Once a week for ${count} weeks` })),
];

/**
 * What the proposal the form assembles is for, which decides what it asks for.
 *
 * `book` gathers everything a new visit is written with: who it is for, and whatever
 * its visit type requires. `reschedule` gathers only what decides the time, because
 * `Appointment/[id]/$reschedule` moves a visit already on file and writes nothing else
 * about it — asking for details it would drop is asking for them under false pretences.
 *
 * The visit type goes the same way: in `reschedule` mode a `defaultService` is shown
 * rather than asked for, since the operation is measured against it but will not change
 * it. Without one it is still asked, because the search cannot run without a visit type.
 */
export type AppointmentProposalMode = 'book' | 'reschedule';

export interface AppointmentProposalFormProps {
  /** What the proposal is for. Defaults to booking a new visit. */
  readonly mode?: AppointmentProposalMode;
  /** Pre-fills where the visit is, for a host that already knows. */
  readonly defaultServiceFacility?: Reference<Location> | WithId<Location>;
  /** Pre-fills the visit type, for a deep link or a reschedule. */
  readonly defaultService?: WithId<HealthcareService>;
  /** Pre-fills who the visit is for, for a host launching from a patient's chart. */
  readonly defaultPatient?: WithId<Patient>;
  /**
   * Pre-fills who and what the visit is held on, for a host that already knows — the
   * actors an appointment being moved is currently held on, say.
   *
   * Read once, at mount: the fields own what they are asked for afterwards.
   */
  readonly defaultSelections?: ActorSelections;
  /**
   * An appointment whose own times are not to count as taken.
   *
   * For a form searching on behalf of an appointment that already exists: without it,
   * the time it holds blocks every search that keeps any of the actors holding it, and
   * moving a visit to a different room at the same hour finds nothing.
   */
  readonly ignoreAppointment?: WithId<Appointment>;
  /**
   * References to the Schedules `ignoreAppointment` is held on now, ineligible ones included.
   *
   * A typed time that keeps all of these, the start, and the length would change nothing,
   * so it is not proposed. Defaults to the schedules the form opens on.
   */
  readonly ignoreAppointmentSchedules?: readonly string[];
  /**
   * The day the time search opens on. Defaults to today.
   *
   * A later value on a day the search doesn't cover moves the search there, dropping a time
   * found on the old day and keeping every other answer.
   */
  readonly defaultStart?: Date;
  /**
   * Where a typed time starts out, such as the time clicked on a calendar, for those who
   * may bypass scheduling rules. Read when the form opens, and ignored if it has passed by
   * then or when rescheduling, which starts from the visit's own time.
   */
  readonly defaultDateTime?: Date;
  /**
   * The `Identifier.system` a project issues medical record numbers under.
   *
   * Only needed where identifiers carry no `type`. Which identifier is the
   * medical record number is a project's own convention, and there is nothing on
   * an untyped one to recognise it by.
   */
  readonly mrnSystem?: string;
  /**
   * Called when the time search opens or closes, including when picking an offered
   * time closes it.
   *
   * The times render beside the form, not under it, so a host in a side panel has
   * to widen it to fit them.
   */
  readonly onToggleTimeFinder?: (open: boolean) => void;
  /** Called with the visit type as it changes. */
  readonly onChangeService?: (service: WithId<HealthcareService> | undefined) => void;
  /** Called whenever the form starts or stops holding answers beyond the ones it opened with. */
  readonly onDirtyChange?: (dirty: boolean) => void;
  /**
   * Called with the appointment that would be booked, a searched or typed time, and with
   * `undefined` once there is none. Status `proposed`, so a host can draw it on a calendar of
   * its own as a visit not yet booked. Called on mount, and with `undefined` on unmount.
   */
  readonly onChangeProposal?: (proposal: Appointment | undefined) => void;
  /** The ValueSet the procedure code field binds to. Defaults to the full CPT value set. */
  readonly procedureBinding?: string;
  /** The ValueSet the diagnosis code field binds to. Defaults to the full ICD-10-CM value set. */
  readonly diagnosisBinding?: string;
  /**
   * The most characters the notes (`Appointment.comment`) may hold, counted as typed. Enforced
   * only in the form: the server accepts notes of any length.
   */
  readonly commentMaxLength?: number;
  /**
   * Writes the proposal the form assembled.
   *
   * Resolving marks the form written, so it stops offering to write until an answer
   * changes; rejecting shows the reason as the write's refusal, every answer kept.
   *
   * In `book` mode the proposal carries the patient, the visit type's required codes,
   * and any notes; in `reschedule` mode it is the time as `$find` offered it, plus a newly chosen site.
   */
  readonly onSubmit: (proposal: Appointment, options: BookOptions) => void | Promise<void>;
  /** Extensions to put on every appointment this form books. */
  readonly appointmentExtensions?: readonly Extension[];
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
  /**
   * Controls of the host's own, such as the way back to where the form was opened from.
   * Listed under the submit button.
   */
  readonly children?: ReactNode;
  /**
   * Prototype. Keeps the time search open beside the form, in place of the button that opens it. Until a
   * visit type and an actor are chosen, the column says what is still needed.
   */
  readonly finderAlwaysOpen?: boolean;
  /**
   * Prototype. The days to search, in place of the date picker: the days a host's calendar has on show,
   * `end` exclusive. Days already gone are not searched.
   */
  readonly searchRange?: DateTimeRange;
  /** Prototype. Shown under the times in place of "Show more days", for a host that pages `searchRange`. */
  readonly nextRangeLabel?: string;
  readonly onNextRange?: () => void;
  /** Prototype. Called with the offered time the pointer or focus is on, and with undefined once it leaves. */
  readonly onHoverTime?: (appointment: Appointment | undefined) => void;
  /** Prototype. Called with the site on mount and whenever it changes. */
  readonly onChangeServiceFacility?: (serviceFacility: Reference<Location> | WithId<Location> | undefined) => void;
  /** Prototype. Called with the actors asked for on mount and whenever they change. */
  readonly onChangeSelections?: (selections: ActorSelections) => void;
  /** Prototype. See {@link AppointmentProposalFormActions}. */
  readonly actionsRef?: Ref<AppointmentProposalFormActions>;
  /** Prototype. An offered time to mark among the times, such as the one under the pointer on a host's calendar. */
  readonly highlightedTime?: Appointment;
  /**
   * Prototype. Leaves the site out of what `onDirtyChange` counts, for a host that keeps the site when
   * the form's other answers are discarded.
   */
  readonly keepsServiceFacility?: boolean;
}

/** What `onBook` is told about the proposal it was handed. */
export interface BookOptions {
  /** True when the time was typed (& unvalidated) rather than chosen from the search. */
  readonly manual: boolean;
}

/**
 * Gathers what a visit is held on, finds a time every one of them is free, and
 * hands the proposal out to be written.
 *
 * Writes nothing and announces nothing: `onSubmit` owns that. Mount this to do
 * something other than `$book` with the proposal — hold it through `$hold`, or
 * write it inside a transaction of your own. {@link AppointmentBookingForm} is the
 * one that books, and {@link AppointmentRescheduleForm} the one that moves a visit
 * already on file.
 *
 * @param props - The React props.
 * @returns The form.
 */
export function AppointmentProposalForm(props: AppointmentProposalFormProps): JSX.Element {
  const medplum = useMedplum();
  const {
    mode = 'book',
    defaultServiceFacility,
    defaultService,
    defaultPatient,
    defaultSelections,
    ignoreAppointment,
    ignoreAppointmentSchedules,
    defaultStart,
    defaultDateTime,
    mrnSystem,
    onToggleTimeFinder,
    onChangeService,
    onDirtyChange,
    onChangeProposal,
    procedureBinding = DEFAULT_PROCEDURE_VALUE_SET,
    diagnosisBinding = DEFAULT_DIAGNOSIS_VALUE_SET,
    commentMaxLength,
    onSubmit,
    canBypassSchedulingRules,
    appointmentExtensions,
    allowRecurring,
    children,
    finderAlwaysOpen = false,
    searchRange,
    nextRangeLabel,
    onNextRange,
    onHoverTime,
    onChangeServiceFacility,
    onChangeSelections,
    actionsRef,
    highlightedTime,
    keepsServiceFacility = false,
  } = props;

  const [serviceFacility, setServiceFacility] = useState<Reference<Location> | WithId<Location> | undefined>(
    defaultServiceFacility
  );
  const [service, setService] = useState<WithId<HealthcareService> | undefined>(defaultService);
  const [selections, setSelections] = useState<ActorSelections>(defaultSelections ?? {});
  const [month, setMonth] = useState<Date | undefined>(defaultStart);
  const [finding, setFinding] = useState(false);
  const [chosen, setChosen] = useState<Appointment | undefined>(undefined);
  // The fields ignore `defaultValue` after mount, so remounting is the only way to
  // clear their pills. Counters, so a field is never remounted out from under a pick.
  const [actorFieldsKey, setActorFieldsKey] = useState(0);
  const [serviceFieldKey, setServiceFieldKey] = useState(0);
  const [patient, setPatient] = useState<WithId<Patient> | undefined>(defaultPatient);
  const [requirementValues, setRequirementValues] = useState<BookingRequirementValues>(EMPTY_REQUIREMENT_VALUES);
  const [comment, setComment] = useState('');
  const [writing, setWriting] = useState(false);
  const [written, setWritten] = useState(false);
  const [writeError, setWriteError] = useState<unknown>(undefined);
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
  const [initial] = useState({ serviceFacility, service, selections, patient });

  const manual = chosen !== undefined && chosen === manualChoice;
  // A time picked from the search fills the fields, so adjusting it starts from there.
  const picked = manual ? undefined : chosen;

  // Settles once the time and length fields stop moving; only the conflict lookup waits.
  const [debouncedChoice] = useDebouncedValue(manualChoice, CONFLICT_DEBOUNCE_MS);

  const selectionError = useMemo(() => getSelectionError(selections), [selections]);

  // Only a booking writes the patient, the visit type's codes, and the notes, so only a booking
  // asks for them: `$reschedule` takes a time and the schedules to hold it on.
  const takesDetails = mode === 'book';

  // `$find` refuses a series search that ignores an appointment. Derived, so a count picked
  // before the field went away stops applying with it.
  const offersRecurring = allowRecurring && takesDetails && !ignoreAppointment;
  const effectiveOccurrenceCount = offersRecurring ? occurrenceCount : 1;

  // A move is measured against the visit type but never writes it: changing it would leave
  // the visit's required codes, its authorization, and whatever was applied when it was
  // booked keyed to a type it no longer has — a new booking, not a move. Shown rather than
  // asked, unless the appointment records no visit type at all: there is nothing to
  // contradict then, and the search needs one before it can run.
  const fixedService = mode === 'reschedule' && defaultService !== undefined;

  // Each field is asked for on its own, by a visit type whose eligibility names it.
  const requirements = useMemo(() => getSchedulingRequirements(service), [service]);
  const detailsOutstanding = takesDetails && (!patient || !hasRequiredValues(requirementValues, requirements));

  // The button above says the search is blocked; this says which rows blocked it.
  const actorErrors = useMemo(() => {
    const unsatisfiable = getUnsatisfiableRows(selections);
    return unsatisfiable && { [unsatisfiable.actorType]: unsatisfiable.message };
  }, [selections]);

  // Derived, not a flag: closing is never its own rule, so losing the last resource
  // closes the search however it was lost.
  // A host's days already gone hold nothing to find, and `$find` would answer for today instead.
  const searchRangePast = searchRange !== undefined && searchRange.end.getTime() <= Date.now();
  const searching = (finding || finderAlwaysOpen) && !selectionError && !searchRangePast;

  // Nothing is searched until the time search is open, so the answers above cost no
  // request per keystroke.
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

  // Follows the host's days, during render so no time from the days before is offered under the new ones.
  // Held to what `$find` answers at once, as a month on show is more than that.
  const searchRangeKey = searchRange && `${searchRange.start.getTime()}-${searchRange.end.getTime()}`;
  const [appliedSearchRangeKey, setAppliedSearchRangeKey] = useState<string>();
  if (searchRangeKey !== appliedSearchRangeKey) {
    setAppliedSearchRangeKey(searchRangeKey);
    if (searchRange && !searchRangePast) {
      const first = floorToNow(searchRange.start);
      const last = Math.min(searchRange.end.getTime() - 1, first.getTime() + (MAX_FIND_WINDOW_DAYS - 1) * DAY_MS);
      daySearch.chooseDayRange(first, new Date(last));
    }
  }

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

  // The first window is back and nothing is holding the search up, so what it found —
  // even if that is nothing — is what is on screen.
  const settled = !daySearch.loadingFirstDays && !daySearch.findRequestError && !daySearch.windowError;

  // The times scroll apart from the form, so days picked from the calendar above them or the
  // host's would otherwise land wherever "Show more days" left the column. Keyed on the
  // picked start's identity, which every pick replaces, even of the same day, and paging
  // further does not. Before paint, so the new days never flash at the old position.
  const resultsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (resultsRef.current) {
      resultsRef.current.scrollTop = 0;
    }
  }, [daySearch.selectedDayRange.start]);

  const chosenActors = getAppointmentActors(chosen, actorResources);
  const chosenActorsId = useId();

  // The ref holds what the host was last told, so mounting reports nothing and a
  // search that closed on its own is reported like one closed by hand.
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current !== searching) {
      reported.current = searching;
      onToggleTimeFinder?.(searching);
    }
  }, [searching, onToggleTimeFinder]);

  useEffect(() => {
    onChangeProposal?.(chosen);
  }, [chosen, onChangeProposal]);
  // Read at unmount, so a host passing a new callback each render isn't told `undefined` each time.
  const latestOnChangeProposal = useRef(onChangeProposal);
  useEffect(() => {
    latestOnChangeProposal.current = onChangeProposal;
  }, [onChangeProposal]);
  useEffect(() => () => latestOnChangeProposal.current?.(undefined), []);

  useEffect(() => onChangeServiceFacility?.(serviceFacility), [serviceFacility, onChangeServiceFacility]);
  useEffect(() => onChangeSelections?.(selections), [selections, onChangeSelections]);

  const finderButtonRef = useRef<HTMLButtonElement>(null);

  const dirty =
    (!keepsServiceFacility && serviceFacility !== initial.serviceFacility) ||
    service !== initial.service ||
    !deepEquals(selections, initial.selections) ||
    patient !== initial.patient ||
    requirementValues !== EMPTY_REQUIREMENT_VALUES ||
    comment !== '' ||
    occurrenceCount !== 1 ||
    typed !== undefined ||
    picked !== undefined;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  function toggleFinder(): void {
    setFinding(!finding);
  }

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
    setRequirementValues(EMPTY_REQUIREMENT_VALUES);
    clearResources();
  }

  function chooseServiceFacility(next: WithId<Location> | undefined): void {
    setServiceFacility(next);
    clearResources();
    // A fixed visit type is not the site's to drop: the appointment is on file for it
    // whatever site is being searched, and a site that cannot hold it simply offers no
    // actors. Dropping it would put the field back, editable.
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
    setWritten(false);
    setPickCount((count) => count + 1);
    if (finderAlwaysOpen) {
      return;
    }
    setFinding(false);
    // The picked time's button goes with the search, so focus would fall to the page.
    finderButtonRef.current?.focus();
  }

  const revealPick = useRef(false);
  // The offered time covering an instant that starts latest, so each one answers for the stretch from
  // its own start to the next one's, however far the visit's length runs past that.
  const timeAt = (instant: Date): Appointment | undefined => {
    if (!searching) {
      return undefined;
    }
    const at = instant.getTime();
    let latest: Appointment | undefined;
    let latestStart = -Infinity;
    for (const offered of daySearch.timeResultsByDay.flatMap((day) => day.groups.flatMap((g) => g.appointments))) {
      const start = offered.start ? new Date(offered.start).getTime() : NaN;
      const end = offered.end ? new Date(offered.end).getTime() : NaN;
      if (start <= at && end > at && start > latestStart) {
        latest = offered;
        latestStart = start;
      }
    }
    return latest;
  };
  const pickAt = (instant: Date): boolean => {
    const offered = timeAt(instant);
    if (!offered) {
      return false;
    }
    chooseTime(offered);
    revealPick.current = true;
    return true;
  };

  // The instant `pickWith` asked for, held until the search for the actor it named answers.
  const pendingPick = useRef<Date>(undefined);
  useImperativeHandle(actionsRef, () => ({
    timeAt,
    pickAt,
    pickWith: (actorType, candidates, instant): void => {
      chooseResources({ ...selections, [actorType]: [createActorRequirement(candidates)] });
      // The actor fields hold their own state, so they are remounted on the new answer.
      setActorFieldsKey((key) => key + 1);
      pendingPick.current = instant;
    },
  }));
  // Every render, as the search answering is a render like any other, and the check costs nothing.
  useEffect(() => {
    const instant = pendingPick.current;
    if (instant && !daySearch.loadingFirstDays) {
      pendingPick.current = undefined;
      pickAt(instant);
    }
  });

  // Brings a time picked from the host's calendar into view among the times. One picked from the times
  // themselves is already in view. Times stacked under the form scroll with it, where revealing one would
  // carry the chosen time and the submit button out of view, so only a list scrolling on its own is moved.
  useEffect(() => {
    if (revealPick.current) {
      revealPick.current = false;
      const list = resultsRef.current;
      if (list && list.scrollHeight > list.clientHeight) {
        list.querySelector('[data-selected-time]')?.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [pickCount]);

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
  const blockedBy = service ? selectionError : NO_SERVICE_BLOCKER;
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
    setWritten(false);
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

  function choosePatient(next: WithId<Patient> | undefined): void {
    setPatient(next);
    setWritten(false);
  }

  function chooseRequirementValues(next: BookingRequirementValues): void {
    setRequirementValues(next);
    setWritten(false);
  }

  /**
   * Tags a reschedule proposal with a newly chosen service facility.
   *
   * Returns the proposal unchanged when the chosen facility is the one the appointment is
   * already at.
   *
   * @param proposal - An unsaved Appointment proposal.
   * @returns The proposal, with the new site among its `supportingInformation`.
   */
  async function withChangedSite(proposal: Appointment): Promise<Appointment> {
    const onFile = ignoreAppointment && getAppointmentSite(ignoreAppointment);
    if (!serviceFacility || getReferenceString(serviceFacility) === onFile?.reference) {
      return proposal;
    }
    const site = isResource(serviceFacility) ? serviceFacility : await medplum.readReference(serviceFacility);
    return {
      ...proposal,
      supportingInformation: [...(proposal.supportingInformation ?? []), toAppointmentSiteReference(site)],
    };
  }

  async function handleSubmit(): Promise<void> {
    if (!chosen || detailsOutstanding) {
      return;
    }

    setWriting(true);
    setWriteError(undefined);
    try {
      if (takesDetails) {
        if (!patient) {
          throw new Error('No patient specified for booking');
        }
        // The site stamped on the booking carries its name, so a pre-filled reference is
        // read here rather than holding up the form while it loads.
        const site =
          serviceFacility &&
          (isResource(serviceFacility) ? serviceFacility : await medplum.readReference(serviceFacility));
        const booking = buildBooking({
          proposal: chosen,
          patient,
          values: requirementValues,
          comment,
          site,
          requirements,
          extensions: appointmentExtensions,
        });
        await onSubmit(booking, { manual });
      } else {
        // A reschedule updates a subset of fields, and does not collect all
        // the other fields that an original booking requires.
        await onSubmit(await withChangedSite(chosen), { manual });
      }
      setWritten(true);
    } catch (error) {
      // Left on screen with every answer still filled in: a refusal is usually
      // somebody else taking the time, and the next attempt is one field away.
      setWriteError(error);
    } finally {
      setWriting(false);
    }
  }

  return (
    <div className={classes.layout}>
      <Stack className={classes.form} gap="sm">
        <ServiceFacilityInput
          label="Service facility"
          placeholder="Any service facility"
          searchCriteria={BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA}
          defaultValue={defaultServiceFacility}
          onChange={chooseServiceFacility}
        />

        {fixedService && service ? (
          <TextInput
            label="Visit type"
            readOnly
            disabled
            value={getDisplayString(service)}
            // Mantine puts the description above the input by default.
            inputWrapperOrder={['label', 'input', 'description']}
            description="Changing the visit type needs a new booking."
          />
        ) : (
          <AppointmentServiceSelect
            key={serviceFieldKey}
            serviceFacility={serviceFacility}
            // From state, not the prop: `defaultService` on a remount would put back
            // the visit type the remount was clearing.
            defaultValue={service}
            onChange={chooseService}
            required
          />
        )}

        {takesDetails && (
          <AppointmentPatientInput
            defaultValue={defaultPatient}
            mrnSystem={mrnSystem}
            required
            onChange={choosePatient}
          />
        )}

        <AppointmentActorSelections
          key={`actors-${actorFieldsKey}`}
          value={selections}
          service={service}
          serviceFacility={serviceFacility}
          disabled={!service}
          errors={actorErrors}
          onChange={chooseResources}
        />

        {offersRecurring && (
          <Select
            label="Repeat"
            data={OCCURRENCE_OPTIONS}
            allowDeselect={false}
            value={occurrenceCount.toString()}
            onChange={(value) => setOccurrenceCount(Number(value ?? 1))}
          />
        )}

        <ChosenTime
          appointment={chosen}
          timezone={timezone}
          searching={searching}
          blockedBy={blockedBy}
          hideFinderButton={finderAlwaysOpen}
          onToggleFinder={toggleFinder}
          finderButtonRef={finderButtonRef}
          // Only a pick flashes, as the search closes on it. Typing keeps the key, so the field
          // isn't remounted out from under the cursor.
          flashKey={pickCount}
          manualTime={
            offersManualTime
              ? {
                  dateTime: effectiveDateTime,
                  durationMinutes: effectiveDurationMinutes,
                  durationResetTo,
                  onCustomizeDuration: () => setDurationResetTo(effectiveDurationMinutes),
                  onResetDuration: resetDuration,
                  conflicts,
                  onChange: enterManualTime,
                }
              : undefined
          }
        />

        {takesDetails && (
          <AppointmentNotesInput
            value={comment}
            maxLength={commentMaxLength}
            onChange={(value) => {
              setComment(value);
              setWritten(false);
            }}
          />
        )}

        {/* Each field is shown only for a visit type whose eligibility asks for it. */}
        {takesDetails && service && requirements.size > 0 && (
          <BookingRequirementFields
            key={service.id}
            requirements={requirements}
            values={requirementValues}
            procedureBinding={procedureBinding}
            diagnosisBinding={diagnosisBinding}
            onChange={chooseRequirementValues}
          />
        )}

        <Stack gap="sm" className={classes.controls}>
          <Divider />
          {writeError !== undefined && <Alert color="red">{normalizeErrorString(writeError)}</Alert>}
          <Stack gap={4}>
            <Button
              fullWidth
              disabled={!chosen || written || detailsOutstanding}
              loading={writing}
              onClick={handleSubmit}
              aria-describedby={chosenActors.length > 0 ? chosenActorsId : undefined}
            >
              {getSubmitLabel(mode, effectiveOccurrenceCount)}
            </Button>
            {/* Read off the proposal, as the search may be what settled who holds it. */}
            {chosenActors.length > 0 && <ChosenActors id={chosenActorsId} actors={chosenActors} />}
          </Stack>
          {children}
        </Stack>
      </Stack>

      {finderAlwaysOpen && !searching && (
        <div className={classes.results}>
          <Title order={5} size="h4">
            Select a time
          </Title>
          <Divider mt="sm" />
          <FinderZeroState service={service} blocker={selectionError} past={searchRangePast} />
        </div>
      )}
      {searching && (
        <div className={classes.results}>
          <Title order={5} size="h4">
            Select a time
          </Title>
          <Divider mt="sm" />
          <Stack ref={resultsRef} className={classes.resultsList} gap="xl">
            {!searchRange && (
              <div className={classes.monthPicker}>
                <CalendarDateInput
                  availableDates={NO_MARKED_DATES}
                  allowUnavailableDates
                  earliestDate={new Date()}
                  month={month}
                  range={daySearch.selectedDayRange}
                  onChangeMonth={setMonth}
                  onClick={daySearch.chooseDayRange}
                  onSelectRange={daySearch.chooseDayRange}
                  monthLabel={
                    <MonthPickerButton
                      label={
                        <Text component="span" fz="md" fw={800}>
                          {formatMonth(month ?? new Date())}
                        </Text>
                      }
                      date={month ?? new Date()}
                      minDate={new Date()}
                      onChange={setMonth}
                    />
                  }
                />
                {daySearch.windowError && (
                  <Alert color="yellow" mt={4}>
                    {daySearch.windowError}
                  </Alert>
                )}
                <Divider mt="sm" />
              </div>
            )}
            {searchRange && daySearch.windowError && <Alert color="yellow">{daySearch.windowError}</Alert>}
            {daySearch.loadingFirstDays && <Loader size="sm" />}
            {daySearch.findRequestError && (
              <Alert color="red">{normalizeErrorString(daySearch.findRequestError)}</Alert>
            )}
            {!daySearch.loadingFirstDays &&
              daySearch.hasTimes &&
              daySearch.timeResultsByDay.map((day) => (
                <AppointmentDayTimes
                  key={day.key}
                  date={day.date}
                  groups={day.groups}
                  timezone={timezone}
                  // A typed time is written as typed, even when the search offers the same one.
                  selected={picked}
                  onSelectAppointment={chooseTime}
                  onHoverAppointment={onHoverTime}
                  highlighted={highlightedTime}
                />
              ))}
            {settled && (
              <>
                {!daySearch.hasTimes && (
                  <Text c="dimmed" ta="center">
                    {daySearch.hasMoreCombinations
                      ? 'No times yet for the options searched so far.'
                      : 'No times are available for this selection.'}
                  </Text>
                )}
                {daySearch.hasMoreCombinations && (
                  <Stack gap={4}>
                    <Text size="xs" c="dimmed" ta="center">
                      {getSearchedOptionsHint(daySearch.searchedCombinationCount, daySearch.totalCombinationCount)}
                    </Text>
                    <Button variant="subtle" onClick={daySearch.searchMoreCombinations}>
                      Search more options
                    </Button>
                  </Stack>
                )}
                {/* No signal for how far ahead there's anything to find, so this has no end state. */}
                {onNextRange ? (
                  <Button variant="outline" onClick={onNextRange}>
                    {nextRangeLabel ?? 'Next days'}
                  </Button>
                ) : (
                  <Button variant="outline" loading={daySearch.loadingMoreDays} onClick={daySearch.showMoreDays}>
                    Show more days
                  </Button>
                )}
              </>
            )}
          </Stack>
        </div>
      )}
    </div>
  );
}

interface ChosenTimeProps {
  readonly appointment: Appointment | undefined;
  /** IANA timezone the visit is held in. */
  readonly timezone: string | undefined;
  readonly searching: boolean;
  /** What is still owed before a time can be searched for, if anything. */
  readonly blockedBy: SelectionBlocker | undefined;
  readonly onToggleFinder: () => void;
  /** Prototype. Leaves out the button and what blocks it, for a search that is always open. */
  readonly hideFinderButton?: boolean;
  readonly finderButtonRef: RefObject<HTMLButtonElement | null>;
  /** Changing this flashes the chosen time; at 0, the time is shown without a flash. */
  readonly flashKey: number;
  /** The time and length as typed, when the user may type them; the time is read-only otherwise. */
  readonly manualTime?: ManualTimeValue;
}

/**
 * The chosen time, and under it the action that found it.
 *
 * Editable when the user may type a time of their own, and then always on show: a time
 * picked from the search fills it, and changing it makes a typed time.
 *
 * @param props - The React props.
 * @returns The chosen time, once there is one or it can be typed, and the action.
 */
function ChosenTime(props: ChosenTimeProps): JSX.Element {
  const { appointment, timezone, searching, blockedBy, onToggleFinder, finderButtonRef, flashKey, manualTime } = props;
  // Taken off once played, as the browser replays an animation each time its element is shown
  // again, as switching back to the field's tab does.
  const [flashedKey, setFlashedKey] = useState(0);
  const flash: FlashProps = {
    classNames: flashKey > 0 && flashKey !== flashedKey ? { input: classes.justPicked } : undefined,
    onAnimationEnd: (event) => {
      if (event.animationName === classes.justPicked) {
        setFlashedKey(flashKey);
      }
    },
  };

  const durationMinutes = appointment ? getDurationMinutes(appointment) : 0;
  const noTimeField = !manualTime && !appointment?.start;
  const finderLabelId = useId();

  return (
    <>
      {manualTime && (
        <ManualTime
          // Remounted on each change, so the flash replays even when the field was already showing.
          key={flashKey}
          {...manualTime}
          flash={flash}
          timezone={timezone}
          disabled={!!blockedBy}
        />
      )}
      {!manualTime && appointment?.start && (
        <TextInput
          key={flashKey}
          {...flash}
          label="Date & Time"
          withAsterisk
          readOnly
          value={formatZonedDateTime(new Date(appointment.start), timezone)}
          // Mantine puts the description above the input by default.
          inputWrapperOrder={['label', 'input', 'description']}
          description={
            <>
              {durationMinutes > 0 && `${durationMinutes} min visit`}
              <LaterOccurrences appointment={appointment} timezone={timezone} />
            </>
          }
        />
      )}

      {!props.hideFinderButton && (
        <Stack gap={4}>
          {/* With no time field to label, it describes the button instead. */}
          {noTimeField && (
            <Input.Label id={finderLabelId} labelElement="div" required>
              Date & Time
            </Input.Label>
          )}
          <Button
            ref={finderButtonRef}
            variant="outline"
            fullWidth
            leftSection={<IconCalendarSearch size={16} stroke={1.8} />}
            disabled={!!blockedBy}
            onClick={onToggleFinder}
            aria-describedby={noTimeField ? finderLabelId : undefined}
          >
            {getFinderLabel(searching, !!appointment)}
          </Button>
          {blockedBy && <BlockerMessage blocker={blockedBy} />}
        </Stack>
      )}
    </>
  );
}

interface FinderZeroStateProps {
  readonly service: WithId<HealthcareService> | undefined;
  readonly blocker: SelectionBlocker | undefined;
  /** Whether the host's days on show are all gone. */
  readonly past: boolean;
}

/**
 * Prototype. What an always-open time search shows before it can search: what is still needed, naming a
 * provider as the usual way to fill in who.
 * @param props - The React props.
 * @returns The message.
 */
function FinderZeroState(props: FinderZeroStateProps): JSX.Element {
  const { service, blocker, past } = props;
  let message = 'Choose a visit type and a provider to see available times.';
  if (service && blocker?.severity === 'invalid') {
    message = blocker.message;
  } else if (service && blocker) {
    message = 'Choose a provider to see available times.';
  } else if (service && past) {
    message = 'These days have passed. Page the calendar forward to see available times.';
  }
  return (
    <Stack align="center" gap="xs" py="xl" px="md">
      <IconCalendarSearch size={32} stroke={1.4} color="var(--mantine-color-dimmed)" />
      <Text c="dimmed" ta="center">
        {message}
      </Text>
    </Stack>
  );
}

interface BlockerMessageProps {
  readonly blocker: SelectionBlocker;
}

/**
 * Why the finder cannot run, under the button that would have run it.
 *
 * Selections that cannot work are the user's to undo, so they are called out as
 * errors. A form that is merely unfinished is a prompt, and stays quiet.
 *
 * @param props - The React props.
 * @returns The blocker, styled by what it asks of the user.
 */
function BlockerMessage(props: BlockerMessageProps): JSX.Element {
  const { message, severity } = props.blocker;

  if (severity === 'incomplete') {
    return (
      <Text size="xs" c="dimmed">
        {message}
      </Text>
    );
  }

  return (
    <Group gap={6} wrap="nowrap">
      <IconAlertCircle size={16} stroke={1.8} color="var(--mantine-color-error)" style={{ flexShrink: 0 }} />
      <Text size="xs" c="var(--mantine-color-error)">
        {message}
      </Text>
    </Group>
  );
}

/** Flashes the chosen time's field as a pick lands in it. */
type FlashProps = Pick<TextInputProps, 'classNames' | 'onAnimationEnd'>;

interface TypedTime {
  /** A `YYYY-MM-DDTHH:MM` wall-clock value, read in the visit's timezone. */
  readonly dateTime: string;
  readonly durationMinutes: number | undefined;
}

interface ManualTimeValue extends TypedTime {
  /** Set while the length is being changed, in a field of its own: the length to go back to. */
  readonly durationResetTo: number | undefined;
  readonly onCustomizeDuration: () => void;
  readonly onResetDuration: () => void;
  readonly conflicts: readonly BookingConflict[];
  readonly onChange: (dateTime: string, durationMinutes: number | undefined) => void;
}

interface ManualTimeProps extends ManualTimeValue {
  /** IANA timezone the visit is held in. */
  readonly timezone: string | undefined;
  readonly disabled: boolean;
  readonly flash: FlashProps;
}

/**
 * A field prompting the user for a datetime, used to manually choose when an appointment
 * should be scheduled, with the visit's length beneath it. The length is rarely changed, so
 * it opens a field of its own to change it, which stays on show as part of the visit until
 * it is reset.
 * @param props - The React props.
 * @returns The fields, and what the time entered clashes with.
 */
function ManualTime(props: ManualTimeProps): JSX.Element {
  const {
    dateTime,
    durationMinutes,
    durationResetTo,
    onCustomizeDuration,
    onResetDuration,
    conflicts,
    onChange,
    timezone,
    disabled,
    flash,
  } = props;
  const customizingDuration = durationResetTo !== undefined;
  const resetLabel = customizingDuration ? `Reset to ${Math.round(durationResetTo)} min` : undefined;
  // The visit is held where it is held, not where the person booking it is sitting, and a
  // typed time is read there.
  const timezoneNote =
    !isViewerTimezone(timezone) && timezone ? `Times are ${formatTimezoneLabel(timezone)}.` : undefined;

  // Until the visit type gives it a length, there is nothing to show or change yet.
  const durationNote = !customizingDuration && durationMinutes !== undefined && (
    <>
      {Math.round(durationMinutes)} min visit
      {/* An anchor looks clickable whether or not it is, so a blocked form shows plain text. */}
      {!disabled && (
        <>
          {' · '}
          <Anchor
            component="button"
            type="button"
            fz="inherit"
            aria-label="Change duration"
            onClick={onCustomizeDuration}
          >
            Change
          </Anchor>
        </>
      )}
    </>
  );

  return (
    <>
      <TextInput
        {...flash}
        label="Date & Time"
        withAsterisk
        type={getNativeInputType('datetime-local')}
        value={dateTime}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value, durationMinutes)}
        // Mantine puts the description above the input by default.
        inputWrapperOrder={['label', 'input', 'description']}
        description={
          (durationNote || timezoneNote) && (
            <>
              {durationNote}
              {durationNote && timezoneNote && <br />}
              {timezoneNote}
            </>
          )
        }
      />

      {customizingDuration && (
        <NumberInput
          label="Custom duration (minutes)"
          min={1}
          step={5}
          allowDecimal={false}
          // Typed rather than stepped, as any length goes; the arrow keys still step it.
          hideControls
          disabled={disabled}
          // Only ever opened from its Change link, which it takes the place of.
          autoFocus
          // Selected as it opens, so typing replaces the length rather than adding to it.
          onFocus={(event) => event.currentTarget.select()}
          value={durationMinutes === undefined ? '' : Math.round(durationMinutes)}
          onChange={(value) => onChange(dateTime, typeof value === 'number' ? value : undefined)}
          rightSectionPointerEvents="all"
          rightSection={
            <Tooltip label={resetLabel} withArrow>
              <ActionIcon
                variant="subtle"
                color="gray"
                aria-label={resetLabel}
                disabled={disabled}
                onClick={onResetDuration}
              >
                <IconArrowBackUp size={16} stroke={1.8} />
              </ActionIcon>
            </Tooltip>
          }
        />
      )}

      {conflicts.map((conflict) => (
        <Text key={`${conflict.schedule}-${conflict.kind}`} size="xs" c="orange.8">
          {describeConflict(conflict)}
        </Text>
      ))}
    </>
  );
}

interface ChosenActorsProps {
  readonly id: string;
  /** Who the time is held on. */
  readonly actors: readonly SchedulingActorValue[];
}

/**
 * Who the chosen time holds, under the action that books it.
 * @param props - The React props.
 * @returns A line naming each actor.
 */
function ChosenActors(props: ChosenActorsProps): JSX.Element {
  const { id, actors } = props;

  return (
    <div id={id}>
      {actors.map((actor) => (
        <Text key={getReferenceString(actor)} size="xs" c="dimmed">
          {getActorTypeLabel(getActorType(actor))}: <ResourceName value={actor} link={false} inherit />
        </Text>
      ))}
    </div>
  );
}

interface LaterOccurrencesProps {
  /** The time chosen, which is the series' first occurrence when it repeats. */
  readonly appointment: Appointment;
  /** IANA timezone the visit is scheduled in. */
  readonly timezone?: string;
}

/**
 * Names the dates a series books after the one on show, which Book writes too.
 * @param props - The React props.
 * @returns The line, or null for a visit that does not repeat.
 */
function LaterOccurrences(props: LaterOccurrencesProps): JSX.Element | null {
  const { appointment, timezone } = props;
  const starts = getLaterOccurrenceStarts(appointment, timezone);
  if (starts.length === 0) {
    return null;
  }
  const formatDay = new Intl.DateTimeFormat(undefined, { timeZone: timezone, month: 'short', day: 'numeric' });
  return (
    <>
      <br />
      Also books {listAll.format(starts.map((start) => formatDay.format(start)))} at the same time.
    </>
  );
}

/**
 * Names what the submit button writes.
 * @param mode - What the proposal is for.
 * @param occurrenceCount - How many appointments a booking writes: one per occurrence of a series.
 * @returns The button's label.
 */
function getSubmitLabel(mode: AppointmentProposalMode, occurrenceCount: number): string {
  if (mode === 'reschedule') {
    return 'Reschedule appointment';
  }
  return occurrenceCount > 1 ? `Book ${occurrenceCount} appointments` : 'Book appointment';
}

/**
 * Names what the action does next.
 * @param searching - Whether the time search is open.
 * @param chosen - Whether a time has been picked.
 * @returns The button's label.
 */
function getFinderLabel(searching: boolean, chosen: boolean): string {
  if (searching) {
    return 'Close time finder';
  }
  return chosen ? 'Change time' : 'Find a time';
}

interface BuildBookingOptions {
  /** The time that was chosen, as `$find` offered it. */
  readonly proposal: Appointment;
  readonly patient: WithId<Patient>;
  /** The site it is held at: the facility, not the room. */
  readonly site: WithId<Location> | undefined;
  /** The codes and attestation given. */
  readonly values: BookingRequirementValues;
  /** The notes, as typed. */
  readonly comment: string;
  /** What the visit type requires, from its eligibility codes. */
  readonly requirements: ReadonlySet<SchedulingRequirement>;
  /** Extensions the host asked to be carried on the appointment. */
  readonly extensions: readonly Extension[] | undefined;
}

/**
 * Puts the patient, the site, anything the visit type required, the notes, and whatever
 * the host wants carried onto the proposal that will be booked.
 *
 * Records a value only where the visit type asked for one: a field nobody was shown holds
 * whatever it was left at, and writing that would put an answer on the booking that was
 * never given.
 *
 * @param options - The proposal, and everything to record on it.
 * @returns The appointment to book.
 */
function buildBooking(options: BuildBookingOptions): Appointment {
  const { proposal, patient, site, values, comment, requirements, extensions } = options;
  const patientReference = getReferenceString(patient);
  const procedure = requirements.has(REQUIRES_PROCEDURE_CODE) ? values.procedure : [];
  const diagnosis = requirements.has(REQUIRES_DIAGNOSIS_CODE) ? values.diagnosis : [];
  const serviceType = [...(proposal.serviceType ?? []), ...procedure];
  const reasonCode = [...(proposal.reasonCode ?? []), ...diagnosis];
  const extension = [
    ...(proposal.extension ?? []),
    ...(requirements.has(REQUIRES_MEDICAL_NECESSITY_CODE)
      ? [{ url: SchedulingMedicalNecessityURI, valueBoolean: values.medicalNecessity }]
      : []),
    ...(extensions ?? []),
  ];
  const supportingInformation = site
    ? [...(proposal.supportingInformation ?? []), toAppointmentSiteReference(site)]
    : undefined;
  // FHIR has no empty strings, so blank notes are left off.
  const trimmedComment = comment.trim();

  return {
    ...proposal,
    created: new Date().toISOString(),
    participant: [
      // A proposal knows nothing about patients, but a host may have put one on
      // the appointment it handed over, and naming them twice books them twice.
      ...proposal.participant.filter((participant) => participant.actor?.reference !== patientReference),
      { actor: createReference(patient), required: 'required', status: 'needs-action' },
    ],
    ...(serviceType.length > 0 && { serviceType }),
    ...(reasonCode.length > 0 && { reasonCode }),
    ...(extension.length > 0 && { extension }),
    ...(supportingInformation && { supportingInformation }),
    ...(trimmedComment && { comment: trimmedComment }),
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
 * The line above "Search more options": how much of the search has been run.
 * @param searched - How many ways of holding the visit have been searched.
 * @param total - How many there are in all.
 * @returns The line to show.
 */
function getSearchedOptionsHint(searched: number, total: number): string {
  return `Showing times for ${searched} of ${total} ways of holding this visit.`;
}

function formatMonth(month: Date): string {
  return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(month);
}

/**
 * Writes an instant as the day and time it falls on at the site, not on the
 * booker's own clock.
 *
 * @param value - The chosen start time.
 * @param timezone - IANA timezone the visit is scheduled in.
 * @returns The time to display.
 */
function formatZonedDateTime(value: Date, timezone: string | undefined): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: isViewerTimezone(timezone) ? undefined : 'shortGeneric',
  }).format(value);
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TextInputProps } from '@mantine/core';
import {
  ActionIcon,
  Alert,
  Anchor,
  Box,
  Button,
  Divider,
  Loader,
  NumberInput,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core';
import type { SchedulingRequirement, WithId } from '@medplum/core';
import {
  createReference,
  getAppointmentSite,
  getDisplayString,
  getReferenceString,
  getSchedulingRequirements,
  isResource,
  normalizeErrorString,
  normalizeOperationOutcome,
  REQUIRES_DIAGNOSIS_CODE,
  REQUIRES_MEDICAL_NECESSITY_CODE,
  REQUIRES_PROCEDURE_CODE,
  SCHEDULING_UNAVAILABLE_REASON_SYSTEM,
  SchedulingMedicalNecessityURI,
  TIME_UNAVAILABLE_CODE,
  toAppointmentSiteReference,
} from '@medplum/core';
import type { Appointment, Extension, Location, OperationOutcomeIssue, Patient, Reference } from '@medplum/fhirtypes';
import { CalendarDateInput, ResourceName } from '@medplum/react';
import { useMedplum } from '@medplum/react-hooks';
import { IconArrowBackUp, IconCalendarSearch } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SchedulingActorValue } from '../actors';
import { getActorType, getActorTypeLabel } from '../actors';
import { BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA } from '../constants';
import { useChanged } from '../hooks/useChanged';
import { MonthPickerButton } from '../MonthPickerButton/MonthPickerButton';
import { ServiceFacilityInput } from '../ServiceFacilityInput';
import { formatTimezoneLabel, getFormatter, isViewerTimezone } from '../timezones';
import { TourTarget } from '../TourTarget';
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
import type { SelectionBlocker } from './AppointmentFinder.schedules';
import { getDurationMinutes, getLaterOccurrenceStarts, getNativeInputType } from './AppointmentFinder.times';
import { AppointmentNotesInput } from './AppointmentNotesInput';
import { AppointmentPatientInput } from './AppointmentPatientInput';
import { AppointmentServiceSelect } from './AppointmentServiceSelect';
import { BookingRequirementFields } from './BookingRequirementFields';
import type { BookingConflict } from './findConflicts';
import { describeConflict } from './findConflicts';
import type { BookingDraft, TypedTime } from './useBookingDraft';
import type { ManualTimeOverride } from './useManualTimeOverride';
import { describeManualTimeOverride } from './useManualTimeOverride';

// No month-wide scan exists, so every day is offered and the search answers.
const NO_MARKED_DATES: Date[] = [];

const SEARCH_RANGE_PASSED_BLOCKER: SelectionBlocker = {
  message: 'These days have passed. Move to later days to see available times.',
  severity: 'incomplete',
};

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
  /**
   * The booking the form shows and answers, from `useBookingDraft`. The host holds it, so
   * it can read and answer the same booking elsewhere, such as on a calendar beside the form.
   */
  readonly draft: BookingDraft;
  /** Pre-fills who the visit is for, for a host launching from a patient's chart. */
  readonly defaultPatient?: WithId<Patient>;
  /**
   * The `Identifier.system` a project issues medical record numbers under.
   *
   * Only needed where identifiers carry no `type`. Which identifier is the
   * medical record number is a project's own convention, and there is nothing on
   * an untyped one to recognise it by.
   */
  readonly mrnSystem?: string;
  /**
   * Called with the offered appointment the pointer or keyboard focus last moved onto, and with
   * `undefined` on any leave or blur, or once that appointment goes.
   */
  readonly onHoverAppointment?: (appointment: Appointment | undefined) => void;
  /**
   * An offered appointment to mark among the times, such as the one under the pointer on a host's
   * calendar. Matched by value. The picked appointment shows as picked instead.
   */
  readonly highlightedAppointment?: Appointment;
  /**
   * A button under the times moving the days a draft's `searchRange` covers on to the ones after
   * them, such as by paging a calendar beside the form.
   */
  readonly nextRange?: NextRangeButton;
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
  /** What the host says about the submit, such as where a visit moves from and to. Shown above the submit button. */
  readonly summary?: ReactNode;
  /**
   * Controls of the host's own, such as the way back to where the form was opened from.
   * Listed under the submit button.
   */
  readonly children?: ReactNode;
}

/** A button paging the days the time search covers. */
export interface NextRangeButton {
  /** What the button reads, such as "Next week". */
  readonly label: string;
  readonly onClick: () => void;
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
  // Remounted on a reset, which is how the form's own answers clear with the draft's.
  return <DraftForm key={props.draft.resetCount} {...props} />;
}

/**
 * The form over a draft, asking what the draft does not hold: the patient, the visit type's
 * requirements, and the notes.
 * @param props - The React props.
 * @returns The form.
 */
function DraftForm(props: AppointmentProposalFormProps): JSX.Element {
  const medplum = useMedplum();
  const {
    draft,
    defaultPatient,
    mrnSystem,
    onHoverAppointment,
    highlightedAppointment,
    nextRange,
    onDirtyChange,
    onChangeProposal,
    procedureBinding = DEFAULT_PROCEDURE_VALUE_SET,
    diagnosisBinding = DEFAULT_DIAGNOSIS_VALUE_SET,
    commentMaxLength,
    onSubmit,
    appointmentExtensions,
    summary,
    children,
  } = props;

  const [patient, setPatient] = useState<WithId<Patient> | undefined>(defaultPatient);
  const [requirementValues, setRequirementValues] = useState<BookingRequirementValues>(EMPTY_REQUIREMENT_VALUES);
  const [comment, setComment] = useState('');
  const [writing, setWriting] = useState(false);
  const [written, setWritten] = useState(false);
  const [writeError, setWriteError] = useState<unknown>(undefined);
  const [refusedChoice, setRefusedChoice] = useState<Appointment | undefined>(undefined);
  const [initial] = useState({ patient });

  const timeRefused = refusedChoice !== undefined && draft.chosen === refusedChoice;

  // A new pick or proposal can be written again. The draft counts them because it cannot set
  // the form's own state.
  const pickedAgain = useChanged(draft.pickCount);
  const proposedAgain = useChanged(draft.proposalCount);
  if (pickedAgain || proposedAgain) {
    setWritten(false);
  }

  // Answers to the old visit type's requirements go with it, whoever changed it.
  const serviceChanged = useChanged(draft.service);
  if (serviceChanged) {
    setRequirementValues(EMPTY_REQUIREMENT_VALUES);
  }

  const [facilityKey, chooseServiceFacility] = useFieldKey(draft.serviceFacility, draft.setServiceFacility);
  const [serviceKey, chooseService] = useFieldKey(draft.service, draft.setService);
  const [actorsKey, chooseResources] = useFieldKey(draft.selections, draft.setSelections);

  // Only a booking writes the patient, the visit type's codes, and the notes, so only a booking
  // asks for them: `$reschedule` takes a time and the schedules to hold it on.
  const takesDetails = draft.mode === 'book';

  // Each field is asked for on its own, by a visit type whose eligibility names it.
  const requirements = useMemo(() => getSchedulingRequirements(draft.service), [draft.service]);
  const detailsOutstanding = takesDetails && (!patient || !hasRequiredValues(requirementValues, requirements));

  const searchBlocker = getSearchBlocker(draft);
  const nextRangeButton = nextRange && (
    <Button variant="outline" onClick={nextRange.onClick}>
      {nextRange.label}
    </Button>
  );

  // The first window is back and nothing is holding the search up, so what it found —
  // even if that is nothing — is what is on screen.
  const settled = !draft.search.loadingFirstDays && !draft.search.findRequestError && !draft.search.windowError;

  // The times scroll apart from the form, so days picked from the calendar above them or the
  // host's would otherwise land wherever "Show more days" left the column. Keyed on the
  // picked start's identity, which every pick replaces, even of the same day, and paging
  // further does not. Before paint, so the new days never flash at the old position.
  const resultsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (resultsRef.current) {
      resultsRef.current.scrollTop = 0;
    }
  }, [draft.search.selectedDayRange.start]);

  const chosenActorsId = useId();

  useEffect(() => {
    onChangeProposal?.(draft.chosen);
  }, [draft.chosen, onChangeProposal]);
  // Read at unmount, so a host passing a new callback each render isn't told `undefined` each time.
  const latestOnChangeProposal = useRef(onChangeProposal);
  useEffect(() => {
    latestOnChangeProposal.current = onChangeProposal;
  }, [onChangeProposal]);
  useEffect(() => () => latestOnChangeProposal.current?.(undefined), []);

  const dirty =
    draft.dirty || patient !== initial.patient || requirementValues !== EMPTY_REQUIREMENT_VALUES || comment !== '';
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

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
   * @param chosenSite - The service facility chosen in the form.
   * @returns The proposal, with the new site among its `supportingInformation`.
   */
  async function withChangedSite(
    proposal: Appointment,
    chosenSite: Reference<Location> | WithId<Location>
  ): Promise<Appointment> {
    const onFile = draft.ignoreAppointment && getAppointmentSite(draft.ignoreAppointment);
    if (getReferenceString(chosenSite) === onFile?.reference) {
      return proposal;
    }
    const site = isResource(chosenSite) ? chosenSite : await medplum.readReference(chosenSite);
    return {
      ...proposal,
      supportingInformation: [...(proposal.supportingInformation ?? []), toAppointmentSiteReference(site)],
    };
  }

  function refreshTimes(): void {
    setWriteError(undefined);
    setRefusedChoice(undefined);
    draft.refresh();
  }

  async function handleSubmit(): Promise<void> {
    const { chosen, serviceFacility, manual } = draft;
    if (!chosen || !serviceFacility || detailsOutstanding) {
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
        const site = isResource(serviceFacility) ? serviceFacility : await medplum.readReference(serviceFacility);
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
        await onSubmit(await withChangedSite(chosen, serviceFacility), { manual });
      }
      setWritten(true);
    } catch (error) {
      // Left on screen with every answer still filled in: a refusal is usually
      // somebody else taking the time, and the next attempt is one field away.
      setWriteError(error);
      setRefusedChoice(getTimeRefusal(error) ? chosen : undefined);
    } finally {
      setWriting(false);
    }
  }

  return (
    <div className={classes.layout}>
      <Stack className={classes.form} gap="sm">
        <TourTarget id="booking-facility-and-visit-type">
          <ServiceFacilityInput
            key={facilityKey}
            label="Service facility"
            placeholder="Choose a service facility"
            searchCriteria={BOOKABLE_SERVICE_FACILITY_SEARCH_CRITERIA}
            defaultValue={draft.serviceFacility}
            onChange={chooseServiceFacility}
            required
          />

          {draft.fixedService && draft.service ? (
            <TextInput
              label="Visit type"
              readOnly
              disabled
              value={getDisplayString(draft.service)}
              // Mantine puts the description above the input by default.
              inputWrapperOrder={['label', 'input', 'description']}
              description="Changing the visit type needs a new booking."
            />
          ) : (
            <AppointmentServiceSelect
              key={serviceKey}
              serviceFacility={draft.serviceFacility}
              defaultValue={draft.service}
              onChange={chooseService}
              required
              disabled={!draft.serviceFacility}
            />
          )}
        </TourTarget>

        {takesDetails && (
          <TourTarget id="booking-patient">
            <AppointmentPatientInput
              defaultValue={defaultPatient}
              mrnSystem={mrnSystem}
              required
              onChange={choosePatient}
            />
          </TourTarget>
        )}

        <AppointmentActorSelections
          key={`actors-${actorsKey}`}
          value={draft.selections}
          service={draft.service}
          serviceFacility={draft.serviceFacility}
          disabled={!draft.service || !draft.serviceFacility}
          errors={draft.actorErrors}
          onChange={chooseResources}
        />

        {draft.offersRecurring && (
          <TourTarget id="booking-repeat">
            <Select
              label="Repeat"
              data={OCCURRENCE_OPTIONS}
              allowDeselect={false}
              value={draft.occurrenceCount.toString()}
              onChange={(value) => draft.setOccurrenceCount(Number(value ?? 1))}
            />
          </TourTarget>
        )}

        <ChosenTime
          appointment={draft.chosen}
          timezone={draft.timezone}
          blockedBy={draft.blockedBy}
          // Only a pick flashes. Typing keeps the key, so the field isn't remounted out from
          // under the cursor.
          flashKey={draft.pickCount}
          manualTime={
            draft.offersManualTime
              ? {
                  dateTime: draft.effectiveDateTime,
                  durationMinutes: draft.effectiveDurationMinutes,
                  durationResetTo: draft.durationResetTo,
                  onCustomizeDuration: draft.customizeDuration,
                  onResetDuration: draft.resetDuration,
                  conflicts: draft.conflicts,
                  manualTimeOverride: draft.manualTimeOverride,
                  onChange: draft.enterManualTime,
                }
              : undefined
          }
        />

        {takesDetails && (
          <TourTarget id="booking-notes">
            <AppointmentNotesInput
              value={comment}
              maxLength={commentMaxLength}
              onChange={(value) => {
                setComment(value);
                setWritten(false);
              }}
            />
          </TourTarget>
        )}

        {/* Each field is shown only for a visit type whose eligibility asks for it. */}
        {takesDetails && draft.service && requirements.size > 0 && (
          <TourTarget id="booking-requirement-fields">
            <BookingRequirementFields
              key={draft.service.id}
              requirements={requirements}
              values={requirementValues}
              procedureBinding={procedureBinding}
              diagnosisBinding={diagnosisBinding}
              onChange={chooseRequirementValues}
            />
          </TourTarget>
        )}

        <Stack gap="sm" className={classes.controls}>
          <Divider />
          {summary}
          {/* A refused time's alert goes once another time is picked: it was about that one. */}
          {writeError !== undefined && (refusedChoice === undefined || timeRefused) && (
            <Alert color="red">
              {timeRefused ? (
                <Stack gap="xs" align="flex-start">
                  <Text size="sm">{getTimeRefusal(writeError)?.details?.text ?? normalizeErrorString(writeError)}</Text>
                  <Text size="sm">Refresh to see the latest availability, then pick another time.</Text>
                  <Button size="xs" variant="white" color="red" onClick={refreshTimes}>
                    Refresh times
                  </Button>
                </Stack>
              ) : (
                normalizeErrorString(writeError)
              )}
            </Alert>
          )}
          <Stack gap={4}>
            <Button
              fullWidth
              disabled={!draft.chosen || written || detailsOutstanding || timeRefused}
              loading={writing}
              onClick={handleSubmit}
              aria-describedby={draft.chosenActors.length > 0 ? chosenActorsId : undefined}
            >
              {getSubmitLabel(draft.mode, draft.effectiveOccurrenceCount)}
            </Button>
            {/* Read off the proposal, as the search may be what settled who holds it. */}
            {draft.chosenActors.length > 0 && <ChosenActors id={chosenActorsId} actors={draft.chosenActors} />}
          </Stack>
          {children}
        </Stack>
      </Stack>

      {searchBlocker && (
        <FinderPanel>
          <FinderZeroState blocker={searchBlocker} />
          {searchBlocker === SEARCH_RANGE_PASSED_BLOCKER && nextRangeButton}
        </FinderPanel>
      )}
      {!searchBlocker && (
        <FinderPanel>
          <Stack ref={resultsRef} className={classes.resultsList} gap="xl">
            {!draft.search.searchRangeCoverage && (
              <Box className={classes.monthPicker}>
                <CalendarDateInput
                  availableDates={NO_MARKED_DATES}
                  allowUnavailableDates
                  earliestDate={new Date()}
                  month={draft.month}
                  range={draft.search.selectedDayRange}
                  onChangeMonth={draft.setMonth}
                  onClick={draft.search.chooseDayRange}
                  onSelectRange={draft.search.chooseDayRange}
                  monthLabel={
                    <MonthPickerButton
                      label={
                        <Text component="span" fz="md" fw={800}>
                          {formatMonth(draft.month ?? new Date())}
                        </Text>
                      }
                      date={draft.month ?? new Date()}
                      minDate={new Date()}
                      onChange={draft.setMonth}
                    />
                  }
                />
                {draft.search.windowError && (
                  <Alert color="yellow" mt={4}>
                    {draft.search.windowError}
                  </Alert>
                )}
                <Divider mt="sm" />
              </Box>
            )}
            {draft.search.loadingFirstDays && <Loader size="sm" />}
            {draft.search.findRequestError && (
              <Alert color="red">{normalizeErrorString(draft.search.findRequestError)}</Alert>
            )}
            {!draft.search.loadingFirstDays && draft.search.hasTimes && (
              <Stack gap="xl">
                {draft.search.timeResultsByDay.map((day) => (
                  <AppointmentDayTimes
                    key={day.key}
                    date={day.date}
                    groups={day.groups}
                    timezone={draft.timezone}
                    // A typed time is written as typed, even when the search offers the same one.
                    selected={draft.picked}
                    onSelectAppointment={draft.pick}
                    onHoverAppointment={onHoverAppointment}
                    highlighted={highlightedAppointment}
                  />
                ))}
              </Stack>
            )}
            {settled && (
              <>
                {!draft.search.hasTimes && (
                  <Text c="dimmed" ta="center">
                    {draft.search.hasMoreCombinations
                      ? 'No times yet for the options searched so far.'
                      : 'No times are available for this selection.'}
                  </Text>
                )}
                {draft.search.hasMoreCombinations && (
                  <Stack gap={4}>
                    <Text size="xs" c="dimmed" ta="center">
                      {getSearchedOptionsHint(
                        draft.search.searchedCombinationCount,
                        draft.search.totalCombinationCount
                      )}
                    </Text>
                    <Button variant="subtle" onClick={draft.search.searchMoreCombinations}>
                      Search more options
                    </Button>
                  </Stack>
                )}
                {draft.search.searchRangeCoverage === 'start' && (
                  <Text size="xs" c="dimmed" ta="center">
                    Times are searched through {formatDay(draft.search.selectedDayRange.end)}.
                  </Text>
                )}
                {draft.search.searchRangeCoverage ? (
                  nextRangeButton
                ) : (
                  // No signal for how far ahead there's anything to find, so this has no end state.
                  <Button variant="outline" loading={draft.search.loadingMoreDays} onClick={draft.search.showMoreDays}>
                    Show more days
                  </Button>
                )}
              </>
            )}
          </Stack>
        </FinderPanel>
      )}
    </div>
  );
}

/**
 * Keys an uncontrolled field, which reads its value only at mount, on the draft value it shows:
 * the key moves whenever that value changes other than through the field, such as a site dropping
 * the visit type or a host answering, so the field remounts to show it.
 *
 * Eventually we should make `ServiceFacilityInput`, `AppointmentServiceSelect` and
 * `AppointmentActorSelections` controlled and remove this (tracked in #11678).
 * @param value - The draft's value.
 * @param onChange - The draft's action setting it.
 * @returns The key, and the change handler to give the field.
 */
function useFieldKey<T, R extends T>(value: T, onChange: (value: R) => void): [number, (value: R) => void] {
  const [shown, setShown] = useState(value);
  const [key, setKey] = useState(0);
  if (!Object.is(shown, value)) {
    setShown(value);
    setKey((current) => current + 1);
  }
  const change = useCallback(
    (next: R): void => {
      setShown(next);
      onChange(next);
    },
    [onChange]
  );
  return [key, change];
}

interface ChosenTimeProps {
  readonly appointment: Appointment | undefined;
  /** IANA timezone the visit is held in. */
  readonly timezone: string | undefined;
  /** What is still owed before a time can be searched for, if anything. */
  readonly blockedBy: SelectionBlocker | undefined;
  /** Changing this flashes the chosen time; at 0, the time is shown without a flash. */
  readonly flashKey: number;
  /** The time and length as typed, when the user may type them; the time is read-only otherwise. */
  readonly manualTime?: ManualTimeValue;
}

/**
 * The chosen time.
 *
 * Editable when the user may type a time of their own, and then always on show: a time
 * picked from the search fills it, and changing it makes a typed time.
 *
 * @param props - The React props.
 * @returns The chosen time, once there is one or it can be typed.
 */
function ChosenTime(props: ChosenTimeProps): JSX.Element {
  const { appointment, timezone, blockedBy, flashKey, manualTime } = props;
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

  return (
    <>
      {manualTime && (
        <TourTarget id="booking-date-time">
          <ManualTime
            // Remounted on each change, so the flash replays even when the field was already showing.
            key={flashKey}
            {...manualTime}
            flash={flash}
            timezone={timezone}
            disabled={!!blockedBy}
          />
        </TourTarget>
      )}
      {!manualTime && appointment?.start && (
        <TourTarget id="booking-date-time">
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
        </TourTarget>
      )}
    </>
  );
}

interface FinderPanelProps {
  readonly children: ReactNode;
}

/**
 * The column the time search takes beside the form, under its heading.
 * @param props - The React props.
 * @returns The column.
 */
function FinderPanel(props: FinderPanelProps): JSX.Element {
  return (
    <Stack className={classes.results} gap={0}>
      <Title order={5} size="h4">
        Select a time
      </Title>
      <Divider mt="sm" />
      {props.children}
    </Stack>
  );
}

interface FinderZeroStateProps {
  readonly blocker: SelectionBlocker;
}

/**
 * What the time search shows in place of times while there is nothing it can search.
 * @param props - The React props.
 * @returns What the search is waiting on.
 */
function FinderZeroState(props: FinderZeroStateProps): JSX.Element {
  const { message, severity } = props.blocker;
  return (
    <Stack align="center" gap="xs" py="xl" px="md">
      <IconCalendarSearch size={32} stroke={1.4} color="var(--mantine-color-dimmed)" />
      <Text c={severity === 'invalid' ? 'var(--mantine-color-error)' : 'dimmed'} ta="center">
        {message}
      </Text>
    </Stack>
  );
}

/** Flashes the chosen time's field as a pick lands in it. */
type FlashProps = Pick<TextInputProps, 'classNames' | 'onAnimationEnd'>;

interface ManualTimeValue extends TypedTime {
  /** Set while the length is being changed, in a field of its own: the length to go back to. */
  readonly durationResetTo: number | undefined;
  readonly onCustomizeDuration: () => void;
  readonly onResetDuration: () => void;
  readonly conflicts: readonly BookingConflict[];
  /** Why booking the manually entered time overrides the scheduling rules, if it does. */
  readonly manualTimeOverride: ManualTimeOverride | undefined;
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
    manualTimeOverride,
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

      {manualTimeOverride && (
        <Text size="xs" c="orange.8">
          {describeManualTimeOverride(manualTimeOverride)}
        </Text>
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

interface BuildBookingOptions {
  /** The time that was chosen, as `$find` offered it. */
  readonly proposal: Appointment;
  readonly patient: WithId<Patient>;
  /** The site it is held at: the facility, not the room. */
  readonly site: WithId<Location>;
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
  const supportingInformation = [...(proposal.supportingInformation ?? []), toAppointmentSiteReference(site)];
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
    supportingInformation,
    ...(trimmedComment && { comment: trimmedComment }),
  };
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

/**
 * @param draft - The draft whose search is shown.
 * @returns What holds the search up, if anything.
 */
function getSearchBlocker(draft: BookingDraft): SelectionBlocker | undefined {
  if (draft.blockedBy) {
    return draft.blockedBy;
  }
  return draft.search.searchRangeCoverage === 'passed' ? SEARCH_RANGE_PASSED_BLOCKER : undefined;
}

function formatDay(day: Date): string {
  return getFormatter({ weekday: 'short', month: 'short', day: 'numeric' }).format(day);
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

/**
 * Finds the issue saying the time a write asked for is unavailable, so that another time is
 * what's needed rather than another try.
 *
 * @param error - What the write threw.
 * @returns The issue for a time taken, blocked off, or off the schedule.
 */
function getTimeRefusal(error: unknown): OperationOutcomeIssue | undefined {
  return normalizeOperationOutcome(error).issue.find((issue) =>
    issue.details?.coding?.some(
      (coding) => coding.system === SCHEDULING_UNAVAILABLE_REASON_SYSTEM && coding.code === TIME_UNAVAILABLE_CODE
    )
  );
}

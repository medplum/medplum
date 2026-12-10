// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import { Alert, Anchor, Box, Divider, getThemeColor, Stack, Tabs, Text, useMantineTheme } from '@mantine/core';
import type { WithId } from '@medplum/core';
import {
  extractServiceTypeReferences,
  getReferenceString,
  isDefined,
  isResourceWithId,
  normalizeErrorString,
  normalizeOperationOutcome,
} from '@medplum/core';
import type {
  Appointment,
  Extension,
  HealthcareService,
  Location,
  OperationOutcome,
  Reference,
  Resource,
  Slot,
} from '@medplum/fhirtypes';
import { useMedplum, useResourceModified } from '@medplum/react-hooks';
import cx from 'clsx';
import type { CSSProperties, JSX, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BookableActorType } from '../actors';
import { BOOKABLE_ACTOR_TYPES } from '../actors';
import type { AppointmentBooking } from '../AppointmentFinder/AppointmentBookingForm';
import type { ScheduleCandidate } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getCandidateDisplay, searchScheduleCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { AppointmentWrite } from '../AppointmentFinder/AppointmentFinder.writes';
import type { AppointmentReschedule } from '../AppointmentFinder/AppointmentRescheduleForm';
import { filterBookedSlots } from '../CalendarBase/CalendarBase.utils';
import { getServiceColor } from '../colors';
import { DiscardChangesModal } from '../ConfirmModal/DiscardChangesModal';
import { useSchedulingResources } from '../hooks/useSchedulingResources';
import type { CalendarHandle, MultiCalendarSource } from '../MultiCalendar/MultiCalendar';
import type { CalendarRangeInfo, CalendarSelection, DateTimeRange } from '../types';
import { AppointmentDetails } from './AppointmentDetails/AppointmentDetails';
import { BlockPane } from './BlockPane';
import { BookingPane } from './BookingPane';
import { CalendarControlActive, CalendarControlProvider, useCalendarControls } from './CalendarControl';
import type { CalendarFilterSite } from './CalendarFilters';
import { CalendarFilters } from './CalendarFilters';
import type { ServiceTypeLegendItem } from './CalendarLegend';
import { CalendarLegend } from './CalendarLegend';
import type { CalendarsPanelItem } from './CalendarsPanel/CalendarsPanel';
import { CalendarsPanel } from './CalendarsPanel/CalendarsPanel';
import { CalendarTimezoneNotice } from './CalendarTimezoneNotice';
import { PaneHeader } from './PaneHeader';
import { ReschedulePane } from './ReschedulePane';
import classes from './SchedulingWorkspace.module.css';
import {
  filterSlotsByDrawnAppointments,
  getCalendarTimezones,
  getCheckedCandidates,
  getFormCandidates,
  getSearchRange,
  groupAppointmentsByService,
  matchesCalendarFilters,
} from './SchedulingWorkspace.utils';
import { SlotDetails } from './SlotDetails';
import { useBookingPaneGuard } from './useBookingPaneGuard';
import { useCalendarFilters } from './useCalendarFilters';
import { WorkspaceCalendar } from './WorkspaceCalendar';

type CandidatesByActorType = Readonly<Record<BookableActorType, ScheduleCandidate[]>>;

interface FoundCandidates {
  /** What was searched for: the service facilities and visit types, as `searchKey` joins them. */
  readonly searchKey: string;
  readonly candidates: CandidatesByActorType;
}

type DeselectedIdsByActorType = Readonly<Record<BookableActorType, ReadonlySet<string>>>;

const NO_CANDIDATES: CandidatesByActorType = { Practitioner: [], Location: [], Device: [] };

const NO_SERVICES: ReadonlyMap<string, HealthcareService | undefined> = new Map();

const NONE_DESELECTED: DeselectedIdsByActorType = {
  Practitioner: new Set(),
  Location: new Set(),
  Device: new Set(),
};

type BookingPaneTab = 'appointment' | 'block';

/** What the pane beside the calendar shows. It shows one thing at a time, so opening one closes the others. */
type PaneMode =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'booking';
      readonly tab: BookingPaneTab;
      /** The time clicked to open the pane, for its tabs to start on. */
      readonly openedOn?: CalendarSelection;
    }
  | { readonly kind: 'appointment'; readonly appointment: WithId<Appointment> }
  /** Moving the appointment, in the booking pane's place. */
  | { readonly kind: 'reschedule'; readonly appointment: WithId<Appointment> }
  | {
      readonly kind: 'slot';
      readonly slot: WithId<Slot>;
      /** The Slots of a block just written, one per calendar, the others listed beside `slot`. */
      readonly newBlockSlots?: readonly WithId<Slot>[];
    };

const NO_PANE: PaneMode = { kind: 'none' };

const RESOURCE_OPTIONS = {
  // "free" Slots are left out: they are easy to misinterpret as being the _only_
  // bookable times. "entered-in-error" status slots are also not shown here.
  slotStatuses: ['busy', 'busy-unavailable', 'busy-tentative'],
  // Cancelled and entered-in-error appointments are not displayed here.
  appointmentStatuses: ['proposed', 'pending', 'booked', 'arrived', 'fulfilled', 'noshow', 'checked-in', 'waitlist'],
} as const;

export interface SchedulingWorkspaceProps {
  readonly className?: string;
  /**
   * The workspace's background: behind the calendars, the calendar and the pane beside it. Pass the
   * host page's color to sit the workspace flush on the page. A theme color such as `gray.0`, or any
   * CSS color. Defaults to the body color.
   */
  readonly backgroundColor?: MantineColor;
  /** The ValueSet the procedure code field binds to. Defaults to full CPT valueset. */
  readonly procedureBinding?: string;
  /** The ValueSet the diagnosis code field binds to. Defaults to full ICD-10-CM valueset. */
  readonly diagnosisBinding?: string;
  /** See {@link AppointmentProposalFormProps.mrnSystem}. */
  readonly mrnSystem?: string;
  /**
   * The most characters an appointment's notes may hold, when booking and when editing. See
   * {@link AppointmentProposalFormProps.commentMaxLength}.
   */
  readonly appointmentCommentMaxLength?: number;
  readonly onBooked?: (booking: AppointmentBooking) => void | Promise<void>;
  /** Called with the Slots written when time is blocked from the pane's Block Time tab. */
  readonly onBlocked?: (slots: WithId<Slot>[]) => void | Promise<void>;
  readonly onCancelled?: (appointment: WithId<Appointment>) => void | Promise<void>;
  /** Called with what `$confirm` wrote, after a pending appointment is confirmed from its details. */
  readonly onConfirmed?: (confirmation: AppointmentWrite) => void | Promise<void>;
  readonly onRescheduled?: (reschedule: AppointmentReschedule) => void | Promise<void>;
  /** Called with the appointment as written, after its visit type's codes are edited. */
  readonly onUpdated?: (appointment: WithId<Appointment>) => void | Promise<void>;
  /**
   * Overrides the value set the appointment detail view offers cancellation reasons
   * from, for a host coding them against its own terminology.
   */
  readonly appointmentCancellationReasonValueSet?: string;
  /**
   * Lets booking and rescheduling take a typed time and length, placing a visit the scheduling
   * rules would refuse: over occupied or blocked time, past the configured capacity,
   * or at a time or length the visit type does not offer.
   *
   * Passing it draws the fields; it enforces nothing. Which users get it is the host
   * application's responsibility.
   *
   * Such a booking is sent as a transaction, so the appointment and its Slots commit
   * together on projects with the `transaction-bundles` feature enabled. Without it they
   * are applied as a plain batch, where an appointment that failed to write would leave
   * Slots holding no visit. Manual rescheduling writes Slot by Slot instead: old Slots the
   * user cannot delete stay behind as blocked time after the move.
   * @see https://www.medplum.com/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions
   */
  readonly canBypassSchedulingRules?: boolean;
  /**
   * Extensions to put on every appointment booked from this workspace. See
   * {@link AppointmentProposalFormProps.appointmentExtensions}.
   */
  readonly appointmentExtensions?: readonly Extension[];
  /**
   * The site the Service facility filter starts on, e.g. the facility the host launched
   * scheduling from. The user can still change it. Without one, no calendars are shown
   * until the user chooses a site. Read once on mount; key the workspace to start it
   * over on another site.
   */
  readonly defaultServiceFacility?: WithId<Location> | (Reference<Location> & { reference: string });
}

/**
 * A data-coordination component pairing `CalendarsPanel` with {@link MultiCalendar}.
 *
 * - Draws each appointment once, however many of the calendars on show it is held on,
 *   in the color of its service type: the one its HealthcareService names, or else one
 *   picked by hashing the HealthcareService's reference. A service type's appointments are
 *   drawn once its HealthcareService has been read, so none is repainted as it arrives;
 *   until then, the Slots they hold show as blocked time. A legend below the calendar keys those colors.
 * - Books beside the calendar: {@link AppointmentBookingForm} opens in a pane on the right,
 *   with the filters pane on the left closed; a toggle at each end of the calendar's toolbar
 *   opens either, and opening one closes the other. The form's time search covers the days the
 *   calendar shows, and a button under the times pages the calendar on. Clicking the grid
 *   picks the offered time it falls in, or opens the pane on the time clicked when it is closed.
 *   Closing the pane asks first when the form holds answers, then clears all but the site.
 *   The form writes the booking and announces what it wrote, which is what puts the
 *   new appointment on the calendar beside it — a host supplies no data for any of it.
 *   What was written is reported through `onBooked`, for a host that wants to say so.
 *   The new appointment then opens in the pane, selected on the calendar, which pages
 *   to its day.
 * - Blocks time from the calendar: the same pane has a Block Time tab, writing a `busy` Slot
 *   over the time clicked or typed on each calendar the user names, reported through `onBlocked`. The new
 *   blocked time then opens in the pane, on a calendar shown where it can, with the other
 *   calendars it blocks listed beside it, and the calendar pages to its day.
 * - Shows what is booked: clicking an appointment opens `AppointmentDetails` in the
 *   same pane the booking form uses, describing the visit and offering to cancel or
 *   reschedule it, or to confirm one still pending.
 * - Moves a visit in the booking pane's place: Reschedule opens `ReschedulePane` on the visit, with the
 *   filters closed. Its time search covers the days the calendar shows, paged to today when every one has
 *   passed. The visit stays drawn where it is, neither selected nor clickable, while the time picked is drawn
 *   as a draft, and both are listed over the button that moves it. Leaving asks first once a new time or
 *   provider is picked. Once moved, the visit's details reopen and the calendar pages to its new day.
 *   Deleting the visit closes the pane.
 * - Shows blocked time: clicking a Slot opens `SlotDetails` in that same pane, saying
 *   whose time it holds, when, and why, and offering to edit its time and comment or
 *   delete it.
 * - Draws the visit the form would book or move to as a draft appointment, from whenever the form
 *   holds a time until it drops it, and highlights the time being blocked.
 * - While booking or moving a visit, shades where it could go, in its visit type's color: the visit type's hours
 *   until the form names anyone, then the times its search offers. The offered time under the
 *   pointer, on the shading or among the form's times, is drawn as a fainter draft, and a click on
 *   the shading picks that time, to the minute.
 * - Filters calendars and what is booked on them: a Service facility is required, and nothing
 *   is listed or searched for until one is chosen. It and the optional Visit Type filter each
 *   take several values, and narrow the calendars listed to the ones held at any chosen site and
 *   offering any chosen service type, and the appointments drawn to the ones recording any chosen
 *   site and naming any chosen service type.
 *   Under either filter, the Slots of an appointment it hides, such as its buffers, are hidden
 *   with it. Blocked time stays on every calendar left listed: Slots record no site, and a
 *   block takes its actor's time whatever the visit type.
 * - While the booking pane is open on Book Appointment and its form has a service facility, the
 *   form decides instead, and the filter toggle counts no filters. The calendar shows every calendar
 *   at the form's service facility that offers its visit type, or once the form names anyone, just
 *   their calendars. It draws every appointment at that facility, whatever its visit type. A
 *   facility picked in the form becomes the filters' only value, and the form opens on the filters'
 *   facility when they hold exactly one. Until the form has a facility, the filters still decide.
 *   A reschedule form decides the same way, without writing its facility into the filters.
 * - Keeps an open appointment or blocked time open until it is closed, even once paging,
 *   filtering, or hiding its calendars takes it off the calendar, with a notice saying when the
 *   filters or hidden calendars are why.
 * - Can open on a site the host chooses: `defaultServiceFacility` is where the Service facility filter
 *   and the booking form start.
 *
 * @param props - Component props
 * @returns A React Node with the coordinated Calendars panel + calendar UI in it
 */
export function SchedulingWorkspace(props: SchedulingWorkspaceProps): JSX.Element {
  return (
    <CalendarControlProvider>
      <SchedulingWorkspaceContent {...props} />
    </CalendarControlProvider>
  );
}

function SchedulingWorkspaceContent(props: SchedulingWorkspaceProps): JSX.Element {
  const {
    procedureBinding,
    diagnosisBinding,
    mrnSystem,
    appointmentCommentMaxLength,
    onBooked,
    onBlocked,
    onRescheduled,
    appointmentCancellationReasonValueSet,
    canBypassSchedulingRules,
    appointmentExtensions,
    defaultServiceFacility,
  } = props;
  const medplum = useMedplum();
  const theme = useMantineTheme();

  // Each records what was searched for, and counts only while that is still what is chosen.
  const [runningSearchKey, setRunningSearchKey] = useState<string>();
  const [failedScheduleSearch, setFailedScheduleSearch] = useState<{
    searchKey: string;
    error: OperationOutcome;
  }>();
  const [foundCandidates, setFoundCandidates] = useState<FoundCandidates>();

  const [deselectedIds, setDeselectedIds] = useState<DeselectedIdsByActorType>(NONE_DESELECTED);

  const [range, setRange] = useState<DateTimeRange>();
  const [period, setPeriod] = useState<DateTimeRange>();
  const changeRange = useCallback((nextRange: DateTimeRange, { period: nextPeriod }: CalendarRangeInfo): void => {
    setRange(nextRange);
    setPeriod(nextPeriod);
  }, []);

  const calendarRef = useRef<CalendarHandle>(null);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const sidebarId = useId();
  const bookingPaneId = useId();

  const [mode, setMode] = useState<PaneMode>({ kind: 'booking', tab: 'appointment' });
  const discard = useBookingPaneGuard();
  const { guard, reset: resetDiscard } = discard;
  // Shows `next` in place of what the pane showed, dropping what its forms reported. A form takes the
  // filters' place too.
  const showPane = useCallback(
    (next: PaneMode): void => {
      if (next.kind === 'booking' || next.kind === 'reschedule') {
        setFiltersOpen(false);
      }
      resetDiscard();
      setMode(next);
    },
    [resetDiscard]
  );
  const closePane = useCallback((): void => showPane(NO_PANE), [showPane]);
  const bookingOpen = mode.kind === 'booking';
  // The pane on show controls what the calendar marks. The filters its form sets also decide the calendars on show.
  const { formFilters } = useCalendarControls();
  const {
    filters,
    changeFilters,
    onlyServiceFacility,
    pickServiceFacility,
    calendarFollowsForm,
    activeFilters,
    searchedServices,
  } = useCalendarFilters({ formFilters, defaultServiceFacility });
  const activeServiceFacilities = activeFilters.serviceFacilities;
  const serviceFacilitiesKey = getFacilitiesKey(activeServiceFacilities);
  const searchKey = `${serviceFacilitiesKey}|${(searchedServices ?? []).map(getReferenceString).join(',')}`;

  const candidatesLoading = runningSearchKey === searchKey;
  const schedulesLoadingError = failedScheduleSearch?.searchKey === searchKey ? failedScheduleSearch.error : undefined;

  // Finds all bookable Schedules, with one search per bookable actor type.
  useEffect(() => {
    if (!activeServiceFacilities?.length) {
      return undefined;
    }
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional loading flag
    setRunningSearchKey(searchKey);
    Promise.all(
      BOOKABLE_ACTOR_TYPES.map(async (actorType) => {
        // We search for a large number of schedule candidates here because we
        // do client-side filtering based on locations in the list. Follow up:
        // https://github.com/medplum/medplum/issues/10618
        const candidates = await searchScheduleCandidates(medplum, searchedServices ?? [], {
          actorType,
          query: '',
          locations: activeServiceFacilities,
          signal: controller.signal,
          count: 250,
        });
        return [actorType, candidates] as const;
      })
    )
      .then((results) => {
        if (!controller.signal.aborted) {
          setFailedScheduleSearch(undefined);
          setFoundCandidates({ searchKey, candidates: Object.fromEntries(results) as CandidatesByActorType });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setFailedScheduleSearch({
            searchKey,
            error: normalizeOperationOutcome(err),
          });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setRunningSearchKey(undefined);
        }
      });
    return () => controller.abort();
  }, [medplum, searchedServices, activeServiceFacilities, searchKey]);

  // Only what was found for the facilities and visit types chosen now, so none of the last search's
  // calendars are listed, or searched for Slots, while its replacement runs or once its facilities
  // are removed.
  const candidatesByActorType = foundCandidates?.searchKey === searchKey ? foundCandidates.candidates : NO_CANDIDATES;

  const checkedCandidates = useMemo(
    () => getCheckedCandidates(candidatesByActorType, deselectedIds),
    [candidatesByActorType, deselectedIds]
  );
  const formSelections = formFilters?.selections;
  const formCandidates = useMemo(
    () => formSelections && getFormCandidates(candidatesByActorType, formSelections),
    [candidatesByActorType, formSelections]
  );
  const activeCandidates = calendarFollowsForm && formCandidates ? formCandidates : checkedCandidates;

  const schedules = useMemo(() => activeCandidates.map((c) => c.schedule), [activeCandidates]);
  const {
    slots,
    appointments,
    loading: resourcesLoading,
    error: resourcesError,
  } = useSchedulingResources(schedules, range, RESOURCE_OPTIONS);
  const services = useAppointmentServices(appointments);

  const serviceColor = useCallback(
    (reference: string): keyof typeof theme.colors =>
      getServiceColor(
        theme,
        reference,
        services.get(reference) ?? medplum.getCachedReference<HealthcareService>({ reference })
      ),
    [theme, services, medplum]
  );

  const { savedSources, serviceTypes, servicesPending, shownSlots, isOnShownCalendar } = useMemo(() => {
    const isSettled = (reference: string): boolean =>
      services.has(reference) || medplum.getCachedReference({ reference }) !== undefined;
    const actorsOnShow = new Set(
      activeCandidates
        .flatMap((candidate) => candidate.schedule.actor.map((actor) => actor.reference))
        .filter(isDefined)
    );
    const isOnShownCalendar = (appointment: Appointment): boolean =>
      appointment.participant.some(
        (participant) => participant.actor?.reference && actorsOnShow.has(participant.actor.reference)
      );
    const appointmentsOnShow = (appointments ?? []).filter(isOnShownCalendar);
    const visibleAppointments = appointmentsOnShow.filter((appointment) =>
      matchesCalendarFilters(appointment, activeFilters)
    );
    const allGroups = Array.from(groupAppointmentsByService(visibleAppointments));
    // Held back until the service is read, or has failed to be, rather than drawn in one color
    // and then repainted in the one it names.
    const groups = allGroups
      .filter(([reference]) => !reference || isSettled(reference))
      .map(([reference, group]) => ({ reference, group, color: reference ? serviceColor(reference) : 'gray' }));
    // Appointments are drawn by service type rather than on the calendars they are held on,
    // so the Slots they hold have to be cleared here: a source only clears the ones behind
    // its own appointments. A held-back appointment's Slots stay, so its time isn't shown as free.
    // The Slots of an appointment the filters hide go with it. Blocked time stays: the
    // calendars listed are already the ones the filters keep.
    const shownSlots = filterSlotsByDrawnAppointments(slots ?? [], appointments ?? [], visibleAppointments);
    const openSlots = filterBookedSlots(
      shownSlots,
      groups.flatMap(({ group }) => group)
    );
    const calendarSources = activeCandidates.map((candidate): MultiCalendarSource => {
      const scheduleReference = getReferenceString(candidate.schedule);
      return {
        schedule: candidate.schedule,
        slots: openSlots.filter((slot: Slot) => slot.schedule?.reference === scheduleReference),
        appointments: [],
      };
    });
    const serviceSources = groups.map(({ group, color }): MultiCalendarSource => ({
      color,
      slots: [],
      appointments: group,
    }));
    const legend = groups
      .map(({ reference, group, color }): ServiceTypeLegendItem => ({
        id: reference ?? 'none',
        // Named as its events are titled, by the HealthcareService its color is picked from.
        appointment: group[0],
        color,
      }))
      // By reference, so the order holds from page to page; the names load only as the legend
      // shows them. The appointments naming no service type go last.
      .sort((a, b) => Number(a.id === 'none') - Number(b.id === 'none') || a.id.localeCompare(b.id));
    return {
      savedSources: [...calendarSources, ...serviceSources],
      serviceTypes: legend,
      servicesPending: groups.length < allGroups.length,
      shownSlots,
      isOnShownCalendar,
    };
  }, [activeCandidates, slots, appointments, activeFilters, services, medplum, serviceColor]);

  const { timezones, anyUnknown } = useMemo(() => getCalendarTimezones(activeCandidates), [activeCandidates]);

  const toggleFilters = useCallback((): void => {
    if (filtersOpen) {
      setFiltersOpen(false);
    } else if (bookingOpen || mode.kind === 'reschedule') {
      guard(() => {
        closePane();
        setFiltersOpen(true);
      });
    } else {
      setFiltersOpen(true);
    }
  }, [filtersOpen, bookingOpen, mode.kind, guard, closePane]);

  // Asks first, as opening it takes the place of a reschedule in progress.
  const openBooking = useCallback(
    (openedOn?: CalendarSelection): void => guard(() => showPane({ kind: 'booking', tab: 'appointment', openedOn })),
    [guard, showPane]
  );

  // Opens the pane, or closes it once the viewer agrees to lose any answers.
  const toggleBooking = useCallback((): void => {
    if (bookingOpen) {
      guard(closePane);
    } else {
      openBooking();
    }
  }, [bookingOpen, guard, closePane, openBooking]);

  // Takes a click on the calendar that no pane on show takes: opens the booking pane on it when it is closed.
  const selectInterval = useCallback(
    (interval: CalendarSelection): void => {
      if (!bookingOpen) {
        openBooking(interval);
      }
    },
    [bookingOpen, openBooking]
  );

  const goToNextRange = useCallback((): void => calendarRef.current?.next(), []);

  // Hides are kept across a service change rather than pruned: a calendar hidden under
  // one service type stays hidden if another offers it again.
  const toggleCandidate = useCallback((actorType: BookableActorType, id: string): void => {
    setDeselectedIds((prev) => ({ ...prev, [actorType]: toggleId(prev[actorType], id) }));
  }, []);

  // Opens what was blocked and pages to it when it misses the dates on screen, so it isn't lost
  // when not drawn: a Slot on a calendar shown where there is one, with the others listed beside it.
  const finishBlock = useCallback(
    (slots: WithId<Slot>[]): void | Promise<void> => {
      const shown = new Set(schedules.map(getReferenceString));
      const opened = slots.find((slot) => shown.has(slot.schedule.reference ?? '')) ?? slots[0];
      showPane({ kind: 'slot', slot: opened, newBlockSlots: slots });
      const onScreen =
        range && Date.parse(opened?.start) < range.end.getTime() && Date.parse(opened?.end) > range.start.getTime();
      if (opened?.start && !onScreen) {
        calendarRef.current?.gotoDate(new Date(opened.start));
      }
      return onBlocked?.(slots);
    },
    [showPane, onBlocked, schedules, range]
  );

  const showAppointment = useCallback(
    (appointment: WithId<Appointment>): void => showPane({ kind: 'appointment', appointment }),
    [showPane]
  );

  const selectAppointment = useCallback(
    (appointment: Appointment): void => {
      if (isResourceWithId(appointment)) {
        guard(() => showAppointment(appointment));
      }
    },
    [guard, showAppointment]
  );

  // Opens what was booked, the first visit of a recurring series, and brings it on screen,
  // so it isn't lost on the calendar or in days off screen.
  const finishBooking = useCallback(
    (booking: AppointmentBooking): void | Promise<void> => {
      const [first] = booking.appointments;
      showAppointment(first);
      if (first.start) {
        calendarRef.current?.gotoDate(new Date(first.start));
      }
      return onBooked?.(booking);
    },
    [showAppointment, onBooked]
  );

  // Days wholly gone offer nothing to move to, so the calendar leaves them for today.
  const startReschedule = useCallback(
    (appointment: WithId<Appointment>): void => {
      showPane({ kind: 'reschedule', appointment });
      const searchRange = getSearchRange(range, period);
      if (searchRange && searchRange.end.getTime() <= Date.now()) {
        calendarRef.current?.gotoDate(new Date());
      }
    },
    [showPane, range, period]
  );

  // Back to the details of the appointment where it now is, with the calendar paged to its day.
  const finishReschedule = useCallback(
    (reschedule: AppointmentReschedule): void | Promise<void> => {
      const [moved] = reschedule.appointments;
      showAppointment(moved);
      if (moved.start) {
        calendarRef.current?.gotoDate(new Date(moved.start));
      }
      return onRescheduled?.(reschedule);
    },
    [showAppointment, onRescheduled]
  );

  const selectSlot = useCallback(
    (slot: Slot): void => {
      if (isResourceWithId(slot)) {
        guard(() => showPane({ kind: 'slot', slot }));
      }
    },
    [guard, showPane]
  );

  // Held apart from the calendar's, like the open appointment, so it closes on being deleted
  // rather than on leaving the calendar.
  useResourceModified('Slot', (event) => {
    const updated = event.resource;
    const replace = (slot: WithId<Slot>): WithId<Slot> => (slot.id === event.id && updated ? updated : slot);
    setMode((prev) => {
      if (prev.kind !== 'slot') {
        return prev;
      }
      if (event.operation === 'delete') {
        const newBlockSlots = prev.newBlockSlots?.filter((slot) => slot.id !== event.id);
        return event.id === prev.slot.id ? NO_PANE : { ...prev, newBlockSlots };
      }
      return { ...prev, slot: replace(prev.slot), newBlockSlots: prev.newBlockSlots?.map(replace) };
    });
  });

  // The appointment open or being moved is held apart from the calendar's, so that a visit cancelled from its pane
  // stays open, showing it cancelled, once the calendar stops loading it. Its deletion closes the pane.
  useResourceModified('Appointment', (event) => {
    if (event.operation === 'delete') {
      if ('appointment' in mode && event.id === mode.appointment.id) {
        closePane();
      }
      return;
    }
    const updated = event.resource;
    setMode((prev) =>
      'appointment' in prev && updated?.id === prev.appointment.id ? { ...prev, appointment: updated } : prev
    );
  });

  // Kept open until closed, even off the calendar, so paging or filtering to find it a new time
  // doesn't lose it. Each copy the calendar loads replaces the one held, so it leaves as last seen,
  // unless it is older: a search sent before an edit can land after it.
  if ('appointment' in mode) {
    const held = mode.appointment;
    const loaded = appointments?.find((a) => a.id === held.id && !isOlder(a, held));
    if (loaded && loaded !== held) {
      setMode({ ...mode, appointment: loaded });
    }
  }
  const openAppointment = mode.kind === 'appointment' ? mode.appointment : undefined;

  // Only the filters and hidden calendars get a notice: a status the calendar doesn't load, such as
  // cancelled, or a time off screen, already says why it isn't drawn. There is no notice while the
  // calendars on show are still being searched for, as they are after the booking pane hands the
  // calendar back.
  let hiddenNotice: string | undefined;
  const statuses: readonly string[] = RESOURCE_OPTIONS.appointmentStatuses;
  if (openAppointment && statuses.includes(openAppointment.status)) {
    if (!matchesCalendarFilters(openAppointment, activeFilters)) {
      hiddenNotice = 'The calendar filters hide this appointment.';
    } else if (!candidatesLoading && !isOnShownCalendar(openAppointment)) {
      hiddenNotice = "None of this appointment's calendars are shown.";
    }
  }

  // Kept open until closed, as the open appointment is.
  const loadedSlot = mode.kind === 'slot' ? slots?.find((s) => s.id === mode.slot.id) : undefined;
  if (mode.kind === 'slot' && loadedSlot && loadedSlot !== mode.slot && !isOlder(loadedSlot, mode.slot)) {
    setMode({ ...mode, slot: loadedSlot });
  }
  const openSlot = mode.kind === 'slot' ? mode.slot : undefined;
  const newBlockSlots = mode.kind === 'slot' ? mode.newBlockSlots : undefined;

  // The calendar loads only the Slots on calendars shown, so one loaded and not drawn is hidden by
  // the filters. One off screen isn't loaded, and its time already says why.
  let slotNotice: string | undefined;
  if (
    openSlot &&
    !candidatesLoading &&
    !schedules.some((schedule) => getReferenceString(schedule) === openSlot.schedule.reference)
  ) {
    slotNotice = "This blocked time's calendar isn't shown.";
  } else if (loadedSlot && !shownSlots.includes(loadedSlot)) {
    slotNotice = 'The calendar filters hide this blocked time.';
  }
  const otherBlockSlots =
    openSlot && newBlockSlots?.some((slot) => slot.id === openSlot.id)
      ? newBlockSlots.filter((slot) => slot.id !== openSlot.id)
      : [];
  const getCalendarName = (slot: Slot): string => {
    const candidate = BOOKABLE_ACTOR_TYPES.flatMap((actorType) => candidatesByActorType[actorType]).find(
      (c) => getReferenceString(c.schedule) === slot.schedule.reference
    );
    return candidate ? getCandidateDisplay(candidate) : (slot.schedule.display ?? slot.schedule.reference ?? '');
  };

  const toItem = (candidate: ScheduleCandidate, selected: boolean): CalendarsPanelItem => ({
    id: candidate.schedule.id,
    label: getCandidateDisplay(candidate),
    selected,
  });

  const panelItems = Object.fromEntries(
    BOOKABLE_ACTOR_TYPES.map((actorType) => [
      actorType,
      candidatesByActorType[actorType].map((c) => toItem(c, !deselectedIds[actorType].has(c.schedule.id))),
    ])
  ) as Record<BookableActorType, CalendarsPanelItem[]>;

  const displayError = resourcesError ?? schedulesLoadingError;
  // Not counted: every view has a facility. Nothing counts while the form decides the calendar, as
  // the filters don't apply then.
  const filterCount = calendarFollowsForm
    ? 0
    : (filters.services?.length ? 1 : 0) +
      Object.values(panelItems)
        .flat()
        .filter((item) => !item.selected).length;

  return (
    <div
      className={`${classes.root} ${props.className ?? ''}`}
      style={
        props.backgroundColor
          ? ({ '--scheduling-workspace-background': getThemeColor(props.backgroundColor, theme) } as CSSProperties)
          : undefined
      }
    >
      {/* Hidden rather than unmounted, so the filter fields and open sections are as they were left. */}
      <Box id={sidebarId} className={classes.sidebar} display={filtersOpen ? undefined : 'none'}>
        {/* The filter fields mount only while shown, so they start from what the booking form last set. */}
        <CalendarsPanel
          items={panelItems}
          candidatesLoading={candidatesLoading}
          onToggle={toggleCandidate}
          filters={filtersOpen && <CalendarFilters defaultValue={filters} onChange={changeFilters} />}
          emptyMessage={serviceFacilitiesKey ? undefined : 'Choose a service facility to see its calendars.'}
        />
      </Box>
      <div className={classes.calendar}>
        {displayError !== undefined && (
          <Alert color="red" mb="xs">
            {normalizeErrorString(displayError)}
          </Alert>
        )}
        <WorkspaceCalendar
          calendarRef={calendarRef}
          sources={savedSources}
          serviceColor={serviceColor}
          loading={candidatesLoading || resourcesLoading || servicesPending}
          onRangeChange={changeRange}
          onSelectInterval={selectInterval}
          onSelectAppointment={selectAppointment}
          onSelectSlot={selectSlot}
          selectedId={openAppointment?.id ?? openSlot?.id}
          filtersId={sidebarId}
          filtersOpen={filtersOpen}
          filterCount={filterCount}
          onToggleFilters={toggleFilters}
          bookingId={bookingOpen ? bookingPaneId : undefined}
          onToggleBooking={toggleBooking}
        />
        <div className={classes.footer}>
          <CalendarTimezoneNotice timezones={timezones} anyUnknown={anyUnknown} />
          <CalendarLegend className={classes.legend} serviceTypes={serviceTypes} />
        </div>
      </div>
      {mode.kind === 'appointment' && (
        <SidePane key={mode.appointment.id} label="Appointment details">
          <PaneHeader title="Appointment Details" closeLabel="Close appointment details" onClose={closePane} />
          {hiddenNotice && (
            <Alert color="blue" mb="sm">
              {hiddenNotice}
            </Alert>
          )}
          <AppointmentDetails
            appointment={mode.appointment}
            cancellationReasonValueSet={appointmentCancellationReasonValueSet}
            onCancelled={props.onCancelled}
            onConfirmed={props.onConfirmed}
            onReschedule={() => startReschedule(mode.appointment)}
            onUpdated={props.onUpdated}
            procedureBinding={procedureBinding}
            diagnosisBinding={diagnosisBinding}
            mrnSystem={mrnSystem}
            commentMaxLength={appointmentCommentMaxLength}
          />
        </SidePane>
      )}
      {mode.kind === 'reschedule' && (
        <SidePane key={mode.appointment.id} label="Reschedule appointment" wide>
          <ReschedulePane
            appointment={mode.appointment}
            canBypassSchedulingRules={canBypassSchedulingRules}
            range={range}
            period={period}
            onNextRange={goToNextRange}
            onDirtyChange={discard.onBookingDirtyChange}
            onRescheduled={finishReschedule}
            onClose={() => guard(closePane)}
            onBack={() => guard(() => showAppointment(mode.appointment))}
          />
        </SidePane>
      )}
      {openSlot && (
        <SidePane key={openSlot.id} label="Blocked time details">
          <PaneHeader title="Blocked Time" closeLabel="Close blocked time details" onClose={closePane} />
          {slotNotice && (
            <Alert color="blue" mb="sm">
              {slotNotice}
            </Alert>
          )}
          {otherBlockSlots.length > 0 && (
            <Text size="sm" mb="sm">
              Also blocked:{' '}
              {otherBlockSlots.map((slot, index) => (
                <Fragment key={slot.id}>
                  {index > 0 && ', '}
                  <Anchor
                    component="button"
                    type="button"
                    size="sm"
                    onClick={() => showPane({ kind: 'slot', slot, newBlockSlots })}
                  >
                    {getCalendarName(slot)}
                  </Anchor>
                </Fragment>
              ))}
            </Text>
          )}
          <SlotDetails slot={openSlot} />
        </SidePane>
      )}
      {mode.kind === 'booking' && (
        <SidePane id={bookingPaneId} label="Book appointment" wide>
          {/* Both panels stay mounted, so switching tabs loses nothing typed into either. */}
          <Tabs
            value={mode.tab}
            onChange={(value) => setMode({ ...mode, tab: value as BookingPaneTab })}
            variant="pills"
            radius="xl"
            classNames={{ root: classes.paneTabs, tab: classes.paneTab, panel: classes.paneTabPanel }}
          >
            <Stack gap="sm" mb="sm">
              <Tabs.List>
                <Tabs.Tab value="appointment">Book Appointment</Tabs.Tab>
                <Tabs.Tab value="block">Block Time</Tabs.Tab>
              </Tabs.List>
              <Divider />
            </Stack>
            <Tabs.Panel value="appointment">
              <CalendarControlActive.Provider value={mode.tab === 'appointment'}>
                <BookingPane
                  defaultServiceFacility={onlyServiceFacility}
                  openedOn={mode.openedOn}
                  canBypassSchedulingRules={canBypassSchedulingRules}
                  onPickServiceFacility={pickServiceFacility}
                  range={range}
                  period={period}
                  onNextRange={goToNextRange}
                  procedureBinding={procedureBinding}
                  diagnosisBinding={diagnosisBinding}
                  mrnSystem={mrnSystem}
                  commentMaxLength={appointmentCommentMaxLength}
                  appointmentExtensions={appointmentExtensions}
                  onDirtyChange={discard.onBookingDirtyChange}
                  onBooked={finishBooking}
                />
              </CalendarControlActive.Provider>
            </Tabs.Panel>
            <Tabs.Panel value="block">
              <CalendarControlActive.Provider value={mode.tab === 'block'}>
                <BlockPane
                  candidatesByActorType={candidatesByActorType}
                  defaultRange={mode.openedOn}
                  onDirtyChange={discard.onBlockDirtyChange}
                  onBlocked={finishBlock}
                />
              </CalendarControlActive.Provider>
            </Tabs.Panel>
          </Tabs>
        </SidePane>
      )}
      <DiscardChangesModal {...discard.modalProps}>Your changes haven't been saved.</DiscardChangesModal>
    </div>
  );
}

interface SidePaneProps {
  readonly id?: string;
  /** Names the pane for assistive technology. */
  readonly label: string;
  /** Whether the pane is wide enough for a form with its time search beside it. */
  readonly wide?: boolean;
  readonly children: ReactNode;
}

/**
 * The pane beside the calendar.
 * @param props - The React props.
 * @returns The pane.
 */
function SidePane(props: SidePaneProps): JSX.Element {
  const { id, label, wide = false, children } = props;
  return (
    <section id={id} className={cx(classes.pane, { [classes.paneWide]: wide })} aria-label={label}>
      {children}
    </section>
  );
}

/**
 * Reads the HealthcareServices the appointments are for. We use
 * `HealthcareService.name` to title events, and read an extension
 * (see SchedulingColorURI) to choose a color to draw the event in.
 *
 * @param appointments - The appointments on the calendar.
 * @returns The services whose reads have settled, by reference: undefined for one that could
 * not be read.
 */
function useAppointmentServices(
  appointments: readonly Appointment[] | undefined
): ReadonlyMap<string, HealthcareService | undefined> {
  const medplum = useMedplum();
  const [services, setServices] = useState(NO_SERVICES);

  // A string, so the effect below runs only when the references themselves change.
  const referencesKey = useMemo(() => {
    const references = new Set(
      (appointments ?? []).map((a) => extractServiceTypeReferences(a.serviceType)[0]?.reference).filter(isDefined)
    );
    return [...references].sort((a, b) => a.localeCompare(b)).join(',');
  }, [appointments]);

  useEffect(() => {
    if (!referencesKey) {
      return;
    }
    // No abort signal: these reads are shared, through the client's cache, with the event
    // titles, which would fail along with them. A late result is still worth keeping.
    // Each settles on its own, so one slow read doesn't hold back the other service types.
    const settle = (reference: string, read: HealthcareService | undefined): void =>
      setServices((previous) => {
        // A failed read settles the service without forgetting one read before.
        const service = read ?? previous.get(reference);
        return previous.has(reference) && previous.get(reference) === service
          ? previous
          : new Map(previous).set(reference, service);
      });
    for (const reference of referencesKey.split(',')) {
      medplum
        .readReference<HealthcareService>({ reference })
        .then((service) => settle(reference, service))
        .catch(() => settle(reference, undefined));
    }
  }, [medplum, referencesKey]);

  return services;
}

function getFacilitiesKey(serviceFacilities: readonly CalendarFilterSite[] | undefined): string {
  return (serviceFacilities ?? []).map(getReferenceString).join(',');
}

// Whether `resource` was last updated before `than`. Either without a time is taken as current.
function isOlder(resource: Resource, than: Resource): boolean {
  const updated = resource.meta?.lastUpdated;
  const thanUpdated = than.meta?.lastUpdated;
  return !!updated && !!thanUpdated && new Date(updated).getTime() < new Date(thanUpdated).getTime();
}

function toggleId(ids: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(ids);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

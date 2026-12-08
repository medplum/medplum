// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import {
  ActionIcon,
  Alert,
  Anchor,
  Box,
  Button,
  Divider,
  getThemeColor,
  Indicator,
  Stack,
  Tabs,
  Text,
  Tooltip,
  useMantineTheme,
  VisuallyHidden,
} from '@mantine/core';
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
import { IconCalendarPlus, IconFilter2Search } from '@tabler/icons-react';
import cx from 'clsx';
import type { CSSProperties, JSX, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { BookableActorType } from '../actors';
import { BOOKABLE_ACTOR_TYPES } from '../actors';
import type { AppointmentBooking } from '../AppointmentFinder/AppointmentBookingForm';
import { AppointmentBookingForm } from '../AppointmentFinder/AppointmentBookingForm';
import type { ScheduleCandidate } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getCandidateDisplay, searchScheduleCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { AppointmentWrite } from '../AppointmentFinder/AppointmentFinder.writes';
import type { AppointmentReschedule } from '../AppointmentFinder/AppointmentRescheduleForm';
import { AppointmentRescheduleForm } from '../AppointmentFinder/AppointmentRescheduleForm';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { filterBookedSlots } from '../CalendarBase/CalendarBase.utils';
import { getServiceColor } from '../colors';
import { DiscardChangesModal } from '../ConfirmModal/DiscardChangesModal';
import { useSchedulingResources } from '../hooks/useSchedulingResources';
import type { CalendarHandle, MultiCalendarSource } from '../MultiCalendar/MultiCalendar';
import { MultiCalendar } from '../MultiCalendar/MultiCalendar';
import { formatZonedTime } from '../timezones';
import type { CalendarRangeInfo, DateTimeRange } from '../types';
import { AppointmentDetails } from './AppointmentDetails/AppointmentDetails';
import { BlockTimeForm } from './BlockTimeForm/BlockTimeForm';
import type { CalendarFilterSite } from './CalendarFilters';
import { CalendarFilters } from './CalendarFilters';
import type { ServiceTypeLegendItem } from './CalendarLegend';
import { CalendarLegend } from './CalendarLegend';
import type { CalendarsPanelItem } from './CalendarsPanel/CalendarsPanel';
import { CalendarsPanel } from './CalendarsPanel/CalendarsPanel';
import { CalendarTimezoneNotice } from './CalendarTimezoneNotice';
import { Detail } from './Detail';
import { PaneHeader } from './PaneHeader';
import classes from './SchedulingWorkspace.module.css';
import {
  filterSlotsByDrawnAppointments,
  formatWhen,
  getCalendarTimezones,
  getCheckedCandidates,
  getFormCandidates,
  groupAppointmentsByService,
  matchesCalendarFilters,
} from './SchedulingWorkspace.utils';
import { SlotDetails } from './SlotDetails';
import type { BookingPaneTab } from './useBookingPane';
import { useBookingPane } from './useBookingPane';
import { useBookingPaneGuard } from './useBookingPaneGuard';
import { useBookingShading } from './useBookingShading';
import { useCalendarFilters } from './useCalendarFilters';
import { useOfferedTimeHover } from './useOfferedTimeHover';
import { useReschedulePane } from './useReschedulePane';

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
 * - Moves a visit in the booking pane's place: Reschedule opens {@link AppointmentRescheduleForm} on the
 *   visit's own site, visit type and participants, with the filters pane closed. The visit stays drawn
 *   where it is while the time picked is drawn as a draft, and both are listed over the button that moves
 *   it. Leaving asks first once a new time or provider is picked. Once moved, the visit's details reopen
 *   and the calendar pages to its new day.
 * - Shows blocked time: clicking a Slot opens `SlotDetails` in that same pane, saying
 *   whose time it holds, when, and why, and offering to edit its time and comment or
 *   delete it.
 * - Draws the visit the form would book or move to as a draft appointment, from whenever the form
 *   holds a time until it drops it, and highlights the time being blocked.
 * - While booking or moving a visit, shades where it could go, in its visit type's color: the visit
 *   type's hours until the form names anyone, then the times its search offers. The offered time under
 *   the pointer, on the shading or among the form's times, is drawn as a fainter draft, and a click on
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
  // The days both drawn and in the view's period: a month view's grid reaches into the months
  // beside it, and a Weekdays view's period keeps the weekend its grid hides.
  const searchRange = useMemo(
    () =>
      range &&
      period && {
        start: new Date(Math.max(range.start.getTime(), period.start.getTime())),
        end: new Date(Math.min(range.end.getTime(), period.end.getTime())),
      },
    [range, period]
  );

  // What was selected
  const [selectedAppointment, setSelectedAppointment] = useState<WithId<Appointment>>();
  const [selectedSlot, setSelectedSlot] = useState<WithId<Slot>>();
  // The Slots of a block just written, one per calendar, listed beside whichever is open.
  const [newBlockSlots, setNewBlockSlots] = useState<readonly WithId<Slot>[]>();

  const calendarRef = useRef<CalendarHandle>(null);

  const [calendarsOpen, setCalendarsOpen] = useState(false);
  const sidebarId = useId();
  const appliedFiltersId = useId();
  const bookingPaneId = useId();

  const discard = useBookingPaneGuard();
  const { guard } = discard;

  // Takes the filters' place, as the booking pane does. Days wholly gone offer nothing to move to, so the
  // calendar leaves them for today.
  const makeRoomForReschedule = useCallback((): void => {
    setCalendarsOpen(false);
    if (searchRange && searchRange.end.getTime() <= Date.now()) {
      calendarRef.current?.gotoDate(new Date());
    }
  }, [searchRange]);
  const reschedule = useReschedulePane({
    searchRange,
    canBypassSchedulingRules,
    discard,
    onStart: makeRoomForReschedule,
  });
  const { appointment: movingAppointment, close: closeReschedule } = reschedule;

  const closeForBookingPane = useCallback((): void => {
    setCalendarsOpen(false);
    setSelectedAppointment(undefined);
    closeReschedule();
    setSelectedSlot(undefined);
    setNewBlockSlots(undefined);
  }, [closeReschedule]);
  const bookingPane = useBookingPane({
    draft: { defaultServiceFacility, canBypassSchedulingRules, allowRecurring: true, searchRange },
    discard,
    onOpen: closeForBookingPane,
  });
  const { tab: paneTab, close: closeBooking } = bookingPane;

  // The draft of the form on show, which the calendar, its shading and the time under the pointer follow.
  // Blocking time isn't tied to what a form would book, so on the Block Time tab the filters decide the
  // calendars, and nothing is shaded or previewed.
  let formDraft: BookingDraft | undefined;
  if (reschedule.opened) {
    formDraft = reschedule.draft;
  } else if (bookingPane.opened && paneTab === 'appointment') {
    formDraft = bookingPane.draft;
  }
  const { filters, changeFilters, calendarFollowsForm, activeFilters, searchedServices } = useCalendarFilters({
    bookingDraft: bookingPane.draft,
    bookingOpen: bookingPane.opened,
    formDraft,
    defaultServiceFacility,
  });
  const bookingShading = useBookingShading({ draft: formDraft, range });
  const offeredTimeHover = useOfferedTimeHover({
    draft: formDraft,
    onSelectInterval: movingAppointment ? reschedule.selectInterval : bookingPane.selectInterval,
  });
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
  const formSelections = formDraft?.selections;
  const formCandidates = useMemo(
    () => (formSelections ? getFormCandidates(candidatesByActorType, formSelections) : []),
    [candidatesByActorType, formSelections]
  );
  const activeCandidates = calendarFollowsForm ? formCandidates : checkedCandidates;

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
  // A single appointment drawn apart from the rest, in its visit type's color. Not clickable: it is the visit
  // being moved, or one not booked yet.
  const getAppointmentSource = useCallback(
    (appointment: Appointment): MultiCalendarSource => {
      const reference = extractServiceTypeReferences(appointment.serviceType)[0]?.reference;
      return {
        color: reference ? serviceColor(reference) : 'gray',
        slots: [],
        appointments: [appointment],
        interactive: false,
      };
    },
    [serviceColor]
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
    const openSlots = filterBookedSlots(shownSlots, [
      ...groups.flatMap(({ group }) => group),
      ...(movingAppointment ? [movingAppointment] : []),
    ]);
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
      appointments: group.filter((appointment) => appointment.id !== movingAppointment?.id),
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
    // Drawn as it was before the move began, from the copy held, so it stays on show when the form names other
    // calendars than the ones it is held on. Not clickable: the time it holds is time it can be moved into.
    const movingSources = movingAppointment ? [getAppointmentSource(movingAppointment)] : [];
    return {
      savedSources: [...calendarSources, ...serviceSources, ...movingSources],
      serviceTypes: legend,
      servicesPending: groups.length < allGroups.length,
      shownSlots,
      isOnShownCalendar,
    };
  }, [
    activeCandidates,
    slots,
    appointments,
    activeFilters,
    services,
    medplum,
    serviceColor,
    movingAppointment,
    getAppointmentSource,
  ]);

  // Kept apart from the saved sources, so moving the pointer doesn't filter and group them again.
  const { previewedAppointment } = offeredTimeHover;
  const drawnProposal = movingAppointment ? reschedule.movingTo : formDraft?.chosen;
  const draftSources = useMemo(() => {
    const proposalLabel = movingAppointment ? 'Moving to' : 'Draft New Appointment';
    return [
      ...(drawnProposal ? [{ ...getAppointmentSource(drawnProposal), label: proposalLabel, draft: true }] : []),
      ...(previewedAppointment
        ? [
            {
              ...getAppointmentSource(previewedAppointment),
              label: getPreviewLabel(previewedAppointment),
              draft: true,
              preview: true,
            },
          ]
        : []),
    ];
  }, [movingAppointment, drawnProposal, previewedAppointment, getAppointmentSource]);
  const sources = useMemo(() => [...savedSources, ...draftSources], [savedSources, draftSources]);

  const { timezones, anyUnknown } = useMemo(() => getCalendarTimezones(activeCandidates), [activeCandidates]);

  const toggleCalendars = useCallback((): void => {
    if (calendarsOpen) {
      setCalendarsOpen(false);
    } else if (bookingPane.opened || movingAppointment) {
      guard(() => {
        closeBooking();
        closeReschedule();
        setCalendarsOpen(true);
      });
    } else {
      setCalendarsOpen(true);
    }
  }, [calendarsOpen, bookingPane.opened, movingAppointment, guard, closeBooking, closeReschedule]);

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
      closeBooking();
      const shown = new Set(schedules.map(getReferenceString));
      const opened = slots.find((slot) => shown.has(slot.schedule.reference ?? '')) ?? slots[0];
      setSelectedSlot(opened);
      setNewBlockSlots(slots);
      const onScreen =
        range && Date.parse(opened?.start) < range.end.getTime() && Date.parse(opened?.end) > range.start.getTime();
      if (opened?.start && !onScreen) {
        calendarRef.current?.gotoDate(new Date(opened.start));
      }
      return onBlocked?.(slots);
    },
    [closeBooking, onBlocked, schedules, range]
  );

  const showAppointment = useCallback(
    (appointment: WithId<Appointment>): void => {
      closeBooking();
      closeReschedule();
      setSelectedSlot(undefined);
      setNewBlockSlots(undefined);
      setSelectedAppointment(appointment);
    },
    [closeBooking, closeReschedule]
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

  const closeAppointment = useCallback((): void => {
    setSelectedAppointment(undefined);
    closeReschedule();
  }, [closeReschedule]);

  // Back to the details of the appointment where it now is, with the calendar paged to its day.
  const finishReschedule = useCallback(
    (written: AppointmentReschedule): void | Promise<void> => {
      const [moved] = written.appointments;
      showAppointment(moved);
      if (moved.start) {
        calendarRef.current?.gotoDate(new Date(moved.start));
      }
      return onRescheduled?.(written);
    },
    [showAppointment, onRescheduled]
  );

  const selectSlot = useCallback(
    (slot: Slot): void => {
      if (isResourceWithId(slot)) {
        guard(() => {
          closeBooking();
          closeAppointment();
          setSelectedSlot(slot);
          setNewBlockSlots(undefined);
        });
      }
    },
    [guard, closeBooking, closeAppointment]
  );

  const closeSlot = useCallback((): void => {
    setSelectedSlot(undefined);
    setNewBlockSlots(undefined);
  }, []);

  // Held apart from the calendar's, like the open appointment, so it closes on being deleted
  // rather than on leaving the calendar.
  useResourceModified('Slot', (event) => {
    const updated = event.resource;
    if (event.operation === 'delete') {
      setNewBlockSlots((prev) => prev?.filter((slot) => slot.id !== event.id));
    } else if (updated) {
      setNewBlockSlots((prev) => prev?.map((slot) => (slot.id === event.id ? updated : slot)));
    }
    if (!selectedSlot || event.id !== selectedSlot.id) {
      return;
    }
    if (event.operation === 'delete') {
      setSelectedSlot(undefined);
    } else if (event.resource) {
      setSelectedSlot(event.resource);
    }
  });

  // The open appointment is held apart from the calendar's, so that a visit cancelled from
  // its pane stays open, showing it cancelled, once the calendar stops loading it.
  useResourceModified('Appointment', (event) => {
    if (!selectedAppointment || event.id !== selectedAppointment.id) {
      return;
    }
    if (event.operation === 'delete') {
      closeAppointment();
    } else if (event.resource) {
      setSelectedAppointment(event.resource);
    }
  });

  // Kept open until closed, even off the calendar, so paging or filtering to find it a new time
  // doesn't lose it. Each copy the calendar loads replaces the one held, so it leaves as last seen,
  // unless it is older: a search sent before an edit can land after it.
  const loadedAppointment =
    selectedAppointment &&
    appointments?.find((a) => a.id === selectedAppointment.id && !isOlder(a, selectedAppointment));
  if (loadedAppointment && loadedAppointment !== selectedAppointment) {
    setSelectedAppointment(loadedAppointment);
  }
  const openAppointment = loadedAppointment ?? selectedAppointment;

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
  const loadedSlot = selectedSlot && slots?.find((s) => s.id === selectedSlot.id);
  const currentSlot = loadedSlot && !isOlder(loadedSlot, selectedSlot) ? loadedSlot : undefined;
  if (currentSlot && currentSlot !== selectedSlot) {
    setSelectedSlot(currentSlot);
  }
  const openSlot = currentSlot ?? selectedSlot;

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
  const bookingLabel = bookingPane.opened ? 'Hide Booking' : 'Show Booking';
  const calendarsLabel = calendarsOpen ? 'Hide Calendar Filters' : 'Show Calendar Filters';
  // Not counted: every view has a facility. Nothing counts while the form decides the calendar, as
  // the filters don't apply then.
  const filterCount = calendarFollowsForm
    ? 0
    : (filters.services?.length ? 1 : 0) +
      Object.values(panelItems)
        .flat()
        .filter((item) => !item.selected).length;
  const appliedFiltersLabel = filterCount > 0 ? `${filterCount} Applied` : undefined;

  // The pane beside the calendar shows one thing at a time. Opening any of them already
  // closes the others, so this only decides which wins if they ever hold something together.
  const showSlot = openSlot !== undefined && openAppointment === undefined;
  const showBooking = bookingPane.opened && openAppointment === undefined && openSlot === undefined;
  const blocking = showBooking && paneTab === 'block';
  const nextRange = period && { label: getNextRangeLabel(period), onClick: goToNextRange };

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
      <Box id={sidebarId} className={classes.sidebar} display={calendarsOpen ? undefined : 'none'}>
        {/* The filter fields mount only while shown, so they start from what the booking form last set. */}
        <CalendarsPanel
          items={panelItems}
          candidatesLoading={candidatesLoading}
          onToggle={toggleCandidate}
          filters={calendarsOpen && <CalendarFilters defaultValue={filters} onChange={changeFilters} />}
          emptyMessage={serviceFacilitiesKey ? undefined : 'Choose a service facility to see its calendars.'}
        />
      </Box>
      <div className={classes.calendar}>
        {displayError !== undefined && (
          <Alert color="red" mb="xs">
            {normalizeErrorString(displayError)}
          </Alert>
        )}
        <MultiCalendar
          ref={calendarRef}
          className={classes.multiCalendar}
          sources={sources}
          onRangeChange={changeRange}
          shading={bookingShading.shading}
          shadingColor={bookingShading.shadingColor}
          onHoverShading={offeredTimeHover.hoverShading}
          toolbarStart={
            <>
              <Indicator disabled={!appliedFiltersLabel} color="blue" size={8} offset={5}>
                <Tooltip
                  label={appliedFiltersLabel ? `${calendarsLabel} · ${appliedFiltersLabel}` : calendarsLabel}
                  position="bottom"
                  openDelay={500}
                >
                  <ActionIcon
                    className={classes.calendarsToggle}
                    variant="default"
                    size={32}
                    radius="xl"
                    c="dimmed"
                    aria-label={calendarsLabel}
                    aria-expanded={calendarsOpen}
                    aria-controls={sidebarId}
                    aria-describedby={appliedFiltersLabel ? appliedFiltersId : undefined}
                    onClick={toggleCalendars}
                  >
                    <IconFilter2Search size={16} />
                  </ActionIcon>
                </Tooltip>
              </Indicator>
              {appliedFiltersLabel && <VisuallyHidden id={appliedFiltersId}>{appliedFiltersLabel}</VisuallyHidden>}
            </>
          }
          toolbarEnd={
            <Tooltip label={bookingLabel} position="bottom" openDelay={500}>
              <ActionIcon
                className={classes.calendarsToggle}
                variant="default"
                size={32}
                radius="xl"
                c="dimmed"
                aria-label={bookingLabel}
                aria-expanded={bookingPane.opened}
                aria-controls={showBooking ? bookingPaneId : undefined}
                onClick={bookingPane.toggle}
              >
                <IconCalendarPlus size={16} />
              </ActionIcon>
            </Tooltip>
          }
          loading={candidatesLoading || resourcesLoading || servicesPending}
          onSelectInterval={offeredTimeHover.selectInterval}
          onSelectAppointment={selectAppointment}
          onSelectSlot={selectSlot}
          selection={(blocking && bookingPane.blockHighlight) || null}
          selectedId={movingAppointment ? undefined : (openAppointment?.id ?? openSlot?.id)}
        />
        <div className={classes.footer}>
          <CalendarTimezoneNotice timezones={timezones} anyUnknown={anyUnknown} />
          <CalendarLegend className={classes.legend} serviceTypes={serviceTypes} />
        </div>
      </div>
      {movingAppointment && (
        <SidePane key={movingAppointment.id} label="Reschedule appointment" wide>
          <PaneHeader
            title="Reschedule Appointment"
            closeLabel="Close appointment"
            onClose={() => guard(closeAppointment)}
          />
          <div className={classes.paneTabPanel}>
            <AppointmentRescheduleForm
              appointment={movingAppointment}
              defaults={reschedule.defaults}
              draft={reschedule.draft}
              nextRange={nextRange}
              onHoverAppointment={offeredTimeHover.hoverAppointment}
              highlightedAppointment={offeredTimeHover.previewedAppointment}
              onDirtyChange={discard.onBookingDirtyChange}
              onRescheduled={finishReschedule}
              summary={<MoveSummary from={movingAppointment} to={reschedule.movingTo} />}
            >
              <Button variant="default" onClick={() => guard(closeReschedule)}>
                Back to Appointment Details
              </Button>
            </AppointmentRescheduleForm>
          </div>
        </SidePane>
      )}
      {openAppointment && !movingAppointment && (
        <SidePane key={openAppointment.id} label="Appointment details">
          <PaneHeader title="Appointment Details" closeLabel="Close appointment details" onClose={closeAppointment} />
          {hiddenNotice && (
            <Alert color="blue" mb="sm">
              {hiddenNotice}
            </Alert>
          )}
          <AppointmentDetails
            appointment={openAppointment}
            cancellationReasonValueSet={appointmentCancellationReasonValueSet}
            onCancelled={props.onCancelled}
            onConfirmed={props.onConfirmed}
            onReschedule={() => reschedule.start(openAppointment)}
            onUpdated={props.onUpdated}
            procedureBinding={procedureBinding}
            diagnosisBinding={diagnosisBinding}
            mrnSystem={mrnSystem}
            commentMaxLength={appointmentCommentMaxLength}
          />
        </SidePane>
      )}
      {showSlot && (
        <SidePane key={openSlot.id} label="Blocked time details">
          <PaneHeader title="Blocked Time" closeLabel="Close blocked time details" onClose={closeSlot} />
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
                  <Anchor component="button" type="button" size="sm" onClick={() => setSelectedSlot(slot)}>
                    {getCalendarName(slot)}
                  </Anchor>
                </Fragment>
              ))}
            </Text>
          )}
          <SlotDetails slot={openSlot} />
        </SidePane>
      )}
      {showBooking && (
        <SidePane id={bookingPaneId} label="Book appointment" wide>
          {/* Both panels stay mounted, so switching tabs loses nothing typed into either. */}
          <Tabs
            value={paneTab}
            onChange={(value) => bookingPane.setTab(value as BookingPaneTab)}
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
              <AppointmentBookingForm
                draft={bookingPane.draft}
                nextRange={nextRange}
                procedureBinding={procedureBinding}
                diagnosisBinding={diagnosisBinding}
                mrnSystem={mrnSystem}
                commentMaxLength={appointmentCommentMaxLength}
                appointmentExtensions={appointmentExtensions}
                onHoverAppointment={offeredTimeHover.hoverAppointment}
                highlightedAppointment={offeredTimeHover.previewedAppointment}
                onDirtyChange={discard.onBookingDirtyChange}
                onBooked={finishBooking}
              />
            </Tabs.Panel>
            <Tabs.Panel value="block">
              <BlockTimeForm
                candidatesByActorType={candidatesByActorType}
                defaultRange={bookingPane.blockRange}
                onChangeTime={bookingPane.setBlockHighlight}
                onDirtyChange={discard.onBlockDirtyChange}
                onBlocked={finishBlock}
              />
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

interface MoveSummaryProps {
  /** The appointment being moved. */
  readonly from: Appointment;
  /** Where it would move to, once a different time or actors are picked. */
  readonly to: Appointment | undefined;
}

/**
 * Where a visit is moving from and to, listed over the button that moves it.
 * @param props - The React props.
 * @returns The two times.
 */
function MoveSummary(props: MoveSummaryProps): JSX.Element {
  const { from, to } = props;
  return (
    <Stack gap="xs">
      <Detail label="Moving from" value={formatWhen(from)} />
      <Detail
        label="Moving to"
        value={
          (to && formatWhen(to)) || (
            <Text c="dimmed" inherit>
              Pick a time
            </Text>
          )
        }
      />
    </Stack>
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

/**
 * Labels a previewed time, time first, as a short visit's one line is cut off after a few words.
 * @param offered - The offered time being previewed.
 * @returns The label.
 */
function getPreviewLabel(offered: Appointment): string {
  return `${formatZonedTime(new Date(offered.start as string))} · Proposed`;
}

/**
 * Names the button paging the calendar on, by how many days it has on show.
 * @param period - The period on show, `end` exclusive.
 * @returns The button's label.
 */
function getNextRangeLabel(period: DateTimeRange): string {
  const days = Math.round((period.end.getTime() - period.start.getTime()) / (24 * 60 * 60 * 1000));
  if (days <= 1) {
    return 'Next day';
  }
  if (days < 5) {
    return `Next ${days} days`;
  }
  return days <= 7 ? 'Next week' : 'Next month';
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

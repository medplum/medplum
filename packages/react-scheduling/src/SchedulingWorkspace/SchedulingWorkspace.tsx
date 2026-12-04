// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import {
  ActionIcon,
  Alert,
  Anchor,
  Box,
  getThemeColor,
  Indicator,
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
} from '@medplum/core';
import type {
  Appointment,
  Extension,
  HealthcareService,
  Location,
  Reference,
  Resource,
  Slot,
} from '@medplum/fhirtypes';
import { useMedplum, useResourceModified } from '@medplum/react-hooks';
import { IconFilter2Search, IconPlus } from '@tabler/icons-react';
import cx from 'clsx';
import type { CSSProperties, JSX, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BookableActorType } from '../actors';
import { BOOKABLE_ACTOR_TYPES } from '../actors';
import type { AppointmentBooking, AppointmentBookingFormProps } from '../AppointmentFinder/AppointmentBookingForm';
import { AppointmentBookingForm } from '../AppointmentFinder/AppointmentBookingForm';
import type { ScheduleCandidate } from '../AppointmentFinder/AppointmentFinder.schedules';
import { getCandidateDisplay, searchScheduleCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { AppointmentWrite } from '../AppointmentFinder/AppointmentFinder.writes';
import type { AppointmentReschedule } from '../AppointmentFinder/AppointmentRescheduleForm';
import type { NewBookingDraftOptions } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import { filterBookedSlots } from '../CalendarBase/CalendarBase.utils';
import { fallbackColorIndex, getSchedulingColor, resolveThemeColor } from '../colors';
import { DiscardChangesModal } from '../ConfirmModal/DiscardChangesModal';
import { useSchedulingResources } from '../hooks/useSchedulingResources';
import type { CalendarHandle, MultiCalendarSource } from '../MultiCalendar/MultiCalendar';
import { MultiCalendar } from '../MultiCalendar/MultiCalendar';
import type { CalendarSelection, DateTimeRange } from '../types';
import { AppointmentDetails } from './AppointmentDetails/AppointmentDetails';
import { BlockTimeForm } from './BlockTimeForm/BlockTimeForm';
import type { CalendarFilterValues } from './CalendarFilters';
import { CalendarFilters } from './CalendarFilters';
import type { ServiceTypeLegendItem } from './CalendarLegend';
import { CalendarLegend } from './CalendarLegend';
import type { CalendarsPanelItem } from './CalendarsPanel/CalendarsPanel';
import { CalendarsPanel } from './CalendarsPanel/CalendarsPanel';
import { CalendarTimezoneNotice } from './CalendarTimezoneNotice';
import { PaneHeader } from './PaneHeader';
import classes from './SchedulingWorkspace.module.css';
import {
  filterSlotsByDrawnAppointments,
  getCalendarTimezones,
  groupAppointmentsByService,
  matchesCalendarFilters,
} from './SchedulingWorkspace.utils';
import { SlotDetails } from './SlotDetails';
import { useBookingPaneGuard } from './useBookingPaneGuard';

type CandidatesByActorType = Readonly<Record<BookableActorType, ScheduleCandidate[]>>;

interface FacilityCandidates {
  /** The references of the service facilities searched for, as `getFacilitiesKey` joins them. */
  readonly serviceFacilities: string;
  readonly candidates: CandidatesByActorType;
}

type DeselectedIdsByActorType = Readonly<Record<BookableActorType, ReadonlySet<string>>>;
type PaneTab = 'appointment' | 'block';

const NO_CANDIDATES: CandidatesByActorType = { Practitioner: [], Location: [], Device: [] };

const NO_SERVICES: ReadonlyMap<string, HealthcareService | undefined> = new Map();

const NO_FILTERS: CalendarFilterValues = {};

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
   * The workspace's background: behind the calendars, the calendar and the pane beside it, and
   * the drawer the pane widens into. Pass the host page's color to sit the workspace flush on
   * the page. A theme color such as `gray.0`, or any CSS color. Defaults to the body color.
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
 * - Books from the calendar: clicking open time opens {@link AppointmentBookingForm}
 *   in a pane on the right, with its time search opened on the day that was clicked.
 *   The form writes the booking and announces what it wrote, which is what puts the
 *   new appointment on the calendar beside it — a host supplies no data for any of it.
 *   What was written is reported through `onBooked`, for a host that wants to say so.
 *   The new appointment then opens in the pane, selected on the calendar, which pages
 *   to its day.
 * - Blocks time from the calendar: the same pane has a Block Time tab, writing a `busy` Slot
 *   over the time on each calendar the user names, reported through `onBlocked`. The new
 *   blocked time then opens in the pane, on a calendar shown where it can, with the other
 *   calendars it blocks listed beside it, and the calendar pages to its day.
 * - Shows what is booked: clicking an appointment opens `AppointmentDetails` in the
 *   same pane the booking form uses, describing the visit and offering to cancel or
 *   reschedule it, or to confirm one still pending.
 * - Shows blocked time: clicking a Slot opens `SlotDetails` in that same pane, saying
 *   whose time it holds, when, and why, and offering to edit its time and comment or
 *   delete it.
 * - Highlights the time clicked, and draws the visit the form would book as a draft
 *   appointment beside it, from whenever the form holds a time until it drops it. The
 *   calendar is never moved to reach either; one off the days on screen is drawn again
 *   on paging back to it.
 * - Filters calendars and what is booked on them: a Service facility is required, and nothing
 *   is listed or searched for until one is chosen. It and the optional Visit Type filter each
 *   take several values, and narrow the calendars listed to the ones held at any chosen site and
 *   offering any chosen service type, and the appointments drawn to the ones recording any chosen
 *   site and naming any chosen service type.
 *   Under either filter, the Slots of an appointment it hides, such as its buffers, are hidden
 *   with it. Blocked time stays on every calendar left listed: Slots record no site, and a
 *   block takes its actor's time whatever the visit type.
 * - Keeps an open appointment or blocked time open until it is closed, even once paging,
 *   filtering, or hiding its calendars takes it off the calendar, with a notice saying when the
 *   filters or hidden calendars are why.
 * - Can open on a site the host chooses: `defaultServiceFacility` is where the Service facility filter,
 *   and so the booking form, starts. The form starts on the filtered site and the filtered visit type,
 *   each only when the filter holds exactly one.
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
    appointmentCancellationReasonValueSet,
    canBypassSchedulingRules,
    appointmentExtensions,
    defaultServiceFacility,
  } = props;
  const medplum = useMedplum();
  const theme = useMantineTheme();

  const [schedulesLoadingError, setSchedulesLoadingError] = useState<unknown>();

  const [facilityCandidates, setFacilityCandidates] = useState<FacilityCandidates>();
  const [candidatesLoading, setCandidatesLoading] = useState(false);

  const [deselectedIds, setDeselectedIds] = useState<DeselectedIdsByActorType>(NONE_DESELECTED);

  // Owned by `CalendarFilters`, which reports both whenever either changes. Held here
  // because they narrow the calendars listed and the appointments drawn, and start the
  // booking form.
  const initialFilters: CalendarFilterValues = defaultServiceFacility
    ? { serviceFacilities: [defaultServiceFacility] }
    : NO_FILTERS;
  const [filters, setFilters] = useState<CalendarFilterValues>(initialFilters);
  const { services: selectedServices, serviceFacilities: selectedServiceFacilities } = filters;
  const serviceFacilitiesKey = getFacilitiesKey(selectedServiceFacilities);

  const [range, setRange] = useState<DateTimeRange>();

  // What was selected
  const [bookingSelection, setBookingSelection] = useState<CalendarSelection>();
  const [selectedAppointment, setSelectedAppointment] = useState<WithId<Appointment>>();
  const [selectedSlot, setSelectedSlot] = useState<WithId<Slot>>();
  // The Slots of a block just written, one per calendar, listed beside whichever is open.
  const [newBlockSlots, setNewBlockSlots] = useState<readonly WithId<Slot>[]>();

  const calendarRef = useRef<CalendarHandle>(null);

  const [paneTab, setPaneTab] = useState<PaneTab>('appointment');

  // The visit the booking form would book, drawn on the calendar apart from the click that
  // opened it, so each has one writer.
  const [proposal, setProposal] = useState<Appointment>();
  // What the calendar highlights while blocking: the block form's time, which a click resets.
  const [blockHighlight, setBlockHighlight] = useState<DateTimeRange>();
  const [calendarsOpen, setCalendarsOpen] = useState(true);
  const sidebarId = useId();
  const appliedFiltersId = useId();
  const [rescheduling, setRescheduling] = useState(false);

  // Without a facility there is no search, so the last one's loading flag and error go with it.
  const changeFilters = useCallback((next: CalendarFilterValues): void => {
    setFilters(next);
    if (!next.serviceFacilities?.length) {
      setCandidatesLoading(false);
      setSchedulesLoadingError(undefined);
    }
  }, []);

  // Finds all bookable Schedules, with one search per bookable actor type.
  useEffect(() => {
    if (!selectedServiceFacilities?.length) {
      return undefined;
    }
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional loading flag
    setCandidatesLoading(true);
    Promise.all(
      BOOKABLE_ACTOR_TYPES.map(async (actorType) => {
        // We search for a large number of schedule candidates here because we
        // do client-side filtering based on locations in the list. Follow up:
        // https://github.com/medplum/medplum/issues/10618
        const candidates = await searchScheduleCandidates(medplum, selectedServices ?? [], {
          actorType,
          query: '',
          locations: selectedServiceFacilities,
          signal: controller.signal,
          count: 250,
        });
        return [actorType, candidates] as const;
      })
    )
      .then((results) => {
        if (!controller.signal.aborted) {
          setSchedulesLoadingError(undefined);
          setFacilityCandidates({
            serviceFacilities: getFacilitiesKey(selectedServiceFacilities),
            candidates: Object.fromEntries(results) as CandidatesByActorType,
          });
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setSchedulesLoadingError(err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setCandidatesLoading(false);
        }
      });
    return () => controller.abort();
  }, [medplum, selectedServices, selectedServiceFacilities]);

  // Only what was found for the facilities chosen now, so none of the last ones' calendars are
  // listed, or searched for Slots, while their replacements' search runs or once they are removed.
  const candidatesByActorType =
    facilityCandidates?.serviceFacilities === serviceFacilitiesKey ? facilityCandidates.candidates : NO_CANDIDATES;

  const activeCandidates = useMemo(() => {
    return BOOKABLE_ACTOR_TYPES.flatMap((actorType) =>
      candidatesByActorType[actorType].filter((c) => !deselectedIds[actorType].has(c.schedule.id))
    );
  }, [candidatesByActorType, deselectedIds]);

  const schedules = useMemo(() => activeCandidates.map((c) => c.schedule), [activeCandidates]);
  const {
    slots,
    appointments,
    loading: resourcesLoading,
    error: resourcesError,
  } = useSchedulingResources(schedules, range, RESOURCE_OPTIONS);
  const services = useAppointmentServices(appointments);

  const { sources, serviceTypes, servicesPending, shownSlots, isOnShownCalendar } = useMemo(() => {
    const isSettled = (reference: string): boolean =>
      services.has(reference) || medplum.getCachedReference({ reference }) !== undefined;
    // The color the HealthcareService names, or else one picked by its reference, so it holds
    // whichever days are on show, for everyone, and as other service types come and go.
    const serviceColor = (reference: string): keyof typeof theme.colors => {
      const service = services.get(reference) ?? medplum.getCachedReference<HealthcareService>({ reference });
      return resolveThemeColor(theme, getSchedulingColor(service), fallbackColorIndex(reference));
    };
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
      matchesCalendarFilters(appointment, filters)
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
    // Hidden with the Book Appointment tab, as the selection follows the tab on show. A draft, and
    // not clickable: there is nothing booked yet to open.
    const drawnProposal = paneTab === 'appointment' ? proposal : undefined;
    const proposalReference = extractServiceTypeReferences(drawnProposal?.serviceType)[0]?.reference;
    const proposalSources = drawnProposal
      ? [
          {
            color: proposalReference ? serviceColor(proposalReference) : 'gray',
            slots: [],
            appointments: [drawnProposal],
            interactive: false,
            draft: true,
            label: 'Draft New Appointment',
          } satisfies MultiCalendarSource,
        ]
      : [];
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
      sources: [...calendarSources, ...serviceSources, ...proposalSources],
      serviceTypes: legend,
      servicesPending: groups.length < allGroups.length,
      shownSlots,
      isOnShownCalendar,
    };
  }, [activeCandidates, slots, appointments, filters, services, medplum, theme, paneTab, proposal]);

  const { timezones, anyUnknown } = useMemo(() => getCalendarTimezones(activeCandidates), [activeCandidates]);

  const startBooking = useCallback((interval: CalendarSelection): void => {
    setSelectedAppointment(undefined);
    setSelectedSlot(undefined);
    setNewBlockSlots(undefined);
    setBookingSelection(interval);
    setBlockHighlight(interval);
  }, []);

  const startBookingNow = useCallback((): void => {
    const durationMinutes = 30;
    const start = new Date();
    start.setMinutes(start.getMinutes() < 30 ? 30 : 60, 0, 0);
    const end = new Date(start.getTime() + durationMinutes * 60 * 1000);
    setPaneTab('appointment');
    startBooking({ start, end });
    calendarRef.current?.gotoDate(start);
  }, [startBooking]);

  const discard = useBookingPaneGuard();
  const { guard, reset: resetDirty } = discard;

  const closeBooking = useCallback((): void => {
    setBookingSelection(undefined);
    setProposal(undefined);
    setBlockHighlight(undefined);
    resetDirty();
  }, [resetDirty]);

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
      if (appointment.id !== selectedAppointment?.id) {
        setRescheduling(false);
      }
      closeBooking();
      setSelectedSlot(undefined);
      setNewBlockSlots(undefined);
      setSelectedAppointment(appointment);
    },
    [closeBooking, selectedAppointment?.id]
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
    setRescheduling(false);
  }, []);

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
  // cancelled, or a time off screen, already says why it isn't drawn.
  let hiddenNotice: string | undefined;
  const statuses: readonly string[] = RESOURCE_OPTIONS.appointmentStatuses;
  if (openAppointment && statuses.includes(openAppointment.status)) {
    if (!matchesCalendarFilters(openAppointment, filters)) {
      hiddenNotice = 'The calendar filters hide this appointment.';
    } else if (!isOnShownCalendar(openAppointment)) {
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
  if (openSlot && !schedules.some((schedule) => getReferenceString(schedule) === openSlot.schedule.reference)) {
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
  const calendarsLabel = calendarsOpen ? 'Hide Calendar Filters' : 'Show Calendar Filters';
  // Not counted: every view has a facility.
  const filterCount =
    (selectedServices?.length ? 1 : 0) +
    Object.values(panelItems)
      .flat()
      .filter((item) => !item.selected).length;
  const appliedFiltersLabel = filterCount > 0 ? `${filterCount} Applied` : undefined;

  // The pane beside the calendar shows one thing at a time. Opening any of them already
  // closes the others, so this only decides which wins if they ever hold something together.
  const showSlot = openSlot !== undefined && openAppointment === undefined;
  const showBooking = bookingSelection !== undefined && openAppointment === undefined && openSlot === undefined;
  const blocking = showBooking && paneTab === 'block';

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
        <CalendarsPanel
          items={panelItems}
          candidatesLoading={candidatesLoading}
          onToggle={toggleCandidate}
          filters={<CalendarFilters defaultValue={initialFilters} onChange={changeFilters} />}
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
          onRangeChange={setRange}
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
                    onClick={() => setCalendarsOpen((open) => !open)}
                  >
                    <IconFilter2Search size={16} />
                  </ActionIcon>
                </Tooltip>
              </Indicator>
              {appliedFiltersLabel && <VisuallyHidden id={appliedFiltersId}>{appliedFiltersLabel}</VisuallyHidden>}
            </>
          }
          toolbarEnd={
            <Tooltip label="New appointment" position="bottom" openDelay={500}>
              <ActionIcon size={32} radius="xl" aria-label="New appointment" onClick={startBookingNow}>
                <IconPlus size={16} />
              </ActionIcon>
            </Tooltip>
          }
          loading={resourcesLoading || servicesPending}
          onSelectInterval={startBooking}
          onSelectAppointment={selectAppointment}
          onSelectSlot={selectSlot}
          selection={blocking ? blockHighlight : bookingSelection}
          selectedId={openAppointment?.id ?? openSlot?.id}
        />
        <div className={classes.footer}>
          <CalendarTimezoneNotice timezones={timezones} anyUnknown={anyUnknown} />
          <CalendarLegend className={classes.legend} serviceTypes={serviceTypes} />
        </div>
      </div>
      {openAppointment && (
        <SidePane key={openAppointment.id} label="Appointment details" wide={rescheduling}>
          <PaneHeader title="Appointment Details" closeLabel="Close appointment details" onClose={closeAppointment} />
          {hiddenNotice && (
            <Alert color="blue" mb="sm">
              {hiddenNotice}
            </Alert>
          )}
          <AppointmentDetails
            appointment={openAppointment}
            canBypassSchedulingRules={canBypassSchedulingRules}
            cancellationReasonValueSet={appointmentCancellationReasonValueSet}
            onCancelled={props.onCancelled}
            onConfirmed={props.onConfirmed}
            onRescheduled={props.onRescheduled}
            onToggleRescheduling={setRescheduling}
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
        <SidePane label="Book appointment" wide={!blocking}>
          {/* Both panels stay mounted, so switching tabs loses nothing typed into either. */}
          <Tabs
            value={paneTab}
            onChange={(value) => setPaneTab(value as PaneTab)}
            variant="pills"
            radius="xl"
            classNames={{ root: classes.paneTabs, tab: classes.paneTab, panel: classes.paneTabPanel }}
          >
            <PaneHeader
              title={
                <Tabs.List>
                  <Tabs.Tab value="appointment">Book Appointment</Tabs.Tab>
                  <Tabs.Tab value="block">Block Time</Tabs.Tab>
                </Tabs.List>
              }
              closeLabel="Close booking form"
              onClose={closeBooking}
            />
            <Tabs.Panel value="appointment">
              <NewBookingForm
                options={{
                  defaultStart: bookingSelection.start,
                  defaultDateTime: bookingSelection.allDay ? undefined : bookingSelection.start,
                  canBypassSchedulingRules,
                  allowRecurring: true,
                  defaultServiceFacility:
                    selectedServiceFacilities?.length === 1 ? selectedServiceFacilities[0] : undefined,
                  defaultService: selectedServices?.length === 1 ? selectedServices[0] : undefined,
                }}
                procedureBinding={procedureBinding}
                diagnosisBinding={diagnosisBinding}
                mrnSystem={mrnSystem}
                commentMaxLength={appointmentCommentMaxLength}
                appointmentExtensions={appointmentExtensions}
                onChangeProposal={setProposal}
                onDirtyChange={discard.onBookingDirtyChange}
                onBooked={finishBooking}
              />
            </Tabs.Panel>
            <Tabs.Panel value="block">
              <BlockTimeForm
                candidatesByActorType={candidatesByActorType}
                defaultRange={bookingSelection}
                onChangeTime={setBlockHighlight}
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

interface NewBookingFormProps extends Omit<AppointmentBookingFormProps, 'draft'> {
  readonly options: NewBookingDraftOptions;
}

/**
 * The booking form over a draft held for as long as the booking pane is open.
 * @param props - The React props.
 * @returns The form.
 */
function NewBookingForm(props: NewBookingFormProps): JSX.Element {
  const { options, ...formProps } = props;
  const bookingDraft = useBookingDraft(options);
  return <AppointmentBookingForm {...formProps} draft={bookingDraft} />;
}

interface SidePaneProps {
  /** Names the pane for assistive technology. */
  readonly label: string;
  /** Whether the pane widens over the calendar, as it does for a time search. */
  readonly wide?: boolean;
  readonly children: ReactNode;
}

/**
 * The pane beside the calendar. Widened, it slides out over the calendar like a drawer, and
 * stays wide while it slides back.
 * @param props - The React props.
 * @returns The pane.
 */
function SidePane(props: SidePaneProps): JSX.Element {
  const { label, wide = false, children } = props;
  // Out over the calendar from widening until the slide back ends.
  const [extended, setExtended] = useState(wide);
  if (wide && !extended) {
    setExtended(true);
  }
  const closing = extended && !wide;
  const paneRef = useRef<HTMLElement>(null);
  // Before paint, as the slide back starts then and a reduced-motion one can end a frame later.
  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!closing || !pane) {
      return undefined;
    }
    // Only the slide back ends it, not an animation inside the pane, nor the slide open it cut
    // short. A cancelled slide back (the pane hidden, or its animation removed) ends it too, so
    // the pane can't stay wide. Listened for natively, as React has no `onAnimationCancel`.
    const settle = (event: AnimationEvent): void => {
      if (event.animationName === classes.paneSlideOut) {
        setExtended(false);
      }
    };
    pane.addEventListener('animationend', settle);
    pane.addEventListener('animationcancel', settle);
    return () => {
      pane.removeEventListener('animationend', settle);
      pane.removeEventListener('animationcancel', settle);
    };
  }, [closing]);
  return (
    <div className={classes.paneSlot}>
      <section
        ref={paneRef}
        className={cx(classes.pane, { [classes.paneWide]: extended, [classes.paneClosing]: closing })}
        aria-label={label}
      >
        {children}
      </section>
    </div>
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

function getFacilitiesKey(serviceFacilities: CalendarFilterValues['serviceFacilities']): string {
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

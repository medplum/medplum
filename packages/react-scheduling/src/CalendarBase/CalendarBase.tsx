// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  CalendarRef,
  DayHeaderInfo,
  EventApi,
  EventClickInfo,
  EventDisplayInfo,
  EventInput,
  EventSourceInput,
} from '@fullcalendar/react';
import FullCalendar, { useCalendarController } from '@fullcalendar/react';
import dayGridPlugin from '@fullcalendar/react/daygrid';
import interactionPlugin from '@fullcalendar/react/interaction';
import '@fullcalendar/react/skeleton.css';
import themePlugin from '@fullcalendar/react/themes/classic';
import '@fullcalendar/react/themes/classic/palette.css';
import '@fullcalendar/react/themes/classic/theme.css';
import timeGridPlugin from '@fullcalendar/react/timegrid';
import type { MantineColor } from '@mantine/core';
import {
  ActionIcon,
  Button,
  getThemeColor,
  Group,
  Loader,
  NativeSelect,
  Text,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { useDebouncedCallback } from '@mantine/hooks';
import type { WithId } from '@medplum/core';
import { assertNever } from '@medplum/core';
import type { Appointment, HealthcareServiceAvailableTime, Schedule, Slot } from '@medplum/fhirtypes';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import cx from 'clsx';
import type { JSX, ReactNode } from 'react';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { getPatientParticipant } from '../actors';
import { DatePickerButton } from '../DatePickerButton/DatePickerButton';
import type { CalendarRangeInfo, CalendarSelection, DateTimeRange } from '../types';
import { AppointmentPatientName } from './AppointmentPatientName';
import classes from './CalendarBase.module.css';
import {
  availableTimeToBusinessHoursEntry,
  filterBookedSlots,
  getGridRow,
  overlapsAny,
  SLOT_DURATION_MINUTES,
  splitAtMidnight,
} from './CalendarBase.utils';
import type { EventClickEffect } from './EventClickEffect';
import { EventClickEffectContext } from './EventClickEffect';
import { ShadingBlock } from './ShadingBlock';
import { minuteUnder, useShadingHover } from './useShadingHover';

export interface FhirEventSource {
  schedule?: WithId<Schedule>;
  slots: Slot[];
  appointments: Appointment[];
  color?: string;
  className?: string;
  /** False draws the source's events as not clickable, whatever click handlers the calendar has. */
  interactive?: boolean;
  /** Names each of the source's appointments in place of its patient. */
  label?: string;
  /** Among events at the same time, a source with a higher number is laid out further right. Defaults to 0. */
  columnOrder?: number;
}

export type ExtendedEvent = (
  | {
      type: 'appointment';
      appointment: Appointment;
      schedule?: WithId<Schedule>;
      label?: string;
    }
  | {
      type: 'slot';
      slot: Slot;
      schedule?: WithId<Schedule>;
    }
  | {
      type: 'shading';
      /** The part of a shaded block one day's column shows. */
      range: DateTimeRange;
    }
) & {
  interactive?: boolean;
};

function appointmentsToEvents(
  appointments: Appointment[],
  schedule: WithId<Schedule> | undefined,
  extra?: Partial<EventInput>,
  details?: { interactive?: boolean; label?: string }
): EventInput[] {
  return appointments
    .filter((appointment) => appointment.start && appointment.end)
    .map((appointment) => {
      const actor = getPatientParticipant(appointment)?.actor;
      const name = actor?.reference ? (actor.display ?? '') : 'No Patient';

      return {
        id: appointment.id,
        title: details?.label ?? name,
        start: appointment.start,
        end: appointment.end,
        extendedProps: { type: 'appointment', appointment, schedule, ...details } satisfies ExtendedEvent,
        className: `appointment ${appointment.status}`,
        ...extra,
      };
    });
}

/**
 * Draws an appointment as FullCalendar would, but names its patient from the patient's record.
 * @param info - What FullCalendar hands its event content.
 * @returns The appointment's content, or `true` to keep FullCalendar's own for everything else.
 */
function renderEventContent(info: EventDisplayInfo): JSX.Element | true {
  const ext = info.event.extendedProps as ExtendedEvent;
  if (ext.type !== 'appointment') {
    return true;
  }
  return (
    <>
      {info.timeText && <div className={info.timeClass}>{info.timeText}</div>}
      <div className={info.titleClass}>{ext.label ?? <AppointmentPatientName appointment={ext.appointment} />}</div>
    </>
  );
}

function isTodaysWeekday(info: DayHeaderInfo): boolean {
  const now = new Date();
  return (
    !info.dayNumberText && info.dow === now.getDay() && now >= info.view.currentStart && now < info.view.currentEnd
  );
}

function renderDayHeaderContent(info: DayHeaderInfo): JSX.Element {
  return (
    <span className={cx(classes.dayHeaderText, isTodaysWeekday(info) && classes.todayWeekday)}>
      {info.textParts.map((part, i) => (
        <span key={i} className={part.type === 'day' ? classes.dayNumber : undefined}>
          {part.value}
        </span>
      ))}
    </span>
  );
}

// What a click event's `detail` counts: the clicks in a row so far, or none for a key pressed on a focused event.
const KEY_PRESS = 0;
const SINGLE_CLICK = 1;
const DOUBLE_CLICK = 2;

// Held once, so FullCalendar isn't handed a new duration on every render.
const SLOT_DURATION = { minutes: SLOT_DURATION_MINUTES };

const VIEWS = {
  // FullCalendar's default order, after `columnOrder`. Month view keeps the default, listing a day by time.
  timeGrid: {
    eventOrder: 'columnOrder,start,-duration,allDay,title',
  },
  timeGridWeekdays: {
    type: 'timeGridWeek',
    weekends: false,
  },
  // Fewer, wider days than a week, so overlapping events have room.
  timeGridFourDay: {
    type: 'timeGrid',
    duration: { days: 4 },
  },
};

const VIEW_OPTIONS = [
  { label: 'Month', value: 'dayGridMonth' },
  { label: 'Week', value: 'timeGridWeek' },
  { label: 'Weekdays', value: 'timeGridWeekdays' },
  { label: '4 Day', value: 'timeGridFourDay' },
  { label: 'Day', value: 'timeGridDay' },
] as const;

function isWeekend(date: Date): boolean {
  return date.getDay() === 0 || date.getDay() === 6;
}

function slotTitle(slot: Slot): string {
  if (slot.status === 'free') {
    return 'Available';
  }
  if (slot.status === 'entered-in-error') {
    return 'Entered in error';
  }
  return 'Blocked';
}

function slotsToEvents(
  slots: Slot[],
  schedule: WithId<Schedule> | undefined,
  extra?: Partial<EventInput>,
  interactive?: boolean
): EventInput[] {
  return slots.map((slot) => ({
    id: slot.id,
    start: slot.start,
    end: slot.end,
    title: slotTitle(slot),
    extendedProps: { type: 'slot', slot, schedule, interactive } satisfies ExtendedEvent,
    className: `slot ${slot.status}`,
    ...extra,
  }));
}

export interface CalendarBaseProps extends Omit<
  React.ComponentProps<typeof FullCalendar>,
  // disallow specifying some FullCalendar props that we rely on
  | 'controller'
  | 'headerToolbar'
  | 'datesSet'
  | 'eventDidMount'
  | 'businessHours'
  | 'plugins'
  | 'eventClick'
  | 'loading'
  | 'ref'
  | 'views'
  | 'initialView'
> {
  onSelectAppointment?: (appointment: Appointment, schedule?: WithId<Schedule>) => void;
  onSelectSlot?: (slot: Slot, schedule?: WithId<Schedule>) => void;
  onDoubleClickAppointment?: (appointment: Appointment, schedule?: WithId<Schedule>) => void;
  onDoubleClickSlot?: (slot: Slot, schedule?: WithId<Schedule>) => void;
  onSelectInterval?: (interval: CalendarSelection) => void;
  /**
   * The time range to highlight on the calendar. Passing a range or `null` makes the highlight controlled.
   * Leaving it `undefined` lets the calendar control the highlight itself, e.g. by user clicks.
   */
  selection?: DateTimeRange | null;
  /** The id of the event to mark `selected`, such as the appointment open in a details pane. */
  selectedId?: string;
  eventSources: FhirEventSource[];
  /** The view the calendar opens on, which has to be one the view dropdown offers. */
  initialView?: (typeof VIEW_OPTIONS)[number]['value'];

  /**
   * Called when the calendar moves to other dates, with two ranges, both `end` exclusive:
   * - `range`: the days drawn on the grid. A month view draws whole weeks, so its range reaches into
   *   the months on either side.
   * - `info.period`: the dates the view is of, such as just the month. A Weekdays view's period still
   *   includes the weekend its grid hides.
   *
   * These are FullCalendar's `activeRange` and `currentRange`.
   */
  onRangeChange?: (range: DateTimeRange, info: CalendarRangeInfo) => void;
  className?: string;
  availableTime?: HealthcareServiceAvailableTime[];
  /**
   * Stretches of time shaded behind the events, such as when a visit could be booked. Drawn as given, so
   * the caller merges any that overlap. Events with shading behind them are narrowed, so some of it shows
   * beside them. Not drawn in month view. A new array redraws the shading, so keep the same one between
   * renders.
   *
   * With `onSelectInterval`, a click on an event goes to the shading behind it, selecting the grid row there,
   * and does nothing where there is none. Enter opens the event. So does a double click, but its first click
   * still selects any shading behind the event.
   */
  shading?: readonly DateTimeRange[];
  /** A Mantine theme color such as `teal` or `teal.3`, or any CSS color. Defaults to gray. */
  shadingColor?: MantineColor;
  /**
   * Called with the minute under the pointer, not snapped to the grid's rows, each time it changes while the
   * pointer is over `shading`, and with `undefined` once it is not. Shading behind an appointment or slot counts
   * only with `onSelectInterval`, when a click there selects it.
   */
  onHoverShading?: (instant: Date | undefined) => void;
  loading?: boolean;
  /** Placed at the start of the toolbar, before the navigation buttons. */
  toolbarStart?: ReactNode;
  /** Placed at the end of the toolbar, after the view toggle. */
  toolbarEnd?: ReactNode;
}

/** Imperative handle on a calendar. */
export interface CalendarHandle {
  /**
   * Pages the calendar to the day holding `date`, such as that of an appointment just booked.
   * Stays put when that day is already on screen; switches the view from "Weekdays" to "Week"
   * if the date is on a weekend.
   */
  readonly gotoDate: (date: Date) => void;
  /** Pages the calendar on to the days after the ones on screen, as its "Next" button does. */
  readonly next: () => void;
}

// Some common calendar features:
// - basic styling & calendar headers components
// - event double click handlers
// - availability overlay input in format of `HealthcareService.availableTime`
export const CalendarBase = forwardRef<CalendarHandle, CalendarBaseProps>(function CalendarBase(props, ref) {
  const colorScheme = useComputedColorScheme();
  const controller = useCalendarController();
  const viewType = controller.view?.type;

  useImperativeHandle(
    ref,
    () => ({
      gotoDate: (date) => {
        // Views like 4 Day start at the date they're paged to, which would shift days already in view.
        const view = controller.view;
        if (view && date >= view.activeStart && date < view.activeEnd) {
          return;
        }
        // Weekdays has no column for a weekend day, so show the whole week instead.
        if (controller.view?.type === 'timeGridWeekdays' && isWeekend(date)) {
          controller.changeView('timeGridWeek');
        }
        controller.gotoDate(date);
      },
      next: () => controller.next(),
    }),
    [controller]
  );

  // Weekdays shows a picked weekend day's week but moves its own date off the weekend, so the picker
  // marks the day picked for as long as it is in the period on show.
  const [pickedDay, setPickedDay] = useState<Date>();
  const view = controller.view;
  const markedDay =
    pickedDay && view && pickedDay >= view.currentStart && pickedDay < view.currentEnd
      ? pickedDay
      : (controller.getDate() ?? new Date());

  function showMonth(month: Date): void {
    // Weekdays has no column for a weekend 1st, and a Saturday's week falls in the month
    // before, so go to the month's first weekday.
    if (viewType === 'timeGridWeekdays' && isWeekend(month)) {
      controller.gotoDate(new Date(month.getFullYear(), month.getMonth(), month.getDay() === 6 ? 3 : 2));
    } else {
      controller.gotoDate(month);
    }
  }

  const {
    onRangeChange,
    className,
    availableTime,
    shading,
    shadingColor = 'gray',
    onHoverShading,
    onSelectAppointment,
    onSelectSlot,
    onDoubleClickAppointment,
    onDoubleClickSlot,
    onSelectInterval,
    selection,
    selectedId,
    loading,
    toolbarStart,
    toolbarEnd,
    initialView = 'timeGridWeek',
    ...fullCalendarProps
  } = props;

  const fhirEventSources = useMemo(
    () =>
      props.eventSources.map((fhirSource): EventSourceInput => {
        const { schedule, slots, appointments, interactive, label, columnOrder = 0, ...source } = fhirSource;
        const filteredSlots = filterBookedSlots(slots, appointments);

        const appointmentExtra = {
          interactive: interactive ?? Boolean(props.onSelectAppointment || props.onDoubleClickAppointment),
          columnOrder,
        };

        const slotExtra = {
          interactive: interactive ?? Boolean(props.onSelectSlot || props.onDoubleClickSlot),
          columnOrder,
          display: viewType === 'dayGridMonth' ? 'none' : 'auto', // Hide slots in month view
        };

        return {
          ...source,
          events: [
            ...appointmentsToEvents(appointments, schedule, appointmentExtra, { interactive, label }),
            ...slotsToEvents(filteredSlots, schedule, slotExtra, interactive),
          ],
        };
      }),
    [
      props.eventSources,
      props.onDoubleClickAppointment,
      props.onSelectAppointment,
      props.onSelectSlot,
      props.onDoubleClickSlot,
      viewType,
    ]
  );

  // Month view has no time grid to shade.
  const shadingOnShow = viewType === 'dayGridMonth' || !shading?.length ? undefined : shading;
  const eventSources = useMemo((): EventSourceInput[] => {
    if (!shadingOnShow) {
      return fhirEventSources;
    }
    const shadingSource: EventSourceInput = {
      // Clears the theme's own fill so only the block's color shows.
      color: 'transparent',
      display: 'background',
      // Cut here rather than by FullCalendar so each piece carries its own start and end.
      events: splitAtMidnight(shadingOnShow).map((range) => ({
        start: range.start,
        end: range.end,
        extendedProps: { type: 'shading', range } satisfies ExtendedEvent,
      })),
    };
    return [...fhirEventSources, shadingSource];
  }, [fhirEventSources, shadingOnShow]);

  const rawEventClick = useCallback(
    (eventClickInfo: EventClickInfo) => {
      const ext = eventClickInfo.event.extendedProps as ExtendedEvent;
      // FullCalendar's `interactive` only takes an event out of the tab order; it still reports clicks.
      if (ext.interactive === false) {
        return;
      }
      if (ext.type === 'appointment') {
        onSelectAppointment?.(ext.appointment, ext.schedule);
      } else if (ext.type === 'slot') {
        onSelectSlot?.(ext.slot, ext.schedule);
      } else if (ext.type !== 'shading') {
        assertNever(ext);
      }
    },
    [onSelectAppointment, onSelectSlot]
  );

  const eventDoubleClickHandler = useCallback(
    (e: EventApi): boolean => {
      const ext = e.extendedProps as ExtendedEvent;
      if (ext?.type === 'appointment') {
        onDoubleClickAppointment?.(ext.appointment, ext.schedule);
        return true;
      } else if (ext.type === 'slot') {
        onDoubleClickSlot?.(ext.slot, ext.schedule);
      } else if (ext.type !== 'shading') {
        assertNever(ext);
      }
      return false;
    },
    [onDoubleClickAppointment, onDoubleClickSlot]
  );

  // Add slight delay to click handler to permit double-clicks to register (but only when
  // there is a double click handler).
  const hasDoubleClickHandler = Boolean(onDoubleClickAppointment || onDoubleClickSlot);
  const eventClickDebounced = useDebouncedCallback(rawEventClick, 100);
  const openEvent = hasDoubleClickHandler ? eventClickDebounced : rawEventClick;

  const calendarRef = useRef<CalendarRef>(null);
  const ownsSelection = selection !== undefined;
  const clicksPassThrough = Boolean(shadingOnShow && onSelectInterval);
  const eventClick = (info: EventClickInfo): void => {
    const clickCount = info.jsEvent.detail;
    if (!clicksPassThrough || clickCount === KEY_PRESS) {
      openEvent(info);
    } else if (clickCount === SINGLE_CLICK) {
      const minute = minuteUnder(info.jsEvent, { throughEvents: true });
      if (minute !== undefined) {
        const row = getGridRow(new Date(minute));
        if (!ownsSelection) {
          calendarRef.current?.getApi().select(row.start, row.end);
        }
        onSelectInterval?.({ ...row, allDay: false });
      }
    } else if (clickCount === DOUBLE_CLICK) {
      const isAppointment = (info.event.extendedProps as ExtendedEvent).type === 'appointment';
      // A handler for double clicks is called from `handleDblClick`.
      if (!(isAppointment ? onDoubleClickAppointment : onDoubleClickSlot)) {
        rawEventClick(info);
      }
    }
  };

  // FullCalendar creates new elements on each render rather than recycling them,
  // so dblclick listeners are cleaned up automatically when the old element is GC'd
  // — no eventWillUnmount teardown needed. The WeakMap and callback Ref let the
  // single stable listener read the latest event data and prop without being
  // re-registered on every render.
  const eventDataRef = useRef(new WeakMap<Element, EventApi>());
  const eventDoubleClickRef = useRef(eventDoubleClickHandler);
  useEffect(() => {
    eventDoubleClickRef.current = eventDoubleClickHandler;
  }, [eventDoubleClickHandler]);

  const handleDblClick = useCallback(
    (e: Event) => {
      const event = eventDataRef.current.get(e.currentTarget as Element);
      if (event) {
        // The first click started a timer for `handleSelectEvent`; cancel that pending
        // event since we are emitting the double-click instead.
        eventClickDebounced.cancel();
        eventDoubleClickRef.current?.(event);
      }
    },
    [eventClickDebounced]
  );

  const businessHours = availableTime?.flatMap(availableTimeToBusinessHoursEntry);

  const selectable = Boolean(onSelectInterval || selection);

  // FullCalendar owns the highlight and only a pointer gesture ever sets it, so the
  // prop has to be pushed in. Keyed on the instants rather than the object: a host
  // reporting the interval back hands over a fresh pair of `Date`s each time, and
  // clearing is its own case only because `unselectAuto` is false.
  const startMs = selection?.start.getTime();
  const endMs = selection?.end.getTime();
  const [selectCount, setSelectCount] = useState(0);
  useEffect(() => {
    const api = calendarRef.current?.getApi();
    if (!api) {
      return;
    }
    if (startMs !== undefined && endMs !== undefined) {
      api.select(startMs, endMs);
    } else {
      api.unselect();
    }
  }, [startMs, endMs, selectCount]);

  const theme = useMantineTheme();
  const shadingCssColor = getThemeColor(shadingColor, theme);
  const renderBackgroundEventContent = useCallback(
    (info: EventDisplayInfo): JSX.Element | true => {
      const ext = info.event.extendedProps as ExtendedEvent;
      // `true` keeps FullCalendar's default for other background events.
      return ext.type === 'shading' ? <ShadingBlock range={ext.range} color={shadingCssColor} /> : true;
    },
    [shadingCssColor]
  );

  const { overShading, hoverProps } = useShadingHover(shadingOnShow, onHoverShading, {
    throughEvents: clicksPassThrough,
  });
  let clickEffect: EventClickEffect = 'open';
  if (clicksPassThrough) {
    clickEffect = overShading ? 'pick' : 'none';
  }

  const isOverShading = (event: EventApi): boolean => {
    const { start, end } = event;
    const isShading = (event.extendedProps as ExtendedEvent).type === 'shading';
    return !!shadingOnShow && !isShading && !!start && !!end && overlapsAny({ start, end }, shadingOnShow);
  };

  return (
    <div data-testid="calendar" className={cx(classes.wrapper, className)} {...hoverProps}>
      <Group justify="space-between" pb="sm">
        <Group gap="md">
          {toolbarStart}
          <Button variant="default" size="sm" h={32} fw={400} onClick={() => controller.today()}>
            Today
          </Button>
          <Group gap="xs">
            <ActionIcon
              variant="default"
              size={32}
              radius="xl"
              c="dimmed"
              aria-label="Previous"
              onClick={() => controller.prev()}
            >
              <IconChevronLeft size={16} />
            </ActionIcon>
            <ActionIcon
              variant="default"
              size={32}
              radius="xl"
              c="dimmed"
              aria-label="Next"
              onClick={() => controller.next()}
            >
              <IconChevronRight size={16} />
            </ActionIcon>
          </Group>
          <Group>
            <DatePickerButton
              size="compact-md"
              label={
                <Text component="span" fz="h4" fw={700} lh="h4">
                  {controller.view?.title}
                </Text>
              }
              date={markedDay}
              onChangeMonth={showMonth}
              // Month, Week and Weekdays go to the month or week holding the day; Day and 4 Day start on it.
              onPickDay={(day) => {
                setPickedDay(day);
                controller.gotoDate(day);
              }}
            />
            {loading && <Loader size="sm" />}
          </Group>
        </Group>
        <Group gap="sm">
          <NativeSelect
            aria-label="View"
            // Match the toolbar's 32px buttons. Mantine sets `--input-height` from the size itself.
            styles={{ wrapper: { '--input-height-sm': '32px' } }}
            value={viewType ?? initialView}
            onChange={(e) => controller.changeView(e.currentTarget.value)}
            data={VIEW_OPTIONS}
          />
          {toolbarEnd}
        </Group>
      </Group>
      <EventClickEffectContext.Provider value={clickEffect}>
        <FullCalendar
          height="100%"
          plugins={[timeGridPlugin, dayGridPlugin, themePlugin, interactionPlugin]}
          initialView={initialView}
          slotMinHeight={38}
          slotDuration={SLOT_DURATION}
          eventShortHeight={33}
          colorScheme={colorScheme}
          displayEventEnd={false}
          eventTimeFormat={{ timeStyle: 'short' }}
          allDaySlot={false}
          views={VIEWS}
          selectable={selectable}
          unselectAuto={false} // keep selected even if user clicks elsewhere, like booking form
          select={(eventInfo) => {
            // `api.select` above comes back through here with a null `jsEvent`; only a
            // pointer gesture is news to the host.
            if (!eventInfo.jsEvent) {
              return;
            }
            onSelectInterval?.({ start: eventInfo.start, end: eventInfo.end, allDay: eventInfo.allDay });
            if (ownsSelection) {
              setSelectCount((count) => count + 1);
            }
          }}
          eventContent={renderEventContent}
          backgroundEventContent={renderBackgroundEventContent}
          dayHeaderContent={renderDayHeaderContent}
          dayCellTopInnerClass={classes.dayCellTopInner}
          slotHeaderInnerClass={classes.slotHeaderInner}
          nowIndicatorLineClass={classes.nowIndicatorLine}
          nowIndicatorDotClass={classes.nowIndicatorDot}
          nowIndicatorHeaderClass={classes.nowIndicatorHeader}
          {...fullCalendarProps}
          ref={calendarRef}
          eventSources={eventSources}
          controller={controller}
          headerToolbar={false}
          datesSet={(info) =>
            onRangeChange?.(
              { start: info.start, end: info.end },
              { period: { start: info.view.currentStart, end: info.view.currentEnd } }
            )
          }
          className={cx(classes.calendar, controller.view?.type)}
          eventDidMount={(info) => {
            if (hasDoubleClickHandler && (info.event.extendedProps as ExtendedEvent).interactive !== false) {
              eventDataRef.current.set(info.el, info.event);
              info.el.addEventListener('dblclick', handleDblClick);
            }
          }}
          businessHours={businessHours}
          eventClick={eventClick}
          eventClass={(evt) =>
            cx(props.eventClass, classes.event, {
              [classes.clickable]: evt.isInteractive,
              [classes.clicksThrough]: clicksPassThrough && isOverShading(evt.event),
              [classes.shortEvent]: evt.isShort,
              // Judged when the event is drawn, so one that ends while on show stays unmarked until redrawn.
              past: !!evt.event.end && evt.event.end.getTime() <= Date.now(),
              selected: evt.event.id === selectedId,
              [classes.overShading]: isOverShading(evt.event),
            })
          }
          eventTimeClass={cx(props.eventTimeClass, classes.eventTime)}
          eventTitleClass={cx(props.eventTitleClass, classes.eventTitle)}
          eventInnerClass={cx(props.eventInnerClass, classes.eventInner)}
          backgroundEventClass={cx(props.backgroundEventClass, classes.backgroundEvent)}
          backgroundEventInnerClass={cx(props.backgroundEventInnerClass, classes.backgroundEventInner)}
          listItemEventBeforeClass={cx(props.listItemEventBeforeClass, classes.listItemEventBefore)}
          nonBusinessHoursClass={cx(props.nonBusinessHoursClass, classes.nonBusinessHours)}
          dayLaneClass={cx(props.dayLaneClass, classes.dayLane, selectable && classes.clickable)}
          dayLaneInnerClass={cx(props.dayLaneInnerClass, classes.dayLaneInner)}
          dayCellClass={cx(props.dayCellClass, selectable && classes.clickable)}
          highlightClass={cx(props.highlightClass, classes.selectedRange)}
        />
      </EventClickEffectContext.Provider>
    </div>
  );
});

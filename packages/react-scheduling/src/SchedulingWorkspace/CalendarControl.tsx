// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import type { WithId } from '@medplum/core';
import type { Appointment, HealthcareService, Location, Reference } from '@medplum/fhirtypes';
import type { JSX, ReactNode } from 'react';
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from 'react';
import type { ActorSelections } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { CalendarSelection, DateTimeRange } from '../types';

/** Times shaded behind the grid's events, such as where a visit could go. */
export interface CalendarShadingControl {
  readonly ranges: readonly DateTimeRange[] | undefined;
  readonly color: MantineColor | undefined;
  /** Called with the instant under the pointer on the shading, and with undefined once it leaves. */
  readonly onHover?: (instant: Date | undefined) => void;
}

/** An appointment not yet written, drawn as a draft that can't be clicked. */
export interface CalendarDraft {
  readonly appointment: Appointment;
  /** Names the appointment in place of its patient. */
  readonly label: string;
  /** Draws it fainter, as a time being looked at rather than one chosen. */
  readonly preview?: boolean;
}

/**
 * The filters a form sets on the calendar, in place of the filters pane's: the calendars at its service facility
 * offering its visit type, or once it names anyone, just theirs.
 */
export interface FormFiltersControl {
  /** Without one, the filters pane still decides the calendar. */
  readonly serviceFacility: Reference<Location> | WithId<Location> | undefined;
  readonly service: WithId<HealthcareService> | undefined;
  readonly selections: ActorSelections;
}

/**
 * What the pane on show controls on the workspace's calendar. Each kind has one owner at a time: a
 * kind present here, even with an undefined value, is held by a component.
 */
export interface CalendarControls {
  /** The time to mark on the grid, such as the one a form holds. */
  readonly highlight?: DateTimeRange;
  /** Takes a click or drag on the grid, in place of the workspace's own handling. */
  readonly clicks?: (interval: CalendarSelection) => void;
  readonly shading?: CalendarShadingControl;
  /** Drawn in order, so later drafts sit over earlier ones. */
  readonly drafts?: readonly CalendarDraft[];
  /**
   * An appointment on file drawn where it is, as it looks, but not clickable, whatever calendars are on show,
   * such as a visit being moved.
   */
  readonly pinned?: Appointment;
  readonly formFilters?: FormFiltersControl;
}

export type CalendarControlKind = keyof CalendarControls;

/** Takes control of a kind, returning what gives it up. */
type RegisterControl = <K extends CalendarControlKind>(kind: K, value: CalendarControls[K]) => () => void;

const ControlsContext = createContext<CalendarControls>({});
const RegisterContext = createContext<RegisterControl>(() => {
  throw new Error('Calendar controls must be inside a CalendarControlProvider');
});
/**
 * Whether the controls below belong to the pane on show. A hidden tab stays mounted to keep what was
 * typed, but controls nothing until it is shown again.
 */
export const CalendarControlActive = createContext(true);

/**
 * Holds the controls taken by the components below it, for the calendar to read with
 * {@link useCalendarControls}.
 * @param props - The React props.
 * @param props.children - The calendar, and the panes controlling it.
 * @returns The provider.
 */
export function CalendarControlProvider(props: { readonly children: ReactNode }): JSX.Element {
  const [controls, setControls] = useState<CalendarControls>({});

  const register = useCallback<RegisterControl>((kind, value) => {
    setControls((previous) => {
      // Two components controlling one kind would each clear the other's on unmount, so a second is a bug.
      if (import.meta.env.NODE_ENV !== 'production' && kind in previous) {
        throw new Error(`A "${kind}" calendar control is already registered`);
      }
      return { ...previous, [kind]: value };
    });
    return () => setControls(({ [kind]: _released, ...rest }) => rest);
  }, []);

  return (
    <RegisterContext.Provider value={register}>
      <ControlsContext.Provider value={controls}>{props.children}</ControlsContext.Provider>
    </RegisterContext.Provider>
  );
}

/**
 * @returns The controls taken now, a kind left undefined when none is.
 */
export function useCalendarControls(): CalendarControls {
  return useContext(ControlsContext);
}

/**
 * Takes control of one kind for the calling component while it is mounted and active (see
 * {@link CalendarControlActive}). Only one component may control each kind at a time.
 * @param kind - The kind controlled.
 * @param value - The value, or undefined for none while still holding the kind.
 */
export function useCalendarControl<K extends CalendarControlKind>(kind: K, value: CalendarControls[K]): void {
  const register = useContext(RegisterContext);
  const active = useContext(CalendarControlActive);
  // Layout, not passive: the calendar redraws with the new value before the browser paints the old one.
  useLayoutEffect(() => (active ? register(kind, value) : undefined), [active, register, kind, value]);
}

/**
 * Marks a time on the workspace's calendar while mounted. Renders nothing.
 * @param props - The React props.
 * @param props.range - The time to mark, or undefined for none, e.g. while a form holds no whole range.
 * @returns Nothing.
 */
export function CalendarHighlight(props: { readonly range: DateTimeRange | undefined }): null {
  useCalendarControl('highlight', props.range);
  return null;
}

/**
 * Takes the workspace calendar's clicks and drags while mounted. Renders nothing.
 * @param props - The React props.
 * @param props.onSelect - Called with the time clicked or dragged out. Keep it stable: a new one re-registers.
 * @returns Nothing.
 */
export function CalendarClicks(props: { readonly onSelect: (interval: CalendarSelection) => void }): null {
  useCalendarControl('clicks', props.onSelect);
  return null;
}

/**
 * Shades times on the workspace's calendar while mounted. Renders nothing.
 * @param props - The React props: the ranges, their color, and what follows the pointer over them. Keep
 * `ranges` and `onHover` stable: a new one re-registers.
 * @returns Nothing.
 */
export function CalendarShading(props: CalendarShadingControl): null {
  const { ranges, color, onHover } = props;
  useCalendarControl(
    'shading',
    useMemo(() => ({ ranges, color, onHover }), [ranges, color, onHover])
  );
  return null;
}

/**
 * Draws appointments not yet written on the workspace's calendar while mounted. Renders nothing.
 * @param props - The React props.
 * @param props.drafts - The drafts, all in one array so their order doesn't depend on mount order. Keep it
 * stable: a new array re-registers.
 * @returns Nothing.
 */
export function CalendarDrafts(props: { readonly drafts: readonly CalendarDraft[] }): null {
  useCalendarControl('drafts', props.drafts);
  return null;
}

/**
 * Keeps an appointment on file drawn where it is on the workspace's calendar while mounted, not clickable.
 * Renders nothing.
 * @param props - The React props.
 * @param props.appointment - The appointment, drawn as given in place of any copy the calendar loads.
 * @returns Nothing.
 */
export function CalendarPinned(props: { readonly appointment: Appointment }): null {
  useCalendarControl('pinned', props.appointment);
  return null;
}

/**
 * Narrows the workspace's calendar to a form's service facility, visit type and actors while mounted.
 * Renders nothing.
 * @param props - The React props. Keep `selections` stable: a new one re-registers.
 * @returns Nothing.
 */
export function CalendarFormFilters(props: FormFiltersControl): null {
  const { serviceFacility, service, selections } = props;
  useCalendarControl(
    'formFilters',
    useMemo(() => ({ serviceFacility, service, selections }), [serviceFacility, service, selections])
  );
  return null;
}

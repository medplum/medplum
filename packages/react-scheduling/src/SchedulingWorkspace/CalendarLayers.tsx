// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX, ReactNode } from 'react';
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import type { CalendarSelection, DateTimeRange } from '../types';

/** What the pane on show tells the workspace's calendar, one value per kind of layer. */
export interface CalendarLayers {
  /** The time to mark on the grid, such as the one a form holds. */
  readonly highlight?: DateTimeRange;
  /** Takes a click or drag on the grid, in place of the workspace's own handling. */
  readonly clicks?: (interval: CalendarSelection) => void;
}

export type CalendarLayerKind = keyof CalendarLayers;

/** Sets a kind's layer, returning what clears it. */
type RegisterLayer = <K extends CalendarLayerKind>(kind: K, value: CalendarLayers[K]) => () => void;

const LayersContext = createContext<CalendarLayers>({});
const RegisterContext = createContext<RegisterLayer>(() => {
  throw new Error('Calendar layers must be inside a CalendarLayersProvider');
});
/**
 * Whether the layers below belong to the pane on show. A hidden tab stays mounted to keep what was
 * typed, but its layers register nothing until it is shown again.
 */
export const CalendarLayersActive = createContext(true);

/**
 * Holds the layers registered by the components below it, for the calendar to read with
 * {@link useCalendarLayers}.
 * @param props - The React props.
 * @param props.children - The calendar, and the panes describing it.
 * @returns The provider.
 */
export function CalendarLayersProvider(props: { readonly children: ReactNode }): JSX.Element {
  const [layers, setLayers] = useState<CalendarLayers>({});
  // Two components registering one kind would each clear the other's on unmount, so a second is a bug.
  const registered = useRef(new Set<CalendarLayerKind>());

  const register = useCallback<RegisterLayer>((kind, value) => {
    if (import.meta.env.NODE_ENV !== 'production' && registered.current.has(kind)) {
      throw new Error(`A "${kind}" calendar layer is already registered`);
    }
    registered.current.add(kind);
    setLayers((previous) => ({ ...previous, [kind]: value }));
    return () => {
      registered.current.delete(kind);
      setLayers((previous) => ({ ...previous, [kind]: undefined }));
    };
  }, []);

  return (
    <RegisterContext.Provider value={register}>
      <LayersContext.Provider value={layers}>{props.children}</LayersContext.Provider>
    </RegisterContext.Provider>
  );
}

/**
 * @returns The layers registered now, a kind left undefined when none is.
 */
export function useCalendarLayers(): CalendarLayers {
  return useContext(LayersContext);
}

/**
 * Registers the calling component's layer of one kind while it is mounted and active (see
 * {@link CalendarLayersActive}). Only one component may register each kind at a time.
 * @param kind - The kind of layer.
 * @param value - The layer, or undefined for none while still holding the kind.
 */
export function useCalendarLayer<K extends CalendarLayerKind>(kind: K, value: CalendarLayers[K]): void {
  const register = useContext(RegisterContext);
  const active = useContext(CalendarLayersActive);
  // Layout, not passive: the calendar redraws with the new layer before the browser paints the old one.
  useLayoutEffect(() => (active ? register(kind, value) : undefined), [active, register, kind, value]);
}

/**
 * Marks a time on the workspace's calendar while mounted. Renders nothing.
 * @param props - The React props.
 * @param props.range - The time to mark, or undefined for none, e.g. while a form holds no whole range.
 * @returns Nothing.
 */
export function CalendarHighlight(props: { readonly range: DateTimeRange | undefined }): null {
  useCalendarLayer('highlight', props.range);
  return null;
}

/**
 * Takes the workspace calendar's clicks and drags while mounted. Renders nothing.
 * @param props - The React props.
 * @param props.onSelect - Called with the time clicked or dragged out. Keep it stable: a new one re-registers.
 * @returns Nothing.
 */
export function CalendarClicks(props: { readonly onSelect: (interval: CalendarSelection) => void }): null {
  useCalendarLayer('clicks', props.onSelect);
  return null;
}

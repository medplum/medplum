// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MouseEvent } from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { DateTimeRange } from '../types';

// The attributes `ShadingBlock` says when its block starts and ends in, in milliseconds.
const SHADING_START_ATTRIBUTE = 'data-shading-start';
const SHADING_END_ATTRIBUTE = 'data-shading-end';

// The classes `CalendarBase` gives the events it draws in front of the blocks.
const FOREGROUND_EVENT_SELECTOR = '.appointment, .slot';

const MINUTE_MS = 60 * 1000;

// FullCalendar lays its rows out by wall-clock time, which runs an hour more or less than real time across
// a clock change.
function wallClock(ms: number): number {
  return ms - new Date(ms).getTimezoneOffset() * MINUTE_MS;
}

// The minute a block shows at a height on screen: the block runs evenly from its start at its top edge to
// its end at its bottom edge, whatever the grid's rows are.
function minuteAt(block: Element, clientY: number): number {
  const start = wallClock(Number(block.getAttribute(SHADING_START_ATTRIBUTE)));
  const end = wallClock(Number(block.getAttribute(SHADING_END_ATTRIBUTE)));
  const rect = block.getBoundingClientRect();
  const share = Math.min(Math.max((clientY - rect.top) / rect.height, 0), 1);
  // The end is the first instant after the block, so its bottom edge reads as its last minute.
  const wall = new Date(Math.min(start + share * (end - start), end - 1));
  return new Date(
    wall.getUTCFullYear(),
    wall.getUTCMonth(),
    wall.getUTCDate(),
    wall.getUTCHours(),
    wall.getUTCMinutes()
  ).getTime();
}

// FullCalendar lays the events' container over the whole of a day's column, in front of the background
// events, so a block never hears the pointer itself. Ask the document what is under the pointer instead,
// stopping at an event drawn in front of the block. `elementsFromPoint` skips elements with
// `pointer-events: none`, so an event the pointer passes through does not hide the block behind it.
function minuteUnder(clientX: number, clientY: number): number | undefined {
  for (const element of document.elementsFromPoint(clientX, clientY)) {
    if (element.closest(FOREGROUND_EVENT_SELECTOR)) {
      return undefined;
    }
    if (element.hasAttribute(SHADING_START_ATTRIBUTE)) {
      return minuteAt(element, clientY);
    }
  }
  return undefined;
}

export interface ShadingHoverProps {
  readonly onMouseMove?: (event: MouseEvent) => void;
  readonly onMouseLeave?: () => void;
  readonly onScrollCapture?: () => void;
}

/**
 * Reports the minute under the pointer while it is over a shaded block with no event in front of it.
 * @param blocks - The blocks on show, if any.
 * @param onHoverShading - Called with the minute under the pointer each time it changes, and with
 * `undefined` once the pointer is off the blocks, over an event, or out of the calendar.
 * @returns The handlers to spread onto the element wrapping the calendar; none while there are no blocks.
 */
export function useShadingHover(
  blocks: readonly DateTimeRange[] | undefined,
  onHoverShading: ((instant: Date | undefined) => void) | undefined
): ShadingHoverProps {
  const enabled = Boolean(blocks && onHoverShading);
  const latestOnHoverShading = useRef(onHoverShading);
  useEffect(() => {
    latestOnHoverShading.current = onHoverShading;
  }, [onHoverShading]);

  const pointer = useRef<{ clientX: number; clientY: number } | undefined>(undefined);
  const reported = useRef<number | undefined>(undefined);
  const update = useCallback((): void => {
    const minute = pointer.current && minuteUnder(pointer.current.clientX, pointer.current.clientY);
    if (minute !== reported.current) {
      reported.current = minute;
      latestOnHoverShading.current?.(minute === undefined ? undefined : new Date(minute));
    }
  }, []);

  // Blocks that change under a pointer that stays put can leave another minute, or none, under it.
  useEffect(() => {
    if (!enabled) {
      pointer.current = undefined;
    }
    update();
  }, [enabled, blocks, update]);

  const onMouseMove = useCallback(
    (event: MouseEvent): void => {
      pointer.current = { clientX: event.clientX, clientY: event.clientY };
      update();
    },
    [update]
  );
  const onMouseLeave = useCallback((): void => {
    pointer.current = undefined;
    update();
  }, [update]);
  // Scrolling the grid moves the blocks under a pointer that stays put.
  return enabled ? { onMouseMove, onMouseLeave, onScrollCapture: update } : {};
}

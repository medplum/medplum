// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MouseEvent } from 'react';
import { useCallback, useEffect, useRef } from 'react';
import { Temporal } from 'temporal-polyfill';
import type { DateTimeRange } from '../types';

// Set by `ShadingBlock`: its block's start and end, in epoch milliseconds.
const SHADING_START_ATTRIBUTE = 'data-shading-start';
const SHADING_END_ATTRIBUTE = 'data-shading-end';

// The classes `CalendarBase` gives the events it draws in front of the blocks.
const FOREGROUND_EVENT_SELECTOR = '.appointment, .slot';

interface Point {
  readonly clientX: number;
  readonly clientY: number;
}

// The minute at `clientY`, read linearly from the block's top (its start) to its bottom (its end) in wall-clock
// time, as FullCalendar lays its rows out by wall clock, which skips or repeats an hour at a clock change.
function minuteAt(block: Element, clientY: number): number {
  const timeZone = Temporal.Now.timeZoneId();
  const wallClock = (attribute: string): Temporal.PlainDateTime =>
    Temporal.Instant.fromEpochMilliseconds(Number(block.getAttribute(attribute)))
      .toZonedDateTimeISO(timeZone)
      .toPlainDateTime();
  const start = wallClock(SHADING_START_ATTRIBUTE);
  const span = start.until(wallClock(SHADING_END_ATTRIBUTE), { largestUnit: 'millisecond' }).milliseconds;
  const rect = block.getBoundingClientRect();
  const share = Math.min(Math.max((clientY - rect.top) / rect.height, 0), 1);
  // The end is exclusive, so the bottom edge reads as the last minute.
  return start
    .add({ milliseconds: Math.min(Math.floor(share * span), span - 1) })
    .round({ smallestUnit: 'minute', roundingMode: 'floor' })
    .toZonedDateTime(timeZone).epochMilliseconds;
}

// FullCalendar's events layer covers each day's column in front of the background events, so a block
// never gets the pointer. `elementsFromPoint` sees through it, and through any event with `pointer-events: none`.
function minuteUnder({ clientX, clientY }: Point): number | undefined {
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
 * @param shading - The shading on show, if any. Only watched for changes; the times are read from the drawn blocks.
 * @param onHoverShading - See `CalendarBaseProps.onHoverShading`.
 * @returns The handlers to spread onto the calendar's wrapper; none while there is no shading.
 */
export function useShadingHover(
  shading: readonly DateTimeRange[] | undefined,
  onHoverShading: ((instant: Date | undefined) => void) | undefined
): ShadingHoverProps {
  const enabled = Boolean(shading && onHoverShading);
  const latestOnHoverShading = useRef(onHoverShading);
  useEffect(() => {
    latestOnHoverShading.current = onHoverShading;
  }, [onHoverShading]);

  const pointer = useRef<Point | undefined>(undefined);
  const reportedMinute = useRef<number | undefined>(undefined);
  const recheck = useCallback((): void => {
    const minute = pointer.current && minuteUnder(pointer.current);
    if (minute !== reportedMinute.current) {
      reportedMinute.current = minute;
      latestOnHoverShading.current?.(minute === undefined ? undefined : new Date(minute));
    }
  }, []);

  // New shading can put another minute, or none, under a still pointer.
  useEffect(() => {
    if (!enabled) {
      pointer.current = undefined;
    }
    recheck();
  }, [enabled, shading, recheck]);

  const onMouseMove = useCallback(
    (event: MouseEvent): void => {
      pointer.current = { clientX: event.clientX, clientY: event.clientY };
      recheck();
    },
    [recheck]
  );
  const onMouseLeave = useCallback((): void => {
    pointer.current = undefined;
    recheck();
  }, [recheck]);
  // Scrolling the grid moves the blocks under a still pointer.
  return enabled ? { onMouseMove, onMouseLeave, onScrollCapture: recheck } : {};
}

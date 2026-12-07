// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useStabilizedCallback } from '@medplum/react-hooks';
import { useState } from 'react';
import type { NewBookingDraft, NewBookingDraftOptions } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import type { CalendarSelection, DateTimeRange } from '../types';
import type { BookingPaneGuard } from './useBookingPaneGuard';
import { useBookingPaneGuard } from './useBookingPaneGuard';

export type BookingPaneTab = 'appointment' | 'block';

export interface BookingPaneOptions {
  /** What the draft opens with, and the days its time search covers. */
  readonly draft: NewBookingDraftOptions;
  /** Called as the pane opens, to close what it takes the place of. */
  readonly onOpen: () => void;
}

export interface BookingPane {
  readonly opened: boolean;
  readonly tab: BookingPaneTab;
  readonly setTab: (tab: BookingPaneTab) => void;
  /** The booking the pane's Book Appointment tab shows, held while the pane is closed too. */
  readonly draft: NewBookingDraft;
  /** The time the Block Time tab opens on. */
  readonly blockRange: DateTimeRange;
  /** The Block Time tab's time as typed, for the calendar to highlight. */
  readonly blockHighlight: DateTimeRange | undefined;
  readonly setBlockHighlight: (range: DateTimeRange | undefined) => void;
  readonly discard: BookingPaneGuard;
  /** Closes the pane without asking, clearing every answer but the service facility. */
  readonly close: () => void;
  /** Opens the pane, or closes it once the viewer agrees to lose any answers. */
  readonly toggle: () => void;
  /**
   * Takes a click on the calendar: opens the pane when it is closed, sets the block's time on the
   * Block Time tab, and picks the offered time holding it on the Book Appointment tab.
   */
  readonly selectInterval: (interval: CalendarSelection) => void;
}

/**
 * Holds the booking pane beside the calendar: whether it is open, which tab it shows, the booking
 * draft, and the guard that asks before answers are lost.
 *
 * @param options - What the draft opens with, and what to close as the pane opens.
 * @returns The pane's state and actions.
 */
export function useBookingPane(options: BookingPaneOptions): BookingPane {
  const onOpen = useStabilizedCallback(options.onOpen);
  const draft = useBookingDraft(options.draft);
  const [opened, setOpened] = useState(true);
  const [tab, setTab] = useState<BookingPaneTab>('appointment');
  const [blockRange, setBlockRange] = useState(getNextHalfHour);
  const [blockHighlight, setBlockHighlight] = useState<DateTimeRange | undefined>(blockRange);
  const discard = useBookingPaneGuard();
  const { guard, reset: resetDirty } = discard;

  const open = useStabilizedCallback((at?: CalendarSelection): void => {
    onOpen();
    const range = at ?? getNextHalfHour();
    setBlockRange(range);
    setBlockHighlight(range);
    if (at && !at.allDay) {
      draft.reset({ defaultServiceFacility: draft.serviceFacility, defaultDateTime: at.start });
    }
    setTab('appointment');
    setOpened(true);
  });

  const close = useStabilizedCallback((): void => {
    setOpened(false);
    setBlockHighlight(undefined);
    draft.reset({ defaultServiceFacility: draft.serviceFacility });
    resetDirty();
  });

  const toggle = useStabilizedCallback((): void => {
    if (opened) {
      guard(close);
    } else {
      open();
    }
  });

  const selectInterval = useStabilizedCallback((interval: CalendarSelection): void => {
    if (!opened) {
      open(interval);
    } else if (tab === 'block') {
      setBlockRange(interval);
      setBlockHighlight(interval);
    } else if (!interval.allDay) {
      draft.pickAt(interval.start);
    }
  });

  return {
    opened,
    tab,
    setTab,
    draft,
    blockRange,
    blockHighlight,
    setBlockHighlight,
    discard,
    close,
    toggle,
    selectInterval,
  };
}

/**
 * @returns The half hour starting at the next `:00` or `:30`.
 */
function getNextHalfHour(): DateTimeRange {
  const start = new Date();
  start.setMinutes(start.getMinutes() < 30 ? 30 : 60, 0, 0);
  return { start, end: new Date(start.getTime() + 30 * 60 * 1000) };
}

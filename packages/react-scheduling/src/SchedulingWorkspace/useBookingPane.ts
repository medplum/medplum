// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useState } from 'react';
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
  /** Shows the other tab once the viewer agrees to lose any answers, clearing every answer but the service facility. */
  readonly switchTab: (tab: BookingPaneTab) => void;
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
  const { onOpen } = options;
  const draft = useBookingDraft(options.draft);
  const { reset: resetDraft, serviceFacility, pickAt } = draft;
  const [opened, setOpened] = useState(true);
  const [tab, setTab] = useState<BookingPaneTab>('appointment');
  const [blockRange, setBlockRange] = useState(getNextHalfHour);
  const [blockHighlight, setBlockHighlight] = useState<DateTimeRange | undefined>(blockRange);
  const discard = useBookingPaneGuard();
  const { guard, reset: resetDirty } = discard;

  const open = useCallback(
    (at?: CalendarSelection): void => {
      onOpen();
      const range = at ?? getNextHalfHour();
      setBlockRange(range);
      setBlockHighlight(range);
      if (at && !at.allDay) {
        resetDraft({ defaultServiceFacility: serviceFacility, defaultDateTime: at.start });
      }
      setTab('appointment');
      setOpened(true);
    },
    [onOpen, resetDraft, serviceFacility]
  );

  const close = useCallback((): void => {
    setOpened(false);
    setBlockHighlight(undefined);
    resetDraft({ defaultServiceFacility: serviceFacility });
    resetDirty();
  }, [resetDraft, serviceFacility, resetDirty]);

  const toggle = useCallback((): void => {
    if (opened) {
      guard(close);
    } else {
      open();
    }
  }, [opened, guard, close, open]);

  // Only the shown tab's form is mounted, so a switch drops what was typed into the one being left.
  const switchTab = useCallback(
    (next: BookingPaneTab): void => {
      if (next === tab) {
        return;
      }
      guard(() => {
        resetDraft({ defaultServiceFacility: serviceFacility });
        // The Block Time form opens again on the last time clicked, so the highlight goes back to it too.
        setBlockHighlight(blockRange);
        resetDirty();
        setTab(next);
      });
    },
    [tab, guard, resetDraft, serviceFacility, blockRange, resetDirty]
  );

  const selectInterval = useCallback(
    (interval: CalendarSelection): void => {
      if (!opened) {
        open(interval);
      } else if (tab === 'block') {
        setBlockRange(interval);
        setBlockHighlight(interval);
      } else if (!interval.allDay) {
        pickAt(interval.start);
      }
    },
    [opened, tab, open, pickAt]
  );

  return {
    opened,
    tab,
    switchTab,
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

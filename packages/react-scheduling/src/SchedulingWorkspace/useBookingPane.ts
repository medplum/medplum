// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useState } from 'react';
import type { NewBookingDraft, NewBookingDraftOptions } from '../AppointmentFinder/useBookingDraft';
import { useBookingDraft } from '../AppointmentFinder/useBookingDraft';
import type { CalendarSelection } from '../types';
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
  /** The time clicked to open the pane, for the Block Time tab to start on. */
  readonly openedOn: CalendarSelection | undefined;
  readonly discard: BookingPaneGuard;
  /** Closes the pane without asking, clearing every answer but the service facility. */
  readonly close: () => void;
  /** Opens the pane, or closes it once the viewer agrees to lose any answers. */
  readonly toggle: () => void;
  /**
   * Takes a click on the calendar that the pane on show doesn't take: opens the pane when it is
   * closed, and picks the offered time holding it on the Book Appointment tab.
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
  const [openedOn, setOpenedOn] = useState<CalendarSelection>();
  const discard = useBookingPaneGuard();
  const { guard, reset: resetDirty } = discard;

  const open = useCallback(
    (at?: CalendarSelection): void => {
      onOpen();
      setOpenedOn(at);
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

  const selectInterval = useCallback(
    (interval: CalendarSelection): void => {
      if (!opened) {
        open(interval);
      } else if (!interval.allDay) {
        pickAt(interval.start);
      }
    },
    [opened, open, pickAt]
  );

  return {
    opened,
    tab,
    setTab,
    draft,
    openedOn,
    discard,
    close,
    toggle,
    selectInterval,
  };
}

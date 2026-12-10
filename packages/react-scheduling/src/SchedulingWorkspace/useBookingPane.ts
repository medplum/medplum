// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useState } from 'react';
import type { CalendarSelection } from '../types';
import type { BookingPaneGuard } from './useBookingPaneGuard';
import { useBookingPaneGuard } from './useBookingPaneGuard';

export type BookingPaneTab = 'appointment' | 'block';

export interface BookingPaneOptions {
  /** Called as the pane opens, to close what it takes the place of. */
  readonly onOpen: () => void;
}

export interface BookingPane {
  readonly opened: boolean;
  readonly tab: BookingPaneTab;
  readonly setTab: (tab: BookingPaneTab) => void;
  /** The time clicked to open the pane, for its tabs to start on. */
  readonly openedOn: CalendarSelection | undefined;
  readonly discard: BookingPaneGuard;
  /** Closes the pane without asking. Its forms unmount, dropping their answers. */
  readonly close: () => void;
  /** Opens the pane, or closes it once the viewer agrees to lose any answers. */
  readonly toggle: () => void;
  /** Takes a click on the calendar that no pane on show takes: opens the pane on it when it is closed. */
  readonly selectInterval: (interval: CalendarSelection) => void;
}

/**
 * Holds the booking pane beside the calendar: whether it is open, which tab it shows, and the guard
 * that asks before answers are lost.
 *
 * @param options - What to close as the pane opens.
 * @returns The pane's state and actions.
 */
export function useBookingPane(options: BookingPaneOptions): BookingPane {
  const { onOpen } = options;
  const [opened, setOpened] = useState(true);
  const [tab, setTab] = useState<BookingPaneTab>('appointment');
  const [openedOn, setOpenedOn] = useState<CalendarSelection>();
  const discard = useBookingPaneGuard();
  const { guard, reset: resetDirty } = discard;

  const open = useCallback(
    (at?: CalendarSelection): void => {
      onOpen();
      setOpenedOn(at);
      setTab('appointment');
      setOpened(true);
    },
    [onOpen]
  );

  const close = useCallback((): void => {
    setOpened(false);
    resetDirty();
  }, [resetDirty]);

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
      }
    },
    [opened, open]
  );

  return {
    opened,
    tab,
    setTab,
    openedOn,
    discard,
    close,
    toggle,
    selectInterval,
  };
}

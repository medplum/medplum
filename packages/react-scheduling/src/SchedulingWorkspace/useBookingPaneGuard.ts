// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useCallback, useState } from 'react';
import type { DiscardGuard } from '../hooks/useDiscardGuard';
import { useDiscardGuard } from '../hooks/useDiscardGuard';

export interface BookingPaneGuard extends DiscardGuard {
  /** Where the form on show reports whether it holds answers. */
  readonly onDirtyChange: (dirty: boolean) => void;
  /** Forgets what the form reported, and any action waiting on it, for a form that has gone. */
  readonly reset: () => void;
}

/**
 * Asks before something replaces a booking pane form holding unsaved answers.
 *
 * Only the shown tab's form is mounted, so it alone reports. A form that goes doesn't report
 * clearing, so whatever removes it calls `reset`.
 *
 * @returns What the form reports through, the guard, and the props for the dialog that asks.
 */
export function useBookingPaneGuard(): BookingPaneGuard {
  const [dirty, setDirty] = useState(false);
  const discard = useDiscardGuard(dirty);
  const { cancel } = discard;

  const reset = useCallback((): void => {
    setDirty(false);
    cancel();
  }, [cancel]);

  return { ...discard, onDirtyChange: setDirty, reset };
}

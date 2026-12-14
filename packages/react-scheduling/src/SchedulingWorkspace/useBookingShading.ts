// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import { useMantineTheme } from '@mantine/core';
import { getReferenceString } from '@medplum/core';
import { useMemo } from 'react';
import { getSelectedCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { getBookingShading } from '../availabilityShading';
import { getServiceColor } from '../colors';
import type { DateTimeRange } from '../types';

export interface BookingShadingOptions {
  /** The booking pane's draft, whose visit is shaded. */
  readonly draft: BookingDraft;
  /** Whether the draft's form is on show. Nothing is shaded while it isn't. */
  readonly formShown: boolean;
}

export interface BookingShading {
  /** Where the visit could go. */
  readonly shading: readonly DateTimeRange[] | undefined;
  /** The visit type's color, the one its appointments are drawn in. */
  readonly shadingColor: MantineColor | undefined;
}

/**
 * Shades the calendar where the booking draft's visit could go: the times the draft's search offers.
 *
 * Nothing is shaded until anyone is named, nor while the days first asked about are out. The visit type's own
 * hours aren't shaded in the meantime: the people who take it set their own, which can be far narrower.
 *
 * @param options - The draft, and whether its form is on show.
 * @returns The shading and its color.
 */
export function useBookingShading(options: BookingShadingOptions): BookingShading {
  const { draft, formShown } = options;
  const theme = useMantineTheme();
  const { service, selections, search } = draft;

  const named = useMemo(() => getSelectedCandidates(selections).length > 0, [selections]);
  // Days added to the ones first asked about keep the ones already answered, which stay right.
  const offeredDays = formShown && service && named && !search.loadingFirstDays ? search.timeResultsByDay : undefined;

  const shading = useMemo(
    () =>
      offeredDays &&
      getBookingShading(offeredDays.flatMap((day) => day.groups.flatMap((group) => group.appointments))),
    [offeredDays]
  );

  const shadingColor = service && getServiceColor(theme, getReferenceString(service), service);

  return { shading, shadingColor };
}

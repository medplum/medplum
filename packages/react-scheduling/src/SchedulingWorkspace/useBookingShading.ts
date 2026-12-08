// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineColor } from '@mantine/core';
import { useMantineTheme } from '@mantine/core';
import { getReferenceString } from '@medplum/core';
import { useMemo } from 'react';
import { getSelectedCandidates } from '../AppointmentFinder/AppointmentFinder.schedules';
import type { BookingDraft } from '../AppointmentFinder/useBookingDraft';
import { floorToNow } from '../AppointmentFinder/useDaySearch';
import { getBookingShading } from '../availabilityShading';
import { getServiceColor } from '../colors';
import type { DateTimeRange } from '../types';

export interface BookingShadingOptions {
  /** The draft of the form on show, whose visit is shaded. Nothing is shaded without one. */
  readonly draft: BookingDraft | undefined;
  /** The days the calendar draws. */
  readonly range: DateTimeRange | undefined;
}

export interface BookingShading {
  /** Where the visit could go over the days on show. */
  readonly shading: readonly DateTimeRange[] | undefined;
  /** The visit type's color, the one its appointments are drawn in. */
  readonly shadingColor: MantineColor | undefined;
}

/**
 * Shades the calendar where the visit the form on show would book or move to could go.
 *
 * With no one named, the shading is the visit type's hours. Once anyone is named, it is the times the
 * draft's search offers, and nothing while the ones named can't be searched.
 *
 * @param options - The draft of the form on show, and the days the calendar draws.
 * @returns The shading and its color.
 */
export function useBookingShading(options: BookingShadingOptions): BookingShading {
  const { draft, range } = options;
  const theme = useMantineTheme();
  const service = draft?.service;
  const selections = draft?.selections;
  const search = draft?.search;

  const named = useMemo(() => !!selections && getSelectedCandidates(selections).length > 0, [selections]);
  // While the days first asked about are out, the visit type's hours show: the most the search can come back with.
  // Days added to them keep the ones already answered, which stay right.
  const offeredDays = named && !search?.loadingFirstDays ? search?.timeResultsByDay : undefined;

  const shading = useMemo(() => {
    if (!service || !range) {
      return undefined;
    }
    const offered = offeredDays?.flatMap((day) => day.groups.flatMap((group) => group.appointments));
    return getBookingShading(service, offered, { start: floorToNow(range.start), end: range.end });
  }, [service, range, offeredDays]);

  const shadingColor = service && getServiceColor(theme, getReferenceString(service), service);

  return { shading, shadingColor };
}

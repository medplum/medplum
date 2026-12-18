// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Appointment } from '@medplum/fhirtypes';
import type { DateTimeRange } from './types';

/**
 * Joins the ranges that overlap or touch, so each stretch is drawn as one block.
 * @param ranges - The ranges, in any order.
 * @returns The joined stretches, in order.
 */
export function mergeRanges(ranges: readonly DateTimeRange[]): DateTimeRange[] {
  const merged: DateTimeRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start.getTime() - b.start.getTime())) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end };
      }
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/**
 * Works out where a visit could go: the times a search offers, joined into stretches.
 * @param offered - The times a search offers.
 * @returns The stretches in order. Empty when none are offered.
 */
export function getBookingShading(offered: readonly Appointment[]): DateTimeRange[] {
  return mergeRanges(
    offered.map((appointment) => ({
      start: new Date(appointment.start as string),
      end: new Date(appointment.end as string),
    }))
  );
}

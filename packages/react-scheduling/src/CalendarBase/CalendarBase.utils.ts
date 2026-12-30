// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BusinessHoursInput } from '@fullcalendar/react';
import { EMPTY, getReferenceString } from '@medplum/core';
import type { Appointment, HealthcareServiceAvailableTime, Slot } from '@medplum/fhirtypes';
import type { DateTimeRange } from '../types';

const DayIndexer = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** How long one row of the time grid runs, which is also what a click on the grid selects. */
export const SLOT_DURATION_MINUTES = 30;

export function availableTimeToBusinessHoursEntry(availableTime: HealthcareServiceAvailableTime): BusinessHoursInput[] {
  const startTime = availableTime.allDay ? '00:00:00' : availableTime.availableStartTime;
  const endTime = availableTime.allDay ? '24:00:00' : availableTime.availableEndTime;

  if (!startTime || !endTime || !availableTime.daysOfWeek) {
    return [];
  }

  const daysOfWeek = availableTime.daysOfWeek.map((day) => DayIndexer.indexOf(day));

  // When endTime is less than or equal to startTime, the interval wraps past
  // midnight into the following day. Split it into two entries: startTime →
  // midnight on the given days, and midnight → endTime on the subsequent days.
  if (endTime <= startTime) {
    return [
      {
        daysOfWeek,
        startTime,
        endTime: '24:00:00',
      },
      {
        daysOfWeek: daysOfWeek.map((day) => (day + 1) % 7),
        startTime: '00:00:00',
        endTime,
      },
    ];
  }

  return [
    {
      daysOfWeek,
      startTime,
      endTime,
    },
  ];
}

// Slots that exactly match a booked appointment's start/end are redundant with that
// appointment's event, so they're excluded from the slots returned to the calendar.
export function filterBookedSlots(slots: Slot[], appointments: Appointment[]): Slot[] {
  const appointmentIndex = appointments.reduce<Record<string, Appointment>>((acc, appointment) => {
    (appointment.slot ?? EMPTY).forEach((slotRef) => {
      const key = getReferenceString(slotRef);
      if (key) {
        acc[key] = appointment;
      }
    });
    return acc;
  }, {});

  return slots.filter((slot) => {
    const key = getReferenceString(slot);
    if (key && appointmentIndex[key]) {
      const appointment = appointmentIndex[key];
      if (slot.start === appointment.start && slot.end === appointment.end) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Checks whether a time range overlaps at least one of the others. Back-to-back ranges don't overlap: 9:00–10:00
 * and 10:00–11:00, for example.
 * @param range - The range to check.
 * @param others - The ranges to check it against.
 * @returns True if it overlaps any of them; false if it overlaps none, or there are none.
 */
export function overlapsAny(range: DateTimeRange, others: readonly DateTimeRange[]): boolean {
  return others.some((other) => range.start < other.end && other.start < range.end);
}

/**
 * Finds the row of the time grid holding an instant, which is what a click there selects.
 * @param instant - The instant, on a whole minute.
 * @returns The row's start and end.
 */
export function getGridRow(instant: Date): DateTimeRange {
  // Counted back from the instant rather than set by the clock, which reads the same twice when it goes back an hour.
  const start = instant.getTime() - (instant.getMinutes() % SLOT_DURATION_MINUTES) * 60_000;
  return { start: new Date(start), end: new Date(start + SLOT_DURATION_MINUTES * 60_000) };
}

/**
 * Cuts ranges at each local midnight they cross, into one piece per day.
 * @param ranges - The ranges to cut.
 * @returns The pieces, in order.
 */
export function splitAtMidnight(ranges: readonly DateTimeRange[]): DateTimeRange[] {
  return ranges.flatMap(({ start, end }) => {
    const pieces: DateTimeRange[] = [];
    let pieceStart = start;
    while (pieceStart < end) {
      const midnight = new Date(pieceStart.getFullYear(), pieceStart.getMonth(), pieceStart.getDate() + 1);
      const pieceEnd = midnight < end ? midnight : end;
      pieces.push({ start: pieceStart, end: pieceEnd });
      pieceStart = pieceEnd;
    }
    return pieces;
  });
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference } from '@medplum/core';
import type { Appointment, Slot } from '@medplum/fhirtypes';
import { DrAliceSmith, DrAliceSmithSchedule } from '@medplum/mock';
import {
  availableTimeToBusinessHoursEntry,
  filterBookedSlots,
  overlapsAny,
  splitAtMidnight,
} from './CalendarBase.utils';

describe('availableTimeToBusinessHoursEntry', () => {
  test('converts a simple weekday range', () => {
    const result = availableTimeToBusinessHoursEntry({
      daysOfWeek: ['mon', 'wed', 'fri'],
      availableStartTime: '09:00:00',
      availableEndTime: '17:00:00',
    });

    expect(result).toEqual([
      {
        daysOfWeek: [1, 3, 5],
        startTime: '09:00:00',
        endTime: '17:00:00',
      },
    ]);
  });

  test('converts allDay to the full 00:00-24:00 range', () => {
    const result = availableTimeToBusinessHoursEntry({
      daysOfWeek: ['sun'],
      allDay: true,
    });

    expect(result).toEqual([
      {
        daysOfWeek: [0],
        startTime: '00:00:00',
        endTime: '24:00:00',
      },
    ]);
  });

  test('returns no entries when daysOfWeek is missing', () => {
    expect(
      availableTimeToBusinessHoursEntry({ availableStartTime: '09:00:00', availableEndTime: '17:00:00' })
    ).toStrictEqual([]);
  });

  test('returns no entries when start/end times are missing and not allDay', () => {
    expect(availableTimeToBusinessHoursEntry({ daysOfWeek: ['mon'] })).toStrictEqual([]);
  });

  test('splits a range that wraps past midnight into two entries', () => {
    const result = availableTimeToBusinessHoursEntry({
      daysOfWeek: ['fri'],
      availableStartTime: '22:00:00',
      availableEndTime: '06:00:00',
    });

    expect(result).toEqual([
      {
        daysOfWeek: [5], // fri
        startTime: '22:00:00',
        endTime: '24:00:00',
      },
      {
        daysOfWeek: [6], // sat
        startTime: '00:00:00',
        endTime: '06:00:00',
      },
    ]);
  });

  test('wraps the following day back to Sunday when the range starts on Saturday', () => {
    const result = availableTimeToBusinessHoursEntry({
      daysOfWeek: ['sat'],
      availableStartTime: '22:00:00',
      availableEndTime: '06:00:00',
    });

    expect(result[1]).toMatchObject({
      daysOfWeek: [0], // sat + 1 wraps around to sun
      startTime: '00:00:00',
      endTime: '06:00:00',
    });
  });

  test('treats an exactly-equal start/end time as wrapping (24-hour range)', () => {
    const result = availableTimeToBusinessHoursEntry({
      daysOfWeek: ['mon'],
      availableStartTime: '09:00:00',
      availableEndTime: '09:00:00',
    });

    expect(result).toEqual([
      { daysOfWeek: [1], startTime: '09:00:00', endTime: '24:00:00' },
      { daysOfWeek: [2], startTime: '00:00:00', endTime: '09:00:00' },
    ]);
  });
});

describe('filterBookedSlots', () => {
  test('removes exact matches for appointments', () => {
    const now = new Date();
    const baseDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 0, 0);

    const slots: Slot[] = [
      {
        resourceType: 'Slot',
        id: '0',
        status: 'free',
        start: new Date(baseDate.getTime() - 90 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() + 30 * 60 * 1000).toISOString(),
        schedule: createReference(DrAliceSmithSchedule),
      },
      {
        resourceType: 'Slot',
        id: '1',
        status: 'busy',
        start: baseDate.toISOString(),
        end: new Date(baseDate.getTime() + 45 * 60 * 1000).toISOString(),
        schedule: createReference(DrAliceSmithSchedule),
      },
      {
        resourceType: 'Slot',
        id: '2',
        status: 'busy-unavailable',
        start: new Date(baseDate.getTime() + 45 * 60 * 1000).toISOString(),
        end: new Date(baseDate.getTime() + 60 * 60 * 1000).toISOString(),
        schedule: createReference(DrAliceSmithSchedule),
      },
    ];

    const appointments: Appointment[] = [
      {
        resourceType: 'Appointment',
        id: 'ap1',
        status: 'booked',
        start: baseDate.toISOString(),
        end: new Date(baseDate.getTime() + 45 * 60 * 1000).toISOString(),
        slot: [{ reference: 'Slot/1' }, { reference: 'Slot/2' }],
        participant: [{ actor: createReference(DrAliceSmith), status: 'accepted' }],
      },
    ];

    expect(filterBookedSlots(slots, appointments)).toEqual([slots[0], slots[2]]);
  });
});

describe('overlapsAny', () => {
  const at = (hour: number): Date => new Date(2030, 0, 2, hour);
  const others = [
    { start: at(9), end: at(11) },
    { start: at(14), end: at(16) },
  ];

  test.each([
    ['inside one', 9, 10, true],
    ['around one', 13, 17, true],
    ['over the start of one', 13, 15, true],
    ['over the end of one', 10, 12, true],
    ['touching both, between them', 11, 14, false],
    ['clear of both', 17, 18, false],
  ])('%s', (_name, start, end, expected) => {
    expect(overlapsAny({ start: at(start), end: at(end) }, others)).toBe(expected);
  });
});

describe('splitAtMidnight', () => {
  test('cuts a range at every midnight it crosses, and not at one it ends on', () => {
    const at = (day: number, hour: number): Date => new Date(2030, 0, day, hour);
    expect(
      splitAtMidnight([
        { start: at(2, 20), end: at(5, 4) },
        { start: at(6, 9), end: at(7, 0) },
      ])
    ).toEqual([
      { start: at(2, 20), end: at(3, 0) },
      { start: at(3, 0), end: at(4, 0) },
      { start: at(4, 0), end: at(5, 0) },
      { start: at(5, 0), end: at(5, 4) },
      { start: at(6, 9), end: at(7, 0) },
    ]);
  });
});

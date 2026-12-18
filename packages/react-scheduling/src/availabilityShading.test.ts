// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Appointment } from '@medplum/fhirtypes';
import { getBookingShading, mergeRanges } from './availabilityShading';
import type { DateTimeRange } from './types';

describe('mergeRanges', () => {
  test('joins ranges that touch or hold one another, whatever order they come in', () => {
    const range = (start: string, end: string): DateTimeRange => ({
      start: new Date(`2020-05-04T${start}:00Z`),
      end: new Date(`2020-05-04T${end}:00Z`),
    });
    const merged = mergeRanges([
      range('11:00', '11:30'),
      range('09:30', '10:00'),
      range('09:00', '09:30'),
      range('09:10', '09:20'),
    ]);
    expect(merged).toStrictEqual([range('09:00', '10:00'), range('11:00', '11:30')]);
  });
});

describe('getBookingShading', () => {
  const offeredAt = (start: string, end: string): Appointment => ({
    resourceType: 'Appointment',
    status: 'proposed',
    participant: [],
    start: `2020-05-04T${start}:00.000Z`,
    end: `2020-05-04T${end}:00.000Z`,
  });
  const iso = (ranges: DateTimeRange[]): string[] =>
    ranges.map((stretch) => `${stretch.start.toISOString()}/${stretch.end.toISOString()}`);

  test('shades the offered times, joined, and nothing when none are offered', () => {
    const offered = [offeredAt('09:20', '09:40'), offeredAt('09:00', '09:20'), offeredAt('11:00', '11:20')];

    expect(iso(getBookingShading(offered))).toEqual([
      '2020-05-04T09:00:00.000Z/2020-05-04T09:40:00.000Z',
      '2020-05-04T11:00:00.000Z/2020-05-04T11:20:00.000Z',
    ]);
    expect(getBookingShading([])).toEqual([]);
  });
});

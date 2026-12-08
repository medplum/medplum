// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import { SchedulingParametersURI } from '@medplum/core';
import type { Appointment, HealthcareService, HealthcareServiceAvailableTime } from '@medplum/fhirtypes';
import { getBookingShading, getServiceOpenTime, mergeRanges } from './availabilityShading';
import type { DateTimeRange } from './types';

function hours(start: string, end: string, ...daysOfWeek: DayOfWeek[]): HealthcareServiceAvailableTime {
  return { daysOfWeek, availableStartTime: start, availableEndTime: end };
}

function visit(availableTime?: HealthcareServiceAvailableTime[], timezone?: string): WithId<HealthcareService> {
  return {
    resourceType: 'HealthcareService',
    id: 'visit',
    availableTime,
    extension: timezone
      ? [{ url: SchedulingParametersURI, extension: [{ url: 'timezone', valueCode: timezone }] }]
      : undefined,
  };
}

function open(service: WithId<HealthcareService>, start: string, end: string): string[] {
  return getServiceOpenTime(service, { start: new Date(start), end: new Date(end) }).map(
    (stretch) => `${stretch.start.toISOString()}/${stretch.end.toISOString()}`
  );
}

// Monday 4 May 2020 to Wednesday 6 May, in UTC.
const MONDAY = '2020-05-04T00:00:00Z';
const WEDNESDAY = '2020-05-06T00:00:00Z';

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
  const service = visit([hours('08:00:00', '18:00:00', 'mon')], 'Etc/UTC');
  const range = { start: new Date(MONDAY), end: new Date(WEDNESDAY) };
  const offeredAt = (start: string, end: string): Appointment => ({
    resourceType: 'Appointment',
    status: 'proposed',
    participant: [],
    start: `2020-05-04T${start}:00.000Z`,
    end: `2020-05-04T${end}:00.000Z`,
  });
  const iso = (ranges: DateTimeRange[]): string[] =>
    ranges.map((stretch) => `${stretch.start.toISOString()}/${stretch.end.toISOString()}`);

  test('shades the offered times, joined, in place of the hours', () => {
    const offered = [offeredAt('09:20', '09:40'), offeredAt('09:00', '09:20'), offeredAt('11:00', '11:20')];

    expect(iso(getBookingShading(service, offered, range))).toEqual([
      '2020-05-04T09:00:00.000Z/2020-05-04T09:40:00.000Z',
      '2020-05-04T11:00:00.000Z/2020-05-04T11:20:00.000Z',
    ]);
  });

  test('shades the hours with no offered times to go by, and nothing when none are offered', () => {
    expect(iso(getBookingShading(service, undefined, range))).toEqual([
      '2020-05-04T08:00:00.000Z/2020-05-04T18:00:00.000Z',
    ]);
    expect(getBookingShading(service, [], range)).toEqual([]);
  });
});

describe('getServiceOpenTime', () => {
  test('reads the hours on each day they are set for, joining hours that overlap', () => {
    const service = visit(
      [hours('09:00:00', '12:00:00', 'mon', 'tue'), hours('11:00:00', '13:00:00', 'mon')],
      'Etc/UTC'
    );

    expect(open(service, MONDAY, WEDNESDAY)).toEqual([
      '2020-05-04T09:00:00.000Z/2020-05-04T13:00:00.000Z',
      '2020-05-05T09:00:00.000Z/2020-05-05T12:00:00.000Z',
    ]);
  });

  test('leaves out time before the range starts', () => {
    const service = visit([hours('09:00:00', '12:00:00', 'mon')], 'Etc/UTC');

    expect(open(service, '2020-05-04T10:15:00Z', WEDNESDAY)).toEqual([
      '2020-05-04T10:15:00.000Z/2020-05-04T12:00:00.000Z',
    ]);
  });

  test('is closed for a visit type that sets no hours', () => {
    expect(open(visit(undefined, 'Etc/UTC'), MONDAY, WEDNESDAY)).toEqual([]);
    expect(open(visit([], 'Etc/UTC'), MONDAY, WEDNESDAY)).toEqual([]);
  });

  test('reads the hours on the clock of the scheduling timezone of the visit type', () => {
    const service = visit([hours('09:00:00', '12:00:00', 'mon')], 'Asia/Kolkata');

    expect(open(service, MONDAY, WEDNESDAY)).toEqual(['2020-05-04T03:30:00.000Z/2020-05-04T06:30:00.000Z']);
  });

  test('runs hours ending at or before they start into the next day, including from the day before the range', () => {
    const service = visit([hours('22:00:00', '02:00:00', 'sun', 'mon')], 'Etc/UTC');

    expect(open(service, MONDAY, WEDNESDAY)).toEqual([
      '2020-05-04T00:00:00.000Z/2020-05-04T02:00:00.000Z',
      '2020-05-04T22:00:00.000Z/2020-05-05T02:00:00.000Z',
    ]);
  });

  // New York sprang forward on Sunday 8 March 2026 and fell back on Sunday 1 November.
  test.each([
    {
      name: 'reads hours on the day the clocks spring forward',
      day: '2026-03-08',
      from: '09:00',
      to: '17:00',
      utc: ['13:00', '21:00'],
    },
    {
      name: 'reads hours on the day the clocks fall back',
      day: '2026-11-01',
      from: '09:00',
      to: '17:00',
      utc: ['14:00', '22:00'],
    },
    {
      name: 'takes a start in the hour the clocks repeat the first time round',
      day: '2026-11-01',
      from: '01:30',
      to: '03:00',
      utc: ['05:30', '08:00'],
    },
  ])('$name', ({ day, from, to, utc: [startUtc, endUtc] }) => {
    const service = visit([hours(`${from}:00`, `${to}:00`, 'sun')], 'America/New_York');

    expect(open(service, `${day}T00:00:00Z`, `${day}T23:59:00Z`)).toEqual([
      `${day}T${startUtc}:00.000Z/${day}T${endUtc}:00.000Z`,
    ]);
  });

  test('is closed for hours a clock change skips entirely', () => {
    // New York skipped 02:00 to 03:00 on Sunday 8 March 2026.
    const service = visit([hours('02:00:00', '03:00:00', 'sun')], 'America/New_York');

    expect(open(service, '2026-03-08T00:00:00Z', '2026-03-10T00:00:00Z')).toEqual([]);
  });

  test('carries hours a clock change skips past it, and keeps them carried into the next day', () => {
    // Havana skipped midnight on Sunday 8 March 2020, so a Sunday open all day runs from 01:00 to 01:00.
    const service = visit([{ daysOfWeek: ['sun'], allDay: true }], 'America/Havana');

    expect(open(service, '2020-03-07T00:00:00Z', '2020-03-10T00:00:00Z')).toEqual([
      '2020-03-08T05:00:00.000Z/2020-03-09T05:00:00.000Z',
    ]);
  });
});

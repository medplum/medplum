// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DayOfWeek, WithId } from '@medplum/core';
import {
  allServiceTypesCodeableConcept,
  SchedulingParametersURI,
  setScheduleSchedulingParameter,
  TimezoneExtensionURI,
} from '@medplum/core';
import type { Appointment, Extension, HealthcareService, Practitioner, Schedule, Slot } from '@medplum/fhirtypes';
import type {
  AvailabilityShade,
  AvailabilityShadingScheduleCandidate,
  BookingShadingInput,
  ScheduleOpenTimeInput,
} from './availabilityShading';
import {
  computeBookingShading,
  getScheduleOpenTime,
  resolveStartGrid,
  withoutAppointment,
} from './availabilityShading';

// Monday 4 May 2020, read in the runner's zone unless a test names another.
const MONDAY = new Date(2020, 4, 4);
const range = { start: MONDAY, end: new Date(2020, 4, 5) };

function at(hours: number, minutes = 0): Date {
  return new Date(2020, 4, 4, hours, minutes);
}

const VISIT_TYPE = { system: 'http://example.com/visit-types', code: 'visit' };

// Starts on any minute unless a test says otherwise, and on a grid read in the runner's zone, as the hours are.
function visit(parameters: Record<string, number>): WithId<HealthcareService> {
  return {
    resourceType: 'HealthcareService',
    id: 'visit',
    type: [{ coding: [VISIT_TYPE] }],
    extension: [
      {
        url: SchedulingParametersURI,
        extension: [
          ...Object.entries({ alignmentInterval: 1, ...parameters }).map(([url, value]) => ({
            url,
            valueDuration: { value, unit: 'min' },
          })),
          { url: 'alignmentTimezone', valueCode: Intl.DateTimeFormat().resolvedOptions().timeZone },
        ],
      },
    ],
  };
}

const halfHour = visit({ duration: 30 });

function window(start: string, end: string, day: DayOfWeek = 'mon'): Extension {
  return {
    url: 'availableTime',
    extension: [
      { url: 'daysOfWeek', valueCode: day },
      { url: 'availableStartTime', valueTime: start },
      { url: 'availableEndTime', valueTime: end },
    ],
  };
}

// A schedule offering every visit type, with these hours for one of them. With none, it follows the visit type's.
function schedule(id: string, service: WithId<HealthcareService>, ...windows: Extension[]): WithId<Schedule> {
  const base: WithId<Schedule> = {
    resourceType: 'Schedule',
    id,
    actor: [{ reference: `Practitioner/${id}` }],
    serviceType: [allServiceTypesCodeableConcept()],
  };
  return windows.length
    ? setScheduleSchedulingParameter(base, service, { url: 'availability', extension: windows })
    : base;
}

function slot(id: string, status: Slot['status'], start: Date, end: Date, extra?: Partial<Slot>): WithId<Slot> {
  return {
    resourceType: 'Slot',
    id,
    status,
    schedule: { reference: 'Schedule/alvarez' },
    start: start.toISOString(),
    end: end.toISOString(),
    ...extra,
  };
}

function candidate(
  s: WithId<Schedule>,
  slots: WithId<Slot>[] = [],
  actorResource?: WithId<Practitioner>
): AvailabilityShadingScheduleCandidate {
  return { schedule: s, actorResource, slots };
}

function actorIn(timezone: string): WithId<Practitioner> {
  return {
    resourceType: 'Practitioner',
    id: 'alvarez',
    extension: [{ url: TimezoneExtensionURI, valueCode: timezone }],
  };
}

function open(
  service: WithId<HealthcareService>,
  scheduleCandidate: AvailabilityShadingScheduleCandidate,
  options?: Partial<ScheduleOpenTimeInput>
): { start: Date; end: Date }[] {
  return getScheduleOpenTime(scheduleCandidate, { service, range, ...options });
}

// A stretch as "start-end" on the runner's clock.
function drawn(stretch: { start: Date; end: Date }): string {
  const time = (date: Date): string => `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `${time(stretch.start)}-${time(stretch.end)}`;
}

function instants(stretch: { start: Date; end: Date }): string {
  return `${stretch.start.toISOString()}/${stretch.end.toISOString()}`;
}

describe('getScheduleOpenTime', () => {
  test('keeps to the planning horizon of the schedule, and leaves out time already past', () => {
    const alvarez: WithId<Schedule> = {
      ...schedule('alvarez', halfHour, window('09:00:00', '12:00:00')),
      planningHorizon: { start: at(10).toISOString(), end: at(11).toISOString() },
    };

    expect(open(halfHour, candidate(alvarez)).map(drawn)).toEqual(['10:00-11:00']);
    expect(open(halfHour, candidate(alvarez), { from: at(10, 15) }).map(drawn)).toEqual(['10:15-11:00']);
  });

  test('takes the buffers of the visit off each end of a gap, and leaves out what is then too short', () => {
    const buffered = visit({ duration: 30, bufferBefore: 10, bufferAfter: 5 });
    const alvarez = schedule('alvarez', buffered, window('09:00:00', '12:00:00'));
    // Leaves 9:00 to 9:40, which holds the visit but not the visit and its buffers.
    const held = slot('held', 'busy', at(9, 40), at(10, 30));

    expect(open(buffered, candidate(alvarez, [held])).map(drawn)).toEqual(['10:40-11:55']);
  });

  test('counts a busy Slot only for the visit types it names, and a free Slot as open time', () => {
    const alvarez = schedule('alvarez', halfHour, window('09:00:00', '12:00:00'));
    const slots = [
      slot('own', 'busy-tentative', at(9), at(10), { serviceType: [{ coding: [VISIT_TYPE] }] }),
      slot('other', 'busy', at(10), at(11), { serviceType: [{ coding: [{ ...VISIT_TYPE, code: 'other' }] }] }),
      slot('void', 'entered-in-error', at(11), at(12)),
      slot('extra', 'free', at(13), at(14)),
    ];

    expect(open(halfHour, candidate(alvarez, slots)).map(drawn)).toEqual(['10:00-12:00', '13:00-14:00']);
  });

  test('reads a schedule with no hours set anywhere as open around the clock', () => {
    expect(open(halfHour, candidate(schedule('alvarez', halfHour))).map(instants)).toEqual([instants(range)]);
  });

  test('is closed for a schedule not offering the visit type, or a visit type with no length', () => {
    const morning = window('09:00:00', '12:00:00');
    const notOffered: WithId<Schedule> = { ...schedule('alvarez', halfHour, morning), serviceType: undefined };
    const noLength = visit({});

    expect(open(halfHour, candidate(notOffered))).toEqual([]);
    expect(open(noLength, candidate(schedule('alvarez', noLength, morning)))).toEqual([]);
  });

  test('reads the hours of a schedule on the clock of its scheduling timezone', () => {
    const alvarez = schedule('alvarez', halfHour, window('09:00:00', '12:00:00'));

    const stretches = open(halfHour, candidate(alvarez, [], actorIn('Asia/Kolkata')), {
      range: { start: new Date('2020-05-04T00:00:00Z'), end: new Date('2020-05-05T00:00:00Z') },
    });

    expect(stretches.map(instants)).toEqual(['2020-05-04T03:30:00.000Z/2020-05-04T06:30:00.000Z']);
  });

  test('carries hours a clock change skips past it, and keeps them carried into the next day', () => {
    // Havana skipped midnight on Sunday 8 March 2020, so a Sunday open all day runs from 01:00 to 01:00.
    const alvarez = schedule('alvarez', halfHour, window('00:00:00', '00:00:00', 'sun'));

    const stretches = open(halfHour, candidate(alvarez, [], actorIn('America/Havana')), {
      range: { start: new Date('2020-03-07T00:00:00Z'), end: new Date('2020-03-10T00:00:00Z') },
    });

    expect(stretches.map(instants)).toEqual(['2020-03-08T05:00:00.000Z/2020-03-09T05:00:00.000Z']);
  });
});

describe('withoutAppointment', () => {
  test('drops the Slots the appointment holds, and nothing else', () => {
    const alvarez = schedule('alvarez', halfHour, window('09:00:00', '12:00:00'));
    const moving: Appointment = {
      resourceType: 'Appointment',
      status: 'booked',
      participant: [],
      slot: [{ reference: 'Slot/held' }],
    };
    const slots = [slot('held', 'busy', at(9), at(10)), slot('block', 'busy-unavailable', at(10), at(11))];

    const left = withoutAppointment(candidate(alvarez, slots), moving);

    expect(left.slots.map((kept) => kept.id)).toEqual(['block']);
    expect(open(halfHour, left).map(drawn)).toEqual(['9:00-10:00', '11:00-12:00']);
  });
});

function shade(
  service: WithId<HealthcareService>,
  rows: AvailabilityShadingScheduleCandidate[][],
  options?: Partial<BookingShadingInput>
): AvailabilityShade[] {
  return computeBookingShading({ rows, service, range, color: 'green', ...options });
}

function listed(block: AvailabilityShade): string[] {
  return block.details.map((detail) => detail.schedule.id);
}

describe('computeBookingShading', () => {
  test('does not join two schedules each free for less than the visit', () => {
    const alvarez = schedule('alvarez', halfHour, window('09:00:00', '09:20:00'), window('10:00:00', '11:00:00'));
    const bennett = schedule('bennett', halfHour, window('09:20:00', '09:40:00'));

    const shades = shade(halfHour, [[candidate(alvarez), candidate(bennett)]]);

    expect(shades.map(drawn)).toEqual(['10:00-11:00']);
    expect(shades[0]).toMatchObject({ color: 'green', details: [{ schedule: alvarez, start: at(10), end: at(11) }] });
  });

  test('asks the length of the visit of one schedule from each row at a time', () => {
    // Together the providers cover 9:15 to 9:45 of the room's morning, but neither for a whole visit.
    const alvarez = schedule('alvarez', halfHour, window('09:00:00', '09:30:00'), window('11:00:00', '12:00:00'));
    const bennett = schedule('bennett', halfHour, window('09:30:00', '10:00:00'));
    const room = schedule('room', halfHour, window('09:15:00', '09:45:00'), window('11:15:00', '12:00:00'));

    const shades = shade(halfHour, [[candidate(alvarez), candidate(bennett)], [candidate(room)]]);

    expect(shades.map(drawn)).toEqual(['11:15-12:00']);
    expect(listed(shades[0])).toEqual(['alvarez', 'room']);
  });

  test('combines only schedules resolving the same length for the visit', () => {
    const morning = window('09:00:00', '12:00:00');
    const hour = { url: 'duration', valueDuration: { value: 60, unit: 'min' } } as const;
    const alvarez = schedule('alvarez', halfHour, morning);
    const bennett = setScheduleSchedulingParameter(schedule('bennett', halfHour, morning), halfHour, hour);
    const room = setScheduleSchedulingParameter(schedule('room', halfHour, morning), halfHour, hour);

    const shades = shade(halfHour, [[candidate(alvarez), candidate(bennett)], [candidate(room)]]);

    expect(shades.map(drawn)).toEqual(['9:00-12:00']);
    expect(listed(shades[0])).toEqual(['bennett', 'room']);
  });

  test('runs from the first start on the alignment grid to the end of a visit begun at the last', () => {
    const hourly = visit({ duration: 60, alignmentInterval: 60 });
    // No hour falls in the first window. The second opens half an hour before one and closes 45 minutes after one.
    const alvarez = schedule('alvarez', hourly, window('09:10:00', '10:50:00'), window('12:30:00', '16:45:00'));

    expect(shade(hourly, [[candidate(alvarez)]]).map(drawn)).toEqual(['13:00-16:00']);
  });

  test('begins the alignment grid again at each midnight', () => {
    // Lines at ten past midnight and every 50 minutes after, the last of a day at 23:30.
    const uneven = visit({ duration: 10, alignmentInterval: 50, alignmentOffset: 10 });
    const alvarez = schedule(
      'alvarez',
      uneven,
      window('23:00:00', '00:15:00', 'mon'),
      window('23:35:00', '01:10:00', 'tue')
    );

    const shades = shade(uneven, [[candidate(alvarez)]], { range: { start: MONDAY, end: new Date(2020, 4, 7) } });

    expect(shades.map(drawn)).toEqual(['23:30-23:40', '0:10-1:10']);
  });

  test('cuts a block at each midnight of the zone the calendar is drawn in', () => {
    // Neither the visit type nor the schedule sets hours, which leaves the schedule open around the clock.
    const rows = [[candidate(schedule('alvarez', halfHour))]];

    const local = shade(halfHour, rows, { range: { start: MONDAY, end: new Date(2020, 4, 6) } });
    const zoned = shade(halfHour, rows, {
      range: { start: new Date('2020-05-04T00:00:00Z'), end: new Date('2020-05-06T00:00:00Z') },
      timezone: 'Asia/Kolkata',
    });

    expect(local.map((block) => block.start)).toEqual([MONDAY, new Date(2020, 4, 5)]);
    expect(zoned.map(instants)).toEqual([
      '2020-05-04T00:00:00.000Z/2020-05-04T18:30:00.000Z',
      '2020-05-04T18:30:00.000Z/2020-05-05T18:30:00.000Z',
      '2020-05-05T18:30:00.000Z/2020-05-06T00:00:00.000Z',
    ]);
    expect(zoned[1].details.map(instants)).toEqual([instants(zoned[1])]);
  });
});

describe('resolveStartGrid', () => {
  test('reads a visit type that sets no alignment, or zero, as starting on the hour in UTC', () => {
    const silent: WithId<HealthcareService> = { resourceType: 'HealthcareService', id: 'visit' };
    const zero = visit({ duration: 30, alignmentInterval: 0 });

    expect(resolveStartGrid(silent)).toEqual({ interval: 60, offset: 0, timezone: 'Etc/UTC' });
    expect(resolveStartGrid(zero).interval).toBe(60);
  });
});

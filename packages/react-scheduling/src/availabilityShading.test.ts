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
import type { AvailabilityShadingScheduleCandidate, ScheduleOpenTimeInput } from './availabilityShading';
import { getScheduleOpenTime, withoutAppointment } from './availabilityShading';

// Monday 4 May 2020, read in the runner's zone unless a test names another.
const MONDAY = new Date(2020, 4, 4);
const range = { start: MONDAY, end: new Date(2020, 4, 5) };

function at(hours: number, minutes = 0): Date {
  return new Date(2020, 4, 4, hours, minutes);
}

const VISIT_TYPE = { system: 'http://example.com/visit-types', code: 'visit' };

function visit(parameters: Record<string, number>): WithId<HealthcareService> {
  return {
    resourceType: 'HealthcareService',
    id: 'visit',
    type: [{ coding: [VISIT_TYPE] }],
    extension: [
      {
        url: SchedulingParametersURI,
        extension: Object.entries(parameters).map(([url, value]) => ({ url, valueDuration: { value, unit: 'min' } })),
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

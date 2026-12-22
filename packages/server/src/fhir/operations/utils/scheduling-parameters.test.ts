// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { WithId } from '@medplum/core';
import {
  createReference,
  generateId,
  SchedulingAvailabilitySourceURI,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type { Extension, HealthcareService, Practitioner, Project, Schedule } from '@medplum/fhirtypes';
import type { WithPath } from '../../../util/withpath';
import { withPath } from '../../../util/withpath';
import type { SchedulingParameters } from './scheduling-parameters';
import { getHealthcareServiceSchedulingParameters, getScheduleSchedulingParameters } from './scheduling-parameters';

describe('getHealthcareServiceSchedulingParameters', () => {
  const project = {
    resourceType: 'Project',
    id: generateId(),
  } satisfies Project;

  const baseService = {
    resourceType: 'HealthcareService',
    id: 'hs-12345',
    meta: { project: project.id },
  } satisfies HealthcareService;

  test('with no extension returns default values', () => {
    const service = withPath(baseService, 'Path.HealthcareService');
    expect(getHealthcareServiceSchedulingParameters(service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'Etc/UTC',
      service: { reference: 'HealthcareService/hs-12345' },
      slotCapacity: 1,
    });
  });

  test('can set `availableTime` without an extension', () => {
    const service = withPath(
      {
        ...baseService,
        availableTime: [
          {
            daysOfWeek: ['sat', 'sun'],
            availableStartTime: '10:00:00',
            availableEndTime: '16:00:00',
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(getHealthcareServiceSchedulingParameters(service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['sat', 'sun'],
          availableStartTime: '10:00:00',
          availableEndTime: '16:00:00',
        },
      ],
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'Etc/UTC',
      service: { reference: 'HealthcareService/hs-12345' },
      slotCapacity: 1,
    });
  });

  test('minimally specified extension sets default values', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'duration', valueDuration: { unit: 'h', value: 2 } }],
          },
        ],
      },
      'Path.HealthcareService'
    );

    expect(getHealthcareServiceSchedulingParameters(service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'Etc/UTC',
      duration: 120,
      service: { reference: 'HealthcareService/hs-12345' },
      slotCapacity: 1,
    });
  });

  test('maximally specified extension sets appropriate values', () => {
    const service = withPath(
      {
        ...baseService,
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
          {
            daysOfWeek: ['thu'],
            allDay: true,
          },
        ],
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { unit: 'h', value: 2 } },
              { url: 'bufferBefore', valueDuration: { unit: 'min', value: 10 } },
              { url: 'bufferAfter', valueDuration: { unit: 'min', value: 20 } },
              { url: 'alignmentInterval', valueDuration: { unit: 'min', value: 30 } },
              { url: 'alignmentOffset', valueDuration: { unit: 'min', value: 15 } },
              { url: 'alignmentTimezone', valueCode: 'America/Los_Angeles' },
              { url: 'alignmentAnchor', valueCode: 'availability-start' },
              { url: 'timezone', valueCode: 'America/Phoenix' },
              { url: 'slotCapacity', valuePositiveInt: 2 },
            ],
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );

    expect(getHealthcareServiceSchedulingParameters(service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['mon', 'tue'],
          availableStartTime: '09:00:00',
          availableEndTime: '17:00:00',
        },
        {
          dayOfWeek: ['thu'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      bufferBefore: 10,
      bufferAfter: 20,
      alignmentInterval: 30,
      alignmentOffset: 15,
      alignmentTimezone: 'America/Los_Angeles',
      alignmentAnchor: 'availability-start',
      duration: 120,
      service: { reference: 'HealthcareService/hs-12345' },
      timezone: 'America/Phoenix',
      slotCapacity: 2,
    });
  });

  test('"availability" says only where open time comes from, keeping the hours in availableTime', () => {
    const withAvailability = (...extension: Extension[]): WithPath<HealthcareService> =>
      withPath(
        {
          ...baseService,
          availableTime: [{ daysOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }],
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
              extension: [{ url: 'availability', extension }],
            },
          ],
        } satisfies HealthcareService,
        'Path.HealthcareService'
      );
    const source = (valueCode: string): Extension => ({ url: SchedulingAvailabilitySourceURI, valueCode });

    // `slots-only` offers no weekly hours. Its `availableTime` stays on the resource, for readers outside scheduling
    expect(
      getHealthcareServiceSchedulingParameters(withAvailability(source('slots-only'))).get('availability')
    ).toEqual([]);
    // `recurring` is the default, so saying it changes nothing
    expect(getHealthcareServiceSchedulingParameters(withAvailability(source('recurring'))).get('availability')).toEqual(
      [{ dayOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }]
    );

    expect(() =>
      getHealthcareServiceSchedulingParameters(
        withAvailability(source('slots-only'), {
          url: 'availableTime',
          extension: [{ url: 'daysOfWeek', valueCode: 'tue' }],
        })
      )
    ).toThrow("Scheduling parameter attribute 'availability.availableTime' is not allowed on HealthcareService");
    expect(() => getHealthcareServiceSchedulingParameters(withAvailability(source('weekly')))).toThrow(
      "Invalid availability source 'weekly'"
    );
    expect(() =>
      getHealthcareServiceSchedulingParameters(withAvailability(source('slots-only'), source('recurring')))
    ).toThrow("Scheduling parameter attribute 'availability.availabilitySource' has too many values");
  });

  test('"service" subextension is not allowed', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { unit: 'h', value: 2 } },
              { url: 'service', valueReference: createReference(baseService) },
            ],
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(() => getHealthcareServiceSchedulingParameters(service)).toThrow(
      "Scheduling parameter attribute 'service' is not allowed on HealthcareService"
    );
  });

  test('with an ambiguous duration unit throws', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'duration', valueDuration: { unit: 'mo', value: 2 } }],
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(() => getHealthcareServiceSchedulingParameters(service)).toThrow('Got unhandled duration unit "mo"');
  });

  test('ignores invalid availability entries', () => {
    // check missing endTime: entry is dropped
    const serviceWithMissingEnd = withPath(
      {
        ...baseService,
        availableTime: [
          { daysOfWeek: ['mon'], availableStartTime: '09:00:00' },
          { daysOfWeek: ['tue'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(getHealthcareServiceSchedulingParameters(serviceWithMissingEnd).flatten().availability).toMatchObject([
      { dayOfWeek: ['tue'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
    ]);

    // check missing startTime: entry is dropped
    const serviceWithMissingStart = withPath(
      {
        ...baseService,
        availableTime: [
          { daysOfWeek: ['mon'], availableEndTime: '17:00:00' },
          { daysOfWeek: ['tue'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(getHealthcareServiceSchedulingParameters(serviceWithMissingStart).flatten().availability).toMatchObject([
      { dayOfWeek: ['tue'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
    ]);

    // check missing daysOfWeek: entry is included with empty dayOfWeek
    const serviceWithMissingDays = withPath(
      {
        ...baseService,
        availableTime: [{ availableStartTime: '09:00:00', availableEndTime: '17:00:00' }],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    expect(getHealthcareServiceSchedulingParameters(serviceWithMissingDays).flatten().availability).toMatchObject([
      { dayOfWeek: [], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
    ]);
  });

  test.each(['duration', 'bufferBefore', 'bufferAfter', 'alignmentInterval', 'alignmentOffset'])(
    'Multiple subextensions of url "%s"',
    (attribute) => {
      const service = withPath(
        {
          ...baseService,
          availableTime: [
            {
              daysOfWeek: ['mon', 'tue'],
              availableStartTime: '09:00:00',
              availableEndTime: '17:00:00',
            },
            {
              daysOfWeek: ['thu'],
              allDay: true,
            },
          ],
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
              extension: [
                { url: 'duration', valueDuration: { unit: 'h', value: 2 } },
                { url: attribute, valueDuration: { unit: 'min', value: 10 } },
                { url: attribute, valueDuration: { unit: 'min', value: 20 } },
              ],
            },
          ],
        } satisfies HealthcareService,
        'Path.HealthcareService'
      );

      expect(() => getHealthcareServiceSchedulingParameters(service)).toThrow(
        `Scheduling parameter attribute '${attribute}' has too many values`
      );
    }
  );

  test('rejects a slotCapacity below 1', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'slotCapacity', valuePositiveInt: 0 }],
          },
        ],
      },
      'Path.HealthcareService'
    );
    expect(() => getHealthcareServiceSchedulingParameters(service)).toThrow('valuePositiveInt must be an integer >= 1');
  });

  test('rejects an unknown alignmentAnchor', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'alignmentAnchor', valueCode: 'noon' }],
          },
        ],
      },
      'Path.HealthcareService'
    );
    expect(() => getHealthcareServiceSchedulingParameters(service)).toThrow("Invalid alignmentAnchor 'noon'");
  });
});

describe('getScheduleSchedulingParameters', () => {
  const project = {
    resourceType: 'Project',
    id: generateId(),
  } satisfies Project;

  const practitioner: Practitioner = {
    resourceType: 'Practitioner',
    id: generateId(),
    meta: { project: project.id },
  };

  const baseService = {
    resourceType: 'HealthcareService',
    id: 'hs-12345',
    meta: { project: project.id },
  } satisfies HealthcareService;

  const baseSchedule = {
    resourceType: 'Schedule',
    actor: [createReference(practitioner)],
    serviceType: toServiceTypeCodeableConcepts(baseService),
  } satisfies Schedule;

  test('with no extension', () => {
    const service = withPath(baseService, 'Path.HealthcareService');
    const schedule = withPath(baseSchedule, 'Path.Schedule');
    expect(() => getScheduleSchedulingParameters(schedule, service)).toThrow();
  });

  test('minimally specified extension sets default values', () => {
    const service = withPath(
      {
        ...baseService,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'duration', valueDuration: { unit: 'h', value: 2 } }],
          },
        ],
      },
      'Path.HealthcareService'
    );
    const schedule = withPath(baseSchedule, 'Path.Schedule');

    expect(getScheduleSchedulingParameters(schedule, service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      bufferBefore: 0,
      bufferAfter: 0,
      alignmentInterval: 60,
      alignmentOffset: 0,
      alignmentTimezone: 'Etc/UTC',
      duration: 120,
      service: { reference: 'HealthcareService/hs-12345' },
      slotCapacity: 1,
    });
  });

  test('maximally specified extension in service gets inherited', () => {
    const service = withPath(
      {
        ...baseService,
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
        ],

        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { unit: 'h', value: 2 } },
              { url: 'bufferBefore', valueDuration: { unit: 'min', value: 10 } },
              { url: 'bufferAfter', valueDuration: { unit: 'min', value: 20 } },
              { url: 'alignmentInterval', valueDuration: { unit: 'min', value: 30 } },
              { url: 'alignmentOffset', valueDuration: { unit: 'min', value: 15 } },
              { url: 'alignmentTimezone', valueCode: 'America/Los_Angeles' },
              { url: 'timezone', valueCode: 'America/Phoenix' },
              { url: 'slotCapacity', valuePositiveInt: 3 },
            ],
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    const schedule = withPath(baseSchedule, 'Path.Schedule');

    expect(getScheduleSchedulingParameters(schedule, service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['mon', 'tue'],
          availableStartTime: '09:00:00',
          availableEndTime: '17:00:00',
        },
      ],
      bufferBefore: 10,
      bufferAfter: 20,
      alignmentInterval: 30,
      alignmentOffset: 15,
      alignmentTimezone: 'America/Los_Angeles',
      duration: 120,
      service: { reference: 'HealthcareService/hs-12345' },
      timezone: 'America/Phoenix',
      slotCapacity: 3,
    });
  });

  test('maximally specified extension in schedule overrides service settings', () => {
    const service = withPath(
      {
        ...baseService,
        availableTime: [
          {
            daysOfWeek: ['mon', 'tue'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
        ],
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { unit: 'h', value: 2 } },
              { url: 'bufferBefore', valueDuration: { unit: 'min', value: 10 } },
              { url: 'bufferAfter', valueDuration: { unit: 'min', value: 20 } },
              { url: 'alignmentInterval', valueDuration: { unit: 'min', value: 30 } },
              { url: 'alignmentOffset', valueDuration: { unit: 'min', value: 15 } },
              { url: 'alignmentTimezone', valueCode: 'America/Los_Angeles' },
              { url: 'alignmentAnchor', valueCode: 'availability-start' },
              { url: 'timezone', valueCode: 'America/Phoenix' },
              { url: 'slotCapacity', valuePositiveInt: 4 },
            ],
          },
        ],
      } satisfies HealthcareService,
      'Path.HealthcareService'
    );
    const schedule = withPath(
      {
        ...baseSchedule,
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'service', valueReference: createReference(service) },
              { url: 'duration', valueDuration: { unit: 'h', value: 3 } },
              { url: 'bufferBefore', valueDuration: { unit: 'min', value: 12 } },
              { url: 'bufferAfter', valueDuration: { unit: 'min', value: 24 } },
              { url: 'alignmentInterval', valueDuration: { unit: 'min', value: 45 } },
              { url: 'alignmentOffset', valueDuration: { unit: 'min', value: 5 } },
              { url: 'alignmentTimezone', valueCode: 'America/Chicago' },
              { url: 'alignmentAnchor', valueCode: 'midnight' },
              { url: 'timezone', valueCode: 'America/New_York' },
              { url: 'slotCapacity', valuePositiveInt: 5 },
              {
                url: 'availability',
                extension: [
                  {
                    url: 'availableTime',
                    extension: [
                      { url: 'daysOfWeek', valueCode: 'wed' },
                      { url: 'availableStartTime', valueTime: '08:00:00' },
                      { url: 'availableEndTime', valueTime: '16:00:00' },
                    ],
                  },
                ],
              },
              {
                url: 'availability',
                extension: [
                  {
                    url: 'availableTime',
                    extension: [
                      { url: 'daysOfWeek', valueCode: 'thu' },
                      { url: 'daysOfWeek', valueCode: 'fri' },
                      { url: 'allDay', valueBoolean: true },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      'Path.Schedule'
    );

    expect(getScheduleSchedulingParameters(schedule, service).flatten()).toMatchObject({
      availability: [
        {
          dayOfWeek: ['wed'],
          availableStartTime: '08:00:00',
          availableEndTime: '16:00:00',
        },
        {
          dayOfWeek: ['thu', 'fri'],
          availableStartTime: '00:00:00',
          availableEndTime: '00:00:00',
        },
      ],
      bufferBefore: 12,
      bufferAfter: 24,
      alignmentInterval: 45,
      alignmentOffset: 5,
      alignmentTimezone: 'America/Chicago',
      alignmentAnchor: 'midnight',
      duration: 180,
      service: { reference: 'HealthcareService/hs-12345' },
      timezone: 'America/New_York',
      slotCapacity: 5,
    });
  });

  test("a calendar's availability replaces the visit type's, or says nothing and follows it", () => {
    const source = (valueCode: string): Extension => ({ url: SchedulingAvailabilitySourceURI, valueCode });
    // A visit type open Mondays 9am-5pm, unless its own `availability` says otherwise
    const visitType = (...availability: Extension[]): WithPath<WithId<HealthcareService>> =>
      withPath(
        {
          ...baseService,
          availableTime: [{ daysOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }],
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
              extension: [
                { url: 'duration', valueDuration: { unit: 'min', value: 30 } },
                ...(availability.length ? [{ url: 'availability', extension: availability }] : []),
              ],
            },
          ],
        } satisfies HealthcareService,
        'Path.HealthcareService'
      );
    // Booked only into free Slots, keeping its Monday hours for readers outside scheduling
    const slotsOnly = visitType(source('slots-only'));
    const resolve = (
      service: WithPath<WithId<HealthcareService>>,
      ...availability: Extension[]
    ): SchedulingParameters['availability'] => {
      const schedule = withPath(
        {
          ...baseSchedule,
          extension: [
            {
              url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
              extension: [
                { url: 'service', valueReference: createReference(service) },
                { url: 'availability', extension: availability },
              ],
            },
          ],
        },
        'Path.Schedule'
      );
      return getScheduleSchedulingParameters(schedule, service).get('availability');
    };
    const tuesday: Extension = {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'availableStartTime', valueTime: '10:00:00' },
        { url: 'availableEndTime', valueTime: '14:00:00' },
      ],
    };
    const mondayHours = [{ dayOfWeek: ['mon'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' }];
    const tuesdayHours = [{ dayOfWeek: ['tue'], availableStartTime: '10:00:00', availableEndTime: '14:00:00' }];

    // Hours of its own replace the visit type's, whatever the visit type says, and already mean `recurring`
    expect(resolve(slotsOnly, tuesday)).toEqual(tuesdayHours);
    expect(resolve(visitType(), tuesday, source('recurring'))).toEqual(tuesdayHours);

    // `slots-only` replaces the visit type's hours with none, setting aside any hours beside it
    expect(resolve(visitType(), source('slots-only'))).toEqual([]);
    expect(resolve(visitType(), tuesday, source('slots-only'))).toEqual([]);

    // Neither hours nor a source says nothing, leaving the visit type's in place
    const closure: Extension = { url: 'notAvailableTime', extension: [{ url: 'description', valueString: 'Leave' }] };
    expect(resolve(slotsOnly, closure)).toEqual([]);
    expect(resolve(visitType(), closure)).toEqual(mondayHours);

    // `recurring` alone would read as weekly hours while following a visit type booked only into free Slots
    expect(() => resolve(slotsOnly, source('recurring'))).toThrow(
      "Availability source 'recurring' requires availableTime with hours"
    );
  });
});

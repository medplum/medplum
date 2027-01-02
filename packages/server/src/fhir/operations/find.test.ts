// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  allServiceTypesCodeableConcept,
  ContentType,
  createReference,
  PARTICIPATION_TYPE_SYSTEM,
  PRIMARY_PERFORMER_CODE,
  SchedulingSlotCapacityURI,
  ServiceTypeReferenceURI,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type {
  AccessPolicy,
  Appointment,
  Bundle,
  Extension,
  HealthcareService,
  Location,
  Practitioner,
  Project,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { SystemRepository } from '../../fhir/repo';
import { addTestClient, createTestProject } from '../../test.setup';
import type { SchedulingParametersExtensionExtension, WeekOfMonth } from './utils/scheduling-parameters';
import { SchedulingAvailableTimeWeeksURI } from './utils/scheduling-parameters';

const app = express();
const request = supertest(app);

type AvailabilityOptions = {
  service: WithId<HealthcareService>;
  bufferBefore?: number;
  bufferAfter?: number;
  alignmentInterval?: number;
  alignmentOffset?: number;
  duration?: number;
  slotCapacity?: number;
  availability: SchedulingParametersExtensionExtension;
  timezone?: string;
  alignmentTimezone?: string;
};

const fourDayWorkWeek = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'mon' },
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'daysOfWeek', valueCode: 'wed' },
        { url: 'daysOfWeek', valueCode: 'thu' },
        { url: 'availableStartTime', valueTime: '09:30:00' },
        { url: 'availableEndTime', valueTime: '12:30:00' },
      ],
    },
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'mon' },
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'daysOfWeek', valueCode: 'wed' },
        { url: 'daysOfWeek', valueCode: 'thu' },
        { url: 'availableStartTime', valueTime: '13:15:00' },
        { url: 'availableEndTime', valueTime: '16:15:00' },
      ],
    },
  ],
} satisfies SchedulingParametersExtensionExtension;

const twoDaySchedule = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'thu' },
        { url: 'daysOfWeek', valueCode: 'fri' },
        { url: 'availableStartTime', valueTime: '12:00:00' },
        { url: 'availableEndTime', valueTime: '20:00:00' },
      ],
    },
  ],
} satisfies SchedulingParametersExtensionExtension;

const fridayOnly = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'fri' },
        { url: 'availableStartTime', valueTime: '10:30:00' },
        { url: 'availableEndTime', valueTime: '18:30:00' },
      ],
    },
  ],
} satisfies SchedulingParametersExtensionExtension;

const monTueAvailability = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'mon' },
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'availableStartTime', valueTime: '09:00:00' },
        { url: 'availableEndTime', valueTime: '17:00:00' },
      ],
    },
  ],
} satisfies SchedulingParametersExtensionExtension;

const tueWedAvailability = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'daysOfWeek', valueCode: 'wed' },
        { url: 'availableStartTime', valueTime: '13:00:00' },
        { url: 'availableEndTime', valueTime: '18:00:00' },
      ],
    },
  ],
} satisfies SchedulingParametersExtensionExtension;

describe('Appointment/$find', () => {
  let location: Location;
  let practitioner: Practitioner;
  let officeVisit: WithId<HealthcareService>;
  let genericVisit: WithId<HealthcareService>;
  let project: WithId<Project>;
  let accessToken: string;
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    const projectResult = await createTestProject({ withAccessToken: true, withRepo: true });
    project = projectResult.project;
    accessToken = projectResult.accessToken;
    systemRepo = projectResult.repo.getSystemRepo();

    practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
    });
    location = await systemRepo.createResource<Location>({
      resourceType: 'Location',
      meta: { project: project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
    });
    genericVisit = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      type: [{ coding: [{ system: 'http://example.com', code: 'generic-visit' }] }],
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            {
              url: 'duration',
              valueDuration: { value: 20, unit: 'min' },
            },
            {
              url: 'alignmentTimezone',
              valueCode: 'America/Chicago',
            },
          ],
        },
      ],
      name: 'Visit',
    });
    officeVisit = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      type: [{ coding: [{ code: 'office-visit' }] }],
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            {
              url: 'duration',
              valueDuration: { value: 20, unit: 'min' },
            },
          ],
        },
      ],
      name: 'Office Visit',
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  function makeSchedulingExtension(availability: AvailabilityOptions[]): Extension[] {
    return availability.map((options) => {
      const { availability, timezone, alignmentTimezone, service, slotCapacity, ...durations } = options;

      const extension = {
        url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
        extension: [] as Extension[],
      } satisfies Extension;

      if (availability) {
        extension.extension.push(availability);
      }

      if (timezone) {
        extension.extension.push({
          url: 'timezone',
          valueCode: timezone,
        });
      }

      if (alignmentTimezone) {
        extension.extension.push({
          url: 'alignmentTimezone',
          valueCode: alignmentTimezone,
        });
      }

      if (slotCapacity !== undefined) {
        extension.extension.push({ url: 'slotCapacity', valuePositiveInt: slotCapacity });
      }

      extension.extension.push({
        url: 'service',
        valueReference: createReference(service),
      });

      Object.entries(durations).forEach(([key, value]) =>
        extension.extension.push({ url: key, valueDuration: { value, unit: 'min' } })
      );

      return extension;
    });
  }

  async function makeSchedule(
    availability: AvailabilityOptions[],
    opts?: { actor?: Schedule['actor']; planningHorizon?: Schedule['planningHorizon']; active?: boolean }
  ): Promise<Schedule> {
    const serviceType = availability.flatMap((entry) => toServiceTypeCodeableConcepts(entry.service));
    return systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: opts?.actor ?? [createReference(practitioner)],
      extension: makeSchedulingExtension(availability),
      serviceType,
      planningHorizon: opts?.planningHorizon,
      active: opts?.active,
    });
  }

  function makeRequest(params: Record<string, string | string[]>, token = accessToken): ReturnType<typeof request.get> {
    const qs = new URLSearchParams();
    for (const [key, val] of Object.entries(params)) {
      if (Array.isArray(val)) {
        for (const inner of val) {
          qs.append(key, inner);
        }
      } else {
        qs.append(key, val);
      }
    }

    return request.get('/fhir/R4/Appointment/$find').set('Authorization', `Bearer ${token}`).query(qs.toString());
  }

  test('finds appointments that are available on all referenced schedules', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // Tue,Wed, 1p-6p availability
    const locationSchedule = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          availability: tueWedAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-05:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${locationSchedule.id}`],
    });

    expect(response).toHaveStatus(200);

    expect(response.body).toMatchObject({
      resourceType: 'Bundle',
      type: 'searchset',
      entry: expect.any(Array),
    });

    (response.body as Bundle<Appointment>).entry?.forEach((entry) => {
      expect(entry).toMatchObject({
        resource: {
          resourceType: 'Appointment',
          status: 'proposed',
          start: expect.any(String),
          end: expect.any(String),
          serviceType: [{ coding: [{ code: 'generic-visit' }] }],
          participant: [
            {
              actor: { reference: `Practitioner/${practitioner.id}` },
              required: 'required',
              status: 'needs-action',
              type: [
                {
                  coding: [
                    { system: PARTICIPATION_TYPE_SYSTEM, code: PRIMARY_PERFORMER_CODE, display: 'primary performer' },
                  ],
                },
              ],
            },
            {
              actor: { reference: `Location/${location.id}` },
              required: 'required',
              status: 'needs-action',
            },
          ],
        },
      });
    });

    // Overlap is Tue, 1p-5p EDT
    expect((response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource?.start)).toEqual([
      '2026-03-17T17:00:00.000Z', // 5pm UTC, 1pm EDT
      '2026-03-17T18:00:00.000Z', // 6pm UTC, 2pm EDT
      '2026-03-17T19:00:00.000Z', // 7pm UTC, 3pm EDT
      '2026-03-17T20:00:00.000Z', // 8pm UTC, 4pm EDT
    ]);
  });

  test('works with a single schedule', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule([
      {
        service: genericVisit,
        duration: 30,
        availability: monTueAvailability,
      },
    ]);

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-05:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
    });

    expect(response).toHaveStatus(200);

    (response.body as Bundle<Appointment>).entry?.forEach((entry) => {
      expect(entry).toMatchObject({
        resource: {
          resourceType: 'Appointment',
          status: 'proposed',
          start: expect.any(String),
          end: expect.any(String),
          serviceType: [{ coding: [{ code: 'generic-visit' }] }],
          participant: [
            {
              actor: { reference: `Practitioner/${practitioner.id}` },
              required: 'required',
              status: 'needs-action',
            },
          ],
        },
      });
    });

    expect((response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource?.start)).toEqual([
      // Tuesday
      '2026-03-16T13:00:00.000Z', // 1pm UTC, 9am EDT
      '2026-03-16T14:00:00.000Z', // 2pm UTC, 10am EDT
      '2026-03-16T15:00:00.000Z', // 3pm UTC, 11am EDT
      '2026-03-16T16:00:00.000Z', // 4pm UTC, 12pm EDT
      '2026-03-16T17:00:00.000Z', // 5pm UTC, 1pm EDT
      '2026-03-16T18:00:00.000Z', // 6pm UTC, 2pm EDT
      '2026-03-16T19:00:00.000Z', // 7pm UTC, 3pm EDT
      '2026-03-16T20:00:00.000Z', // 8pm UTC, 4pm EDT

      // Wednesday
      '2026-03-17T13:00:00.000Z', // 1pm UTC, 9am EDT
      '2026-03-17T14:00:00.000Z', // 2pm UTC, 10am EDT
      '2026-03-17T15:00:00.000Z', // 3pm UTC, 11am EDT
      '2026-03-17T16:00:00.000Z', // 4pm UTC, 12pm EDT
      '2026-03-17T17:00:00.000Z', // 5pm UTC, 1pm EDT
      '2026-03-17T18:00:00.000Z', // 6pm UTC, 2pm EDT
      '2026-03-17T19:00:00.000Z', // 7pm UTC, 3pm EDT
      '2026-03-17T20:00:00.000Z', // 8pm UTC, 4pm EDT
    ]);
  });

  test('alternating weeks keep alternating across a 53-week ISO year', async () => {
    // Mondays 9-10am, on the even or odd weeks counted from the epoch
    const mondayMorning = (weekOffset: number): SchedulingParametersExtensionExtension => ({
      url: 'availability',
      extension: [
        {
          url: 'availableTime',
          extension: [
            { url: 'daysOfWeek', valueCode: 'mon' },
            { url: 'availableStartTime', valueTime: '09:00:00' },
            { url: 'availableEndTime', valueTime: '10:00:00' },
            { url: 'weekInterval', valuePositiveInt: 2 },
            { url: 'weekOffset', valueUnsignedInt: weekOffset },
          ],
        },
      ],
    });
    const schedule = await makeSchedule([
      { service: genericVisit, availability: mondayMorning(0) },
      { service: officeVisit, availability: mondayMorning(1) },
    ]);

    const findStarts = async (service: WithId<HealthcareService>): Promise<(string | undefined)[] | undefined> => {
      const response = await makeRequest({
        start: '2026-12-21T00:00:00-05:00',
        end: '2027-01-12T00:00:00-05:00',
        'service-type-reference': `HealthcareService/${service.id}`,
        schedule: `Schedule/${schedule.id}`,
      });
      expect(response).toHaveStatus(200);
      return (response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource?.start);
    };

    // ISO weeks 2026-W53 (Dec 28) and 2027-W01 (Jan 4) are both odd; the epoch count still alternates
    expect(await findStarts(genericVisit)).toEqual(['2026-12-21T14:00:00.000Z', '2027-01-04T14:00:00.000Z']);
    expect(await findStarts(officeVisit)).toEqual(['2026-12-28T14:00:00.000Z', '2027-01-11T14:00:00.000Z']);
  });

  test('nthWeekOfMonth offers only that occurrence of the weekday each month', async () => {
    const thursdayMorning = (nthWeekOfMonth: WeekOfMonth): SchedulingParametersExtensionExtension => ({
      url: 'availability',
      extension: [
        {
          url: 'availableTime',
          extension: [
            { url: 'daysOfWeek', valueCode: 'thu' },
            { url: 'availableStartTime', valueTime: '09:00:00' },
            { url: 'availableEndTime', valueTime: '10:00:00' },
            { url: 'nthWeekOfMonth', valueCode: nthWeekOfMonth },
          ],
        },
      ],
    });
    const schedule = await makeSchedule([
      { service: genericVisit, availability: thursdayMorning('third') },
      { service: officeVisit, availability: thursdayMorning('last') },
    ]);

    const findStarts = async (
      service: WithId<HealthcareService>,
      start: string,
      end: string
    ): Promise<(string | undefined)[] | undefined> => {
      const response = await makeRequest({
        start,
        end,
        'service-type-reference': `HealthcareService/${service.id}`,
        schedule: `Schedule/${schedule.id}`,
      });
      expect(response).toHaveStatus(200);
      return (response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource?.start);
    };
    const january = ['2027-01-01T00:00:00-05:00', '2027-02-01T00:00:00-05:00'] as const;
    const april = ['2027-04-01T00:00:00-04:00', '2027-05-01T00:00:00-04:00'] as const;

    // 9am Eastern
    expect(await findStarts(genericVisit, ...january)).toEqual(['2027-01-21T14:00:00.000Z']);
    expect(await findStarts(genericVisit, ...april)).toEqual(['2027-04-15T13:00:00.000Z']);
    expect(await findStarts(officeVisit, ...january)).toEqual(['2027-01-28T14:00:00.000Z']);
    // April has five Thursdays: `last` is the 29th, not the fourth (22nd)
    expect(await findStarts(officeVisit, ...april)).toEqual(['2027-04-29T13:00:00.000Z']);
  });

  test('a HealthcareService selects weeks on its native availableTime', async () => {
    const weeks = (extension: Extension[]): Extension[] => [{ url: SchedulingAvailableTimeWeeksURI, extension }];
    const service = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      type: [{ coding: [{ code: 'week-selecting-visit' }] }],
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [{ url: 'duration', valueDuration: { value: 30, unit: 'min' } }],
        },
      ],
      availableTime: [
        {
          daysOfWeek: ['mon'],
          availableStartTime: '09:00:00',
          availableEndTime: '10:00:00',
          extension: weeks([
            { url: 'weekInterval', valuePositiveInt: 2 },
            { url: 'weekOffset', valueUnsignedInt: 0 },
          ]),
        },
        {
          daysOfWeek: ['thu'],
          availableStartTime: '09:00:00',
          availableEndTime: '10:00:00',
          extension: weeks([{ url: 'nthWeekOfMonth', valueCode: 'third' }]),
        },
      ],
    });
    // No availability of its own, so the service's hours apply
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
    });

    const response = await makeRequest({
      start: '2027-01-01T00:00:00-05:00',
      end: '2027-02-01T00:00:00-05:00',
      'service-type-reference': `HealthcareService/${service.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    expect((response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource?.start)).toEqual([
      '2027-01-04T14:00:00.000Z', // Monday, even week
      '2027-01-18T14:00:00.000Z', // Monday, even week
      '2027-01-21T14:00:00.000Z', // third Thursday
    ]);
  });

  test('no overlapping availability returns empty bundle', async () => {
    // Schedule A: Monday+Tuesday only; Schedule B: Friday only — no shared days
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: fridayOnly,
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ resourceType: 'Bundle', type: 'searchset' });
    expect(response.body).not.toHaveProperty('entry');
  });

  test(`merges "free" slots on each schedule into that schedule's availability`, async () => {
    // Schedule A (practitioner): Mon-Tue 9am-5pm, 60min
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // Schedule B (location): Tue-Wed 1pm-6pm, 60min — overlap is Tue 1pm-5pm
    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: tueWedAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    // Mark Tue 5pm-6pm EDT free on Schedule A — overlap is now Tue 1pm-6pm
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleA),
      status: 'free',
      start: new Date('2026-03-17T17:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T18:00:00-04:00').toISOString(),
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(starts).toEqual([
      new Date('2026-03-17T13:00:00-04:00').toISOString(),
      new Date('2026-03-17T14:00:00-04:00').toISOString(),
      new Date('2026-03-17T15:00:00-04:00').toISOString(),
      new Date('2026-03-17T16:00:00-04:00').toISOString(),
      new Date('2026-03-17T17:00:00-04:00').toISOString(),
    ]);
  });

  test('busy slot on second schedule removes that interval from results', async () => {
    // Schedule A (practitioner): Mon-Tue 9am-5pm, 60min
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // Schedule B (location): Tue-Wed 1pm-6pm, 60min — overlap is Tue 1pm-5pm
    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: tueWedAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    // Mark Tue 2pm-3pm EDT busy on Schedule B
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleB),
      status: 'busy',
      start: new Date('2026-03-17T14:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T15:00:00-04:00').toISOString(),
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(starts).toContain(new Date('2026-03-17T13:00:00-04:00').toISOString()); // 1pm EDT — ok
    expect(starts).not.toContain(new Date('2026-03-17T14:00:00-04:00').toISOString()); // 2pm EDT — blocked
    expect(starts).toContain(new Date('2026-03-17T15:00:00-04:00').toISOString()); // 3pm EDT — ok
    expect(starts).toContain(new Date('2026-03-17T16:00:00-04:00').toISOString()); // 4pm EDT — ok
  });

  test('with slotCapacity > 1, a slot stays available until capacity is reached', async () => {
    // Mon-Tue 9am-5pm, 60min, capacity 2 (double-booking allowed)
    const schedule = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );

    const tenAm = new Date('2026-03-16T10:00:00-04:00'); // Mon 10am EDT
    const elevenAm = new Date('2026-03-16T11:00:00-04:00');
    const window = {
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    };
    const bookTenAm = (): Promise<Slot> =>
      systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.id },
        schedule: createReference(schedule),
        status: 'busy',
        start: tenAm.toISOString(),
        end: elevenAm.toISOString(),
        extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
      });

    // One booking at 10am: capacity 2 means the slot is still offered (1 of 2 used)
    await bookTenAm();
    const first = await makeRequest(window);
    expect(first).toHaveStatus(200);
    const firstStarts = (first.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(firstStarts).toContain(tenAm.toISOString());

    // A second booking at 10am fills capacity (2 of 2) — the slot drops out
    await bookTenAm();
    const second = await makeRequest(window);
    expect(second).toHaveStatus(200);
    const secondStarts = (second.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(secondStarts).not.toContain(tenAm.toISOString());
    // Adjacent slots are unaffected
    expect(secondStarts).toContain(elevenAm.toISOString());
  });

  test('multi-schedule intersection is gated by the smaller slotCapacity', async () => {
    // Schedule A: capacity 2; Schedule B: capacity 1. Availability overlap is Tue 1pm-5pm.
    const scheduleA = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    const scheduleB = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 1, availability: tueWedAvailability }],
      { actor: [createReference(location)] }
    );

    const twoPm = new Date('2026-03-17T14:00:00-04:00'); // Tue 2pm EDT (inside the 1pm-5pm overlap)
    const threePm = new Date('2026-03-17T15:00:00-04:00');

    // One booking at 2pm on each schedule. A's booking is stamped capacity 2 (room to
    // spare); B's is a capacity-1 booking (unstamped), so B is full at 2pm.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleA),
      status: 'busy',
      start: twoPm.toISOString(),
      end: threePm.toISOString(),
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleB),
      status: 'busy',
      start: twoPm.toISOString(),
      end: threePm.toISOString(),
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    // 2pm is full on B (capacity 1) even though A (capacity 2) has room -> not offered
    expect(starts).not.toContain(twoPm.toISOString());
    // Neighboring overlap slots remain available
    expect(starts).toContain(new Date('2026-03-17T13:00:00-04:00').toISOString()); // 1pm EDT
    expect(starts).toContain(threePm.toISOString()); // 3pm EDT
  });

  test('with slotCapacity > 1, $find offers a time whose buffers clear an overlapping booking', async () => {
    const schedule = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          slotCapacity: 2,
          bufferBefore: 20,
          bufferAfter: 20,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );
    // Existing capacity-2 booking, same duration as the grid: 11am-12pm EDT Tue.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: '2026-03-17T11:00:00-04:00',
      end: '2026-03-17T12:00:00-04:00',
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const response = await makeRequest({
      start: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    // 11am is the overbooking instant: booking overlaps the existing capacity-2 booking
    // (allowed), buffers 10:40-11:00 and 12:00-12:20 do not touch it (half-open).
    expect(starts).toContain(new Date('2026-03-17T11:00:00-04:00').toISOString());
  });

  test('with slotCapacity > 1, bufferBefore is still exclusive', async () => {
    const schedule = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, bufferBefore: 20, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    // Existing capacity-2 booking at 11am-12pm EDT Tue. It has room for one more
    // appointment, but buffer time laid over it cannot be overbooked.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: '2026-03-17T11:00:00-04:00',
      end: '2026-03-17T12:00:00-04:00',
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const response = await makeRequest({
      start: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    // 12pm buffer-before (11:40am-12pm) lands on the existing booking
    expect(starts).not.toContain(new Date('2026-03-17T12:00:00-04:00').toISOString());
    // 11am overlaps the booking itself, which capacity 2 allows
    expect(starts).toContain(new Date('2026-03-17T11:00:00-04:00').toISOString());
    expect(starts).toContain(new Date('2026-03-17T13:00:00-04:00').toISOString());
  });

  test('with slotCapacity > 1, bufferAfter is still exclusive', async () => {
    const schedule = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, bufferAfter: 20, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    // Existing capacity-2 booking at 12pm-1pm EDT Tue.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: '2026-03-17T12:00:00-04:00',
      end: '2026-03-17T13:00:00-04:00',
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const response = await makeRequest({
      start: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    // 11am buffer-after (12pm-12:20pm) lands on the existing booking
    expect(starts).not.toContain(new Date('2026-03-17T11:00:00-04:00').toISOString());
    expect(starts).toContain(new Date('2026-03-17T10:00:00-04:00').toISOString());
    // 12pm overlaps the booking itself, which capacity 2 allows
    expect(starts).toContain(new Date('2026-03-17T12:00:00-04:00').toISOString());
  });

  test('multi-schedule intersection applies buffers from the overbookable schedule', async () => {
    // Schedule A: capacity 2 with a 20-min bufferBefore; Schedule B: capacity 1, no
    // buffers. Availability overlap is Tue 1pm-5pm.
    const scheduleA = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, bufferBefore: 20, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    const scheduleB = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 1, availability: tueWedAvailability }],
      { actor: [createReference(location)] }
    );

    // Existing capacity-2 booking on A at Tue 2pm-3pm EDT; B is wide open.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleA),
      status: 'busy',
      start: '2026-03-17T14:00:00-04:00',
      end: '2026-03-17T15:00:00-04:00',
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const response = await makeRequest({
      start: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    // 3pm buffer-before (2:40pm-3pm) lands on A's booking, which buffers cannot overbook
    expect(starts).not.toContain(new Date('2026-03-17T15:00:00-04:00').toISOString());
    // 2pm overlaps A's booking itself, which capacity 2 allows
    expect(starts).toContain(new Date('2026-03-17T14:00:00-04:00').toISOString());
    expect(starts).toContain(new Date('2026-03-17T16:00:00-04:00').toISOString());
  });

  test('a capacity-1 booking is not overbooked by a capacity-2 $find', async () => {
    // Capacity-2 schedule, but an existing exclusive (capacity-1, unstamped) booking at
    // 10am — e.g. from a capacity-1 service on the same actor — must not be offered.
    const schedule = await makeSchedule(
      [{ service: genericVisit, duration: 60, slotCapacity: 2, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    const tenAm = new Date('2026-03-16T10:00:00-04:00'); // Mon 10am EDT
    const elevenAm = new Date('2026-03-16T11:00:00-04:00');

    // Unstamped busy slot = capacity 1.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: tenAm.toISOString(),
      end: elevenAm.toISOString(),
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(starts).not.toContain(tenAm.toISOString()); // exclusive booking not overbookable
    expect(starts).toContain(elevenAm.toISOString()); // neighbors unaffected
  });

  test('each schedule can have its own timezone set in scheduling parameters', async () => {
    // Both actors have America/New_York timezone, but scheduling params override per-schedule.
    // Schedule A (practitioner): America/Phoenix (always UTC-7) — Mon 9am-5pm = 16:00-00:00 UTC
    // Schedule B (location):     Pacific/Honolulu (always UTC-10) — Mon 9am-5pm = 19:00-03:00 UTC
    // Overlap on Monday: 19:00-00:00 UTC → 5 one-hour slots (12pm-5pm Phoenix / 9am-2pm Honolulu)
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          timezone: 'America/Phoenix',
          availability: {
            url: 'availability',
            extension: [
              {
                url: 'availableTime',
                extension: [
                  { url: 'daysOfWeek', valueCode: 'mon' },
                  { url: 'availableStartTime', valueTime: '09:00:00' },
                  { url: 'availableEndTime', valueTime: '17:00:00' },
                ],
              },
            ],
          },
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          timezone: 'Pacific/Honolulu',
          availability: {
            url: 'availability',
            extension: [
              {
                url: 'availableTime',
                extension: [
                  { url: 'daysOfWeek', valueCode: 'mon' },
                  { url: 'availableStartTime', valueTime: '09:00:00' },
                  { url: 'availableEndTime', valueTime: '17:00:00' },
                ],
              },
            ],
          },
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00Z').toISOString(),
      end: new Date('2026-03-17T00:00:00Z').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);

    expect((response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toEqual([
      '2026-03-16T19:00:00.000Z', // 12pm Phoenix / 9am Honolulu
      '2026-03-16T20:00:00.000Z', // 1pm Phoenix / 10am Honolulu
      '2026-03-16T21:00:00.000Z', // 2pm Phoenix / 11am Honolulu
      '2026-03-16T22:00:00.000Z', // 3pm Phoenix / 12pm Honolulu
      '2026-03-16T23:00:00.000Z', // 4pm Phoenix / 1pm Honolulu
    ]);
  });

  test('errors when `service-type-reference` parameter is omitted', async () => {
    const schedule = await makeSchedule([]);
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: "Expected at least 1 value(s) for required input parameter 'service-type-reference'",
        },
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('errors when `service-type-reference` parameter cannot be resolved', async () => {
    const schedule = await makeSchedule([]);
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      schedule: `Schedule/${schedule.id}`,
      'service-type-reference': 'HealthcareService/00000000-0000-0000-0000-000000000000',
    });
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: 'HealthcareService not found',
        },
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('errors when the requested HealthcareService is inactive', async () => {
    const inactiveVisit = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      active: false,
      type: [{ coding: [{ system: 'http://example.com', code: 'inactive-visit' }] }],
      name: 'Inactive Visit',
    });

    const schedule = await makeSchedule([
      {
        service: inactiveVisit,
        duration: 30,
        availability: monTueAvailability,
      },
    ]);

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${inactiveVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: 'HealthcareService is inactive',
        },
        expression: ['Parameters.service-type-reference'],
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('finds appointments when the requested HealthcareService is explicitly active', async () => {
    const activeVisit = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      active: true,
      type: [{ coding: [{ system: 'http://example.com', code: 'active-visit' }] }],
      name: 'Active Visit',
    });

    const schedule = await makeSchedule([
      {
        service: activeVisit,
        duration: 30,
        availability: monTueAvailability,
      },
    ]);

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${activeVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(200);
    expect((response.body as Bundle<Appointment>).entry?.length).toBeGreaterThan(0);
  });

  test('errors when `schedule` parameter is omitted', async () => {
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toMatch(/schedule/);
  });

  test('errors when a schedule reference cannot be resolved', async () => {
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: 'Schedule/00000000-0000-0000-0000-000000000001',
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Loading schedule failed');
    expect(response.body.issue[0].expression).toEqual(['Parameters.schedule[0]']);
  });

  test('errors when a schedule reference is not exactly Schedule/<id>', async () => {
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${randomUUID()}`, `Schedule/${randomUUID()}/`],
    });
    expect(response).toHaveStatus(400);
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: { text: 'Invalid schedule reference; expected Schedule/<id>' },
        expression: ['Parameters.schedule[1]'],
      },
    ]);
  });

  test('errors when Schedule.serviceType does not include a reference to the requested HealthcareService', async () => {
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: [createReference(practitioner)],
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            { url: 'service', valueReference: createReference(genericVisit) },
            { url: 'duration', valueDuration: { value: 30, unit: 'min' } },
            twoDaySchedule,
          ],
        },
      ],
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: 'Schedule is not schedulable for requested service type',
        },
        expression: ['Parameters.schedule[0]'],
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('finds times on a Schedule marked as offering all service types', async () => {
    const followUp = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      name: 'Follow-up',
      availableTime: [{ daysOfWeek: ['fri'], availableStartTime: '10:30:00', availableEndTime: '12:30:00' }],
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [{ url: 'duration', valueDuration: { value: 60, unit: 'min' } }],
        },
      ],
    });
    // Only the marker: no service reference and no SchedulingParameters of its own
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: [createReference(practitioner)],
      serviceType: [allServiceTypesCodeableConcept()],
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${followUp.id}`,
      schedule: `Schedule/${schedule.id}`,
    });

    expect(response).toHaveStatus(200);
    const proposals = (response.body as Bundle<Appointment>).entry?.map((entry) => entry.resource as Appointment);
    // Fri 10:30am-12:30pm EDT holds one hour-aligned 60 minute visit
    expect(proposals?.map((proposal) => [proposal.start, proposal.end])).toStrictEqual([
      ['2026-03-20T15:00:00.000Z', '2026-03-20T16:00:00.000Z'],
    ]);
    // The proposal records the service being booked, never the marker
    expect(proposals?.[0].serviceType).toStrictEqual(toServiceTypeCodeableConcepts(followUp));
  });

  test('errors on a schedule with multiple actors', async () => {
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: [createReference(practitioner), createReference(location)],
      serviceType: toServiceTypeCodeableConcepts(genericVisit),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            { url: 'service', valueReference: createReference(genericVisit) },
            { url: 'duration', valueDuration: { value: 30, unit: 'min' } },
            twoDaySchedule,
          ],
        },
      ],
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Scheduling only supported on schedules with exactly one actor');
  });

  test('errors when service type is not present on all schedules', async () => {
    // Schedule A has 'genricVisit'; Schedule B has only 'officeVisit'
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    const scheduleB = await makeSchedule(
      [
        {
          service: officeVisit,
          duration: 30,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Schedule is not schedulable for requested service type');
    expect(response.body.issue[0].expression).toEqual(['Parameters.schedule[1]']);
  });

  test('errors when `duration` scheduling parameter differs across schedules', async () => {
    // Both schedules have 'office-visit' but with different durations (30 vs 60)
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    const scheduleB = await makeSchedule(
      [
        // This first scheduling parameters extension does not match the requested type and is ignored
        {
          service: officeVisit,
          duration: 60,
          availability: monTueAvailability,
        },

        // This extension matches the service-type, but the duration is mismatched and should be flagged
        {
          service: genericVisit,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe("Scheduling parameters attribute 'duration' does not match");

    expect(response.body.issue[0].expression).toEqual([
      'Parameters.schedule[0].extension[0]',
      'Parameters.schedule[1].extension[1]',
    ]);
  });

  test('errors when `alignmentTimezone` scheduling parameter differs across schedules', async () => {
    // ScheduleA inherits `alignmentTimezone` from the service and gets `America/Chicago`.
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // ScheduleB explicitly sets `alignmentTimezone` to `America/New_York`
    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          availability: monTueAvailability,
          alignmentTimezone: 'America/New_York',
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe(
      "Scheduling parameters attribute 'alignmentTimezone' does not match"
    );

    expect(response.body.issue[0].expression).toEqual([
      'Parameters.service-type-reference.extension[0]',
      'Parameters.schedule[1].extension[0]',
    ]);
  });

  test('each schedule applies its own bufferBefore/bufferAfter independently', async () => {
    // scheduleA (practitioner): bufferBefore=30, duration=60, Mon/Tue 9am-5pm
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          bufferBefore: 30,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // scheduleB (location): bufferAfter=30, duration=60, Mon/Tue 9am-5pm
    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          bufferAfter: 30,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    // Busy on scheduleA: 11:40am–11:55am EDT
    //   - blocks 11am slot directly (11:40am falls within the 11am–12pm appointment window)
    //   - blocks 12pm slot via bufferBefore (11:40am falls in the 11:30am–12pm buffer window)
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleA),
      status: 'busy',
      start: new Date('2026-03-16T11:40:00-04:00').toISOString(),
      end: new Date('2026-03-16T11:55:00-04:00').toISOString(),
    });

    // Busy on scheduleB: 03:05pm–03:25pm EDT
    //   - blocks 2pm slot via bufferAfter (2:05pm falls in the 2pm–2:30pm buffer window after the 2pm–3pm slot)
    //   - blocks 3pm slot directly (busy starts in the 3pm slot window)
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.id },
      schedule: createReference(scheduleB),
      status: 'busy',
      start: new Date('2026-03-16T15:05:00-04:00').toISOString(),
      end: new Date('2026-03-16T15:25:00-04:00').toISOString(),
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T09:00:00-04:00').toISOString(),
      end: new Date('2026-03-16T18:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);

    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];

    // 9am EDT: blocked on A — bufferBefore window (8:30–9am) falls before schedule A's availability start
    expect(starts).not.toContain(new Date('2026-03-16T09:00:00-04:00').toISOString());
    // 10am EDT: bufferBefore window (9:30–10am) clear on A; bufferAfter window (10–10:30am) clear on B -> available
    expect(starts).toContain(new Date('2026-03-16T10:00:00-04:00').toISOString());
    // 11am EDT: blocked on A directly by A's busy slot; clear on B
    expect(starts).not.toContain(new Date('2026-03-16T11:00:00-04:00').toISOString());
    // 12pm EDT: blocked on A — bufferBefore window (11:30am–12pm) overlaps A's busy slot; clear on B
    expect(starts).not.toContain(new Date('2026-03-16T12:00:00-04:00').toISOString());
    // 1pm EDT: bufferBefore window (12:30–1pm) clear on A; bufferAfter window (2–2:30pm) clear on B -> available
    expect(starts).toContain(new Date('2026-03-16T13:00:00-04:00').toISOString());
    // 2pm EDT: OK on A (bufferBefore 1:30–2pm is clear), but blocked on B — bufferAfter window (3–3:30pm) overlaps B's busy slot
    expect(starts).not.toContain(new Date('2026-03-16T14:00:00-04:00').toISOString());
    // 3pm EDT: OK on A; blocked on B directly by B's busy slot
    expect(starts).not.toContain(new Date('2026-03-16T15:00:00-04:00').toISOString());
  });

  test('the search range bounds the appointment, and its buffers may lie outside it', async () => {
    const schedule = await makeSchedule([
      { service: genericVisit, duration: 60, bufferBefore: 15, bufferAfter: 15, availability: monTueAvailability },
    ]);
    const search = {
      start: new Date('2026-03-17T13:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T16:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${schedule.id}`,
    };

    // 1pm's bufferBefore (12:45-1pm) and 3pm's bufferAfter (4-4:15pm) lie outside the range, within hours
    const open = await makeRequest(search);
    expect(open).toHaveStatus(200);
    expect((open.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toStrictEqual([
      new Date('2026-03-17T13:00:00-04:00').toISOString(),
      new Date('2026-03-17T14:00:00-04:00').toISOString(),
      new Date('2026-03-17T15:00:00-04:00').toISOString(),
    ]);

    // Like $book, the planning horizon bounds the buffers too
    const horizonBound = await makeSchedule(
      [{ service: genericVisit, duration: 60, bufferBefore: 15, bufferAfter: 15, availability: monTueAvailability }],
      { planningHorizon: { start: search.start, end: search.end } }
    );
    const withinHorizon = await makeRequest({ ...search, schedule: `Schedule/${horizonBound.id}` });
    expect(withinHorizon).toHaveStatus(200);
    expect((withinHorizon.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toStrictEqual([
      new Date('2026-03-17T14:00:00-04:00').toISOString(),
    ]);

    // Bookings outside the range still block the buffers laid over them
    for (const [start, end] of [
      ['2026-03-17T12:30:00-04:00', '2026-03-17T12:50:00-04:00'],
      ['2026-03-17T16:10:00-04:00', '2026-03-17T16:30:00-04:00'],
    ]) {
      await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.id },
        schedule: createReference(schedule),
        status: 'busy',
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
      });
    }
    const blocked = await makeRequest(search);
    expect(blocked).toHaveStatus(200);
    expect((blocked.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toStrictEqual([
      new Date('2026-03-17T14:00:00-04:00').toISOString(),
    ]);
  });

  test('errors when one schedule is inactive', async () => {
    const practitionerSchedule = await makeSchedule(
      [{ service: genericVisit, duration: 30, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    const locationSchedule = await makeSchedule(
      [{ service: genericVisit, duration: 30, availability: tueWedAvailability }],
      { actor: [createReference(location)], active: false }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${locationSchedule.id}`],
    });

    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Schedule is inactive');
    expect(response.body.issue[0].expression).toEqual(['Parameters.schedule[1]']);
  });

  test('errors when one schedule has a planning horizon that excludes the requested range', async () => {
    const practitionerSchedule = await makeSchedule(
      [{ service: genericVisit, duration: 30, availability: monTueAvailability }],
      { actor: [createReference(practitioner)] }
    );
    // location schedule's horizon ends before the requested range starts
    const locationSchedule = await makeSchedule(
      [{ service: genericVisit, duration: 30, availability: tueWedAvailability }],
      {
        actor: [createReference(location)],
        planningHorizon: { end: '2026-03-15T00:00:00Z' },
      }
    );

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-21T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${locationSchedule.id}`],
    });

    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Search range starts after schedule planning horizon ends');
    expect(response.body.issue[0].expression).toEqual(['Parameters.schedule[1]']);
  });

  test('clips search range to intersection of planning horizons across schedules', async () => {
    // Both schedules cover Mon–Thu (fourDayWorkWeek).
    // scheduleA horizon starts Tue Mar 17 → Mon slots excluded by A's horizon.
    // scheduleB horizon ends Wed Mar 18 midnight → Wed/Thu slots excluded by B's horizon.
    // Effective range is Tue Mar 17 only; Mon and Wed slots must be absent.
    const scheduleA = await makeSchedule([{ service: genericVisit, duration: 60, availability: fourDayWorkWeek }], {
      actor: [createReference(practitioner)],
      planningHorizon: { start: '2026-03-17T00:00:00-04:00' },
    });
    const scheduleB = await makeSchedule([{ service: genericVisit, duration: 60, availability: fourDayWorkWeek }], {
      actor: [createReference(location)],
      planningHorizon: { end: '2026-03-18T00:00:00-04:00' },
    });

    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-19T17:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);

    const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];

    expect(starts.length).toBeGreaterThan(0);
    // No Monday slots — excluded by scheduleA's planningHorizon.start
    // (fourDayWorkWeek with 60-min alignment produces slots at :00 — first is 10am)
    expect(starts).not.toContain(new Date('2026-03-16T10:00:00-04:00').toISOString());
    // Tuesday slots present — within both planning horizons
    expect(starts).toContain(new Date('2026-03-17T10:00:00-04:00').toISOString());
    // No Wednesday slots — excluded by scheduleB's planningHorizon.end
    expect(starts).not.toContain(new Date('2026-03-18T10:00:00-04:00').toISOString());
  });

  test('_count is respected for multi-schedule results', async () => {
    // Mon,Tue, 9a-5p availability
    const scheduleA = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // Tue,Wed, 1p-6p availability
    const scheduleB = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 60,
          availability: tueWedAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    // Overlap window is Tue 1pm-5pm EDT (4 × 60-min slots); requesting only 2
    const response = await makeRequest({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      _count: '2',
      schedule: [`Schedule/${scheduleA.id}`, `Schedule/${scheduleB.id}`],
    });

    expect(response).toHaveStatus(200);
    expect(response.body.entry).toHaveLength(2);
  });

  test('Appointments contain nested Slot resources for each schedule', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          bufferBefore: 20,
          bufferAfter: 15,
          availability: monTueAvailability,
        },
      ],
      { actor: [createReference(practitioner)] }
    );

    // Tue,Wed, 1p-6p availability
    const locationSchedule = await makeSchedule(
      [
        {
          service: genericVisit,
          duration: 30,
          availability: tueWedAvailability,
        },
      ],
      { actor: [createReference(location)] }
    );

    const response = await makeRequest({
      start: new Date('2026-03-17T11:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T14:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${locationSchedule.id}`],
    });
    expect(response).toHaveStatus(200);

    expect(response.body).toMatchObject({
      resourceType: 'Bundle',
      type: 'searchset',
      entry: [
        {
          resource: {
            resourceType: 'Appointment',
            status: 'proposed',
            start: new Date('2026-03-17T13:00:00-04:00').toISOString(),
            end: new Date('2026-03-17T13:30:00-04:00').toISOString(),
            serviceType: [{ coding: [{ code: 'generic-visit' }] }],
            participant: [
              {
                actor: { reference: `Practitioner/${practitioner.id}` },
                required: 'required',
                status: 'needs-action',
              },
              {
                actor: { reference: `Location/${location.id}` },
                required: 'required',
                status: 'needs-action',
              },
            ],
            contained: [
              // practitioner schedule: main appointment block
              {
                resourceType: 'Slot',
                schedule: { reference: `Schedule/${practitionerSchedule.id}` },
                start: new Date('2026-03-17T13:00:00-04:00').toISOString(),
                end: new Date('2026-03-17T13:30:00-04:00').toISOString(),
                status: 'busy',
              },
              // practitioner schedule: buffer before block
              {
                resourceType: 'Slot',
                schedule: { reference: `Schedule/${practitionerSchedule.id}` },
                start: new Date('2026-03-17T12:40:00-04:00').toISOString(),
                end: new Date('2026-03-17T13:00:00-04:00').toISOString(),
                status: 'busy-unavailable',
                comment: 'buffer before appointment',
              },
              // practitioner schedule: buffer after block
              {
                resourceType: 'Slot',
                schedule: { reference: `Schedule/${practitionerSchedule.id}` },
                start: new Date('2026-03-17T13:30:00-04:00').toISOString(),
                end: new Date('2026-03-17T13:45:00-04:00').toISOString(),
                status: 'busy-unavailable',
                comment: 'buffer after appointment',
              },
              // location schedule: main appointment block
              {
                resourceType: 'Slot',
                schedule: { reference: `Schedule/${locationSchedule.id}` },
                start: new Date('2026-03-17T13:00:00-04:00').toISOString(),
                end: new Date('2026-03-17T13:30:00-04:00').toISOString(),
                status: 'busy',
              },
            ],
          },
        },
      ],
    });
  });

  test('alignmentTimezone anchors the slot grid to local midnight', async () => {
    // America/Chicago in December is CST (UTC-6). The Chicago midnight grid with
    // alignment=50 has grid starts at 10:00, 10:50, 11:40 CST within the 09:30-12:30
    // availability window. UTC anchoring would give 09:50, 10:40, 11:30 CST instead.
    const schedule = await makeSchedule(
      [
        {
          service: genericVisit,
          availability: fourDayWorkWeek,
          duration: 40,
          alignmentInterval: 50,
          alignmentTimezone: 'America/Chicago',
          timezone: 'America/Chicago',
        },
      ],
      { actor: [createReference(practitioner)] }
    );
    // Search Monday December 1, 2025, 09:30-12:30 CST window.
    const response = await makeRequest({
      start: new Date('2025-12-01T09:30:00.000-06:00').toISOString(),
      end: new Date('2025-12-01T12:30:00.000-06:00').toISOString(),
      schedule: [`Schedule/${schedule.id}`],
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
    });
    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({
      resourceType: 'Bundle',
      type: 'searchset',
    });

    const startTimes = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
    expect(startTimes).toEqual([
      new Date('2025-12-01T10:00:00.000-06:00').toISOString(),
      new Date('2025-12-01T10:50:00.000-06:00').toISOString(),
      new Date('2025-12-01T11:40:00.000-06:00').toISOString(),
    ]);
  });

  test('uses default search page size of 20 results', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule([
      {
        service: genericVisit,
        duration: 30,
        availability: monTueAvailability,
      },
    ]);

    const response = await makeRequest({
      start: new Date('2026-01-01T00:00:00-05:00').toISOString(),
      end: new Date('2026-02-01T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
    });

    expect(response).toHaveStatus(200);
    expect(response.body.entry).toHaveLength(20);
  });

  test('can override search page size with `_count`', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule([
      {
        service: genericVisit,
        duration: 30,
        availability: monTueAvailability,
        // `alignmentInterval: 2` creates possible slots every two minutes, ensuring lots
        // of results so we can test the maximum page size
        alignmentInterval: 2,
      },
    ]);

    const smallResponse = await makeRequest({
      start: new Date('2026-01-01T00:00:00-05:00').toISOString(),
      end: new Date('2026-02-01T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
      _count: '1',
    });

    expect(smallResponse).toHaveStatus(200);
    expect(smallResponse.body.entry).toHaveLength(1);

    const largeResponse = await makeRequest({
      start: new Date('2026-01-01T00:00:00-05:00').toISOString(),
      end: new Date('2026-02-01T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
      _count: '1000',
    });

    expect(largeResponse).toHaveStatus(200);
    expect(largeResponse.body.entry).toHaveLength(1000);
  });

  test('validates `_count` is in an acceptable range', async () => {
    // Mon,Tue, 9a-5p availability
    const practitionerSchedule = await makeSchedule([
      {
        service: genericVisit,
        duration: 30,
        availability: monTueAvailability,
      },
    ]);

    const smallResponse = await makeRequest({
      start: new Date('2026-01-01T00:00:00-05:00').toISOString(),
      end: new Date('2026-02-01T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
      _count: '0',
    });

    expect(smallResponse.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: 'Invalid _count, minimum required is 1',
        },
      },
    ]);
    expect(smallResponse).toHaveStatus(400);

    const largeResponse = await makeRequest({
      start: new Date('2026-01-01T00:00:00-05:00').toISOString(),
      end: new Date('2026-02-01T00:00:00-05:00').toISOString(),
      'service-type-reference': `HealthcareService/${genericVisit.id}`,
      schedule: `Schedule/${practitionerSchedule.id}`,
      _count: '1001',
    });

    expect(largeResponse.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        severity: 'error',
        details: {
          text: 'Invalid _count, maximum allowed is 1000',
        },
      },
    ]);
    expect(largeResponse).toHaveStatus(400);
  });

  test('it works when HealthcareService.type has no codes', async () => {
    // create a HealthcareService with no `type` attribute
    const emptyService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      meta: { project: project.id },
      name: 'Empty Service',
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            {
              url: 'duration',
              valueDuration: { value: 60, unit: 'min' },
            },
          ],
        },
      ],
    });

    // Link a Schedule to it (via a `serviceType` CodeableConcept with only
    // `extension` attribute, no `coding`)
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.id },
      actor: [createReference(practitioner)],
      serviceType: [
        {
          extension: [
            {
              url: ServiceTypeReferenceURI,
              valueReference: createReference(emptyService),
            },
          ],
        },
      ],
    });

    const response = await request
      .get(`/fhir/R4/Appointment/$find`)
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .query({
        start: new Date('2025-12-05T10:00:00.000-05:00').toISOString(),
        end: new Date('2025-12-05T14:00:00.000-05:00').toISOString(),
        schedule: `Schedule/${schedule.id}`,
        'service-type-reference': `HealthcareService/${emptyService.id}`,
      });

    expect(response).toHaveStatus(200);
    expect(response.body).toHaveProperty('entry');
    expect(response.body.entry).toHaveLength(4);
  });

  describe('when HealthcareService.type has multiple codes', () => {
    const initialConsult = { coding: [{ system: 'http://example.com/visit-type', code: 'initial-consult' }] };
    const telehealth = { coding: [{ system: 'http://example.com/modality', code: 'telehealth' }] };
    let multiCodeService: WithId<HealthcareService>;

    const window = (): Record<string, string> => ({
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T00:00:00-04:00').toISOString(),
      'service-type-reference': `HealthcareService/${multiCodeService.id}`,
    });

    beforeAll(async () => {
      multiCodeService = await systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.id },
        name: 'Initial Telehealth Consult',
        type: [initialConsult, telehealth],
      });
    });

    test('proposes appointments carrying every code with the service reference', async () => {
      const schedule = await makeSchedule([
        { service: multiCodeService, duration: 60, availability: monTueAvailability },
      ]);
      expect(schedule.serviceType).toHaveLength(2);

      const response = await makeRequest({ ...window(), schedule: `Schedule/${schedule.id}` });
      expect(response).toHaveStatus(200);

      const appointments = ((response.body as Bundle<Appointment>).entry ?? []).map((entry) => entry.resource);
      expect(appointments).toHaveLength(8);
      const serviceReference = { url: ServiceTypeReferenceURI, valueReference: createReference(multiCodeService) };
      for (const appointment of appointments) {
        expect(appointment?.serviceType).toEqual([
          { ...initialConsult, extension: [serviceReference] },
          { ...telehealth, extension: [serviceReference] },
        ]);
      }
    });

    test('a service-scoped busy Slot blocks time when it matches any of the codes', async () => {
      const schedule = await makeSchedule([
        { service: multiCodeService, duration: 60, availability: monTueAvailability },
      ]);

      const busySlot = (start: string, end: string, serviceType: Slot['serviceType']): Promise<Slot> =>
        systemRepo.createResource<Slot>({
          resourceType: 'Slot',
          meta: { project: project.id },
          schedule: createReference(schedule),
          status: 'busy',
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          serviceType,
        });

      // Matches only the service's second code
      await busySlot('2026-03-16T10:00:00-04:00', '2026-03-16T11:00:00-04:00', [telehealth]);
      // Same code as the second code, but from a different system
      await busySlot('2026-03-16T11:00:00-04:00', '2026-03-16T12:00:00-04:00', [
        { coding: [{ system: 'http://example.com/other', code: 'telehealth' }] },
      ]);
      // Unrelated to the service
      await busySlot('2026-03-16T12:00:00-04:00', '2026-03-16T13:00:00-04:00', [
        { coding: [{ system: 'http://example.com/visit-type', code: 'follow-up' }] },
      ]);

      const response = await makeRequest({ ...window(), schedule: `Schedule/${schedule.id}` });
      expect(response).toHaveStatus(200);

      const starts = ((response.body as Bundle<Appointment>).entry ?? []).map((entry) => entry.resource?.start);
      expect(starts).not.toContain(new Date('2026-03-16T10:00:00-04:00').toISOString());
      expect(starts).toContain(new Date('2026-03-16T11:00:00-04:00').toISOString());
      expect(starts).toContain(new Date('2026-03-16T12:00:00-04:00').toISOString());
    });

    test('a service-scoped free Slot adds availability when it matches any of the codes', async () => {
      const schedule = await makeSchedule([
        { service: multiCodeService, duration: 60, availability: monTueAvailability },
      ]);

      const freeSlot = (start: string, end: string, serviceType: Slot['serviceType']): Promise<Slot> =>
        systemRepo.createResource<Slot>({
          resourceType: 'Slot',
          meta: { project: project.id },
          schedule: createReference(schedule),
          status: 'free',
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          serviceType,
        });

      // Before regular 9am availability: one matches the second code, one is unrelated
      await freeSlot('2026-03-16T07:00:00-04:00', '2026-03-16T08:00:00-04:00', [telehealth]);
      await freeSlot('2026-03-16T08:00:00-04:00', '2026-03-16T09:00:00-04:00', [
        { coding: [{ system: 'http://example.com/visit-type', code: 'follow-up' }] },
      ]);

      const response = await makeRequest({ ...window(), schedule: `Schedule/${schedule.id}` });
      expect(response).toHaveStatus(200);

      const starts = ((response.body as Bundle<Appointment>).entry ?? []).map((entry) => entry.resource?.start);
      expect(starts).toContain(new Date('2026-03-16T07:00:00-04:00').toISOString());
      expect(starts).not.toContain(new Date('2026-03-16T08:00:00-04:00').toISOString());
    });
  });

  describe('when the caller cannot read Schedule.actor', () => {
    // Grants everything `$find` needs of its own and nothing else. Notably absent is read
    // on the Practitioner, Location, or Device named by `Schedule.actor`, which an access
    // policy may legitimately withhold while still allowing schedules to be listed.
    const scheduleOnlyPolicy: AccessPolicy = {
      resourceType: 'AccessPolicy',
      resource: [
        { resourceType: 'Schedule', interaction: ['read'] },
        { resourceType: 'HealthcareService', interaction: ['read'] },
        { resourceType: 'Slot', interaction: ['read', 'search'] },
      ],
    };

    const range = {
      start: new Date('2026-03-16T00:00:00Z').toISOString(),
      end: new Date('2026-03-17T00:00:00Z').toISOString(),
    };
    let restrictedToken: string;

    beforeAll(async () => {
      ({ accessToken: restrictedToken } = await addTestClient(project, { accessPolicy: scheduleOnlyPolicy }));
    });

    function startsOf(response: { body: Bundle<Appointment> }): (string | undefined)[] {
      return (response.body.entry ?? []).map((entry) => entry.resource?.start);
    }

    test('finds the same times as a caller who can, when the Schedule names a timezone', async () => {
      // The actor's zone is the lowest-priority layer, so a Schedule naming one of its own
      // never consults the actor. The read that used to fail the operation was discarded.
      const schedule = await makeSchedule(
        [{ service: genericVisit, duration: 60, timezone: 'America/Phoenix', availability: monTueAvailability }],
        { actor: [createReference(practitioner)] }
      );

      const params = {
        ...range,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: `Schedule/${schedule.id}`,
      };
      const asProjectAdmin = await makeRequest(params);
      const asRestricted = await makeRequest(params, restrictedToken);

      expect(asProjectAdmin).toHaveStatus(200);
      expect(asRestricted).toHaveStatus(200);
      expect(startsOf(asProjectAdmin).length).toBeGreaterThan(0);
      expect(startsOf(asRestricted)).toEqual(startsOf(asProjectAdmin));
    });

    test('errors when no timezone is named higher up', async () => {
      // `officeVisit` names no timezone and neither does this schedule, so the actor's own
      // zone is the only one there is. It reads for the project admin and not for this
      // caller, and the message says which of the two happened.
      const schedule = await makeSchedule([{ service: officeVisit, duration: 60, availability: monTueAvailability }], {
        actor: [createReference(practitioner)],
      });

      const params = {
        ...range,
        'service-type-reference': `HealthcareService/${officeVisit.id}`,
        schedule: `Schedule/${schedule.id}`,
      };

      expect(await makeRequest(params)).toHaveStatus(200);

      const asRestricted = await makeRequest(params, restrictedToken);
      expect(asRestricted).toHaveStatus(400);
      expect(asRestricted.body).toMatchObject({
        resourceType: 'OperationOutcome',
        issue: [{ details: { text: 'No timezone specified and schedule.actor could not be read' } }],
      });
    });
  });

  describe('ignore-appointment', () => {
    const searchRange = {
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-18T00:00:00-04:00').toISOString(),
    };
    const tuesdayTwoPm = new Date('2026-03-17T14:00:00-04:00').toISOString();
    const tuesdayThreePm = new Date('2026-03-17T15:00:00-04:00').toISOString();

    async function makeRoom(): Promise<WithId<Location>> {
      return systemRepo.createResource<Location>({
        resourceType: 'Location',
        meta: { project: project.id },
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
      });
    }

    // Tue-Wed 1pm-6pm EDT, 60min appointments
    async function makeRoomSchedule(actor: Location): Promise<WithId<Schedule>> {
      return (await makeSchedule([{ service: genericVisit, duration: 60, availability: tueWedAvailability }], {
        actor: [createReference(actor)],
      })) as WithId<Schedule>;
    }

    async function makeBusySlot(schedule: Schedule, opts?: { start?: string; end?: string }): Promise<WithId<Slot>> {
      return systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.id },
        schedule: createReference(schedule),
        status: 'busy',
        start: opts?.start ?? tuesdayTwoPm,
        end: opts?.end ?? tuesdayThreePm,
      });
    }

    async function makeAppointment(slots: WithId<Slot>[]): Promise<WithId<Appointment>> {
      return systemRepo.createResource<Appointment>({
        resourceType: 'Appointment',
        meta: { project: project.id },
        status: 'booked',
        start: tuesdayTwoPm,
        end: tuesdayThreePm,
        participant: [{ actor: createReference(practitioner as WithId<Practitioner>), status: 'accepted' }],
        slot: slots.map((slot) => createReference(slot)),
      });
    }

    test('unblocks the time held by the appointment being reassigned', async () => {
      // Practitioner is Mon-Tue 9am-5pm; both rooms are Tue-Wed 1pm-6pm
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, availability: monTueAvailability },
      ]);
      const roomOneSchedule = await makeRoomSchedule(await makeRoom());
      const roomTwoSchedule = await makeRoomSchedule(await makeRoom());

      // Tue 2pm is booked with the practitioner in room one
      const appointment = await makeAppointment([
        await makeBusySlot(practitionerSchedule),
        await makeBusySlot(roomOneSchedule),
      ]);

      const params = {
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${roomTwoSchedule.id}`],
      };

      // Without the parameter, the practitioner's own appointment blocks 2pm
      const before = await makeRequest(params);
      expect(before).toHaveStatus(200);
      expect((before.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).not.toContain(tuesdayTwoPm);

      // Ignoring it frees the practitioner to be reassigned to room two at the same time
      const after = await makeRequest({ ...params, 'ignore-appointment': `Appointment/${appointment.id}` });
      expect(after).toHaveStatus(200);
      expect((after.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toContain(tuesdayTwoPm);
    });

    test('ignores buffer slots held by the appointment', async () => {
      // 60min appointments with a 30min buffer before each one
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, bufferBefore: 30, availability: monTueAvailability },
      ]);

      // Booked Tue 3pm-4pm, with a 2:30pm-3pm buffer slot
      const busySlot = await makeBusySlot(practitionerSchedule, {
        start: tuesdayThreePm,
        end: new Date('2026-03-17T16:00:00-04:00').toISOString(),
      });
      const bufferSlot = await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.id },
        schedule: createReference(practitionerSchedule),
        status: 'busy-unavailable',
        start: new Date('2026-03-17T14:30:00-04:00').toISOString(),
        end: tuesdayThreePm,
      });
      const appointment = await makeAppointment([busySlot, bufferSlot]);

      const response = await makeRequest({
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: `Schedule/${practitionerSchedule.id}`,
        'ignore-appointment': `Appointment/${appointment.id}`,
      });

      expect(response).toHaveStatus(200);
      const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];

      // 2pm requires the 2:30pm-3pm buffer window to be clear, so it only appears
      // if the buffer slot was ignored along with the busy slot
      expect(starts).toContain(tuesdayTwoPm);
      expect(starts).toContain(tuesdayThreePm);
    });

    test('does not unblock a different appointment at the same time', async () => {
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, availability: monTueAvailability },
      ]);
      const roomSchedule = await makeRoomSchedule(await makeRoom());

      // The appointment being reassigned holds the practitioner at 2pm...
      const reassigned = await makeAppointment([await makeBusySlot(practitionerSchedule)]);
      // ...but someone else already holds the room at 2pm
      await makeAppointment([await makeBusySlot(roomSchedule)]);

      const response = await makeRequest({
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: [`Schedule/${practitionerSchedule.id}`, `Schedule/${roomSchedule.id}`],
        'ignore-appointment': `Appointment/${reassigned.id}`,
      });

      expect(response).toHaveStatus(200);
      const starts = (response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start) ?? [];
      expect(starts).not.toContain(tuesdayTwoPm);
      expect(starts).toContain(tuesdayThreePm);
    });

    test('is a no-op for an appointment holding no slots', async () => {
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, availability: monTueAvailability },
      ]);
      // $cancel deletes an appointment's slots, so a cancelled appointment holds none
      const cancelled = await systemRepo.createResource<Appointment>({
        resourceType: 'Appointment',
        meta: { project: project.id },
        status: 'cancelled',
        start: tuesdayTwoPm,
        end: tuesdayThreePm,
        participant: [{ actor: createReference(practitioner as WithId<Practitioner>), status: 'accepted' }],
      });

      const response = await makeRequest({
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: `Schedule/${practitionerSchedule.id}`,
        'ignore-appointment': `Appointment/${cancelled.id}`,
      });

      expect(response).toHaveStatus(200);
      expect((response.body as Bundle<Appointment>).entry?.map((e) => e.resource?.start)).toContain(tuesdayTwoPm);
    });

    test('rejects a reference to another resource type', async () => {
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, availability: monTueAvailability },
      ]);

      const response = await makeRequest({
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: `Schedule/${practitionerSchedule.id}`,
        'ignore-appointment': `Slot/${randomUUID()}`,
      });

      expect(response).toHaveStatus(400);
      expect(response.body).toHaveProperty('issue', [
        {
          code: 'invalid',
          severity: 'error',
          details: { text: 'Invalid ignore-appointment reference' },
          expression: ['Parameters.ignore-appointment'],
        },
      ]);
    });

    test('rejects a reference to a nonexistent appointment', async () => {
      const practitionerSchedule = await makeSchedule([
        { service: genericVisit, duration: 60, availability: monTueAvailability },
      ]);

      const response = await makeRequest({
        ...searchRange,
        'service-type-reference': `HealthcareService/${genericVisit.id}`,
        schedule: `Schedule/${practitionerSchedule.id}`,
        'ignore-appointment': `Appointment/${randomUUID()}`,
      });

      expect(response).toHaveStatus(400);
      expect(response.body).toHaveProperty('issue', [
        {
          code: 'invalid',
          severity: 'error',
          details: { text: 'Appointment not found' },
          expression: ['Parameters.ignore-appointment'],
        },
      ]);
    });
  });

  describe("alignmentAnchor 'availability-start'", () => {
    // Mondays 8:30am-12pm and 1pm-3pm
    const splitDay = {
      url: 'availability',
      extension: [
        {
          url: 'availableTime',
          extension: [
            { url: 'daysOfWeek', valueCode: 'mon' },
            { url: 'availableStartTime', valueTime: '08:30:00' },
            { url: 'availableEndTime', valueTime: '12:00:00' },
          ],
        },
        {
          url: 'availableTime',
          extension: [
            { url: 'daysOfWeek', valueCode: 'mon' },
            { url: 'availableStartTime', valueTime: '13:00:00' },
            { url: 'availableEndTime', valueTime: '15:00:00' },
          ],
        },
      ],
    } satisfies SchedulingParametersExtensionExtension;
    const monday = {
      start: new Date('2026-03-16T00:00:00-04:00').toISOString(),
      end: new Date('2026-03-17T00:00:00-04:00').toISOString(),
    };
    let anchoredVisit: WithId<HealthcareService>;

    beforeAll(async () => {
      anchoredVisit = await systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.id },
        type: [{ coding: [{ code: 'coaching' }] }],
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
              { url: 'alignmentAnchor', valueCode: 'availability-start' },
            ],
          },
        ],
        name: 'Coaching',
      });
    });

    function find(schedules: Schedule[], range = monday): ReturnType<typeof makeRequest> {
      return makeRequest({
        ...range,
        'service-type-reference': `HealthcareService/${anchoredVisit.id}`,
        schedule: schedules.map((schedule) => `Schedule/${schedule.id}`),
      });
    }

    const startsOf = (response: { body: Bundle<Appointment> }): string[] =>
      response.body.entry?.map((entry) => new Date(entry.resource?.start as string).toISOString()) ?? [];
    const mondayAt = (time: string): string => new Date(`2026-03-16T${time}:00-04:00`).toISOString();

    async function makeFreeSlot(schedule: Schedule, start: string, end: string, day = '2026-03-16'): Promise<void> {
      await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.id },
        schedule: createReference(schedule),
        status: 'free',
        start: new Date(`${day}T${start}:00-04:00`).toISOString(),
        end: new Date(`${day}T${end}:00-04:00`).toISOString(),
      });
    }

    test('starts times at the start of each entry of hours, however narrow the search', async () => {
      const schedule = await makeSchedule([{ service: anchoredVisit, availability: splitDay }]);

      const response = await find([schedule]);
      expect(response).toHaveStatus(200);
      expect(startsOf(response)).toEqual(['08:30', '09:30', '10:30', '13:00', '14:00'].map(mondayAt));

      const midMorning = await find([schedule], { start: mondayAt('10:00'), end: mondayAt('12:00') });
      expect(startsOf(midMorning)).toEqual([mondayAt('10:30')]);
    });

    test('free Slots touching no hours start their own grids, however narrow the search', async () => {
      const schedule = await makeSchedule([{ service: anchoredVisit, availability: splitDay }]);
      // Touch no hours, so each starts its own grid
      await makeFreeSlot(schedule, '15:20', '16:30');
      await makeFreeSlot(schedule, '16:30', '18:00');

      const response = await find([schedule]);
      expect(response).toHaveStatus(200);
      expect(startsOf(response)).toEqual(
        ['08:30', '09:30', '10:30', '13:00', '14:00', '15:20', '16:20', '16:30'].map(mondayAt)
      );

      const afternoon = await find([schedule], { start: mondayAt('16:00'), end: mondayAt('18:00') });
      expect(startsOf(afternoon)).toEqual(['16:20', '16:30'].map(mondayAt));
    });

    test("offers a series only at times on each week's own grid", async () => {
      const findSeries = (schedule: Schedule): ReturnType<typeof makeRequest> =>
        makeRequest({
          ...monday,
          'service-type-reference': `HealthcareService/${anchoredVisit.id}`,
          schedule: `Schedule/${schedule.id}`,
          'occurrence-count': '2',
        });
      const nextMonday = '2026-03-23';
      const hoursStarts = ['08:30', '09:30', '10:30', '13:00', '14:00'];

      const sameEachWeek = await makeSchedule([{ service: anchoredVisit, availability: splitDay }]);
      await makeFreeSlot(sameEachWeek, '15:10', '16:10');
      await makeFreeSlot(sameEachWeek, '15:10', '16:10', nextMonday);
      const response = await findSeries(sameEachWeek);
      expect(response).toHaveStatus(200);
      expect(startsOf(response)).toEqual([...hoursStarts, '15:10'].map(mondayAt));

      // Next Monday's free Slot is open at 15:10, but continues the afternoon's grid instead
      const shifted = await makeSchedule([{ service: anchoredVisit, availability: splitDay }]);
      await makeFreeSlot(shifted, '15:10', '16:10');
      await makeFreeSlot(shifted, '15:00', '16:10', nextMonday);
      expect(startsOf(await findSeries(shifted))).toEqual(hoursStarts.map(mondayAt));
    });

    test('rejects more than one schedule, or a nonzero alignmentOffset', async () => {
      const practitionerSchedule = await makeSchedule([{ service: anchoredVisit, availability: splitDay }]);
      const roomSchedule = await makeSchedule([{ service: anchoredVisit, availability: splitDay }], {
        actor: [createReference(location)],
      });
      let response = await find([practitionerSchedule, roomSchedule]);
      expect(response).toHaveStatus(400);
      expect(response.body.issue[0].details.text).toBe(
        "alignmentAnchor 'availability-start' supports only one schedule"
      );

      const offsetSchedule = await makeSchedule([
        { service: anchoredVisit, availability: splitDay, alignmentOffset: 15 },
      ]);
      response = await find([offsetSchedule]);
      expect(response).toHaveStatus(400);
      expect(response.body.issue[0].details.text).toBe(
        "alignmentOffset must be 0 with alignmentAnchor 'availability-start'"
      );
    });
  });
});

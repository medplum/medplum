// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  createReference,
  getReferenceString,
  isDefined,
  MEDPLUM_VERSION,
  parseSearchRequest,
  SCHEDULING_UNAVAILABLE_REASON_SYSTEM,
  SchedulingAvailabilitySourceURI,
  SchedulingBookedByOperationURI,
  SchedulingParametersURI,
  SchedulingSlotCapacityURI,
  TIME_UNAVAILABLE_CODE,
  TimezoneExtensionURI,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type {
  AccessPolicy,
  Appointment,
  Bundle,
  CodeableConcept,
  Extension,
  HealthcareService,
  Organization,
  Patient,
  Practitioner,
  Resource,
  Schedule,
  Slot,
} from '@medplum/fhirtypes';
import express from 'express';
import supertest from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { SystemRepository } from '../../fhir/repo';
import type { TestProjectResult } from '../../test.setup';
import { addTestClient, addTestUser, createTestProject } from '../../test.setup';
import type {
  SchedulingParametersExtension,
  SchedulingParametersExtensionExtension,
} from './utils/scheduling-parameters';

const app = express();
const request = supertest(app);

function isAppointment(obj: Resource): obj is Appointment {
  return obj.resourceType === 'Appointment';
}

function isSlot(obj: Resource): obj is Slot {
  return obj.resourceType === 'Slot';
}

const threeDayAvailability: SchedulingParametersExtensionExtension = {
  url: 'availability',
  extension: [
    {
      url: 'availableTime',
      extension: [
        { url: 'daysOfWeek', valueCode: 'tue' },
        { url: 'daysOfWeek', valueCode: 'wed' },
        { url: 'daysOfWeek', valueCode: 'thu' },
        { url: 'availableStartTime', valueTime: '09:00:00' },
        { url: 'availableEndTime', valueTime: '17:00:00' },
      ],
    },
  ],
};

describe('Appointment/$book', () => {
  let project: TestProjectResult<{ withAccessToken: true; withRepo: true }>;
  let practitioner1: Practitioner;
  let practitioner2: Practitioner;
  let patient: Patient;
  let officeVisitService: WithId<HealthcareService>;
  let systemRepo: SystemRepository;

  const officeVisit: CodeableConcept = {
    coding: [{ system: 'https://example.com/fhir', code: 'office-visit' }],
  };

  beforeAll(async () => {
    const config = await loadTestConfig();
    // try to be more resilient to concurrent tests touching the same tables
    config.transactionAttempts = 5;
    await initApp(app, config);
    project = await createTestProject({ withAccessToken: true, withRepo: true });
    systemRepo = project.repo.getSystemRepo();
    practitioner1 = await makePractitioner({ timezone: 'America/New_York' });
    practitioner2 = await makePractitioner({ timezone: 'America/New_York' });
    patient = await makePatient();

    officeVisitService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Office Visit',
      type: [officeVisit],
      meta: { project: project.project.id },
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  function makeSchedulingExtension(opts?: {
    service?: WithId<HealthcareService>;
    duration?: number;
    slotCapacity?: number;
    bufferBefore?: number;
  }): SchedulingParametersExtension {
    const duration = opts?.duration ?? 60;
    const extension: SchedulingParametersExtension = {
      url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
      extension: [
        threeDayAvailability,
        {
          url: 'duration',
          valueDuration: { value: duration, unit: 'min' },
        },
      ],
    };

    if (opts?.service) {
      extension.extension.push({
        url: 'service',
        valueReference: createReference(opts.service),
      });
    }

    if (opts?.slotCapacity !== undefined) {
      extension.extension.push({ url: 'slotCapacity', valuePositiveInt: opts.slotCapacity });
    }

    if (opts?.bufferBefore !== undefined) {
      extension.extension.push({ url: 'bufferBefore', valueDuration: { value: opts.bufferBefore, unit: 'min' } });
    }

    return extension;
  }

  async function makeSchedule(opts: {
    actor: Practitioner;
    extension?: Extension[];
    planningHorizon?: Schedule['planningHorizon'];
    healthcareService?: WithId<HealthcareService>;
    active?: boolean;
  }): Promise<WithId<Schedule>> {
    const service = opts.healthcareService ?? officeVisitService;
    return systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(opts.actor)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: opts.extension ?? [makeSchedulingExtension({ service })],
      planningHorizon: opts.planningHorizon,
      active: opts.active,
    });
  }

  async function makePractitioner({ timezone }: { timezone?: string } = {}): Promise<WithId<Practitioner>> {
    const extension = [];
    if (timezone) {
      extension.push({
        url: 'http://hl7.org/fhir/StructureDefinition/timezone',
        valueCode: timezone,
      });
    }
    return systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension,
    });
  }

  async function makePatient(): Promise<WithId<Patient>> {
    return systemRepo.createResource<Patient>({
      resourceType: 'Patient',
      meta: { project: project.project.id },
    });
  }

  test('When referencing a nonexistent schedule', async () => {
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T14:00:00Z',
              end: '2026-01-15T15:00:00Z',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: createReference(practitioner1), status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: { reference: 'Schedule/fake-12345' },
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T15:00:00Z',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(400);
    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        details: {
          text: 'Schedule load failed',
        },
        expression: ['Parameters.appointment.contained[0].schedule'],
        severity: 'error',
      },
    ]);
  });

  test('creates a "booked" appointment with "busy" slots', async () => {
    const schedule1 = await makeSchedule({ actor: practitioner1 });
    const schedule2 = await makeSchedule({ actor: practitioner2 });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [
                { actor: schedule1.actor[0], status: 'tentative' },
                { actor: schedule2.actor[0], status: 'tentative' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule1),
                  start,
                  end,
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule2),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);

    const entries = ((response.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);

    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('id');
    expect(appointments[0]).toMatchObject({
      status: 'booked',
      start,
      end,
    });
    expect(appointments[0].extension).toContainEqual({
      url: SchedulingBookedByOperationURI,
      valueString: MEDPLUM_VERSION,
    });

    // The return bundle has two "busy" slots
    const slots = entries.filter(isSlot);
    expect(slots).toHaveLength(2);
    slots.forEach((slot) => {
      expect(slot).toHaveProperty('id');
      expect(slot).toMatchObject({
        status: 'busy',
        start,
        end,
      });
    });

    // The appointment holds references to the created slots
    expect(appointments[0].slot?.map((slot) => slot.reference)).toContainExactly(
      slots.map((slot) => `Slot/${slot.id}`)
    );
  });

  test('replaces a client-supplied booked-by-operation extension', async () => {
    const schedule = await makeSchedule({ actor: practitioner1 });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              extension: [{ url: SchedulingBookedByOperationURI, valueString: '0.0.0-fake' }],
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
    const appointment = ((response.body as Bundle).entry ?? [])
      .map((entry) => entry.resource)
      .filter(isDefined)
      .find(isAppointment);
    expect(appointment?.extension?.filter((ext) => ext.url === SchedulingBookedByOperationURI)).toStrictEqual([
      { url: SchedulingBookedByOperationURI, valueString: MEDPLUM_VERSION },
    ]);
  });

  test('with mismatched slot starts', async () => {
    const schedule1 = await makeSchedule({ actor: practitioner1 });
    const schedule2 = await makeSchedule({ actor: practitioner2 });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T14:00:00Z',
              end: '2026-01-15T15:00:00Z',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [
                { actor: schedule1.actor[0], status: 'tentative' },
                { actor: schedule2.actor[0], status: 'tentative' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule1),
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T15:00:00Z',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule2),
                  start: '2026-01-15T08:00:00Z',
                  end: '2026-01-15T09:00:00Z',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response.body).toHaveProperty('issue', [
      {
        severity: 'error',
        code: 'invalid',
        details: {
          text: 'Mismatched slot start times',
        },
        expression: ['Parameters.appointment.contained[0].start', 'Parameters.appointment.contained[1].start'],
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('with mismatched slot ends', async () => {
    const schedule1 = await makeSchedule({ actor: practitioner1 });
    const schedule2 = await makeSchedule({ actor: practitioner2 });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T14:00:00Z',
              end: '2026-01-15T15:00:00Z',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [
                { actor: schedule1.actor[0], status: 'tentative' },
                { actor: schedule2.actor[0], status: 'tentative' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule1),
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T15:00:00Z',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule2),
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T14:30:00Z',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response.body).toHaveProperty('issue', [
      {
        severity: 'error',
        code: 'invalid',
        details: {
          text: 'Mismatched slot end times',
        },
        expression: ['Parameters.appointment.contained[0].end', 'Parameters.appointment.contained[1].end'],
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test('fails when the HealthcareService is inactive', async () => {
    const healthcareService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Inactive visit type',
      active: false,
      type: [{ coding: [{ system: 'https://example.com/fhir', code: 'inactive-visit-type' }] }],
      meta: { project: project.project.id },
    });
    const actor = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({ actor, healthcareService });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(healthcareService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response.body).toHaveProperty('issue', [
      {
        severity: 'error',
        code: 'invalid',
        details: {
          text: 'HealthcareService is inactive',
        },
        expression: ['HealthcareService'],
      },
    ]);
    expect(response).toHaveStatus(400);

    // Nothing was booked
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(0);
  });

  test('fails when the Schedule is inactive', async () => {
    const actor = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({ actor, active: false });

    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Schedule is inactive');
    expect(response.body.issue[0].expression).toEqual(['Parameters.appointment.contained[0].schedule']);
  });

  test('succeeds when the HealthcareService is explicitly active', async () => {
    const healthcareService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Active visit type',
      active: true,
      type: [{ coding: [{ system: 'https://example.com/fhir', code: 'active-visit-type' }] }],
      meta: { project: project.project.id },
    });
    const actor = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({ actor, healthcareService });

    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(healthcareService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
    expect((response.body as Bundle).entry?.map((entry) => entry.resource).filter(isDefined)).toEqual(
      expect.arrayContaining([expect.objectContaining({ resourceType: 'Appointment', status: 'booked', start, end })])
    );
  });

  test('fails when there is an overlapping busy slot booked', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({ actor: practitioner });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start,
      end,
      status: 'busy',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
    });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(400);

    // Check no appointment was created
    const appointments = await systemRepo.searchResources<Appointment>(
      parseSearchRequest(`Appointment?practitioner=Practitioner/${practitioner.id}`)
    );
    expect(appointments).toHaveLength(0);

    // Check no additional slot was created
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(1);
  });

  test('with slotCapacity > 1, $book succeeds while capacity remains', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({
      actor: practitioner,
      extension: [makeSchedulingExtension({ service: officeVisitService, slotCapacity: 2 })],
    });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    // One existing capacity-2 booking (stamped capacity 2) leaves room for one more.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start,
      end,
      status: 'busy',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
    // The schedule now holds two concurrent bookings: the pre-existing one plus the new one.
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(2);
    // $book stamped the new slot with its capacity too.
    expect(slots.every((slot) => slot.extension?.some((ext) => ext.url === SchedulingSlotCapacityURI))).toBe(true);
  });

  test('with slotCapacity > 1, $book fails once capacity is full', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({
      actor: practitioner,
      extension: [makeSchedulingExtension({ service: officeVisitService, slotCapacity: 2 })],
    });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    // Two existing capacity-2 bookings (stamped capacity 2) fill capacity 2.
    for (let i = 0; i < 2; i++) {
      await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        start,
        end,
        status: 'busy',
        schedule: createReference(schedule),
        meta: { project: project.project.id },
        extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
      });
    }

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: {
            coding: [{ system: SCHEDULING_UNAVAILABLE_REASON_SYSTEM, code: TIME_UNAVAILABLE_CODE }],
            text: 'Requested time slot is not available',
          },
        },
      ],
    });
    expect(response).toHaveStatus(400);

    // No third slot was created
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(2);
  });

  test('with slotCapacity > 1, concurrent $book requests cannot exceed capacity', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({
      actor: practitioner,
      extension: [makeSchedulingExtension({ service: officeVisitService, slotCapacity: 2 })],
    });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    // One existing capacity-2 booking (stamped capacity 2) leaves exactly one unit for the racers.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start,
      end,
      status: 'busy',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
      extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 2 }],
    });

    const book = (): ReturnType<typeof request.post> =>
      request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start,
                end,
                serviceType: toServiceTypeCodeableConcepts(officeVisitService),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start,
                    end,
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });

    // Fire both at once. Under SERIALIZABLE, one commits and the other hits a
    // serialization failure, retries, re-reads the now-full slot, and is
    // rejected. The assertion holds regardless of scheduling: exactly one wins,
    // and capacity is never exceeded.
    const responses = await Promise.all([book(), book()]);
    const successes = responses.filter((r) => r.status === 201);
    const failures = responses.filter((r) => r.status !== 201);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);

    // 1 seed + 1 winner = 2 busy slots; the loser created nothing.
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(2);
  });

  test('a capacity-1 booking cannot be overbooked by a capacity-2 service', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });

    const mkService = async (code: string, cap: number): Promise<WithId<HealthcareService>> =>
      systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        name: code,
        type: [{ coding: [{ system: 'https://example.com/fhir', code }] }],
        meta: { project: project.project.id },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
              { url: 'slotCapacity', valuePositiveInt: cap },
            ],
          },
        ],
      });

    const serviceA = await mkService('svc-a', 1); // exclusive
    const serviceB = await mkService('svc-b', 2); // overbookable

    // One schedule (one practitioner) that books both service types.
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: [...toServiceTypeCodeableConcepts(serviceA), ...toServiceTypeCodeableConcepts(serviceB)],
    });

    const start = '2026-01-15T14:00:00Z'; // Thu 9am EST
    const end = '2026-01-15T15:00:00Z';

    const book = (service: WithId<HealthcareService>): ReturnType<typeof request.post> =>
      request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start,
                end,
                serviceType: toServiceTypeCodeableConcepts(service),
                participant: [{ actor: createReference(practitioner), status: 'tentative' }],
                contained: [{ resourceType: 'Slot', status: 'busy', schedule: createReference(schedule), start, end }],
              } satisfies Appointment,
            },
          ],
        });

    // Book Service A (capacity 1) first. Its slot is left unstamped (capacity 1).
    const bookA = await book(serviceA);
    expect(bookA).toHaveStatus(201);
    const [aSlot] = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(aSlot.extension?.some((ext) => ext.url === SchedulingSlotCapacityURI)).toBeFalsy();

    // Service B (capacity 2) must NOT be able to overbook A's exclusive slot.
    const bookB = await book(serviceB);
    expect(bookB.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', details: { text: 'Requested time slot is not available' } }],
    });
    expect(bookB).toHaveStatus(400);

    // Only A's booking exists.
    const slots = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(slots).toHaveLength(1);
  });

  test('a forged slotCapacity stamp on the request is ignored (set authoritatively)', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });

    const mkService = async (code: string, cap: number): Promise<WithId<HealthcareService>> =>
      systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        name: code,
        type: [{ coding: [{ system: 'https://example.com/fhir', code }] }],
        meta: { project: project.project.id },
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
              { url: 'slotCapacity', valuePositiveInt: cap },
            ],
          },
        ],
      });

    const serviceA = await mkService('svc-a', 1); // exclusive
    const serviceB = await mkService('svc-b', 2); // overbookable
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: [...toServiceTypeCodeableConcepts(serviceA), ...toServiceTypeCodeableConcepts(serviceB)],
    });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    // Book capacity-1 service A, but forge a high capacity on the contained slot,
    // as a malicious client might to defeat others' exclusivity.
    const bookA = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(serviceA),
              participant: [{ actor: createReference(practitioner), status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                  extension: [{ url: SchedulingSlotCapacityURI, valuePositiveInt: 99 }],
                },
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(bookA).toHaveStatus(201);

    // The forged stamp was stripped: capacity 1 is stored unstamped.
    const [aSlot] = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(aSlot.extension?.some((ext) => ext.url === SchedulingSlotCapacityURI)).toBeFalsy();

    // ...so a capacity-2 booking still cannot overbook it.
    const bookB = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(serviceB),
              participant: [{ actor: createReference(practitioner), status: 'tentative' }],
              contained: [{ resourceType: 'Slot', status: 'busy', schedule: createReference(schedule), start, end }],
            } satisfies Appointment,
          },
        ],
      });
    expect(bookB).toHaveStatus(400);
  });

  // Regression: `validateSlots` only checks `busy-unavailable` slots when the corresponding buffer
  // is non-zero, so with both buffers at 0 a zero-length one used to slip through.
  test('a zero-length contained Slot does not split the availability window', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({
      actor: practitioner,
      extension: [makeSchedulingExtension({ service: officeVisitService })], // slotCapacity defaults to 1
    });

    const book = (start: string, end: string, extra?: Slot): ReturnType<typeof request.post> =>
      request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start,
                end,
                serviceType: toServiceTypeCodeableConcepts(officeVisitService),
                participant: [{ actor: createReference(practitioner), status: 'tentative' }],
                contained: [
                  { resourceType: 'Slot', status: 'busy', schedule: createReference(schedule), start, end },
                  ...(extra ? [extra] : []),
                ],
              } satisfies Appointment,
            },
          ],
        });

    // An ordinary 9am booking, carrying a zero-length blocker at 1:30pm the same day.
    const blocker = '2026-01-15T18:30:00Z'; // Thu 1:30pm EST, mid-way through an available window
    const first = await book('2026-01-15T14:00:00Z', '2026-01-15T15:00:00Z', {
      resourceType: 'Slot',
      status: 'busy-unavailable',
      schedule: createReference(schedule),
      start: blocker,
      end: blocker,
    });
    expect(first).toHaveStatus(400);

    // The rejection is total — neither the blocker nor the booking it rode in on was created.
    const stored = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?schedule=Schedule/${schedule.id}`));
    expect(stored).toHaveLength(0);

    // 1pm-2pm straddles the blocker's instant, and stays bookable because no blocker survived.
    const second = await book('2026-01-15T18:00:00Z', '2026-01-15T19:00:00Z');
    expect(second).toHaveStatus(201);
  });

  test('fails without a HealthcareService reference embedded in serviceType', async () => {
    const schedule = await makeSchedule({ actor: practitioner1 });
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T14:00:00Z',
              end: '2026-01-15T15:00:00Z',
              serviceType: [{ coding: [{ code: 'other' }] }],
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T15:00:00Z',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: { text: 'Appointment has no service reference' },
        },
      ],
    });
    expect(response).toHaveStatus(400);
  });

  test('it fails when trying to book outside of availability windows', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/New_York' });
    const schedule = await makeSchedule({ actor: practitioner });
    const start = '2026-01-15T07:00:00-04:00';
    const end = '2026-01-15T08:00:00-04:00';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: { text: 'Requested time slot is not available' },
        },
      ],
    });
    expect(response).toHaveStatus(400);
  });

  test.each([
    // start of NYC window isn't in LA availability
    { start: '2026-01-15T09:00:00-04:00', end: '2026-01-15T10:00:00-04:00', succeeds: false },
    // end of LA window isn't in NYC availability
    { start: '2026-01-15T16:00:00-07:00', end: '2026-01-15T17:00:00-07:00', succeeds: false },
    // midday is in both windows
    { start: '2026-01-15T13:00:00-04:00', end: '2026-01-15T14:00:00-04:00', succeeds: true },
  ])('with practitioners in different timezones', async ({ start, end, succeeds }) => {
    const practitioner1 = await makePractitioner({ timezone: 'America/New_York' });
    const practitioner2 = await makePractitioner({ timezone: 'America/Los_Angeles' });
    const schedule1 = await makeSchedule({ actor: practitioner1 });
    const schedule2 = await makeSchedule({ actor: practitioner2 });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [
                { actor: schedule1.actor[0], status: 'tentative' },
                { actor: schedule2.actor[0], status: 'tentative' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule1),
                  start,
                  end,
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule2),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    if (succeeds) {
      expect(response).toHaveStatus(201);
    } else {
      expect(response).toHaveStatus(400);
    }
  });

  test('succeeds against an explicit "free" slot outside of regular availability', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/Phoenix' });
    const schedule = await makeSchedule({ actor: practitioner });
    const start = '2026-01-15T08:00:00-07:00';
    const end = '2026-01-15T09:00:00-07:00';

    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start,
      end,
      status: 'free',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
    });

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
  });

  test('succeeds over adjacent explicit "free" slots', async () => {
    const practitioner = await makePractitioner({ timezone: 'America/Phoenix' });
    const schedule = await makeSchedule({ actor: practitioner });
    const start = '2026-01-15T08:00:00-07:00';
    const middle = '2026-01-15T08:30:00-07:00';
    const end = '2026-01-15T09:00:00-07:00';

    // First "free" slot covers 8am - 8:30am
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start,
      end: middle,
      status: 'free',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
    });

    // Second "free" slot covers 8:30am - 9am
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      start: middle,
      end,
      status: 'free',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
    });

    // Requesting to book a slot from 8am - 9am works
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
  });

  test('booking a slot with a different duration than scheduling parameters fails', async () => {
    const schedule = await makeSchedule({ actor: practitioner1 });
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T14:00:00Z',
              end: '2026-01-15T14:30:00Z',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T14:00:00Z',
                  end: '2026-01-15T14:30:00Z',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response.body).toHaveProperty('issue', [
      {
        code: 'invalid',
        details: {
          text: 'Slot duration does not match scheduling parameters duration',
        },
        expression: ['Parameters.appointment.contained[0]'],
        severity: 'error',
      },
    ]);
    expect(response).toHaveStatus(400);
  });

  test.each([
    // alignmentInterval, alignmentOffset, start, end
    [20, 5, '2026-01-15T14:05:00-04:00', '2026-01-15T15:05:00-04:00'],
    [20, 5, '2026-01-15T14:25:00-04:00', '2026-01-15T15:25:00-04:00'],
    [20, 5, '2026-01-15T14:45:00-04:00', '2026-01-15T15:45:00-04:00'],
    [30, 15, '2026-01-15T14:15:00-04:00', '2026-01-15T15:15:00-04:00'],
    [30, 15, '2026-01-15T14:45:00-04:00', '2026-01-15T15:45:00-04:00'],
  ])(
    'booking a slot against parameters with alignment attributes',
    async (alignmentInterval, alignmentOffset, start, end) => {
      const schedule = await systemRepo.createResource<Schedule>({
        resourceType: 'Schedule',
        meta: { project: project.project.id },
        actor: [createReference(practitioner1)],
        serviceType: toServiceTypeCodeableConcepts(officeVisitService),
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              threeDayAvailability,
              {
                url: 'duration',
                valueDuration: { value: 60, unit: 'min' },
              },
              {
                url: 'alignmentInterval',
                valueDuration: { value: alignmentInterval, unit: 'min' },
              },
              {
                url: 'alignmentOffset',
                valueDuration: { value: alignmentOffset, unit: 'min' },
              },
              {
                url: 'service',
                valueReference: createReference(officeVisitService),
              },
            ],
          },
        ],
      });

      const response = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start,
                end,
                serviceType: toServiceTypeCodeableConcepts(officeVisitService),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start,
                    end,
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });
      expect(response).toHaveStatus(201);
    }
  );

  test('with bufferBefore', async () => {
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner1)],
      serviceType: toServiceTypeCodeableConcepts(officeVisitService),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            {
              url: 'duration',
              valueDuration: { value: 60, unit: 'min' },
            },
            {
              url: 'bufferBefore',
              valueDuration: { value: 20, unit: 'min' },
            },
            {
              url: 'service',
              valueReference: createReference(officeVisitService),
            },
            {
              url: 'slotCapacity',
              valuePositiveInt: 2,
            },
          ],
        },
      ],
    });

    // Trying to book at the front of the availability window fails because the
    // 20-min bufferBefore slot falls outside the window (08:40-09:00 ET)
    const response1 = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T09:00:00-05:00',
              end: '2026-01-15T10:00:00-05:00',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T09:00:00-05:00',
                  end: '2026-01-15T10:00:00-05:00',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy-unavailable',
                  schedule: createReference(schedule),
                  start: '2026-01-15T08:40:00.000-05:00',
                  end: '2026-01-15T09:00:00.000-05:00',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response1).toHaveStatus(400);

    // Booking with buffer in the availability window succeeds
    const response2 = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T10:00:00-05:00',
              end: '2026-01-15T11:00:00-05:00',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T10:00:00-05:00',
                  end: '2026-01-15T11:00:00-05:00',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy-unavailable',
                  schedule: createReference(schedule),
                  start: '2026-01-15T09:40:00.000-05:00',
                  end: '2026-01-15T10:00:00.000-05:00',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response2).toHaveStatus(201);

    // It creates a bufferBefore slot with status: 'busy-unavailable'
    const entries = ((response2.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);
    const bufferSlots = entries.filter(isSlot).filter((slot) => slot.status === 'busy-unavailable');
    expect(bufferSlots).toHaveLength(1);
    expect(bufferSlots).toMatchObject([
      {
        resourceType: 'Slot',
        start: '2026-01-15T09:40:00.000-05:00',
        end: '2026-01-15T10:00:00.000-05:00',
        schedule: createReference(schedule),
        status: 'busy-unavailable',
      },
    ]);

    // buffer slot does not get the slotCapacity extension stamped onto it
    expect(bufferSlots[0]).not.toHaveProperty('extension');
  });

  test('with bufferAfter', async () => {
    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner1)],
      serviceType: toServiceTypeCodeableConcepts(officeVisitService),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            {
              url: 'duration',
              valueDuration: { value: 30, unit: 'min' },
            },
            {
              url: 'bufferAfter',
              valueDuration: { value: 20, unit: 'min' },
            },
            {
              url: 'alignmentInterval',
              valueDuration: { value: 15, unit: 'min' },
            },
            {
              url: 'service',
              valueReference: createReference(officeVisitService),
            },
          ],
        },
      ],
    });

    // Trying to book at the end of the availability window fails because the
    // 20-min bufferAfter slot falls outside the window (17:00-17:20 ET)
    const response1 = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T16:30:00-05:00',
              end: '2026-01-15T17:00:00-05:00',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T16:30:00-05:00',
                  end: '2026-01-15T17:00:00-05:00',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy-unavailable',
                  schedule: createReference(schedule),
                  start: '2026-01-15T17:00:00.000-05:00',
                  end: '2026-01-15T17:20:00.000-05:00',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response1).toHaveStatus(400);

    // Booking with buffer in the availability window succeeds
    const response2 = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: '2026-01-15T16:00:00-05:00',
              end: '2026-01-15T16:30:00-05:00',
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: '2026-01-15T16:00:00-05:00',
                  end: '2026-01-15T16:30:00-05:00',
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy-unavailable',
                  schedule: createReference(schedule),
                  start: '2026-01-15T16:30:00.000-05:00',
                  end: '2026-01-15T16:50:00.000-05:00',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response2).toHaveStatus(201);

    // It creates a bufferAfter slot with status: 'busy-unavailable'
    const entries = ((response2.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);
    const bufferSlots = entries.filter(isSlot).filter((slot) => slot.status === 'busy-unavailable');
    expect(bufferSlots).toHaveLength(1);
    expect(bufferSlots).toMatchObject([
      {
        resourceType: 'Slot',
        start: '2026-01-15T16:30:00.000-05:00',
        end: '2026-01-15T16:50:00.000-05:00',
        schedule: createReference(schedule),
        status: 'busy-unavailable',
      },
    ]);
  });

  test('patient references embedded in Appointment.participant are preserved', async () => {
    const schedule = await makeSchedule({ actor: practitioner1 });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [
                { actor: schedule.actor[0], status: 'tentative' },
                { actor: createReference(patient), status: 'accepted' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);

    const entries = ((response.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);

    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('id');
    expect(appointments[0]).toHaveProperty('status', 'booked');
    expect(appointments[0]).toHaveProperty('start', start);
    expect(appointments[0]).toHaveProperty('end', end);
    expect(appointments[0]).toHaveProperty('participant');
    expect(appointments[0].participant).toEqual([
      {
        actor: createReference(practitioner1),
        status: 'tentative',
      },
      {
        actor: createReference(patient),
        status: 'accepted',
      },
    ]);
  });

  test('errors when the appointment parameter already has the `slot` attribute', async () => {
    const schedule = await makeSchedule({ actor: practitioner1 });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: createReference(practitioner1), status: 'tentative' }],
              slot: [{ reference: 'Slot/already-set' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(400);
    expect(response.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [{ details: { text: 'Proposed appointment must not have Slot references' } }],
    });
  });

  test('rejects when the proposed slot start is not aligned to the scheduling grid', async () => {
    const schedule = await makeSchedule({
      actor: practitioner1,
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
            { url: 'alignmentInterval', valueDuration: { value: 30, unit: 'min' } },
            { url: 'alignmentOffset', valueDuration: { value: 0, unit: 'min' } },
            { url: 'service', valueReference: createReference(officeVisitService) },
          ],
        },
      ],
    });

    // 14:15Z is not on the 30-minute grid (valid starts are :00 and :30)
    const misalignedStart = '2026-01-15T14:15:00Z';
    const misalignedEnd = '2026-01-15T15:15:00Z';

    const misalignedResponse = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: misalignedStart,
              end: misalignedEnd,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: createReference(practitioner1), status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: misalignedStart,
                  end: misalignedEnd,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(misalignedResponse).toHaveStatus(400);
    expect(misalignedResponse.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [{ details: { text: 'Slot start time is not aligned to the scheduling grid' } }],
    });

    // 14:30Z is on the 30-minute grid
    const alignedStart = '2026-01-15T14:30:00Z';
    const alignedEnd = '2026-01-15T15:30:00Z';

    const alignedResponse = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start: alignedStart,
              end: alignedEnd,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: createReference(practitioner1), status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start: alignedStart,
                  end: alignedEnd,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(alignedResponse).toHaveStatus(201);
  });

  test("with alignmentAnchor 'availability-start', books the times $find offers and no others", async () => {
    const extension = makeSchedulingExtension({ service: officeVisitService });
    extension.extension.push({ url: 'alignmentAnchor', valueCode: 'availability-start' });
    const schedule = await makeSchedule({ actor: practitioner1, extension: [extension] });
    const tuesdayAt = (time: string): string => new Date(`2026-01-27T${time}:00.000-05:00`).toISOString();
    // Touches no hours, so it starts its own grid at 5:20pm
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.project.id },
      schedule: createReference(schedule),
      status: 'free',
      start: tuesdayAt('17:20'),
      end: tuesdayAt('19:00'),
    });

    const findResponse = await request
      .get('/fhir/R4/Appointment/$find')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .query({
        start: tuesdayAt('15:00'),
        end: tuesdayAt('19:00'),
        'service-type-reference': `HealthcareService/${officeVisitService.id}`,
        schedule: `Schedule/${schedule.id}`,
      });
    expect(findResponse).toHaveStatus(200);
    const proposals = (findResponse.body as Bundle<Appointment>).entry?.map((entry) => entry.resource as Appointment);
    expect(proposals?.map((proposal) => proposal.start)).toEqual(['15:00', '16:00', '17:20'].map(tuesdayAt));

    const book = (appointment: Appointment): ReturnType<typeof request.post> =>
      request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({ resourceType: 'Parameters', parameter: [{ name: 'appointment', resource: appointment }] });

    // 6pm is free, but not on the free Slot's grid
    const [start, end] = [tuesdayAt('18:00'), tuesdayAt('19:00')];
    const offGrid = { ...proposals?.[2], start, end, contained: [{ ...proposals?.[2].contained?.[0], start, end }] };
    const offGridResponse = await book(offGrid as Appointment);
    expect(offGridResponse).toHaveStatus(400);
    expect(offGridResponse.body.issue[0].details.text).toBe('Slot start time is not aligned to the scheduling grid');

    expect(await book(proposals?.[2] as Appointment)).toHaveStatus(201);
  });

  describe('when HealthcareService.type has multiple codes', () => {
    const initialConsult = { coding: [{ system: 'https://example.com/visit-type', code: 'initial-consult' }] };
    const telehealth = { coding: [{ system: 'https://example.com/modality', code: 'telehealth' }] };
    let multiCodeService: WithId<HealthcareService>;

    beforeAll(async () => {
      multiCodeService = await systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.project.id },
        name: 'Initial Telehealth Consult',
        type: [initialConsult, telehealth],
      });
    });

    function bookRequest(schedule: WithId<Schedule>, start: string, end: string): ReturnType<typeof request.post> {
      return request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start,
                end,
                serviceType: toServiceTypeCodeableConcepts(multiCodeService),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start,
                    end,
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });
    }

    test('books an appointment whose serviceType carries every code', async () => {
      const practitioner = await makePractitioner({ timezone: 'America/New_York' });
      const schedule = await makeSchedule({ actor: practitioner, healthcareService: multiCodeService });
      expect(schedule.serviceType).toHaveLength(2);
      const start = '2026-01-15T14:00:00Z';
      const end = '2026-01-15T15:00:00Z';

      const response = await bookRequest(schedule, start, end);
      expect(response).toHaveStatus(201);

      const entries = ((response.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);
      const appointments = entries.filter(isAppointment);
      expect(appointments).toHaveLength(1);
      expect(appointments[0]).toMatchObject({ status: 'booked', start, end });
      expect(appointments[0].serviceType).toEqual(toServiceTypeCodeableConcepts(multiCodeService));
    });

    test('fails when a busy Slot scoped to any of the codes overlaps', async () => {
      const practitioner = await makePractitioner({ timezone: 'America/New_York' });
      const schedule = await makeSchedule({ actor: practitioner, healthcareService: multiCodeService });
      const start = '2026-01-15T14:00:00Z';
      const end = '2026-01-15T15:00:00Z';

      // Matches only the service's second code
      await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.project.id },
        schedule: createReference(schedule),
        status: 'busy',
        start,
        end,
        serviceType: [telehealth],
      });

      const response = await bookRequest(schedule, start, end);
      expect(response).toHaveStatus(400);
      expect(response.body.issue[0].details.text).toBe('Requested time slot is not available');
    });
  });

  describe('Loading schedulingParameters from HealthcareService', () => {
    async function makeHealthcareService(
      serviceType: CodeableConcept,
      duration: number
    ): Promise<WithId<HealthcareService>> {
      return systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.project.id },
        type: [serviceType],
        availableTime: [
          {
            daysOfWeek: ['tue', 'wed', 'thu'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
        ],
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              {
                url: 'duration',
                valueDuration: { value: duration, unit: 'min' },
              },
            ],
          },
        ],
      });
    }

    async function makeScheduleNoParams(actor: Practitioner): Promise<WithId<Schedule>> {
      return systemRepo.createResource<Schedule>({
        resourceType: 'Schedule',
        meta: { project: project.project.id },
        actor: [createReference(actor)],
      });
    }

    test('succeeds when scheduling parameters are only on an HealthcareService', async () => {
      const serviceType = { coding: [{ system: 'http://example.com', code: 'consult' }] };
      const service = await makeHealthcareService(serviceType, 60);
      const schedule = await makeSchedule({ actor: practitioner1, extension: [] });

      const response = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start: '2026-01-15T14:00:00Z',
                end: '2026-01-15T15:00:00Z',
                serviceType: toServiceTypeCodeableConcepts(service),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start: '2026-01-15T14:00:00Z',
                    end: '2026-01-15T15:00:00Z',
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });

      expect(response).toHaveStatus(201);
    });

    test('fails when booking outside HealthcareService availability', async () => {
      const serviceType = { coding: [{ system: 'http://example.com', code: 'consult' }] };
      const service = await makeHealthcareService(serviceType, 60);
      const schedule = await makeScheduleNoParams(practitioner1);

      // 07:00-08:00 ET is outside the 09:00-17:00 ET window
      const response = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start: '2026-01-15T07:00:00-05:00',
                end: '2026-01-15T08:00:00-05:00',
                serviceType: toServiceTypeCodeableConcepts(service),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start: '2026-01-15T07:00:00-05:00',
                    end: '2026-01-15T08:00:00-05:00',
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });

      expect(response).toHaveStatus(400);
    });

    test('a visit type booked only into free Slots books inside them, and not in its kept hours', async () => {
      // Tue-Thu 9am-5pm ET, which scheduling ignores under `slots-only`
      const service = await systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.project.id },
        type: [{ coding: [{ system: 'http://example.com', code: 'surgery' }] }],
        availableTime: [
          { daysOfWeek: ['tue', 'wed', 'thu'], availableStartTime: '09:00:00', availableEndTime: '17:00:00' },
        ],
        extension: [
          {
            url: SchedulingParametersURI,
            extension: [
              { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
              { url: 'availability', extension: [{ url: SchedulingAvailabilitySourceURI, valueCode: 'slots-only' }] },
            ],
          },
        ],
      });
      const schedule = await makeScheduleNoParams(practitioner1);
      await systemRepo.createResource<Slot>({
        resourceType: 'Slot',
        meta: { project: project.project.id },
        schedule: createReference(schedule),
        status: 'free',
        start: '2026-01-15T07:00:00-05:00',
        end: '2026-01-15T08:00:00-05:00',
      });
      const book = (start: string, end: string): ReturnType<typeof request.post> =>
        request
          .post('/fhir/R4/Appointment/$book')
          .set('Authorization', `Bearer ${project.accessToken}`)
          .send({
            resourceType: 'Parameters',
            parameter: [
              {
                name: 'appointment',
                resource: {
                  resourceType: 'Appointment',
                  status: 'proposed',
                  start,
                  end,
                  serviceType: toServiceTypeCodeableConcepts(service),
                  participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                  contained: [
                    {
                      resourceType: 'Slot',
                      status: 'busy',
                      schedule: createReference(schedule),
                      start,
                      end,
                    } satisfies Slot,
                  ],
                } satisfies Appointment,
              },
            ],
          });

      expect(await book('2026-01-15T10:00:00-05:00', '2026-01-15T11:00:00-05:00')).toHaveStatus(400);
      expect(await book('2026-01-15T07:00:00-05:00', '2026-01-15T08:00:00-05:00')).toHaveStatus(201);
    });

    test('Schedule-specific parameters override HealthcareService parameters', async () => {
      // HealthcareService says 30-min slots; Schedule says 60-min slots for
      // the same service type.  A 60-min slot should succeed (Schedule wins),
      // a 30-min slot should fail (HealthcareService parameters are
      // overridden).
      const serviceType = { coding: [{ system: 'http://example.com', code: 'dentistry' }] };

      const service = await systemRepo.createResource<HealthcareService>({
        resourceType: 'HealthcareService',
        meta: { project: project.project.id },
        type: [serviceType],
        availableTime: [
          {
            daysOfWeek: ['tue', 'wed', 'thu'],
            availableStartTime: '09:00:00',
            availableEndTime: '17:00:00',
          },
        ],
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [{ url: 'duration', valueDuration: { value: 30, unit: 'min' } }],
          },
        ],
      });

      // Schedule overrides with 60-min slots for the same service type
      const schedule = await systemRepo.createResource<Schedule>({
        resourceType: 'Schedule',
        meta: { project: project.project.id },
        actor: [createReference(practitioner1)],
        serviceType: toServiceTypeCodeableConcepts(service),
        extension: [
          {
            url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
            extension: [
              threeDayAvailability,
              { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
              { url: 'service', valueReference: createReference(service) },
            ],
          },
        ],
      });

      // 60-min slot succeeds (Schedule's configuration wins)
      const response60 = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start: '2026-01-15T14:00:00Z',
                end: '2026-01-15T15:00:00Z',
                serviceType: toServiceTypeCodeableConcepts(service),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start: '2026-01-15T14:00:00Z',
                    end: '2026-01-15T15:00:00Z',
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });
      expect(response60).toHaveStatus(201);

      // 30-min slot fails (HealthcareService duration was overridden by Schedule)
      const response30 = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [
            {
              name: 'appointment',
              resource: {
                resourceType: 'Appointment',
                status: 'proposed',
                start: '2026-01-15T14:00:00Z',
                end: '2026-01-15T14:30:00Z',
                serviceType: toServiceTypeCodeableConcepts(service),
                participant: [{ actor: schedule.actor[0], status: 'tentative' }],
                contained: [
                  {
                    resourceType: 'Slot',
                    status: 'busy',
                    schedule: createReference(schedule),
                    start: '2026-01-15T14:00:00Z',
                    end: '2026-01-15T14:30:00Z',
                  } satisfies Slot,
                ],
              } satisfies Appointment,
            },
          ],
        });
      expect(response30).toHaveStatus(400);
      expect(response30.body).toMatchObject({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            details: { text: 'Slot duration does not match scheduling parameters duration' },
          },
        ],
      });
    });
  });

  test('errors when appointment is after Schedule.planningHorizon.end', async () => {
    const schedule = await makeSchedule({
      actor: practitioner1,
      planningHorizon: { end: '2026-01-14T00:00:00Z' },
    });
    const start = '2026-01-15T14:00:00Z';
    const end = '2026-01-15T15:00:00Z';
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Appointment falls outside schedule planning horizon');
  });

  test('errors when appointment is before Schedule.planningHorizon.start', async () => {
    const schedule = await makeSchedule({
      actor: practitioner1,
      planningHorizon: { start: '2026-01-15T00:00:00Z' },
    });
    const start = '2026-01-14T14:00:00Z';
    const end = '2026-01-14T15:00:00Z';
    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });
    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Appointment falls outside schedule planning horizon');
  });

  test('slotCapacity does not apply to bufferBefore', async () => {
    // Capacity-2 schedule, but an existing exclusive (capacity-1, unstamped) booking at
    // 10am — e.g. from a capacity-1 service on the same actor — must not be offered.
    const schedule = await makeSchedule({
      actor: practitioner1,
      extension: [
        makeSchedulingExtension({
          service: officeVisitService,
          slotCapacity: 2,
          bufferBefore: 20,
        }),
      ],
    });

    // Create an existing slot with capacity 2; the appointment we are trying to book
    // will have `bufferBefore` that overlaps this, and so should be disallowed.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: '2026-03-17T11:00:00-04:00', // 11am EDT
      end: '2026-03-17T12:00:00-04:00', // 12am EDT
      extension: [{ url: 'https://medplum.com/fhir/StructureDefinition/SchedulingSlotCapacity', valuePositiveInt: 2 }],
    });

    const start = '2026-03-17T12:00:00-04:00'; // 12am EDT
    const end = '2026-03-17T13:00:00-04:00'; // 1pm EDT

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              status: 'proposed',
              start,
              end,
              serviceType: toServiceTypeCodeableConcepts(officeVisitService),
              participant: [{ actor: schedule.actor[0], status: 'tentative' }],
              contained: [
                {
                  resourceType: 'Slot',
                  status: 'busy',
                  schedule: createReference(schedule),
                  start,
                  end,
                } satisfies Slot,
                {
                  resourceType: 'Slot',
                  status: 'busy-unavailable',
                  schedule: createReference(schedule),
                  start: '2026-03-17T11:40:00-04:00', // 11:40am EDT
                  end: '2026-03-17T12:00:00-04:00', // 12pm EDT
                  comment: 'buffer before appointment',
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(400);
    expect(response.body.issue[0].details.text).toBe('Requested time slot is not available');
  });
});

describe('scheduling flow integration test', () => {
  let project: TestProjectResult<{ withAccessToken: true; withRepo: true }>;
  let service: WithId<HealthcareService>;
  let systemRepo: SystemRepository;

  const officeVisitConcept: CodeableConcept = {
    coding: [{ system: 'https://example.com/fhir', code: 'office-visit' }],
  };

  beforeAll(async () => {
    const config = await loadTestConfig();
    // try to be more resilient to concurrent tests touching the same tables
    config.transactionAttempts = 5;
    await initApp(app, config);
    project = await createTestProject({ withAccessToken: true, withRepo: true });
    systemRepo = project.repo.getSystemRepo();
    service = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Office Visit',
      type: [officeVisitConcept],
      meta: { project: project.project.id },
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('a proposed appointment from Appointment/$find can be used as input to $book', async () => {
    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/Phoenix' }],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
            { url: 'service', valueReference: createReference(service) },
          ],
        },
      ],
    });

    const findResponse = await request
      .get('/fhir/R4/Appointment/$find')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .query({
        start: new Date('2026-01-28T07:00:00.000-07:00').toISOString(),
        end: new Date('2026-01-28T12:00:00.000-07:00').toISOString(),
        'service-type-reference': `HealthcareService/${service.id}`,
        schedule: `Schedule/${schedule.id}`,
      });

    expect(findResponse).toHaveStatus(200);
    expect(findResponse.body.entry?.length).toBeGreaterThan(0);

    const proposedAppointment: Appointment = findResponse.body.entry[1].resource;
    expect(proposedAppointment.status).toBe('proposed');

    const bookResponse = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'appointment', resource: proposedAppointment }],
      });

    expect(bookResponse).toHaveStatus(201);

    const entries = ((bookResponse.body as Bundle).entry ?? []).map((e) => e.resource).filter(isDefined);
    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('status', 'booked');
    expect(appointments[0]).not.toHaveProperty('contained');
  });

  test('a $find proposal for a HealthcareService with multiple type codes can be booked', async () => {
    const multiCodeService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Initial Telehealth Consult',
      type: [
        { coding: [{ system: 'https://example.com/visit-type', code: 'initial-consult' }] },
        { coding: [{ system: 'https://example.com/modality', code: 'telehealth' }] },
      ],
      meta: { project: project.project.id },
    });

    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/Phoenix' }],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(multiCodeService),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
            { url: 'service', valueReference: createReference(multiCodeService) },
          ],
        },
      ],
    });
    expect(schedule.serviceType).toHaveLength(2);

    const findResponse = await request
      .get('/fhir/R4/Appointment/$find')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .query({
        start: new Date('2026-01-28T07:00:00.000-07:00').toISOString(),
        end: new Date('2026-01-28T12:00:00.000-07:00').toISOString(),
        'service-type-reference': `HealthcareService/${multiCodeService.id}`,
        schedule: `Schedule/${schedule.id}`,
      });

    expect(findResponse).toHaveStatus(200);
    expect(findResponse.body.entry?.length).toBeGreaterThan(0);

    const proposedAppointment: Appointment = findResponse.body.entry[0].resource;
    expect(proposedAppointment.serviceType).toHaveLength(2);

    const bookResponse = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'appointment', resource: proposedAppointment }],
      });

    expect(bookResponse).toHaveStatus(201);

    const entries = ((bookResponse.body as Bundle).entry ?? []).map((e) => e.resource).filter(isDefined);
    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('status', 'booked');
    expect(appointments[0].serviceType).toEqual(proposedAppointment.serviceType);
  });

  test('every $find proposal can be booked when overbooking and buffers are configured', async () => {
    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/Phoenix' }],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            threeDayAvailability,
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
            { url: 'service', valueReference: createReference(service) },
            { url: 'slotCapacity', valuePositiveInt: 2 },
            { url: 'bufferBefore', valueDuration: { value: 20, unit: 'min' } },
            { url: 'bufferAfter', valueDuration: { value: 20, unit: 'min' } },
          ],
        },
      ],
    });

    // An existing capacity-2 booking inside the search window. It has room for another
    // appointment, but its time is exclusive as far as buffer time is concerned.
    await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      meta: { project: project.project.id },
      schedule: createReference(schedule),
      status: 'busy',
      start: new Date('2026-01-28T09:00:00.000-07:00').toISOString(),
      end: new Date('2026-01-28T10:00:00.000-07:00').toISOString(),
      extension: [{ url: 'https://medplum.com/fhir/StructureDefinition/SchedulingSlotCapacity', valuePositiveInt: 2 }],
    });

    const findResponse = await request
      .get('/fhir/R4/Appointment/$find')
      .set('Authorization', `Bearer ${project.accessToken}`)
      .query({
        start: new Date('2026-01-28T07:00:00.000-07:00').toISOString(),
        end: new Date('2026-01-28T17:00:00.000-07:00').toISOString(),
        'service-type-reference': `HealthcareService/${service.id}`,
        schedule: `Schedule/${schedule.id}`,
      });

    expect(findResponse).toHaveStatus(200);
    const proposals: Appointment[] = ((findResponse.body as Bundle<Appointment>).entry ?? [])
      .map((entry) => entry.resource)
      .filter(isDefined);
    expect(proposals.length).toBeGreaterThan(0);

    // Anything $find proposes must be bookable. Each proposal is booked against the same
    // starting state, so the resources created by one are removed before the next.
    for (const proposal of proposals) {
      const bookResponse = await request
        .post('/fhir/R4/Appointment/$book')
        .set('Authorization', `Bearer ${project.accessToken}`)
        .send({
          resourceType: 'Parameters',
          parameter: [{ name: 'appointment', resource: proposal }],
        });

      expect(bookResponse, `booking the proposal starting at ${proposal.start}`).toHaveStatus(201);

      const created = ((bookResponse.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);
      for (const resource of created) {
        await systemRepo.deleteResource(resource.resourceType, resource.id as string);
      }
    }
  });

  test('booking a slot as a patient with a minimal access policy', async () => {
    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [
        {
          url: 'http://hl7.org/fhir/StructureDefinition/timezone',
          valueCode: 'America/Phoenix',
        },
      ],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            {
              url: 'service',
              valueReference: createReference(service),
            },
            {
              url: 'availability',
              extension: [
                {
                  url: 'availableTime',
                  extension: [
                    { url: 'daysOfWeek', valueCode: 'tue' },
                    { url: 'daysOfWeek', valueCode: 'wed' },
                    { url: 'daysOfWeek', valueCode: 'thu' },
                    { url: 'availableStartTime', valueTime: '09:00:00' },
                    { url: 'availableEndTime', valueTime: '17:00:00' },
                  ],
                },
              ],
            },
            {
              url: 'duration',
              valueDuration: { value: 60, unit: 'min' },
            },
          ],
        },
      ],
    });

    // When updating this policy, please try to update the sample "Patient Access Policy"
    // in the documentation so that it includes these permissions.
    // @see https://www.medplum.com/docs/access/access-policies#patient-access
    const minimalPolicy: AccessPolicy = {
      resourceType: 'AccessPolicy',
      // Like the default patient policy, put what the patient creates in their account
      compartment: { reference: '%patient' },
      resource: [
        {
          resourceType: 'Practitioner',
          interaction: ['read'],
        },
        {
          resourceType: 'HealthcareService',
          interaction: ['read'],
        },
        {
          resourceType: 'Schedule',
          interaction: ['read'],
        },
        {
          resourceType: 'Patient',
          criteria: 'Patient?_compartment=%patient',
          interaction: ['read'],
        },
        {
          resourceType: 'Slot',
          interaction: ['create', 'search'],
        },
        {
          resourceType: 'Appointment',
          interaction: ['create'],
          criteria: 'Appointment?_compartment=%patient',
        },
      ],
    };

    const { accessToken, profile } = await addTestUser(project.project, {
      accessPolicy: minimalPolicy,
      resourceType: 'Patient',
    });

    const start = '2026-01-28T16:00:00Z'; // 09:00 America/Phoenix (UTC-7)
    const end = '2026-01-28T17:00:00Z'; // 10:00 America/Phoenix

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              start,
              end,
              status: 'proposed',
              serviceType: toServiceTypeCodeableConcepts(service),
              participant: [
                { actor: createReference(profile), status: 'accepted' },
                { actor: createReference(practitioner), status: 'accepted' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  schedule: createReference(schedule),
                  start,
                  end,
                  status: 'busy',
                  serviceType: [officeVisitConcept],
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);

    const entries = ((response.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);

    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('status', 'booked');
    expect(appointments[0]).toHaveProperty('start', start);
    expect(appointments[0]).toHaveProperty('end', end);
    expect(appointments[0].participant).toContainEqual({
      actor: createReference(profile),
      status: 'accepted',
    });

    const slots = entries.filter(isSlot);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toHaveProperty('status', 'busy');

    // Test that another patient with the same access policy can read the Slot
    // created, and that it has no PHI in it.
    const otherPatient = await addTestUser(project.project, {
      accessPolicy: minimalPolicy,
      resourceType: 'Patient',
    });

    const otherPatientResponse = await request
      .get('/fhir/R4/Slot')
      .query({ schedule: getReferenceString(schedule) })
      .set('Authorization', `Bearer ${otherPatient.accessToken}`)
      .send();

    expect(otherPatientResponse).toHaveStatus(200);
    expect(otherPatientResponse.body).toHaveProperty('entry');
    expect(otherPatientResponse.body.entry).toHaveLength(1);
    expect(otherPatientResponse.body.entry[0].resource).toEqual({
      resourceType: 'Slot',
      schedule: {
        reference: `Schedule/${schedule.id}`,
      },
      start: '2026-01-28T16:00:00Z',
      end: '2026-01-28T17:00:00Z',
      status: 'busy',
      serviceType: [
        {
          coding: [
            {
              system: 'https://example.com/fhir',
              code: 'office-visit',
            },
          ],
        },
      ],
      id: slots[0].id,
      meta: {
        versionId: slots[0].meta?.versionId,
        lastUpdated: slots[0].meta?.lastUpdated,
      },
    });

    // explicit check against a possible problem: creating the Slot does not
    // set `meta.author` to the creating Patient, which could leak PHI.
    expect(otherPatientResponse.body.entry[0].resource.meta).not.toHaveProperty('author');

    // Extended mode returns `meta.author` and `meta.account(s)` to any caller, and MedplumClient
    // sends it by default.
    const otherPatientExtendedResponse = await request
      .get('/fhir/R4/Slot')
      .query({ schedule: getReferenceString(schedule) })
      .set('Authorization', `Bearer ${otherPatient.accessToken}`)
      .set('X-Medplum', 'extended')
      .send();

    expect(otherPatientExtendedResponse).toHaveStatus(200);
    expect(otherPatientExtendedResponse.body.entry).toHaveLength(1);
    const extendedMeta = otherPatientExtendedResponse.body.entry[0].resource.meta;
    expect(extendedMeta).toHaveProperty('author', { reference: 'system' });
    expect(extendedMeta).not.toHaveProperty('onBehalfOf');
    expect(extendedMeta).not.toHaveProperty('account');
    expect(extendedMeta).not.toHaveProperty('accounts');
  });

  test('booking a slot as staff with a tenant access policy', async () => {
    const tenant = await systemRepo.createResource<Organization>({
      resourceType: 'Organization',
      meta: { project: project.project.id },
      name: 'Tenant',
    });
    const tenantCompartment = `_compartment=${getReferenceString(tenant)}`;

    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [{ url: TimezoneExtensionURI, valueCode: 'America/Phoenix' }],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: [
        {
          url: SchedulingParametersURI,
          extension: [
            { url: 'service', valueReference: createReference(service) },
            {
              url: 'availability',
              extension: [
                {
                  url: 'availableTime',
                  extension: [
                    { url: 'daysOfWeek', valueCode: 'wed' },
                    { url: 'availableStartTime', valueTime: '09:00:00' },
                    { url: 'availableEndTime', valueTime: '17:00:00' },
                  ],
                },
              ],
            },
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
          ],
        },
      ],
    });

    const patient = await systemRepo.createResource<Patient>({
      resourceType: 'Patient',
      meta: { project: project.project.id },
    });

    // The documented tenant pattern: what the user creates goes in the tenant's account,
    // and their rules only match resources in it.
    const { accessToken, client } = await addTestClient(project.project, {
      accessPolicy: {
        resourceType: 'AccessPolicy',
        compartment: createReference(tenant),
        resource: [
          { resourceType: 'Practitioner', interaction: ['read'] },
          { resourceType: 'HealthcareService', interaction: ['read'] },
          { resourceType: 'Schedule', interaction: ['read'] },
          { resourceType: 'Slot', criteria: `Slot?${tenantCompartment}`, interaction: ['create', 'search'] },
          { resourceType: 'Appointment', criteria: `Appointment?${tenantCompartment}`, interaction: ['create'] },
        ],
      },
    });

    const start = '2026-01-28T16:00:00Z'; // 09:00 America/Phoenix (UTC-7)
    const end = '2026-01-28T17:00:00Z';

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              start,
              end,
              status: 'proposed',
              serviceType: toServiceTypeCodeableConcepts(service),
              participant: [
                { actor: createReference(patient), status: 'accepted' },
                { actor: createReference(practitioner), status: 'accepted' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  schedule: createReference(schedule),
                  start,
                  end,
                  status: 'busy',
                  serviceType: [officeVisitConcept],
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);
    const slots = ((response.body as Bundle).entry ?? [])
      .map((entry) => entry.resource)
      .filter(isDefined)
      .filter(isSlot);
    expect(slots).toHaveLength(1);
    const slot = await systemRepo.readResource<Slot>('Slot', slots[0].id as string);
    expect(slot.meta?.accounts).toStrictEqual([{ reference: getReferenceString(tenant) }]);
    expect(slot.meta?.author?.reference).toBe(getReferenceString(client));
  });

  test('booking a slot as a patient who cannot read Schedule.actor', async () => {
    // The same minimal policy as above, less the read on Practitioner. `$book` validates
    // the proposed appointment through the same scheduling parameters `$find` does, so it
    // used to fail here too even though the Schedule names a timezone of its own.
    const practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
      extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/timezone', valueCode: 'America/New_York' }],
    });

    const schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      meta: { project: project.project.id },
      actor: [createReference(practitioner)],
      serviceType: toServiceTypeCodeableConcepts(service),
      extension: [
        {
          url: 'https://medplum.com/fhir/StructureDefinition/SchedulingParameters',
          extension: [
            { url: 'service', valueReference: createReference(service) },
            // Deliberately not the actor's zone, so the times below can only have come
            // from the Schedule.
            { url: 'timezone', valueCode: 'America/Phoenix' },
            threeDayAvailability,
            { url: 'duration', valueDuration: { value: 60, unit: 'min' } },
          ],
        },
      ],
    });

    const { accessToken, profile } = await addTestUser(project.project, {
      resourceType: 'Patient',
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [
          { resourceType: 'HealthcareService', interaction: ['read'] },
          { resourceType: 'Schedule', interaction: ['read'] },
          { resourceType: 'Patient', criteria: 'Patient?_compartment=%patient', interaction: ['read'] },
          { resourceType: 'Slot', interaction: ['create', 'search'] },
          { resourceType: 'Appointment', interaction: ['create'], criteria: 'Appointment?_compartment=%patient' },
        ],
      } satisfies AccessPolicy,
    });

    const start = '2026-01-28T16:00:00Z'; // 09:00 America/Phoenix (UTC-7)
    const end = '2026-01-28T17:00:00Z'; // 10:00 America/Phoenix

    const response = await request
      .post('/fhir/R4/Appointment/$book')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'appointment',
            resource: {
              resourceType: 'Appointment',
              start,
              end,
              status: 'proposed',
              serviceType: toServiceTypeCodeableConcepts(service),
              participant: [
                { actor: createReference(profile), status: 'accepted' },
                { actor: createReference(practitioner), status: 'accepted' },
              ],
              contained: [
                {
                  resourceType: 'Slot',
                  schedule: createReference(schedule),
                  start,
                  end,
                  status: 'busy',
                  serviceType: [officeVisitConcept],
                } satisfies Slot,
              ],
            } satisfies Appointment,
          },
        ],
      });

    expect(response).toHaveStatus(201);

    const entries = ((response.body as Bundle).entry ?? []).map((entry) => entry.resource).filter(isDefined);
    const appointments = entries.filter(isAppointment);
    expect(appointments).toHaveLength(1);
    expect(appointments[0]).toHaveProperty('status', 'booked');
    expect(appointments[0]).toHaveProperty('start', start);
    expect(appointments[0]).toHaveProperty('end', end);
  });
});

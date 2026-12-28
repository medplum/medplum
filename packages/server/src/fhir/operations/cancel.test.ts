// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  HTTP_TERMINOLOGY_HL7_ORG,
  createReference,
  parseSearchRequest,
  toServiceTypeCodeableConcepts,
} from '@medplum/core';
import type { Appointment, HealthcareService, Parameters, Practitioner, Schedule, Slot } from '@medplum/fhirtypes';
import express from 'express';
import assert from 'node:assert';
import supertest from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import type { SystemRepository } from '../../fhir/repo';
import type { TestProjectResult } from '../../test.setup';
import { createTestProject } from '../../test.setup';

const CANCELATION_REASON_SYSTEM = `${HTTP_TERMINOLOGY_HL7_ORG}/CodeSystem/appointment-cancellation-reason`;

const app = express();
const request = supertest(app);

describe('Appointment/$cancel', () => {
  let project: TestProjectResult<{ withAccessToken: true; withRepo: true }>;
  let systemRepo: SystemRepository;
  let practitioner: WithId<Practitioner>;
  let schedule: WithId<Schedule>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    // try to be more resilient to concurrent tests touching the same tables
    config.transactionAttempts = 5;
    await initApp(app, config);
    project = await createTestProject({ withAccessToken: true, withRepo: true });
    systemRepo = project.repo.getSystemRepo();

    practitioner = await systemRepo.createResource<Practitioner>({
      resourceType: 'Practitioner',
      meta: { project: project.project.id },
    });

    schedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      actor: [createReference(practitioner)],
      meta: { project: project.project.id },
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  async function makeSlot(): Promise<WithId<Slot>> {
    return systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      status: 'busy',
      start: '2026-05-15T14:00:00Z',
      end: '2026-05-15T15:00:00Z',
      schedule: createReference(schedule),
      meta: { project: project.project.id },
    });
  }

  async function makeAppointment(
    status: Appointment['status'],
    slots: WithId<Slot>[] = []
  ): Promise<WithId<Appointment>> {
    // Appointments that are not proposed/cancelled/waitlist require start and end
    const noStartEnd: Appointment['status'][] = ['proposed', 'cancelled', 'waitlist'];
    const needsDates = !noStartEnd.includes(status);
    return systemRepo.createResource<Appointment>({
      resourceType: 'Appointment',
      status,
      ...(needsDates ? { start: '2026-05-15T14:00:00Z', end: '2026-05-15T15:00:00Z' } : {}),
      participant: [{ actor: createReference(practitioner), status: 'accepted' }],
      slot: slots.map((slot) => createReference(slot)),
      meta: { project: project.project.id },
    });
  }

  test('Succeeds for a booked appointment', async () => {
    const slot = await makeSlot();
    const appointment = await makeAppointment('booked', [slot]);

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
  });

  test('Succeeds for a pending appointment', async () => {
    const slot = await makeSlot();
    const appointment = await makeAppointment('pending', [slot]);

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
  });

  test('Returns cancelled appointment', async () => {
    const slot = await makeSlot();
    const appointment = await makeAppointment('booked', [slot]);

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);

    const updated = response.body as Appointment;
    expect(updated).toMatchObject({ resourceType: 'Appointment', id: appointment.id, status: 'cancelled' });
  });

  test('Sets cancelation reason from a plain JSON body', async () => {
    const appointment = await makeAppointment('booked');

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({ cancelationReason: { coding: [{ system: CANCELATION_REASON_SYSTEM, code: 'pat' }], text: 'Patient' } });

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({
      resourceType: 'Appointment',
      status: 'cancelled',
      cancelationReason: { coding: [{ system: CANCELATION_REASON_SYSTEM, code: 'pat' }], text: 'Patient' },
    });
  });

  test('Sets cancelation reason from a Parameters body', async () => {
    const appointment = await makeAppointment('booked');

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'cancelationReason',
            valueCodeableConcept: {
              coding: [{ system: CANCELATION_REASON_SYSTEM, code: 'pat-cpp' }],
              text: 'Patient: Canceled via Patient Portal',
            },
          },
        ],
      } satisfies Parameters);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({
      resourceType: 'Appointment',
      status: 'cancelled',
      cancelationReason: {
        coding: [{ system: CANCELATION_REASON_SYSTEM, code: 'pat-cpp' }],
        text: 'Patient: Canceled via Patient Portal',
      },
    });
  });

  test('Leaves cancelation reason unset when omitted', async () => {
    const appointment = await makeAppointment('booked');

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ resourceType: 'Appointment', status: 'cancelled' });
    expect(response.body.cancelationReason).toBeUndefined();
  });

  test('Replaces the comment when one is given, and keeps it otherwise', async () => {
    const commented = await systemRepo.updateResource<Appointment>({
      ...(await makeAppointment('booked')),
      comment: 'Bring insurance card',
    });

    const response = await request
      .post(`/fhir/R4/Appointment/${commented.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'comment', valueString: 'Patient called in sick' }],
      } satisfies Parameters);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ status: 'cancelled', comment: 'Patient called in sick' });

    const untouched = await systemRepo.updateResource<Appointment>({
      ...(await makeAppointment('booked')),
      comment: 'Bring insurance card',
    });

    const response2 = await request
      .post(`/fhir/R4/Appointment/${untouched.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response2).toHaveStatus(200);
    expect(response2.body).toMatchObject({ status: 'cancelled', comment: 'Bring insurance card' });
  });

  test('Removes the comment when asked', async () => {
    const appointment = await systemRepo.updateResource<Appointment>({
      ...(await makeAppointment('booked')),
      comment: 'Bring insurance card',
    });

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'remove', valueCode: 'comment' }],
      } satisfies Parameters);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ status: 'cancelled' });
    expect(response.body.comment).toBeUndefined();
  });

  test('Rejects removing what it cannot, or a comment it is also given', async () => {
    const appointment = await systemRepo.updateResource<Appointment>({
      ...(await makeAppointment('booked')),
      comment: 'Bring insurance card',
    });

    const unremovable = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({ remove: ['comment', 'start'] });

    expect(unremovable).toHaveStatus(400);
    expect(unremovable.body).toMatchObject({
      issue: [{ details: { text: "Cannot remove 'start'; remove must be one of comment" } }],
    });

    // Only valueCode is read, so this parses as `remove: [undefined]`.
    const untyped = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'remove', valueString: 'comment' }],
      } satisfies Parameters);

    expect(untyped).toHaveStatus(400);

    const conflicting = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'comment', valueString: 'Patient called in sick' },
          { name: 'remove', valueCode: 'comment' },
        ],
      } satisfies Parameters);

    expect(conflicting).toHaveStatus(400);
    expect(conflicting.body).toMatchObject({
      issue: [
        {
          details: { text: 'Cannot both set and remove comment' },
          expression: ['Parameters.comment', 'Parameters.remove'],
        },
      ],
    });

    const blankConflicting = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`)
      .send({ comment: '', remove: 'comment' });

    expect(blankConflicting).toHaveStatus(400);
    expect(blankConflicting.body).toMatchObject({
      issue: [{ details: { text: 'Cannot both set and remove comment' } }],
    });

    const unchanged = await systemRepo.readResource<Appointment>('Appointment', appointment.id);
    expect(unchanged).toMatchObject({ status: 'booked', comment: 'Bring insurance card' });
  });

  test('Deletes the referenced slot', async () => {
    const slot = await makeSlot();
    const appointment = await makeAppointment('booked', [slot]);

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);

    const remaining = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?_id=${slot.id}`));
    expect(remaining).toHaveLength(0);
  });

  test('Cancels only the version named by If-Match', async () => {
    const slot = await makeSlot();
    const appointment = await makeAppointment('booked', [slot]);
    const current = await systemRepo.updateResource<Appointment>({ ...appointment, comment: 'Changed elsewhere' });
    const staleVersionId = appointment.meta?.versionId;
    const currentVersionId = current.meta?.versionId;
    assert(staleVersionId);
    assert(currentVersionId);

    const cancel = (versionId: string): ReturnType<typeof request.post> =>
      request
        .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
        .set('Authorization', `Bearer ${project.accessToken}`)
        .set('If-Match', `W/"${versionId}"`);

    const stale = await cancel(staleVersionId);
    expect(stale).toHaveStatus(412);
    await expect(systemRepo.readResource<Appointment>('Appointment', appointment.id)).resolves.toMatchObject({
      status: 'booked',
      comment: 'Changed elsewhere',
    });
    await expect(systemRepo.readResource<Slot>('Slot', slot.id)).resolves.toBeDefined();

    const response = await cancel(currentVersionId);
    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ status: 'cancelled' });

    // A repeated submission names a version that is no longer current
    const repeated = await cancel(currentVersionId);
    expect(repeated).toHaveStatus(412);
  });

  test('Deletes multiple slots', async () => {
    const slot1 = await makeSlot();
    const slot2 = await makeSlot();
    const appointment = await makeAppointment('booked', [slot1, slot2]);

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);

    const remaining = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?_id=${slot1.id},${slot2.id}`));
    expect(remaining).toHaveLength(0);
  });

  test('Succeeds for appointment with no slots', async () => {
    const appointment = await makeAppointment('booked');

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
  });

  test('Succeeds for an appointment belonging to an inactive HealthcareService', async () => {
    // An appointment booked while the service was active must remain cancelable
    // after the service is deactivated, even though $find/$book now reject it.
    const inactiveService = await systemRepo.createResource<HealthcareService>({
      resourceType: 'HealthcareService',
      name: 'Inactive Visit',
      active: false,
      type: [{ coding: [{ system: 'https://example.com/fhir', code: 'inactive-visit' }] }],
      meta: { project: project.project.id },
    });
    const serviceType = toServiceTypeCodeableConcepts(inactiveService);

    const serviceSchedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      actor: [createReference(practitioner)],
      serviceType,
      meta: { project: project.project.id },
    });
    const slot = await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      status: 'busy',
      start: '2026-05-15T14:00:00Z',
      end: '2026-05-15T15:00:00Z',
      schedule: createReference(serviceSchedule),
      serviceType,
      meta: { project: project.project.id },
    });
    const appointment = await systemRepo.createResource<Appointment>({
      resourceType: 'Appointment',
      status: 'booked',
      start: '2026-05-15T14:00:00Z',
      end: '2026-05-15T15:00:00Z',
      serviceType,
      participant: [{ actor: createReference(practitioner), status: 'accepted' }],
      slot: [createReference(slot)],
      meta: { project: project.project.id },
    });

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ resourceType: 'Appointment', id: appointment.id, status: 'cancelled' });
  });

  test('Succeeds for an appointment on a Schedule that has since been deactivated', async () => {
    // An appointment booked while the schedule was active must remain cancelable
    // after the schedule is deactivated, even though $find/$book now reject it.
    const activeSchedule = await systemRepo.createResource<Schedule>({
      resourceType: 'Schedule',
      actor: [createReference(practitioner)],
      meta: { project: project.project.id },
    });
    const slot = await systemRepo.createResource<Slot>({
      resourceType: 'Slot',
      status: 'busy',
      start: '2026-05-15T14:00:00Z',
      end: '2026-05-15T15:00:00Z',
      schedule: createReference(activeSchedule),
      meta: { project: project.project.id },
    });
    const appointment = await makeAppointment('booked', [slot]);
    await systemRepo.updateResource<Schedule>({ ...activeSchedule, active: false });

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(200);
    expect(response.body).toMatchObject({ resourceType: 'Appointment', id: appointment.id, status: 'cancelled' });

    const remaining = await systemRepo.searchResources<Slot>(parseSearchRequest(`Slot?_id=${slot.id}`));
    expect(remaining).toHaveLength(0);
  });

  test.each(['cancelled', 'fulfilled', 'noshow', 'entered-in-error'] as Appointment['status'][])(
    'Returns 400 for non-cancelable status: %s',
    async (status) => {
      const appointment = await makeAppointment(status);

      const response = await request
        .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
        .set('Authorization', `Bearer ${project.accessToken}`);

      expect(response.body).toMatchObject({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'invalid',
            details: { text: `Appointment cannot be canceled in '${status}' status` },
          },
        ],
      });
      expect(response).toHaveStatus(400);
    }
  );

  test('Returns 404 when appointment does not exist', async () => {
    const response = await request
      .post('/fhir/R4/Appointment/00000000-0000-0000-0000-000000000000/$cancel')
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(404);
  });

  test('Returns 400 when a referenced slot does not exist', async () => {
    const appointment = await systemRepo.createResource<Appointment>({
      resourceType: 'Appointment',
      status: 'booked',
      start: '2026-05-15T14:00:00Z',
      end: '2026-05-15T15:00:00Z',
      participant: [{ actor: createReference(practitioner), status: 'accepted' }],
      slot: [{ reference: 'Slot/00000000-0000-0000-0000-000000000000' }],
      meta: { project: project.project.id },
    });

    const response = await request
      .post(`/fhir/R4/Appointment/${appointment.id}/$cancel`)
      .set('Authorization', `Bearer ${project.accessToken}`);

    expect(response).toHaveStatus(400);
    expect(response.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', details: { text: 'Loading slots failed' } }],
    });
  });
});

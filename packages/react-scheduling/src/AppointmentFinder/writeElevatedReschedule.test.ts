// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  allServiceTypesCodeableConcept,
  getExtension,
  getPrimaryProvider,
  getReferenceString,
  OccurrenceChangedExtensionURI,
  RecurrenceIdExtensionURI,
  SchedulingBookedByOperationURI,
  SchedulingSlotCapacityURI,
  setScheduleSchedulingParameter,
  toAppointmentSiteReference,
} from '@medplum/core';
import type { Appointment, Schedule } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import {
  DrRiveraSchedule,
  ExamRoomASchedule,
  ExamRoomBSchedule,
  ImagingBenchFixtures,
  MainClinic,
  RiveraImagingAppointment,
  RiveraImagingHeldSlots,
  SatelliteClinic,
  SchedulingFixtures,
  UltrasoundImagingService,
} from '../stories/scheduling';
import { buildElevatedBooking } from './buildElevatedBooking';
import {
  getMovedSupportingInformation,
  getRescheduleDurationMinutes,
  SchedulingRescheduledByOperationURI,
  SchedulingUnvalidatedRescheduleURI,
  writeElevatedReschedule,
} from './writeElevatedReschedule';

const START = new Date('2026-08-18T03:07:00.000Z');
const DURATION_MS = 2220123;

function proposal(schedules: WithId<Schedule>[] = [DrRiveraSchedule, ExamRoomBSchedule], start = START): Appointment {
  return buildElevatedBooking({
    service: UltrasoundImagingService,
    schedules,
    start,
    durationMinutes: DURATION_MS / 60000,
  });
}

describe('writeElevatedReschedule', () => {
  let medplum: MockClient;
  let existing: WithId<Appointment>;

  beforeEach(async () => {
    medplum = new MockClient();
    for (const resource of [...SchedulingFixtures, ...ImagingBenchFixtures, ...RiveraImagingHeldSlots]) {
      await medplum.updateResource(resource);
    }
    existing = await medplum.createResource({
      ...RiveraImagingAppointment,
      start: '2026-08-18T15:00:00Z',
      end: '2026-08-18T15:30:00Z',
      created: '2026-01-01T00:00:00Z',
      comment: 'Keep this clinical detail',
      extension: [
        { url: 'https://example.org/metadata', valueString: 'keep' },
        { url: SchedulingBookedByOperationURI, valueString: '5.1.0' },
        { url: SchedulingRescheduledByOperationURI, valueString: '5.1.0' },
      ],
      participant: [
        ...RiveraImagingAppointment.participant.map((p) => ({ ...p, status: 'accepted' as const })),
        { actor: { reference: 'RelatedPerson/support-person' }, status: 'tentative' },
      ],
    });
  });

  test('updates the same appointment to the exact proposed length, preserving metadata and unscheduled actors', async () => {
    const update = vi.spyOn(medplum, 'updateResource');
    const original = structuredClone(existing);
    const result = await writeElevatedReschedule(medplum, existing, proposal());
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: existing.id }),
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-Match': `W/"${existing.meta?.versionId}"` }),
      })
    );
    for (const reference of existing.slot ?? []) {
      await expect(medplum.readReference(reference, { cache: 'no-cache' })).rejects.toThrow();
    }
    expect(result.appointments[0].slot?.map(getReferenceString)).toEqual(result.slots.map(getReferenceString));
    expect(result.appointments[0].id).toBe(existing.id);
    expect(Date.parse(result.appointments[0].end as string) - Date.parse(result.appointments[0].start as string)).toBe(
      DURATION_MS
    );
    const {
      start: _start,
      end: _end,
      slot: _slot,
      participant,
      meta: _meta,
      extension,
      ...unchanged
    } = result.appointments[0];
    expect(unchanged).toEqual(
      (({ start: _start, end: _end, slot: _slot, participant: _participant, meta: _meta, extension: _ext, ...rest }) =>
        rest)(existing)
    );
    expect(extension).toEqual([
      { url: 'https://example.org/metadata', valueString: 'keep' },
      { url: SchedulingBookedByOperationURI, valueString: '5.1.0' },
      { url: SchedulingUnvalidatedRescheduleURI, valueBoolean: true },
    ]);
    expect(participant).toContainEqual(
      expect.objectContaining(
        existing.participant.find((p) => p.actor?.reference === DrRiveraSchedule.actor[0].reference)
      )
    );
    expect(participant).toContainEqual(existing.participant.at(-1));
    expect(participant.some((p) => p.actor?.reference === ExamRoomASchedule.actor[0].reference)).toBe(false);
    expect(participant).toContainEqual({
      actor: ExamRoomBSchedule.actor[0],
      required: 'required',
      status: 'needs-action',
    });
    expect(result.slots).toHaveLength(2);
    expect(existing).toEqual(original);
  });

  test('adds an actor two schedules share once, as the last of them names it, as $reschedule does', async () => {
    const renamed = await medplum.updateResource({
      ...ExamRoomBSchedule,
      id: 'same-room-another-schedule',
      actor: [{ ...ExamRoomBSchedule.actor[0], display: 'Exam Room B (renamed)' }],
    });
    const result = await writeElevatedReschedule(
      medplum,
      existing,
      proposal([DrRiveraSchedule, ExamRoomBSchedule, renamed])
    );
    expect(
      result.appointments[0].participant
        .filter((p) => p.actor?.reference === ExamRoomBSchedule.actor[0].reference)
        .map((p) => p.actor?.display)
    ).toEqual(['Exam Room B (renamed)']);
  });

  test('marks the first provider among the new schedules as primary, as $reschedule does', async () => {
    const result = await writeElevatedReschedule(medplum, existing, proposal([ExamRoomBSchedule, DrRiveraSchedule]));
    expect(getPrimaryProvider(result.appointments[0])).toEqual(DrRiveraSchedule.actor[0]);
    expect(result.appointments[0].participant.filter((p) => p.type?.length)).toHaveLength(1);
  });

  test('marks an occurrence of a recurring series moved to a new start as changed, as $reschedule does', async () => {
    const recurrenceId = { url: RecurrenceIdExtensionURI, valuePositiveInt: 2 };
    const occurrence = await medplum.updateResource({
      ...existing,
      extension: [...(existing.extension ?? []), recurrenceId],
    });

    // Reassigning it to other schedules at the same start keeps it on the series' pattern
    const reassigned = await writeElevatedReschedule(
      medplum,
      occurrence,
      proposal(undefined, new Date(occurrence.start as string))
    );
    expect(getExtension(reassigned.appointment, OccurrenceChangedExtensionURI)).toBeUndefined();

    // Marked once, however many times it is moved, and the rest of its extensions are kept
    const moved = await writeElevatedReschedule(medplum, reassigned.appointment, proposal());
    const movedAgain = await writeElevatedReschedule(
      medplum,
      moved.appointment,
      proposal(undefined, new Date(START.valueOf() + 60 * 60000))
    );
    for (const { appointment } of [moved, movedAgain]) {
      expect(appointment.extension).toEqual([
        { url: 'https://example.org/metadata', valueString: 'keep' },
        { url: SchedulingBookedByOperationURI, valueString: '5.1.0' },
        recurrenceId,
        { url: SchedulingUnvalidatedRescheduleURI, valueBoolean: true },
        { url: OccurrenceChangedExtensionURI, valueBoolean: true },
      ]);
    }
  });

  test('writes capacity and buffers for each schedule while preserving pending status', async () => {
    const buffered = setScheduleSchedulingParameter(
      setScheduleSchedulingParameter(DrRiveraSchedule, UltrasoundImagingService, {
        url: 'bufferBefore',
        valueDuration: { value: 10, unit: 'min' },
      }),
      UltrasoundImagingService,
      { url: 'slotCapacity', valuePositiveInt: 3 }
    );
    await medplum.updateResource(buffered);
    const pending = await medplum.updateResource({ ...existing, status: 'pending' });
    const result = await writeElevatedReschedule(medplum, pending, proposal());
    expect(result.appointments[0].status).toBe('pending');
    expect(result.slots).toHaveLength(3);
    expect(
      result.slots.find(
        (slot) => slot.status === 'busy-tentative' && slot.schedule.reference === getReferenceString(buffered)
      )?.extension
    ).toEqual([{ url: SchedulingSlotCapacityURI, valuePositiveInt: 3 }]);
    expect(result.slots.find((slot) => slot.status === 'busy-unavailable')).toMatchObject({
      end: START.toISOString(),
      start: '2026-08-18T02:57:00.000Z',
    });
  });

  test('moves the stored appointment rather than a stale copy', async () => {
    await medplum.updateResource({
      ...existing,
      comment: 'Edited elsewhere',
      supportingInformation: [toAppointmentSiteReference(SatelliteClinic)],
    });
    // Still naming the site the stale copy is at, as a facility field left alone would.
    const atMain = { ...proposal(), supportingInformation: [toAppointmentSiteReference(MainClinic)] };

    const result = await writeElevatedReschedule(medplum, existing, atMain);

    expect(result.appointments[0].comment).toBe('Edited elsewhere');
    expect(result.appointments[0].supportingInformation).toEqual([toAppointmentSiteReference(SatelliteClinic)]);
  });

  test('moves the appointment to the site the proposal names, keeping its other supporting information', async () => {
    const notes = { reference: 'DocumentReference/referral-notes' };
    existing = await medplum.updateResource({
      ...existing,
      supportingInformation: [notes, toAppointmentSiteReference(MainClinic)],
    });
    const atSatellite = { ...proposal(), supportingInformation: [toAppointmentSiteReference(SatelliteClinic)] };

    const result = await writeElevatedReschedule(medplum, existing, atSatellite);

    expect(result.appointments[0].supportingInformation).toEqual([notes, toAppointmentSiteReference(SatelliteClinic)]);
    // Naming the site already on file, or none, leaves the entries as they are.
    expect(getMovedSupportingInformation(result.appointments[0], atSatellite)).toBeUndefined();
    expect(getMovedSupportingInformation(result.appointments[0], proposal())).toBeUndefined();
  });

  test('refuses a proposal without a valid length', async () => {
    const create = vi.spyOn(medplum, 'createResource');
    await expect(writeElevatedReschedule(medplum, existing, { ...proposal(), end: undefined })).rejects.toThrow(
      'length'
    );
    expect(create).not.toHaveBeenCalled();
  });

  test('moves the appointment onto a schedule that offers every visit type without naming this one', async () => {
    const offersAll = await medplum.updateResource({
      ...ExamRoomBSchedule,
      serviceType: [allServiceTypesCodeableConcept()],
    });
    const result = await writeElevatedReschedule(medplum, existing, proposal([DrRiveraSchedule, offersAll]));
    expect(result.appointments[0].participant).toContainEqual(expect.objectContaining({ actor: offersAll.actor[0] }));
    expect(result.slots.map((slot) => slot.schedule.reference)).toContain(getReferenceString(offersAll));
  });

  test.each([
    { active: false },
    { serviceType: [] },
    { actor: [...ExamRoomBSchedule.actor, ...DrRiveraSchedule.actor] },
  ])('rejects structurally ineligible schedules (%s)', async (override) => {
    await medplum.updateResource({ ...ExamRoomBSchedule, ...override });
    const create = vi.spyOn(medplum, 'createResource');
    await expect(writeElevatedReschedule(medplum, existing, proposal())).rejects.toThrow(
      'Every selected schedule must'
    );
    expect(create).not.toHaveBeenCalled();
  });

  describe('when a write fails', () => {
    /**
     * Records the id of every Slot the writer creates, optionally refusing one.
     * @param refuseCall - The 1-based createResource call to reject, if any.
     * @returns The ids of the Slots that were created.
     */
    function recordCreatedSlots(refuseCall?: number): string[] {
      const created: string[] = [];
      const createResource = medplum.createResource.bind(medplum);
      let calls = 0;
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource, options) => {
        calls++;
        if (calls === refuseCall) {
          throw new Error('Slot refused');
        }
        const result = await createResource(resource, options);
        created.push(result.id);
        return result;
      });
      return created;
    }

    async function expectUntouched(appointment = existing): Promise<void> {
      expect(await medplum.readResource('Appointment', existing.id, { cache: 'no-cache' })).toEqual(appointment);
      for (const slot of RiveraImagingHeldSlots) {
        await expect(medplum.readResource('Slot', slot.id, { cache: 'no-cache' })).resolves.toMatchObject({
          id: slot.id,
        });
      }
    }

    test('deletes the Slots it created when another Slot is refused', async () => {
      const created = recordCreatedSlots(2);
      await expect(writeElevatedReschedule(medplum, existing, proposal())).rejects.toThrow('Slot refused');
      expect(created).toHaveLength(1);
      await expect(medplum.readResource('Slot', created[0], { cache: 'no-cache' })).rejects.toThrow();
      await expectUntouched();
    });

    test('deletes the new Slots when another edit lands before the appointment update', async () => {
      const created = recordCreatedSlots();
      let concurrent: WithId<Appointment> | undefined;
      const readResource = medplum.readResource.bind(medplum);
      vi.spyOn(medplum, 'readResource').mockImplementationOnce((async (resourceType, id, options) => {
        const read = await readResource(resourceType, id, options);
        concurrent = await medplum.updateResource({ ...existing, comment: 'Edited concurrently' });
        return read;
      }) as MockClient['readResource']);
      await expect(writeElevatedReschedule(medplum, existing, proposal())).rejects.toThrow('Precondition Failed');
      expect(created).toHaveLength(2);
      for (const id of created) {
        await expect(medplum.readResource('Slot', id, { cache: 'no-cache' })).rejects.toThrow();
      }
      await expectUntouched(concurrent);
    });

    test('completes the move and logs old Slots it could not delete', async () => {
      const deleteResource = medplum.deleteResource.bind(medplum);
      const [refused] = RiveraImagingHeldSlots;
      vi.spyOn(medplum, 'deleteResource').mockImplementation(async (resourceType, id, options) => {
        if (id === refused.id) {
          throw new Error('Delete refused');
        }
        return deleteResource(resourceType, id, options);
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const result = await writeElevatedReschedule(medplum, existing, proposal());
      expect(result.appointments[0].start).toBe(START.toISOString());
      await expect(medplum.readResource('Slot', refused.id, { cache: 'no-cache' })).resolves.toMatchObject({
        id: refused.id,
      });
      expect(log).toHaveBeenCalledWith(`Could not delete Slot/${refused.id}`, expect.any(Error));
    });
  });
});

test('duration retains fractional minutes and rejects missing intervals', () => {
  expect(
    getRescheduleDurationMinutes({
      ...RiveraImagingAppointment,
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-01T00:30:00.123Z',
    })
  ).toBe(30.00205);
  expect(getRescheduleDurationMinutes({ ...RiveraImagingAppointment, start: undefined })).toBeUndefined();
});

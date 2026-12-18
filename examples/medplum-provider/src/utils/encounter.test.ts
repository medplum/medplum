// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString, HTTP_HL7_ORG } from '@medplum/core';
import type {
  Appointment,
  Coding,
  Condition,
  Encounter,
  Patient,
  PlanDefinition,
  Practitioner,
  Schedule,
  Task,
} from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  addDiagnosesToEncounter,
  createAppointment,
  createEncounter,
  getDiagnosisAuthor,
  updateEncounterStatus,
} from './encounter';

describe('encounter utils', () => {
  let medplum: MockClient;
  let practitioner: Practitioner;
  let patient: Patient;
  let classification: Coding;

  beforeEach(() => {
    medplum = new MockClient();
    practitioner = {
      resourceType: 'Practitioner',
      id: 'prac-1',
      name: [{ given: ['Demo'], family: 'Doctor' }],
    };
    patient = { resourceType: 'Patient', id: 'patient-1', name: [{ given: ['Pat'], family: 'Smith' }] };
    classification = { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB' };
    vi.spyOn(medplum, 'getProfile').mockReturnValue(practitioner);
  });

  describe('createAppointment', () => {
    test('creates an Appointment with patient and practitioner participants', async () => {
      const start = new Date('2025-01-01T10:00:00Z');
      const end = new Date('2025-01-01T10:30:00Z');
      const createdResources: any[] = [];
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => {
        const result = { ...resource, id: `${resource.resourceType}-${createdResources.length + 1}` };
        createdResources.push(result);
        return result;
      });

      const appointment = await createAppointment(medplum, start, end, patient, practitioner);

      expect(appointment.resourceType).toBe('Appointment');
      expect(appointment.status).toBe('booked');
      expect(appointment.start).toBe(start.toISOString());
      expect(appointment.end).toBe(end.toISOString());
      expect(appointment.participant).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor: expect.objectContaining({ reference: 'Patient/patient-1' }),
            status: 'accepted',
          }),
          expect.objectContaining({
            actor: expect.objectContaining({ reference: 'Practitioner/prac-1' }),
            status: 'accepted',
          }),
        ])
      );
      // No Slot should be created when schedule is not provided
      expect(createdResources.filter((r) => r.resourceType === 'Slot')).toHaveLength(0);
    });

    test('creates a busy Slot when schedule is provided', async () => {
      const createdResources: any[] = [];
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => {
        const result = { ...resource, id: `${resource.resourceType}-1` };
        createdResources.push(result);
        return result;
      });

      const schedule: Schedule = {
        resourceType: 'Schedule',
        id: 'sched-1',
        actor: [{ reference: 'Practitioner/prac-1' }],
      };
      const start = new Date('2025-01-01T10:00:00Z');
      const end = new Date('2025-01-01T10:30:00Z');

      const appointment = await createAppointment(medplum, start, end, patient, practitioner, schedule);

      const slotCreations = createdResources.filter((r) => r.resourceType === 'Slot');
      expect(slotCreations).toHaveLength(1);
      expect(slotCreations[0]).toMatchObject({
        resourceType: 'Slot',
        status: 'busy',
        start: start.toISOString(),
        end: end.toISOString(),
        schedule: { reference: 'Schedule/sched-1' },
      });

      // appointment.slot holds a reference to the created slot
      expect(appointment.slot).toMatchObject([{ reference: `Slot/${slotCreations[0].id}` }]);
    });

    test('does not create a Slot when schedule is not provided', async () => {
      const createdResources: any[] = [];
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => {
        const result = { ...resource, id: `${resource.resourceType}-1` };
        createdResources.push(result);
        return result;
      });

      const appointment = await createAppointment(
        medplum,
        new Date('2025-01-01T10:00:00Z'),
        new Date('2025-01-01T10:30:00Z'),
        patient,
        practitioner
      );
      expect(appointment.slot).toBeUndefined();
      expect(createdResources.filter((r) => r.resourceType === 'Slot')).toHaveLength(0);
    });
  });

  describe('createEncounter', () => {
    test('creates encounter and related resources from an existing appointment', async () => {
      const appointment: Appointment = {
        resourceType: 'Appointment',
        id: 'appt-1',
        status: 'booked',
        participant: [{ actor: { reference: 'Patient/patient-1' }, status: 'accepted' }],
      };

      const createResourceSpy = vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => {
        if (resource.resourceType === 'Encounter') {
          return { ...resource, id: 'enc-1' };
        }
        if (resource.resourceType === 'ChargeItem') {
          return { ...resource, id: `charge-${Math.random()}` };
        }
        return { ...resource };
      });
      const postSpy = vi.spyOn(medplum, 'post').mockResolvedValue({});
      const searchSpy = vi.spyOn(medplum, 'search').mockResolvedValue({
        entry: [
          {
            resource: {
              resourceType: 'Task',
              focus: { reference: 'ServiceRequest/sr-1' },
            } as Task,
          },
        ],
      } as any);
      vi.spyOn(medplum, 'searchResources').mockResolvedValue([] as any);
      const readReferenceSpy = vi.spyOn(medplum, 'readReference').mockResolvedValue({
        resourceType: 'ServiceRequest',
        id: 'sr-1',
        encounter: { reference: 'Encounter/enc-1' },
        code: { coding: [{ system: 'http://www.ama-assn.org/go/cpt', code: '1234' }] },
        occurrenceDateTime: '2020-01-01T12:00:00Z',
        extension: [
          {
            url: 'http://medplum.com/fhir/StructureDefinition/applicable-charge-definition',
            valueCanonical: 'ChargeItemDefinition/1',
          },
        ],
      } as any);

      const planDefinition: PlanDefinition = {
        resourceType: 'PlanDefinition',
        id: 'plan-1',
        extension: [
          {
            url: `${HTTP_HL7_ORG}/fhir/uv/order-catalog/StructureDefinition/ServiceBillingCode`,
            valueCodeableConcept: {
              coding: [{ system: 'http://www.ama-assn.org/go/cpt', code: '99202', display: 'Office visit' }],
            },
          },
          {
            url: 'http://medplum.com/fhir/StructureDefinition/applicable-charge-definition',
            valueCanonical: 'ChargeItemDefinition/plan',
          },
        ],
        status: 'active',
      };

      const encounter = await createEncounter(
        medplum,
        classification,
        patient,
        planDefinition,
        appointment,
        practitioner
      );

      expect(encounter.status).toBe('planned');
      expect(encounter.id).toBe('enc-1');
      expect(encounter.appointment).toEqual(expect.arrayContaining([{ reference: 'Appointment/appt-1' }]));
      expect(createResourceSpy).not.toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'Appointment' }));
      expect(createResourceSpy).toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'Encounter' }));
      expect(postSpy).toHaveBeenCalled();
      expect(searchSpy).toHaveBeenCalledWith('Task', expect.objectContaining({ encounter: 'Encounter/enc-1' }));
      expect(readReferenceSpy).toHaveBeenCalledWith({ reference: 'ServiceRequest/sr-1' });
      // Ensure a ChargeItem was attempted from service request
      expect(
        createResourceSpy.mock.calls.some(([resource]) => resource.resourceType === 'ChargeItem' && resource.code)
      ).toBe(true);
    });

    test('links the provided appointment reference in the created Encounter', async () => {
      const appointment: Appointment = {
        resourceType: 'Appointment',
        id: 'appt-42',
        status: 'booked',
        participant: [],
      };
      vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => ({
        ...resource,
        id: `${resource.resourceType}-1`,
      }));
      vi.spyOn(medplum, 'post').mockResolvedValue({});
      vi.spyOn(medplum, 'search').mockResolvedValue({ entry: [] } as any);

      const planDefinition: PlanDefinition = { resourceType: 'PlanDefinition', id: 'plan-1', status: 'active' };
      const encounter = await createEncounter(
        medplum,
        classification,
        patient,
        planDefinition,
        appointment,
        practitioner
      );

      expect(encounter.appointment).toEqual(
        expect.arrayContaining([expect.objectContaining({ reference: 'Appointment/appt-42' })])
      );
    });

    test('sets encounter classification from the provided Coding', async () => {
      const appointment: Appointment = {
        resourceType: 'Appointment',
        id: 'appt-1',
        status: 'booked',
        participant: [],
      };
      const createResourceSpy = vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => ({
        ...resource,
        id: `${resource.resourceType}-1`,
      }));
      vi.spyOn(medplum, 'post').mockResolvedValue({});
      vi.spyOn(medplum, 'search').mockResolvedValue({ entry: [] } as any);

      const planDefinition: PlanDefinition = { resourceType: 'PlanDefinition', id: 'plan-1', status: 'active' };
      await createEncounter(medplum, classification, patient, planDefinition, appointment, practitioner);

      expect(createResourceSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceType: 'Encounter',
          class: classification,
        })
      );
    });

    test('sets the encounter type from the PlanDefinition title', async () => {
      const appointment: Appointment = {
        resourceType: 'Appointment',
        id: 'appt-1',
        status: 'booked',
        participant: [],
      };
      const createResourceSpy = vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => ({
        ...resource,
        id: `${resource.resourceType}-1`,
      }));
      vi.spyOn(medplum, 'post').mockResolvedValue({});
      vi.spyOn(medplum, 'search').mockResolvedValue({ entry: [] } as any);

      const planDefinition: PlanDefinition = {
        resourceType: 'PlanDefinition',
        id: 'plan-1',
        status: 'active',
        title: 'Annual Wellness Visit',
      };
      await createEncounter(medplum, classification, patient, planDefinition, appointment, practitioner);

      expect(createResourceSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceType: 'Encounter',
          type: [{ text: 'Annual Wellness Visit' }],
        })
      );
    });

    test('leaves type unset without a PlanDefinition', async () => {
      const appointment: Appointment = {
        resourceType: 'Appointment',
        id: 'appt-1',
        status: 'booked',
        participant: [],
      };
      const createResourceSpy = vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: any) => ({
        ...resource,
        id: `${resource.resourceType}-1`,
      }));
      vi.spyOn(medplum, 'post').mockResolvedValue({});
      vi.spyOn(medplum, 'search').mockResolvedValue({ entry: [] } as any);

      await createEncounter(medplum, classification, patient, undefined, appointment, practitioner);

      const encounterCall = createResourceSpy.mock.calls.find(([r]) => r.resourceType === 'Encounter');
      expect((encounterCall?.[0] as Encounter | undefined)?.type).toBeUndefined();
    });
  });

  describe('updateEncounterStatus', () => {
    test('updates encounter period and appointment status', async () => {
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'planned',
        class: classification,
      });
      const appointment = await medplum.createResource<Appointment>({
        resourceType: 'Appointment',
        status: 'booked',
        participant: [
          {
            actor: { reference: 'Practitioner/prac-1' },
            status: 'accepted',
          },
        ],
      });
      const patchSpy = vi.spyOn(medplum, 'patchResource');

      const updatedEncounter = await updateEncounterStatus(medplum, encounter, appointment, 'in-progress');

      expect(patchSpy).toHaveBeenCalledWith('Appointment', appointment.id, [
        { op: 'replace', path: '/status', value: 'checked-in' },
      ]);
      expect(updatedEncounter.status).toBe('in-progress');
      expect(updatedEncounter.period?.start).toBeDefined();

      // Move to finished state
      const finishedEncounter = await updateEncounterStatus(medplum, updatedEncounter, appointment, 'finished');
      expect(patchSpy).toHaveBeenCalledWith('Appointment', appointment.id, [
        { op: 'replace', path: '/status', value: 'fulfilled' },
      ]);
      expect(finishedEncounter.status).toBe('finished');
      expect(finishedEncounter.period?.start).toBe(updatedEncounter.period?.start);
      expect(finishedEncounter.period?.end).toBeDefined();
    });

    test('adds new diagnoses as Conditions on the encounter', async () => {
      const createdPatient = await medplum.createResource<Patient>({ resourceType: 'Patient' });
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
        subject: { reference: `Patient/${createdPatient.id}` },
      });

      const updated = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9', display: 'Type 2 diabetes' }] },
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I10', display: 'Hypertension' }] },
      ]);

      expect(updated?.diagnosis).toHaveLength(2);
      expect(updated?.diagnosis?.map((d) => d.rank)).toEqual([1, 2]);

      const conditions = await Promise.all(
        (updated?.diagnosis ?? []).map((d) => medplum.readReference(d.condition as any))
      );
      expect(conditions.map((c: any) => c.code?.coding?.[0]?.code)).toEqual(['E11.9', 'I10']);
      expect(conditions[0]).toMatchObject({
        resourceType: 'Condition',
        subject: { reference: `Patient/${createdPatient.id}` },
        encounter: { reference: `Encounter/${encounter.id}` },
      });
    });

    test('reuses an existing patient Condition with the same code', async () => {
      const createdPatient = await medplum.createResource<Patient>({ resourceType: 'Patient' });
      const existingCondition = await medplum.createResource({
        resourceType: 'Condition',
        subject: { reference: `Patient/${createdPatient.id}` },
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      });
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
        subject: { reference: `Patient/${createdPatient.id}` },
      });
      const createResourceSpy = vi.spyOn(medplum, 'createResource');

      const updated = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      ]);

      expect(updated?.diagnosis).toEqual([
        {
          condition: expect.objectContaining({ reference: `Condition/${existingCondition.id}` }),
          rank: 1,
          extension: expect.any(Array),
        },
      ]);
      // Credited to whoever added it to this visit.
      expect(getDiagnosisAuthor(updated, existingCondition).author?.reference).toBe(
        getReferenceString(medplum.getProfile() as WithId<Practitioner>)
      );
      expect(createResourceSpy).not.toHaveBeenCalledWith(expect.objectContaining({ resourceType: 'Condition' }));
    });

    test('prefers an active patient Condition over resolved ones with the same code', async () => {
      const createdPatient = await medplum.createResource<Patient>({ resourceType: 'Patient' });
      const createCondition = (clinicalStatus: string): Promise<WithId<Condition>> =>
        medplum.createResource<Condition>({
          resourceType: 'Condition',
          subject: { reference: `Patient/${createdPatient.id}` },
          clinicalStatus: { coding: [{ code: clinicalStatus }] },
          code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
        });
      await createCondition('resolved');
      const active = await createCondition('active');
      await createCondition('resolved');
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
        subject: { reference: `Patient/${createdPatient.id}` },
      });

      const updated = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      ]);

      expect(updated?.diagnosis?.[0].condition?.reference).toBe(`Condition/${active.id}`);
    });

    test('does not reuse a refuted patient Condition', async () => {
      const createdPatient = await medplum.createResource<Patient>({ resourceType: 'Patient' });
      const refuted = await medplum.createResource({
        resourceType: 'Condition',
        subject: { reference: `Patient/${createdPatient.id}` },
        verificationStatus: { coding: [{ code: 'refuted' }] },
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      });
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
        subject: { reference: `Patient/${createdPatient.id}` },
      });

      const updated = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      ]);

      expect(updated?.diagnosis?.[0].condition?.reference).not.toBe(`Condition/${refuted.id}`);
    });

    test('skips diagnoses already present on the encounter', async () => {
      const createdPatient = await medplum.createResource<Patient>({ resourceType: 'Patient' });
      const existingCondition = await medplum.createResource({
        resourceType: 'Condition',
        subject: { reference: `Patient/${createdPatient.id}` },
        code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      });
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
        subject: { reference: `Patient/${createdPatient.id}` },
        diagnosis: [{ condition: { reference: `Condition/${existingCondition.id}` }, rank: 1 }],
      });

      // All duplicates: no patch, returns undefined
      const noChange = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
      ]);
      expect(noChange).toBeUndefined();

      // Mixed: only the new code is appended, ranks continue after existing entries
      const updated = await addDiagnosesToEncounter(medplum, encounter, [
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'E11.9' }] },
        { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'I10' }] },
      ]);
      expect(updated?.diagnosis).toHaveLength(2);
      expect(updated?.diagnosis?.[0].condition?.reference).toBe(`Condition/${existingCondition.id}`);
      expect(updated?.diagnosis?.[1].rank).toBe(2);
      const newCondition: any = await medplum.readReference(updated?.diagnosis?.[1].condition as any);
      expect(newCondition.code?.coding?.[0]?.code).toBe('I10');
    });

    test('updates appointment status for cancellation', async () => {
      const encounter = await medplum.createResource<Encounter>({
        resourceType: 'Encounter',
        status: 'in-progress',
        class: classification,
      });
      const appointment = await medplum.createResource<Appointment>({
        resourceType: 'Appointment',
        status: 'booked',
        participant: [
          {
            actor: { reference: 'Practitioner/prac-1' },
            status: 'accepted',
          },
        ],
      });
      const patchSpy = vi.spyOn(medplum, 'patchResource');

      const updatedEncounter = await updateEncounterStatus(medplum, encounter, appointment, 'cancelled');

      expect(patchSpy).toHaveBeenCalledWith('Appointment', appointment.id, [
        { op: 'replace', path: '/status', value: 'cancelled' },
      ]);
      expect(updatedEncounter.status).toBe('cancelled');
    });
  });
});

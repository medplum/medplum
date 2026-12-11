// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString, Operator, parseSearchRequest } from '@medplum/core';
import type {
  Appointment,
  Coverage,
  CoverageEligibilityRequest,
  DiagnosticReport,
  Flag,
  Login,
  Organization,
  Patient,
  Practitioner,
  PractitionerRole,
  Provenance,
  Slot,
  User,
} from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import { createTestProject, withTestContext } from '../test.setup';
import type { Repository } from './repo';
import { getGlobalSystemRepo } from './repo';

describe('Medplum Custom Search Parameters', () => {
  let config: ServerConfig;
  let repo: Repository;

  beforeAll(async () => {
    config = await loadTestConfig();
    await initAppServices(config);
  });

  beforeEach(async () => {
    ({ repo } = await createTestProject({ withRepo: true }));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Search by Appointment.end', () =>
    withTestContext(async () => {
      const startTime1 = new Date('1970-01-01T12:00:00.000Z').toISOString();
      const endTime1 = new Date('1970-01-01T13:00:00.000Z').toISOString();

      const startTime2 = new Date('1970-01-01T13:00:00.000Z').toISOString();
      const endTime2 = new Date('1970-01-01T14:00:00.000Z').toISOString();

      const practitioner = await repo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        name: [{ prefix: ['Dr.'], given: ['Alice'], family: 'Smith' }],
      });

      expect(practitioner).toBeDefined();

      const baseAppointment = {
        resourceType: 'Appointment',
        status: 'booked',
        participant: [
          {
            type: [
              {
                coding: [
                  {
                    system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType',
                    code: 'ATND',
                    display: 'attender',
                  },
                ],
              },
            ],
            actor: createReference(practitioner),
            status: 'accepted',
          },
        ],
        appointmentType: {
          coding: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/v2-0276',
              code: 'FOLLOWUP',
              display: 'A follow up visit from a previous appointment',
            },
          ],
        },
      } satisfies Appointment;

      const appointment1 = await repo.createResource<Appointment>({
        ...baseAppointment,
        start: startTime1,
        end: endTime1,
      });

      const appointment2 = await repo.createResource<Appointment>({
        ...baseAppointment,
        start: startTime2,
        end: endTime2,
      });

      expect(appointment1).toBeDefined();
      expect(appointment2).toBeDefined();

      const results1 = await repo.search({
        resourceType: 'Appointment',
        filters: [
          { code: 'date', operator: Operator.GREATER_THAN_OR_EQUALS, value: startTime1 },
          { code: 'end', operator: Operator.LESS_THAN_OR_EQUALS, value: startTime2 },
        ],
      });

      expect(results1.entry).toHaveLength(1);
      expect(results1.entry?.[0].resource?.resourceType).toStrictEqual('Appointment');
      expect((results1.entry?.[0].resource as Appointment).id).toStrictEqual(appointment1.id);

      const results2 = await repo.search({
        resourceType: 'Appointment',
        filters: [
          { code: 'date', operator: Operator.GREATER_THAN_OR_EQUALS, value: startTime1 },
          { code: 'end', operator: Operator.LESS_THAN_OR_EQUALS, value: endTime2 },
        ],
      });

      expect(results2.entry).toHaveLength(2);
    }));

  test('Search by Slot.end', () =>
    withTestContext(async () => {
      const startTime1 = new Date('1970-01-01T12:00:00.000Z').toISOString();
      const endTime1 = new Date('1970-01-01T13:00:00.000Z').toISOString();

      const startTime2 = new Date('1970-01-01T13:00:00.000Z').toISOString();
      const endTime2 = new Date('1970-01-01T14:00:00.000Z').toISOString();

      const practitioner = await repo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        name: [{ prefix: ['Dr.'], given: ['Alice'], family: 'Smith' }],
      });

      expect(practitioner).toBeDefined();

      const baseSlot = {
        resourceType: 'Slot',
        status: 'free',
        schedule: { reference: 'Schedule/123' },
        start: new Date().toISOString(),
        end: new Date().toISOString(),
      } satisfies Slot;

      const slot1 = await repo.createResource<Slot>({
        ...baseSlot,
        start: startTime1,
        end: endTime1,
      });

      const slot2 = await repo.createResource<Slot>({
        ...baseSlot,
        start: startTime2,
        end: endTime2,
      });

      expect(slot1).toBeDefined();
      expect(slot2).toBeDefined();

      const results1 = await repo.search({
        resourceType: 'Slot',
        filters: [
          { code: 'start', operator: Operator.GREATER_THAN_OR_EQUALS, value: startTime1 },
          { code: 'end', operator: Operator.LESS_THAN_OR_EQUALS, value: startTime2 },
        ],
      });

      expect(results1.entry).toHaveLength(1);
      expect(results1.entry?.[0].resource?.resourceType).toStrictEqual('Slot');
      expect((results1.entry?.[0].resource as Slot).id).toStrictEqual(slot1.id);

      const results2 = await repo.search({
        resourceType: 'Slot',
        filters: [
          { code: 'start', operator: Operator.GREATER_THAN_OR_EQUALS, value: startTime1 },
          { code: 'end', operator: Operator.LESS_THAN_OR_EQUALS, value: endTime2 },
        ],
      });

      expect(results2.entry).toHaveLength(2);
    }));

  test('Search by DiagnosticReport.study', async () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const study1 = await repo.createResource({
        resourceType: 'ImagingStudy',
        status: 'available',
        subject: createReference(patient),
      });

      const study2 = await repo.createResource({
        resourceType: 'ImagingStudy',
        status: 'available',
        subject: createReference(patient),
      });

      const report1 = (await repo.createResource({
        resourceType: 'DiagnosticReport',
        imagingStudy: [createReference(study1)],
        status: 'final',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '10221-0',
              display: 'Surgical operation note specimens taken Narrative',
            },
          ],
          text: 'Surgical operation note specimens taken Narrative',
        },
      })) as DiagnosticReport;

      const report2 = (await repo.createResource({
        resourceType: 'DiagnosticReport',
        imagingStudy: [createReference(study2)],
        status: 'final',
        code: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '10221-0',
              display: 'Surgical operation note specimens taken Narrative',
            },
          ],
          text: 'Surgical operation note specimens taken Narrative',
        },
      })) as DiagnosticReport;

      expect(study1).toBeDefined();
      expect(study2).toBeDefined();
      expect(report1).toBeDefined();
      expect(report2).toBeDefined();

      const results1 = await repo.search({
        resourceType: 'DiagnosticReport',
        filters: [{ code: 'study', operator: Operator.EQUALS, value: getReferenceString(study1) }],
      });

      expect(results1.entry).toHaveLength(1);
      expect(results1.entry?.[0].resource?.resourceType).toStrictEqual('DiagnosticReport');
      expect((results1.entry?.[0].resource as DiagnosticReport).id).toStrictEqual(report1.id);

      const results2 = await repo.search({
        resourceType: 'DiagnosticReport',
        filters: [{ code: 'study', operator: Operator.NOT_EQUALS, value: getReferenceString(study1) }],
      });

      expect(results2.entry).toHaveLength(1);
      expect(results2.entry?.[0].resource?.resourceType).toStrictEqual('DiagnosticReport');
      expect((results2.entry?.[0].resource as DiagnosticReport).id).toStrictEqual(report2.id);
    }));

  test('Search by Flag.category', () =>
    withTestContext(async () => {
      const patient = await repo.createResource({ resourceType: 'Patient' });
      expect(patient).toBeDefined();

      const flag1: Flag = await repo.createResource({
        resourceType: 'Flag',
        status: 'active',
        subject: createReference(patient),
        category: [
          {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/flag-category', code: 'drug', display: 'Drug' }],
          },
        ],
        code: { coding: [{ system: 'http://snomed.info/sct', code: '3902000' }] },
      });

      const flag2: Flag = await repo.createResource({
        resourceType: 'Flag',
        status: 'active',
        subject: createReference(patient),
        category: [
          {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/flag-category', code: 'lab', display: 'Lab' }],
          },
        ],
        code: { coding: [{ system: 'http://snomed.info/sct', code: '3902000' }] },
      });

      expect(flag1).toBeDefined();
      expect(flag2).toBeDefined();

      const results = await repo.search({
        resourceType: 'Flag',
        filters: [
          {
            code: 'category',
            operator: Operator.EQUALS,
            value: 'http://terminology.hl7.org/CodeSystem/flag-category|drug',
          },
        ],
      });

      expect(results.entry).toHaveLength(1);
      expect(results.entry?.[0].resource?.resourceType).toStrictEqual('Flag');
      expect(results.entry?.[0].resource?.id).toStrictEqual(flag1.id);
    }));

  test('Search by AsyncJob.type and AsyncJob.status', () =>
    withTestContext(async () => {
      const dataMigrationJob = await repo.createResource({
        resourceType: 'AsyncJob',
        type: 'data-migration',
        status: 'accepted',
        request: 'data-migration',
        requestTime: new Date().toISOString(),
        dataVersion: 1,
        minServerVersion: '3.3.0',
      });
      expect(dataMigrationJob).toBeDefined();

      await repo.createResource({
        resourceType: 'AsyncJob',
        status: 'accepted',
        request: 'not-data-migration',
        requestTime: new Date().toISOString(),
      });

      const result = await repo.search({
        resourceType: 'AsyncJob',
        filters: [
          { code: 'type', operator: Operator.EQUALS, value: 'data-migration' },
          { code: 'status', operator: Operator.EQUALS, value: 'accepted' },
        ],
      });

      expect(result.entry).toHaveLength(1);
    }));

  test('Search for Practitioner by qualification-code', () =>
    withTestContext(async () => {
      const practitioner1 = await repo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        name: [{ given: ['Alice'], family: 'A' }],
        qualification: [
          {
            code: {
              coding: [
                { code: 'MD', system: 'http://terminology.hl7.org/CodeSystem/v2-0360', display: 'Doctor of Medicine' },
              ],
            },
          },
        ],
      });
      expect(practitioner1).toBeDefined();

      const practitioner2 = await repo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        name: [{ given: ['Bob'], family: 'B' }],
        qualification: [
          {
            code: {
              coding: [
                { code: 'RN', system: 'http://terminology.hl7.org/CodeSystem/v2-0360', display: 'Registered Nurse' },
              ],
            },
          },
        ],
      });
      expect(practitioner2).toBeDefined();

      const result = await repo.search({
        resourceType: 'Practitioner',
        filters: [{ code: 'qualification-code', operator: Operator.EQUALS, value: 'MD' }],
      });

      expect(result.entry).toHaveLength(1);
      expect(result.entry?.[0]?.resource).toMatchObject(practitioner1);
    }));

  test('Search for PractitionerRole by network', () =>
    withTestContext(async () => {
      const network1 = await repo.createResource<Organization>({
        resourceType: 'Organization',
        name: 'Network One',
      });
      const network2 = await repo.createResource<Organization>({
        resourceType: 'Organization',
        name: 'Network Two',
      });

      const role1 = await repo.createResource<PractitionerRole>({
        resourceType: 'PractitionerRole',
        extension: [
          {
            url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/network-reference',
            valueReference: createReference(network1),
          },
        ],
      });

      const role2 = await repo.createResource<PractitionerRole>({
        resourceType: 'PractitionerRole',
        extension: [
          {
            url: 'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/network-reference',
            valueReference: createReference(network2),
          },
        ],
      });
      expect(role2).toBeDefined();

      const result = await repo.search({
        resourceType: 'PractitionerRole',
        filters: [{ code: 'network', operator: Operator.EQUALS, value: getReferenceString(network1) }],
      });

      expect(result.entry).toHaveLength(1);
      expect(result.entry?.[0]?.resource).toMatchObject(role1);
    }));

  test('Search for Login by project', () =>
    withTestContext(async () => {
      const systemRepo = getGlobalSystemRepo();
      const { project: project1 } = await createTestProject();
      const { project: project2 } = await createTestProject();
      const user = await systemRepo.createResource<User>({
        resourceType: 'User',
        firstName: 'Test',
        lastName: 'User',
        email: randomUUID() + '@example.com',
      });

      const login1 = await systemRepo.createResource<Login>({
        resourceType: 'Login',
        authMethod: 'password',
        authTime: new Date().toISOString(),
        user: createReference(user),
        project: createReference(project1),
      });

      const login2 = await systemRepo.createResource<Login>({
        resourceType: 'Login',
        authMethod: 'password',
        authTime: new Date().toISOString(),
        user: createReference(user),
        project: createReference(project2),
      });
      expect(login2).toBeDefined();

      const result = await systemRepo.search<Login>({
        resourceType: 'Login',
        filters: [{ code: 'project', operator: Operator.EQUALS, value: getReferenceString(project1) }],
      });

      expect(result.entry).toHaveLength(1);
      expect(result.entry?.[0]?.resource?.id).toBe(login1.id);
    }));

  test('Search for CoverageEligibilityRequest by coverage', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
      const insurer = await repo.createResource<Organization>({ resourceType: 'Organization', name: 'Insurer' });
      const coverage1 = await repo.createResource<Coverage>({
        resourceType: 'Coverage',
        status: 'active',
        beneficiary: createReference(patient),
        payor: [createReference(insurer)],
      });
      const coverage2 = await repo.createResource<Coverage>({
        resourceType: 'Coverage',
        status: 'active',
        beneficiary: createReference(patient),
        payor: [createReference(insurer)],
      });

      const baseRequest: CoverageEligibilityRequest = {
        resourceType: 'CoverageEligibilityRequest',
        status: 'active',
        purpose: ['validation'],
        patient: createReference(patient),
        created: new Date().toISOString(),
        insurer: createReference(insurer),
      };
      const request1 = await repo.createResource<CoverageEligibilityRequest>({
        ...baseRequest,
        insurance: [{ coverage: createReference(coverage1) }],
      });
      const request2 = await repo.createResource<CoverageEligibilityRequest>({
        ...baseRequest,
        insurance: [{ coverage: createReference(coverage2) }],
      });
      const request3 = await repo.createResource<CoverageEligibilityRequest>({
        ...baseRequest,
        insurance: [{ coverage: createReference(coverage1) }, { coverage: createReference(coverage2) }],
      });
      expect(request2).toBeDefined();

      const result = await repo.search<CoverageEligibilityRequest>({
        resourceType: 'CoverageEligibilityRequest',
        filters: [{ code: 'coverage', operator: Operator.EQUALS, value: getReferenceString(coverage1) }],
      });

      expect(result.entry).toHaveLength(2);
      expect(result.entry?.map((e) => e.resource?.id).sort()).toStrictEqual([request1.id, request3.id].sort());
    }));

  test('Searches all Provenance reasons by code or system and code', () =>
    withTestContext(async () => {
      const patient = await repo.createResource<Patient>({ resourceType: 'Patient' });
      const base: Provenance = {
        resourceType: 'Provenance',
        target: [createReference(patient)],
        recorded: new Date().toISOString(),
        agent: [{ who: createReference(patient) }],
      };
      const system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue';
      const ai = { coding: [{ system, code: 'AIAST' }] };
      const other = { coding: [{ system: 'https://example.org/reasons', code: 'AIAST' }] };
      const first = await repo.createResource<Provenance>({ ...base, reason: [{ text: 'Review' }, ai] });
      const second = await repo.createResource<Provenance>({ ...base, reason: [other] });
      await repo.createResource<Provenance>({ ...base, activity: ai });

      const byCode = await repo.search(parseSearchRequest('Provenance?reason=AIAST'));
      expect(byCode.entry?.map((e) => e.resource?.id)).toContainExactly([first.id, second.id]);

      const bySystem = await repo.search(parseSearchRequest(`Provenance?reason=${system}|AIAST`));
      expect(bySystem.entry?.map((e) => e.resource?.id)).toEqual([first.id]);
    }));
});

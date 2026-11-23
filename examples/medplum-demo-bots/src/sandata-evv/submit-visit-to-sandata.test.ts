// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  ContentType,
  createReference,
  indexSearchParameterBundle,
  indexStructureDefinitionBundle,
  OperationOutcomeError,
  preconditionFailed,
} from '@medplum/core';
import type { WithId } from '@medplum/core';
import { readJson, SEARCH_PARAMETER_BUNDLE_FILES } from '@medplum/definitions';
import type {
  Bot,
  Bundle,
  Encounter,
  Location,
  Organization,
  Patient,
  Practitioner,
  Reference,
  SearchParameter,
  Task,
} from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { handler as check } from './check-sandata-submissions';
import { validateConfig } from './sandata-config';
import type { SandataClient, SandataConfig, SandataEmployee, SandataVisit } from './sandata-evv';
import { EXAMPLE_CONFIG, handler as submit, MISSOURI_CONFIG } from './submit-visit-to-sandata';

const bot: Reference<Bot> = { reference: 'Bot/123' };
const contentType = ContentType.FHIR_JSON;
const httpSecrets = {
  SANDATA_BASE_URL: { name: 'SANDATA_BASE_URL', valueString: 'https://uat-api.sandata.com/interfaces/intake' },
  SANDATA_USERNAME: { name: 'SANDATA_USERNAME', valueString: 'user' },
  SANDATA_PASSWORD: { name: 'SANDATA_PASSWORD', valueString: 'secret' },
  SANDATA_ACCOUNT: { name: 'SANDATA_ACCOUNT', valueString: '12345' },
};
const playgroundSecrets = {
  SANDATA_BASE_URL: { name: 'SANDATA_BASE_URL', valueString: 'playground' },
};
const BASE = 'https://uat-api.sandata.com/interfaces/intake';

const CLOCK_IN = '2026-11-23T15:02:13.482Z';
const CLOCK_OUT = '2026-11-23T16:58:40.105Z';
const MO_DCN = 'https://example.com/fhir/mo-dcn';
const MO_FCSR = 'https://example.com/fhir/mo-fcsr';

type RecordType = 'employees' | 'clients' | 'visits';

interface SentRecords {
  employees: SandataEmployee[];
  clients: (SandataClient & Record<string, unknown>)[];
  visits: SandataVisit[];
}

interface FakeOptions {
  /** Errors to return from the status check, by record type: a message (code -100) or code and message. */
  rejections?: Partial<Record<RecordType, string | { code: string; message: string }>>;
  /** Errors to return from the POST itself, by record type. */
  postFailures?: Partial<Record<RecordType, string>>;
  /** How many status checks say "not ready yet" before the result, by record type. */
  notReady?: Partial<Record<RecordType, number>>;
}

/**
 * A fake Sandata intake API over HTTP. POSTs are acknowledged with a UUID; status checks report success, "not
 * ready", or the configured rejection.
 * @param options - How the fake should answer.
 * @returns The records received, by type.
 */
function fakeSandata(options: FakeOptions = {}): SentRecords {
  const sent: SentRecords = { employees: [], clients: [], visits: [] };
  const statusChecks: Record<string, number> = {};
  const notReady = 'The result for the input UUID is not ready yet. Please try again.';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const type = /intake\/(employees|clients|visits)\//.exec(url)?.[1] as RecordType;
      let body: object;
      if (init.method === 'POST') {
        sent[type].push(...(JSON.parse(init.body as string) as never[]));
        const uuid = `${type}-uuid-${sent[type].length}`;
        const failure = options.postFailures?.[type];
        body = failure
          ? {
              id: uuid,
              status: 'FAILED',
              messageSummary: '[1] Records uploaded, please check errors/warnings and try again.',
              data: [{ ...sent[type].at(-1), ErrorCode: null, ErrorMessage: failure }],
            }
          : {
              id: uuid,
              status: 'SUCCESS',
              messageSummary: notReady,
              data: { uuid, account: '12345', message: notReady, reason: 'Transaction Received.' },
            };
      } else {
        const uuid = new URL(url).searchParams.get('uuid') as string;
        statusChecks[uuid] = (statusChecks[uuid] ?? 0) + 1;
        const rejection = options.rejections?.[type];
        if (statusChecks[uuid] <= (options.notReady?.[type] ?? 0)) {
          body = { id: uuid, status: 'SUCCESS', messageSummary: notReady, data: { uuid, message: notReady } };
        } else if (rejection) {
          const { code, message } = typeof rejection === 'string' ? { code: '-100', message: rejection } : rejection;
          body = {
            id: uuid,
            status: 'SUCCESS',
            messageSummary: '[1] Records uploaded, please check errors/warnings and try again.',
            data: [{ ...sent[type].at(-1), ErrorCode: code, ErrorMessage: message }],
          };
        } else {
          body = { id: uuid, status: 'SUCCESS', messageSummary: 'All records updated successfully.' };
        }
      }
      return { ok: true, status: 200, json: async () => body };
    })
  );
  return sent;
}

function calls(): string[] {
  return vi.mocked(fetch).mock.calls.map(([url, init]) => `${init?.method} ${(url as string).replace(BASE, '')}`);
}

function output(task: Task | undefined, name: string): string | undefined {
  return task?.output?.find((o) => o.type.text === name)?.valueString;
}

describe('Sandata EVV submission', () => {
  let medplum: MockClient;
  let agency: WithId<Organization>;
  let patient: WithId<Patient>;
  let caregiver: WithId<Practitioner>;

  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
    for (const filename of SEARCH_PARAMETER_BUNDLE_FILES) {
      indexSearchParameterBundle(readJson(filename) as Bundle<SearchParameter>);
    }
  });

  beforeEach(async () => {
    medplum = new MockClient();
    agency = await medplum.createResource<Organization>({
      resourceType: 'Organization',
      name: 'Example Home Care',
      identifier: [
        { system: EXAMPLE_CONFIG.provider.identifierSystem, value: '123456789' },
        { system: MISSOURI_CONFIG.provider.identifierSystem, value: '123123123' },
      ],
    });
    patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Robert', 'Lee'], family: 'Johnson' }],
      birthDate: '1950-04-02',
      telecom: [{ system: 'phone', use: 'mobile', value: '(573) 555-0101' }],
      identifier: [
        { system: EXAMPLE_CONFIG.client.identifierSystem, value: '0012345678' },
        { system: MO_DCN, value: '1234567' },
      ],
      address: [
        {
          use: 'home',
          line: ['12 Main St'],
          city: 'Providence',
          district: 'Cole',
          state: 'RI',
          postalCode: '02903',
        },
      ],
    });
    caregiver = await medplum.createResource<Practitioner>({
      resourceType: 'Practitioner',
      name: [{ given: ['Alice'], family: 'Caregiver' }],
      identifier: [
        { system: EXAMPLE_CONFIG.employee.identifierSystem, value: '123-45-6789' },
        { system: MO_FCSR, value: '99987' },
      ],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function clockEvent(code: 'clock-in' | 'clock-out', withGps = true): Promise<WithId<Location>> {
    return medplum.createResource<Location>({
      resourceType: 'Location',
      mode: 'instance',
      type: [{ coding: [{ system: EXAMPLE_CONFIG.visitEventSystem, code }] }],
      position: withGps ? { latitude: 41.8236, longitude: -71.4222 } : undefined,
    });
  }

  async function finishedVisit(options: { gps?: boolean } = {}): Promise<WithId<Encounter>> {
    const clockIn = await clockEvent('clock-in', options.gps ?? true);
    const clockOut = await clockEvent('clock-out', options.gps ?? true);
    const encounter = await medplum.createResource<Encounter>({
      resourceType: 'Encounter',
      status: 'finished',
      class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'HH' },
      type: [{ coding: [{ system: EXAMPLE_CONFIG.serviceCodeSystem, code: 'personal-care' }] }],
      subject: createReference(patient),
      participant: [{ individual: createReference(caregiver) }],
      serviceProvider: createReference(agency),
      period: { start: CLOCK_IN, end: CLOCK_OUT },
      location: [
        { location: createReference(clockIn), period: { start: CLOCK_IN, end: CLOCK_IN } },
        { location: createReference(clockOut), period: { start: CLOCK_OUT, end: CLOCK_OUT } },
      ],
    });
    for (const [code, status] of [
      ['bathing', 'completed'],
      ['laundry', 'cancelled'],
    ] as const) {
      await medplum.createResource({
        resourceType: 'Task',
        status,
        intent: 'order',
        code: { coding: [{ system: EXAMPLE_CONFIG.taskCodeSystem, code }] },
        encounter: createReference(encounter),
      });
    }
    return encounter;
  }

  async function sendAndFinish(
    encounter: Encounter,
    secrets: typeof httpSecrets | typeof playgroundSecrets = httpSecrets,
    config?: SandataConfig
  ): Promise<WithId<Task> | undefined> {
    let task = await submit(medplum, { bot, input: encounter, contentType, secrets }, config);
    for (let i = 0; i < 5 && task?.status === 'in-progress'; i++) {
      [task] = await check(medplum, { bot, input: encounter, contentType, secrets }, config);
    }
    return task;
  }

  describe('Over HTTP', () => {
    test('Sends employee and client, then the visit once both are accepted', async () => {
      const sent = fakeSandata();
      const encounter = await finishedVisit();

      // Send: posts the employee and client and stops, without waiting for Sandata
      const sentTask = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      expect(calls()).toEqual(['POST /employees/rest/api/v1.1', 'POST /clients/rest/api/v1.1']);
      expect(sentTask).toMatchObject({ status: 'in-progress', businessStatus: { text: 'awaiting-sandata' } });
      expect(output(sentTask, 'employees-transaction-uuid')).toBe('employees-uuid-1');
      expect(output(sentTask, 'next-check-at')).toBeDefined();
      expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({
        Authorization: `Basic ${Buffer.from('user:secret').toString('base64')}`,
        Account: '12345',
      });

      // Check: both accepted, so the visit is posted
      vi.mocked(fetch).mockClear();
      const [checked] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      expect(calls()).toEqual([
        'GET /employees/rest/api/v1.1/status?uuid=employees-uuid-1',
        'GET /clients/rest/api/v1.1/status?uuid=clients-uuid-1',
        'POST /visits/rest/api/v1.1',
      ]);
      expect(checked.status).toBe('in-progress');

      // Check again: the visit is accepted
      vi.mocked(fetch).mockClear();
      const [done] = await check(medplum, { bot, input: checked, contentType, secrets: httpSecrets });
      expect(calls()).toEqual(['GET /visits/rest/api/v1.1/status?uuid=visits-uuid-1']);
      expect(done).toMatchObject({ status: 'completed', businessStatus: { text: 'accepted' } });
      expect(done.focus?.reference).toBe(`Encounter/${encounter.id}`);
      expect(done.output?.find((o) => o.type.text === 'visits-request')?.valueAttachment?.contentType).toBe(
        'application/json'
      );

      expect(sent.employees[0]).toMatchObject({
        ProviderIdentification: { ProviderQualifier: 'MedicaidID', ProviderID: '123456789' },
        EmployeeQualifier: 'EmployeeSSN',
        EmployeeIdentifier: '000056789',
        EmployeeFirstName: 'Alice',
      });
      expect(sent.clients[0]).toMatchObject({
        ClientIdentifier: '0012345678',
        ClientMiddleInitial: 'L',
        ClientTimeZone: 'US/Eastern',
        ClientAddress: [{ ClientAddressLine1: '12 Main St', ClientZip: '029030000', ClientAddressIsPrimary: true }],
      });
      // The example configuration adds no extra fields
      expect(sent.clients[0]).not.toHaveProperty('ClientBirthDate');

      const visit = sent.visits[0];
      expect(visit).toMatchObject({
        VisitOtherID: encounter.id.replaceAll('-', ''),
        ClientID: '0012345678',
        EmployeeIdentifier: '000056789',
        PayerID: 'STATE_MEDICAID',
        ProcedureCode: 'T1019',
        AdjInDateTime: null,
        AdjOutDateTime: null,
        BillVisit: true,
        Tasks: [{ TaskID: '100', TaskRefused: false }],
      });
      expect(visit.Calls.map((c) => [c.CallAssignment, c.CallType, c.CallDateTime, c.CallLatitude])).toEqual([
        ['Time In', 'Mobile', '2026-11-23T15:02:13Z', 41.8236],
        ['Time Out', 'Mobile', '2026-11-23T16:58:40Z', 41.8236],
      ]);
      expect(visit.Calls[0].CallExternalID).toMatch(/^[a-f0-9]{16}$/);
      expect(visit.VisitChanges).toBeUndefined();
      expect(String(visit.SequenceID)).toMatch(/^\d{14}$/);
    });

    test('Keeps checking while Sandata is still processing, without resending', async () => {
      const sent = fakeSandata({ notReady: { employees: 2 } });
      const encounter = await finishedVisit();
      await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      const [first] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      expect(first.status).toBe('in-progress');
      expect(output(first, 'employees-status')).toBe('pending');
      expect(output(first, 'clients-status')).toBe('accepted');
      expect(output(first, 'check-count')).toBe('1');

      const done = await sendAndFinish(encounter);
      expect(done?.status).toBe('completed');
      expect(sent.employees).toHaveLength(1);
      expect(sent.clients).toHaveLength(1);
      expect(sent.visits).toHaveLength(1);
    });

    test('Sends a supervisor correction as an update with adjusted times and VisitChanges', async () => {
      const sent = fakeSandata();
      const encounter = await finishedVisit();
      const first = await sendAndFinish(encounter);
      const firstSequenceId = Number(output(first, 'visits-sequence-id'));

      // The caregiver stayed late but clocked out early; a supervisor corrects the end time
      const corrected = await medplum.updateResource<Encounter>({
        ...encounter,
        period: { start: CLOCK_IN, end: '2026-11-23T17:30:00.000Z' },
      });
      await medplum.createResource({
        resourceType: 'Provenance',
        target: [{ reference: `Encounter/${corrected.id}` }],
        recorded: '2026-11-24T14:05:00.000Z',
        agent: [{ who: { reference: 'Practitioner/supervisor', display: 'Dana O’Supervisor' } }],
        reason: [
          {
            coding: [{ system: EXAMPLE_CONFIG.reasonCodeSystem, code: '160' }],
            text: 'Caregiver clocked out before leaving',
          },
        ],
      });
      vi.mocked(fetch).mockClear();

      const task = await sendAndFinish(corrected);

      // Only the visit changed, so only the visit is resent
      expect(calls().filter((c) => c.startsWith('POST'))).toEqual(['POST /visits/rest/api/v1.1']);
      const visit = sent.visits[1];
      expect(visit.SequenceID).toBeGreaterThan(firstSequenceId);
      expect(visit.AdjInDateTime).toBeNull();
      expect(visit.AdjOutDateTime).toBe('2026-11-23T17:30:00Z');
      expect(visit.Calls[1].CallDateTime).toBe('2026-11-23T16:58:40Z');
      expect(visit.VisitChanges).toEqual([
        {
          SequenceID: visit.SequenceID,
          ChangeMadeBy: 'Dana OSupervisor',
          ChangeDateTime: '2026-11-24T14:05:00Z',
          ReasonCode: '160',
          ChangeReasonMemo: 'Caregiver clocked out before leaving',
        },
      ]);
      expect(task?.status).toBe('completed');
    });

    test('Refuses a manual visit that has no Provenance explaining it', async () => {
      fakeSandata();
      const encounter = await finishedVisit({ gps: false });

      const task = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(fetch).not.toHaveBeenCalled();
      expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
      expect(task?.statusReason?.text).toContain('no Provenance with a reason code');
    });

    test('Records a visit that Sandata rejects', async () => {
      fakeSandata({ rejections: { visits: 'Unknown Client' } });
      const encounter = await finishedVisit();

      const task = await sendAndFinish(encounter);

      expect(task).toMatchObject({
        status: 'failed',
        businessStatus: { text: 'visits-rejected' },
        statusReason: { text: 'visits: -100: Unknown Client' },
      });
    });

    test('Records records rejected by the POST itself', async () => {
      fakeSandata({ postFailures: { clients: 'ERROR: ClientZip is invalid' } });
      const encounter = await finishedVisit();

      // The employee is still pending, so the Task stays in progress until it is checked
      const sentTask = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      expect(sentTask).toMatchObject({
        status: 'in-progress',
        statusReason: { text: 'clients: ERROR: ClientZip is invalid' },
      });

      const [task] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'clients-rejected' } });
      expect(task?.statusReason?.text).toContain('ClientZip is invalid');
    });

    test('Resends only the fixed record after a rejection, and nothing if nothing changed', async () => {
      const sent = fakeSandata({ rejections: { clients: { code: '-1021', message: 'Client_ID Not Found' } } });
      const encounter = await finishedVisit();
      const rejected = await sendAndFinish(encounter);
      expect(rejected).toMatchObject({ status: 'failed', businessStatus: { text: 'clients-rejected' } });
      expect(sent.visits).toHaveLength(0);

      // Sending again without changes does nothing
      vi.mocked(fetch).mockClear();
      expect(await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets })).toMatchObject({
        id: rejected?.id,
        meta: { versionId: rejected?.meta?.versionId },
      });
      expect(fetch).not.toHaveBeenCalled();

      // Staff fix the Patient's Medicaid ID. The Encounter didn't change, but what Sandata would receive did.
      await medplum.updateResource<Patient>({
        ...patient,
        identifier: [{ system: EXAMPLE_CONFIG.client.identifierSystem, value: '0012345679' }],
      });
      fakeSandata();
      const fixed = await sendAndFinish(encounter);

      expect(calls().filter((c) => c.startsWith('POST'))).toEqual([
        'POST /clients/rest/api/v1.1',
        'POST /visits/rest/api/v1.1',
      ]);
      expect(fixed?.status).toBe('completed');
    });

    test('Ignores a duplicate SequenceID error for an employee another visit already sent', async () => {
      fakeSandata({ rejections: { employees: { code: '-709', message: 'Version number is duplicated' } } });
      const task = await sendAndFinish(await finishedVisit());
      expect(task?.status).toBe('completed');
    });

    test('Does nothing when a finished visit is sent again unchanged', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      const done = await sendAndFinish(encounter);
      vi.mocked(fetch).mockClear();

      await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(fetch).not.toHaveBeenCalled();
      const task = await medplum.readResource('Task', done?.id as string);
      expect(task.meta?.versionId).toBe(done?.meta?.versionId);
    });

    test('Ignores visits that are still in progress', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      expect(
        await submit(medplum, {
          bot,
          input: { ...encounter, status: 'in-progress' },
          contentType,
          secrets: httpSecrets,
        })
      ).toBe(undefined);
      expect(fetch).not.toHaveBeenCalled();
    });

    test('Flags a visit Sandata hasn’t processed in 24 hours', async () => {
      fakeSandata({ notReady: { employees: 1000 } });
      const encounter = await finishedVisit();
      await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 25 * 3600_000);
      const [task] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'not-processed' } });
      expect(task.statusReason?.text).toContain('employees employees-uuid-1');
    });

    test('On a schedule, checks only submissions that are due', async () => {
      fakeSandata();
      const due = await finishedVisit();
      const notDue = await finishedVisit();
      await submit(medplum, { bot, input: due, contentType, secrets: httpSecrets });
      await submit(medplum, { bot, input: notDue, contentType, secrets: httpSecrets });

      // Many waiting submissions, not due for a day, saved before the due one: they mustn't crowd it out
      for (let i = 0; i < 120; i++) {
        await medplum.createResource<Task>({
          resourceType: 'Task',
          status: 'on-hold',
          intent: 'order',
          code: {
            coding: [
              { system: 'https://example.com/fhir/CodeSystem/integration-task', code: 'sandata-evv-submission' },
            ],
          },
          focus: { reference: 'Encounter/waiting' },
          output: [{ type: { text: 'next-check-at' }, valueString: new Date(Date.now() + 86400_000).toISOString() }],
        });
      }

      // Six minutes later, only the first visit is due: the second was checked a minute ago
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 6 * 60_000);
      const notDueTask = await medplum.searchOne('Task', { focus: `Encounter/${notDue.id}` });
      await medplum.updateResource<Task>({
        ...(notDueTask as Task),
        output: [
          ...(notDueTask?.output ?? []).filter((o) => o.type.text !== 'next-check-at'),
          { type: { text: 'next-check-at' }, valueString: new Date(Date.now() + 60_000).toISOString() },
        ],
      });
      vi.mocked(fetch).mockClear();

      const checked = await check(medplum, { bot, input: undefined, contentType, secrets: httpSecrets });

      expect(checked.map((t) => t.focus?.reference)).toEqual([`Encounter/${due.id}`]);
      expect(output(checked[0], 'visits-status')).toBe('pending');
      expect(calls().every((c) => !c.includes(notDue.id))).toBe(true);

      // Just checked, so it isn't due again yet
      vi.mocked(fetch).mockClear();
      expect(await check(medplum, { bot, input: undefined, contentType, secrets: httpSecrets })).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    });

    test('Sends a cancellation of an accepted visit as an update, and flags one with no reason', async () => {
      const sent = fakeSandata();
      const encounter = await finishedVisit();
      await sendAndFinish(encounter);

      // Cancelled without saying why: an update to an accepted visit needs VisitChanges, so it isn't sent
      const cancelled = await medplum.updateResource<Encounter>({ ...encounter, status: 'cancelled' });
      const invalid = await submit(medplum, { bot, input: cancelled, contentType, secrets: httpSecrets });
      expect(invalid).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
      expect(invalid?.statusReason?.text).toContain('no Provenance with a reason code');
      expect(sent.visits).toHaveLength(1);

      // With a reason, it goes as an update that isn't billable
      await medplum.createResource({
        resourceType: 'Provenance',
        target: [{ reference: `Encounter/${cancelled.id}` }],
        recorded: '2026-11-24T09:00:00.000Z',
        agent: [{ who: { reference: 'Practitioner/supervisor', display: 'Dana Supervisor' } }],
        reason: [
          { coding: [{ system: EXAMPLE_CONFIG.reasonCodeSystem, code: '200' }], text: 'Visit entered by mistake' },
        ],
      });
      const done = await sendAndFinish(cancelled);
      expect(done?.status).toBe('completed');
      expect(sent.visits[1]).toMatchObject({ BillVisit: false, VisitChanges: [{ ReasonCode: '200' }] });
    });

    test('Resends a rejected visit after its client is fixed, even if the visit itself is unchanged', async () => {
      fakeSandata({ rejections: { visits: 'Client does not match' } });
      const encounter = await finishedVisit();
      expect((await sendAndFinish(encounter))?.businessStatus?.text).toBe('visits-rejected');

      await medplum.updateResource<Patient>({ ...patient, name: [{ given: ['Roberta'], family: 'Johnson' }] });
      fakeSandata();
      const done = await sendAndFinish(encounter);

      expect(calls().filter((c) => c.startsWith('POST'))).toEqual([
        'POST /clients/rest/api/v1.1',
        'POST /visits/rest/api/v1.1',
      ]);
      expect(done?.status).toBe('completed');
    });

    test('Recovers from invalid data without resending what Sandata already accepted', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      await sendAndFinish(encounter);

      const saved = await medplum.readResource('Patient', patient.id);
      await medplum.updateResource<Patient>({ ...saved, address: [] });
      expect(await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets })).toMatchObject({
        status: 'failed',
        businessStatus: { text: 'invalid' },
      });

      await medplum.updateResource<Patient>({
        ...(await medplum.readResource('Patient', patient.id)),
        address: saved.address,
      });
      vi.mocked(fetch).mockClear();
      const task = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(fetch).not.toHaveBeenCalled();
      expect(task).toMatchObject({ status: 'completed', businessStatus: { text: 'accepted' } });
    });

    test('Sends nothing if another run saved the Task first', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
      vi.mocked(fetch).mockClear();

      // Simulate a concurrent run: the version this run read is out of date by the time it saves
      vi.spyOn(medplum, 'updateResource').mockRejectedValueOnce(new OperationOutcomeError(preconditionFailed));
      const task = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(calls().filter((c) => c.startsWith('POST'))).toEqual([]);
      expect(task[0].status).toBe('in-progress');
    });
  });

  describe('Edge cases', () => {
    test('Keeps the transaction when another run saves the Task right after a POST', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      // The check claims the visit and posts it; then another run saves the Task before this run records the UUID
      const original = medplum.updateResource.bind(medplum);
      let updates = 0;
      vi.spyOn(medplum, 'updateResource').mockImplementation(async (resource, options) => {
        updates++;
        if (updates === 2) {
          throw new OperationOutcomeError(preconditionFailed);
        }
        return original(resource, options);
      });
      const [task] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(calls().filter((c) => c.startsWith('POST'))).toContain('POST /visits/rest/api/v1.1');
      expect(output(task, 'visits-transaction-uuid')).toBe('visits-uuid-1');
      expect(output(task, 'visits-status')).toBe('pending');
    });

    test('Resends a rejected update with VisitChanges after its client is fixed', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      await sendAndFinish(encounter);

      // A correction to the accepted visit is rejected
      const corrected = await medplum.updateResource<Encounter>({
        ...encounter,
        period: { start: CLOCK_IN, end: '2026-11-23T17:30:00.000Z' },
      });
      await medplum.createResource({
        resourceType: 'Provenance',
        target: [{ reference: `Encounter/${corrected.id}` }],
        recorded: '2026-11-24T14:05:00.000Z',
        agent: [{ who: { reference: 'Practitioner/supervisor', display: 'Dana Supervisor' } }],
        reason: [{ coding: [{ system: EXAMPLE_CONFIG.reasonCodeSystem, code: '160' }], text: 'Late clock-out' }],
      });
      fakeSandata({ rejections: { visits: 'Client does not match' } });
      expect((await sendAndFinish(corrected))?.businessStatus?.text).toBe('visits-rejected');

      // Fixing the client resends it, then the unchanged visit, still as an update
      await medplum.updateResource<Patient>({ ...patient, name: [{ given: ['Roberta'], family: 'Johnson' }] });
      const sent = fakeSandata();
      const done = await sendAndFinish(corrected);

      expect(done?.status).toBe('completed');
      expect(sent.visits[0].VisitChanges).toMatchObject([{ ReasonCode: '160' }]);
    });

    test('Fails the run, without marking the visit invalid, when Medplum can’t be read', async () => {
      fakeSandata();
      const encounter = await finishedVisit();
      vi.spyOn(medplum, 'readReference').mockRejectedValueOnce(new TypeError('fetch failed'));

      await expect(submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets })).rejects.toThrow(
        'fetch failed'
      );
      expect(await medplum.searchOne('Task', { focus: `Encounter/${encounter.id}` })).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    test('Flags a visit with no caregiver instead of failing the Bot', async () => {
      fakeSandata();
      const encounter = await medplum.updateResource<Encounter>({ ...(await finishedVisit()), participant: [] });

      const task = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });

      expect(fetch).not.toHaveBeenCalled();
      expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
      expect(task?.statusReason?.text).toContain('needs a serviceProvider (the agency) and a caregiver participant');
    });

    test('On a schedule, pushes back a submission whose visit can’t be read', async () => {
      fakeSandata();
      const broken = await medplum.createResource<Task>({
        resourceType: 'Task',
        status: 'in-progress',
        intent: 'order',
        code: {
          coding: [{ system: 'https://example.com/fhir/CodeSystem/integration-task', code: 'sandata-evv-submission' }],
        },
        focus: { reference: 'Encounter/deleted' },
      });

      await check(medplum, { bot, input: undefined, contentType, secrets: httpSecrets });

      const after = await medplum.readResource('Task', broken.id);
      expect(new Date(output(after, 'next-check-at') as string).getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    });
  });

  describe('Missouri configuration', () => {
    test('Pads IDs, adds Missouri fields, upper-cases codes, and sends clients first', async () => {
      const sent = fakeSandata();
      const encounter = await finishedVisit();

      const task = await sendAndFinish(encounter, httpSecrets, MISSOURI_CONFIG);

      expect(task?.status).toBe('completed');
      expect(calls()[0]).toBe('POST /clients/rest/api/v1.1');
      expect(sent.clients[0]).toMatchObject({
        ProviderIdentification: { ProviderQualifier: 'MedicaidID', ProviderID: '123123123' },
        ClientQualifier: 'ClientMedicaidID',
        ClientIdentifier: '01234567',
        ClientMedicaidID: '01234567',
        ClientBirthDate: '1950-04-02',
        ClientPhone: [{ ClientPhoneType: 'Mobile', ClientPhone: '5735550101' }],
        ClientCounty: 'Cole',
        MissingMedicaidID: false,
        ClientTimeZone: 'US/Central',
      });
      expect(sent.employees[0]).toMatchObject({
        EmployeeQualifier: 'EmployeeCustomID',
        EmployeeIdentifier: '00099987',
      });
      expect(sent.visits[0]).toMatchObject({
        ClientID: '01234567',
        EmployeeIdentifier: '00099987',
        PayerID: 'MODSS',
        PayerProgram: 'DSDS',
        ProcedureCode: 'S5120',
      });
    });

    test('Stops before sending when a required field is missing', async () => {
      fakeSandata();
      await medplum.updateResource<Patient>({ ...patient, birthDate: undefined });

      const task = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: httpSecrets },
        MISSOURI_CONFIG
      );

      expect(fetch).not.toHaveBeenCalled();
      expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
      expect(task?.statusReason?.text).toContain('Client field ClientBirthDate is required but empty');
    });

    test('Retries Client_ID Not Found later instead of failing', async () => {
      fakeSandata({ rejections: { clients: { code: '-1021', message: 'Client_ID Not Found' } } });
      const encounter = await finishedVisit();

      const task = await sendAndFinish(encounter, httpSecrets, MISSOURI_CONFIG);

      expect(task).toMatchObject({ status: 'on-hold', businessStatus: { text: 'retry-later' } });
      expect(task?.statusReason?.text).toBe('clients: -1021: Client_ID Not Found');
      const retryAt = new Date(output(task, 'next-check-at') as string).getTime();
      expect(retryAt - Date.now()).toBeGreaterThan(23 * 3600_000);

      // A day later, the state's member file has loaded
      fakeSandata();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 25 * 3600_000);
      const done = await sendAndFinish(encounter, httpSecrets, MISSOURI_CONFIG);
      expect(calls().filter((c) => c.startsWith('POST'))).toEqual([
        'POST /clients/rest/api/v1.1',
        'POST /visits/rest/api/v1.1',
      ]);
      expect(done?.status).toBe('completed');
    });
  });

  test('Stops retrying after the configured number of attempts', async () => {
    fakeSandata({ rejections: { clients: { code: '-1021', message: 'Client_ID Not Found' } } });
    const encounter = await finishedVisit();
    vi.useFakeTimers({ toFake: ['Date'] });
    let task = await sendAndFinish(encounter, httpSecrets, MISSOURI_CONFIG);
    for (let day = 1; day <= 2; day++) {
      expect(task?.status).toBe('on-hold');
      vi.setSystemTime(Date.now() + 25 * 3600_000);
      task = await sendAndFinish(encounter, httpSecrets, MISSOURI_CONFIG);
    }
    expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'clients-rejected' } });
  });

  describe('Playground', () => {
    test('Answers instantly, so one send finishes the visit', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const task = await submit(medplum, {
        bot,
        input: await finishedVisit(),
        contentType,
        secrets: playgroundSecrets,
      });
      expect(task).toMatchObject({ status: 'completed', businessStatus: { text: 'accepted' } });
      expect(fetch).not.toHaveBeenCalled();
    });

    test('Rejects a client that is not in the state member file, and retries it with Missouri', async () => {
      await medplum.updateResource<Patient>({
        ...patient,
        identifier: [{ system: MO_DCN, value: '99912345' }],
      });
      const task = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: playgroundSecrets },
        MISSOURI_CONFIG
      );
      expect(task).toMatchObject({ status: 'on-hold', statusReason: { text: 'clients: -1021: Client_ID Not Found' } });
    });

    test('Rejects an unknown caregiver on the visit', async () => {
      await medplum.updateResource<Practitioner>({
        ...caregiver,
        identifier: [{ system: MO_FCSR, value: '99900001' }],
      });
      const task = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: playgroundSecrets },
        MISSOURI_CONFIG
      );
      expect(task).toMatchObject({ status: 'failed', statusReason: { text: 'visits: -1031: Worker_ID Not Found' } });
    });

    test('Rejects lower case service codes unless the configuration upper-cases them', async () => {
      const lowerCase: SandataConfig = {
        ...EXAMPLE_CONFIG,
        services: { 'personal-care': { payerId: 'STATE_MEDICAID', payerProgram: 'PCS', procedureCode: 't1019' } },
      };
      const encounter = await finishedVisit();
      const rejected = await submit(
        medplum,
        { bot, input: encounter, contentType, secrets: playgroundSecrets },
        lowerCase
      );
      expect(rejected?.statusReason?.text).toBe('visits: -553: Error during retrieving service service_id entered');

      const accepted = await submit(
        medplum,
        { bot, input: encounter, contentType, secrets: playgroundSecrets },
        { ...lowerCase, uppercaseCodes: true }
      );
      expect(accepted?.status).toBe('completed');
    });

    test('With a delay, says not ready until Check is run later', async () => {
      const secrets = {
        ...playgroundSecrets,
        SANDATA_PLAYGROUND_DELAY_SECONDS: { name: 'SANDATA_PLAYGROUND_DELAY_SECONDS', valueString: '30' },
      };
      const encounter = await finishedVisit();
      const sentTask = await submit(medplum, { bot, input: encounter, contentType, secrets });
      expect(sentTask?.status).toBe('in-progress');

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31_000);
      const [afterCheck] = await check(medplum, { bot, input: encounter, contentType, secrets });
      expect(afterCheck.status).toBe('in-progress'); // the visit was just posted

      vi.setSystemTime(Date.now() + 31_000);
      const [done] = await check(medplum, { bot, input: encounter, contentType, secrets });
      expect(done.status).toBe('completed');
    });
  });

  test('Rejects an invalid configuration when it is loaded', () => {
    expect(() =>
      validateConfig({
        ...EXAMPLE_CONFIG,
        client: { ...EXAMPLE_CONFIG.client, transform: ['shout' as never], pattern: '([' },
        fields: { clients: { ClientBirthDate: { required: true } } },
      })
    ).toThrow(/unknown transform[\s\S]*invalid pattern[\s\S]*needs "value" or "from"/);
  });
});

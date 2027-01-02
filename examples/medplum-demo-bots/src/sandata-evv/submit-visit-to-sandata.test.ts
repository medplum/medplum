// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  ContentType,
  createReference,
  indexSearchParameterBundle,
  indexStructureDefinitionBundle,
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
const playgroundSecrets = { SANDATA_BASE_URL: { name: 'SANDATA_BASE_URL', valueString: 'playground' } };

const CLOCK_IN = '2026-11-23T15:02:13.482Z';
const CLOCK_OUT = '2026-11-23T16:58:40.105Z';
const MO_DCN = 'https://example.com/fhir/mo-dcn';
const MO_FCSR = 'https://example.com/fhir/mo-fcsr';

type RecordType = 'employees' | 'clients' | 'visits';

interface SentRecords {
  employees: SandataEmployee[];
  clients: SandataClient[];
  visits: SandataVisit[];
}

/**
 * A fake Sandata intake API over HTTP. POSTs are acknowledged with a UUID; status checks report success, or the
 * configured rejection.
 * @param rejections - Errors to return from the status check, by record type.
 * @returns The records received, by type.
 */
function fakeSandata(rejections: Partial<Record<RecordType, { code: string; message: string }>> = {}): SentRecords {
  const sent: SentRecords = { employees: [], clients: [], visits: [] };
  const notReady = 'The result for the input UUID is not ready yet. Please try again.';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const type = /intake\/(employees|clients|visits)\//.exec(url)?.[1] as RecordType;
      let body: object;
      if (init.method === 'POST') {
        sent[type].push(...(JSON.parse(init.body as string) as never[]));
        const uuid = `${type}-uuid-${sent[type].length}`;
        body = {
          id: uuid,
          status: 'SUCCESS',
          messageSummary: notReady,
          data: { uuid, reason: 'Transaction Received.' },
        };
      } else if (rejections[type]) {
        body = {
          status: 'SUCCESS',
          messageSummary: '[1] Records uploaded, please check errors/warnings and try again.',
          data: [{ ...sent[type].at(-1), ErrorCode: rejections[type].code, ErrorMessage: rejections[type].message }],
        };
      } else {
        body = { status: 'SUCCESS', messageSummary: 'All records updated successfully.' };
      }
      return { ok: true, status: 200, json: async () => body };
    })
  );
  return sent;
}

function calls(): string[] {
  return vi
    .mocked(fetch)
    .mock.calls.map(([url, init]) => `${init?.method} ${(url as string).replace(/^.*\/intake/, '')}`);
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
      identifier: [
        { system: EXAMPLE_CONFIG.provider.identifierSystem, value: '123456789' },
        { system: MISSOURI_CONFIG.provider.identifierSystem, value: '123123123' },
      ],
    });
    patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Robert', 'Lee'], family: 'Johnson' }],
      birthDate: '1950-04-02',
      telecom: [{ system: 'phone', use: 'mobile', value: '+1 (573) 555-0101' }],
      identifier: [
        { system: EXAMPLE_CONFIG.client.identifierSystem, value: '0012345678' },
        { system: MO_DCN, value: '1234567' },
      ],
      address: [
        { use: 'home', line: ['12 Main St'], city: 'Providence', district: 'Cole', state: 'RI', postalCode: '02903' },
      ],
    });
    caregiver = await medplum.createResource<Practitioner>({
      resourceType: 'Practitioner',
      name: [{ given: ['Alice'], family: 'Caregiver' }],
      identifier: [
        { system: EXAMPLE_CONFIG.employee.identifierSystem, value: '123-45-6789' },
        { system: MO_FCSR, value: '12345' },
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
    await medplum.createResource({
      resourceType: 'Task',
      status: 'completed',
      intent: 'order',
      code: { coding: [{ system: EXAMPLE_CONFIG.taskCodeSystem, code: 'bathing' }] },
      encounter: createReference(encounter),
    });
    return encounter;
  }

  async function correction(encounter: Encounter, code: string, target?: string): Promise<void> {
    await medplum.createResource({
      resourceType: 'Provenance',
      target: [{ reference: target ?? `Encounter/${encounter.id}` }],
      recorded: new Date().toISOString(),
      agent: [{ who: { reference: 'Practitioner/supervisor', display: 'Dana Supervisor' } }],
      reason: [{ coding: [{ system: EXAMPLE_CONFIG.reasonCodeSystem, code }], text: `Reason ${code}` }],
    });
  }

  async function sendAndCheck(
    encounter: Encounter,
    secrets: typeof httpSecrets | typeof playgroundSecrets = httpSecrets,
    config?: SandataConfig
  ): Promise<WithId<Task> | undefined> {
    let task = await submit(medplum, { bot, input: encounter, contentType, secrets }, config);
    for (let i = 0; i < 3 && task?.status === 'in-progress'; i++) {
      [task] = await check(medplum, { bot, input: encounter, contentType, secrets }, config);
    }
    return task;
  }

  test('Sends the client and employee, then the visit once both are accepted', async () => {
    const sent = fakeSandata();
    const encounter = await finishedVisit();

    const sentTask = await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
    expect(calls()).toEqual(['POST /clients/rest/api/v1.1', 'POST /employees/rest/api/v1.1']);
    expect(sentTask).toMatchObject({ status: 'in-progress', businessStatus: { text: 'awaiting-sandata' } });
    expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from('user:secret').toString('base64')}`,
      Account: '12345',
    });

    vi.mocked(fetch).mockClear();
    const [checked] = await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
    expect(calls()).toEqual([
      'GET /clients/rest/api/v1.1/status?uuid=clients-uuid-1',
      'GET /employees/rest/api/v1.1/status?uuid=employees-uuid-1',
      'POST /visits/rest/api/v1.1',
    ]);
    expect(checked.status).toBe('in-progress');

    const [done] = await check(medplum, { bot, input: checked, contentType, secrets: httpSecrets });
    expect(done).toMatchObject({ status: 'completed', businessStatus: { text: 'accepted' } });
    expect(done.output?.find((o) => o.type.text === 'visits-request')?.valueAttachment?.contentType).toBe(
      'application/json'
    );

    expect(sent.employees[0]).toMatchObject({
      ProviderIdentification: { ProviderQualifier: 'MedicaidID', ProviderID: '123456789' },
      EmployeeQualifier: 'EmployeeSSN',
      EmployeeIdentifier: '000056789',
      EmployeeSSN: '000056789',
      EmployeeOtherID: caregiver.id.replaceAll('-', ''),
    });
    expect(sent.clients[0]).toMatchObject({
      ClientIdentifier: '0012345678',
      ClientMiddleInitial: 'L',
      ClientAddress: [{ ClientAddressLine1: '12 Main St', ClientZip: '029030000' }],
    });
    expect(sent.clients[0]).not.toHaveProperty('ClientBirthDate');
    expect(sent.visits[0]).toMatchObject({
      ClientID: '0012345678',
      ProcedureCode: 'T1019',
      AdjInDateTime: null,
      AdjOutDateTime: null,
      BillVisit: true,
      VisitCancelledIndicator: false,
      Tasks: [{ TaskID: '100', TaskRefused: false }],
    });
    expect(sent.visits[0].Calls.map((c) => [c.CallAssignment, c.CallType, c.CallDateTime])).toEqual([
      ['Time In', 'Mobile', '2026-11-23T15:02:13Z'],
      ['Time Out', 'Mobile', '2026-11-23T16:58:40Z'],
    ]);
    expect(sent.visits[0].VisitChanges).toBeUndefined();
  });

  test('Sends a correction to an accepted visit as an update, with only the new reason', async () => {
    const sent = fakeSandata();
    const encounter = await finishedVisit();
    vi.useFakeTimers({ toFake: ['Date'] });
    await sendAndCheck(encounter);

    vi.setSystemTime(Date.now() + 60_000);
    const corrected = await medplum.updateResource<Encounter>({
      ...encounter,
      period: { start: CLOCK_IN, end: '2026-11-23T17:30:00.000Z' },
    });
    // Recorded against the new version, as the home care visit docs show
    await correction(corrected, '160', `Encounter/${corrected.id}/_history/${corrected.meta?.versionId}`);
    const task = await sendAndCheck(corrected);

    expect(task?.status).toBe('completed');
    const update = sent.visits[1];
    expect(update.SequenceID).toBeGreaterThan(sent.visits[0].SequenceID);
    expect(update.AdjOutDateTime).toBe('2026-11-23T17:30:00Z');
    expect(update.VisitChanges).toEqual([
      expect.objectContaining({ SequenceID: update.SequenceID, ChangeMadeBy: 'Dana Supervisor', ReasonCode: '160' }),
    ]);

    // A later change needs its own reason: the earlier one doesn't count again
    vi.setSystemTime(Date.now() + 60_000);
    const cancelled = await medplum.updateResource<Encounter>({ ...corrected, status: 'cancelled' });
    const unexplained = await submit(medplum, { bot, input: cancelled, contentType, secrets: httpSecrets });
    expect(unexplained).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
    expect(unexplained?.statusReason?.text).toContain('changed after Sandata accepted it');
  });

  test('Sends a cancelled accepted visit as not billable, and ignores one never sent', async () => {
    const sent = fakeSandata();
    const neverSent = await finishedVisit();
    const voided = await medplum.updateResource<Encounter>({ ...neverSent, status: 'cancelled' });
    expect(await submit(medplum, { bot, input: voided, contentType, secrets: httpSecrets })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    const encounter = await finishedVisit();
    vi.useFakeTimers({ toFake: ['Date'] });
    await sendAndCheck(encounter);
    vi.setSystemTime(Date.now() + 60_000);
    const cancelled = await medplum.updateResource<Encounter>({ ...encounter, status: 'cancelled' });
    await correction(cancelled, '200');
    expect((await sendAndCheck(cancelled))?.status).toBe('completed');
    expect(sent.visits[1]).toMatchObject({ BillVisit: false, VisitCancelledIndicator: false });
  });

  test('Does not send a visit cancelled while it waited for its client and employee', async () => {
    const sent = fakeSandata();
    const encounter = await finishedVisit();
    await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
    const cancelled = await medplum.updateResource<Encounter>({ ...encounter, status: 'cancelled' });

    const [task] = await check(medplum, { bot, input: cancelled, contentType, secrets: httpSecrets });

    expect(task).toMatchObject({ status: 'cancelled', businessStatus: { text: 'not-sent' } });
    expect(sent.visits).toHaveLength(0);
  });

  test('Keeps an acceptance when the visit is sent again while Sandata was still processing it', async () => {
    const sent = fakeSandata();
    const encounter = await finishedVisit();
    vi.useFakeTimers({ toFake: ['Date'] });
    await submit(medplum, { bot, input: encounter, contentType, secrets: httpSecrets });
    await check(medplum, { bot, input: encounter, contentType, secrets: httpSecrets }); // visit posted, pending

    // Corrected before anyone checked on the visit: it is resent as an update to the accepted version
    vi.setSystemTime(Date.now() + 60_000);
    const corrected = await medplum.updateResource<Encounter>({
      ...encounter,
      period: { start: CLOCK_IN, end: '2026-11-23T17:30:00.000Z' },
    });
    await correction(corrected, '160');
    expect((await sendAndCheck(corrected))?.status).toBe('completed');
    expect(sent.visits[1].VisitChanges).toEqual([expect.objectContaining({ ReasonCode: '160' })]);
  });

  test('Refuses a visit with problems, listing every one', async () => {
    fakeSandata();
    await medplum.updateResource<Patient>({ ...patient, name: [{ family: 'Johnson' }], address: [] });

    const task = await submit(medplum, {
      bot,
      input: await finishedVisit({ gps: false }),
      contentType,
      secrets: httpSecrets,
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(task).toMatchObject({ status: 'failed', businessStatus: { text: 'invalid' } });
    expect(task?.statusReason?.text).toContain('needs a first and last name');
    expect(task?.statusReason?.text).toContain('needs a complete address');
  });

  test('Refuses a manual visit that no Provenance explains', async () => {
    fakeSandata();
    const task = await submit(medplum, {
      bot,
      input: await finishedVisit({ gps: false }),
      contentType,
      secrets: httpSecrets,
    });
    expect(task?.statusReason?.text).toContain('has manual or corrected times');
  });

  test('Records a record Sandata rejects, and resends after a fix', async () => {
    fakeSandata({ visits: { code: '-1031', message: 'Worker_ID Not Found' } });
    const encounter = await finishedVisit();
    expect(await sendAndCheck(encounter)).toMatchObject({
      status: 'failed',
      businessStatus: { text: 'visits-rejected' },
      statusReason: { text: 'visits: -1031: Worker_ID Not Found' },
    });

    fakeSandata();
    expect((await sendAndCheck(encounter))?.status).toBe('completed');
  });

  test('Checks every submission in progress when run with no input', async () => {
    fakeSandata();
    const first = await finishedVisit();
    const second = await finishedVisit();
    await submit(medplum, { bot, input: first, contentType, secrets: httpSecrets });
    await submit(medplum, { bot, input: second, contentType, secrets: httpSecrets });

    const checked = await check(medplum, { bot, input: undefined, contentType, secrets: httpSecrets });

    expect(checked.map((t) => t.focus?.reference).sort()).toEqual(
      [`Encounter/${first.id}`, `Encounter/${second.id}`].sort()
    );
    expect(checked.every((t) => output(t, 'visits-status') === 'pending')).toBe(true);
  });

  test('Reads clock events contained in the Encounter', async () => {
    const sent = fakeSandata();
    const { id: _id, meta: _meta, ...base } = await finishedVisit();
    const event = (id: string, code: string): Location => ({
      resourceType: 'Location',
      id,
      type: [{ coding: [{ system: EXAMPLE_CONFIG.visitEventSystem, code }] }],
      position: { latitude: 1, longitude: 2 },
    });
    const encounter = await medplum.createResource<Encounter>({
      ...base,
      contained: [event('in', 'clock-in'), event('out', 'clock-out')],
      location: [
        { location: { reference: '#in' }, period: { start: CLOCK_IN, end: CLOCK_IN } },
        { location: { reference: '#out' }, period: { start: CLOCK_OUT, end: CLOCK_OUT } },
      ],
    });

    expect((await sendAndCheck(encounter))?.status).toBe('completed');
    expect(sent.visits[0].Calls).toHaveLength(2);
  });

  describe('Missouri configuration', () => {
    test('Pads IDs, adds Missouri fields, and upper-cases codes', async () => {
      const sent = fakeSandata();
      expect((await sendAndCheck(await finishedVisit(), httpSecrets, MISSOURI_CONFIG))?.status).toBe('completed');

      expect(sent.clients[0]).toMatchObject({
        ProviderIdentification: { ProviderQualifier: 'MedicaidID', ProviderID: '123123123' },
        ClientQualifier: 'ClientMedicaidID',
        ClientIdentifier: '01234567',
        ClientBirthDate: '1950-04-02',
        ClientPhone: [{ ClientPhoneType: 'Mobile', ClientPhone: '5735550101' }],
        ClientAddress: [{ ClientCounty: 'Cole' }],
        MissingMedicaidID: false,
        ClientTimeZone: 'US/Central',
      });
      expect(sent.employees[0]).toMatchObject({
        EmployeeQualifier: 'EmployeeCustomID',
        EmployeeIdentifier: '00012345',
      });
      expect(sent.employees[0]).not.toHaveProperty('EmployeeSSN');
      expect(sent.visits[0]).toMatchObject({ PayerID: 'MODSS', PayerProgram: 'DSDS', ProcedureCode: 'S5120' });
    });

    test('Stops before sending when the birth date is missing', async () => {
      fakeSandata();
      await medplum.updateResource<Patient>({ ...patient, birthDate: undefined });

      const task = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: httpSecrets },
        MISSOURI_CONFIG
      );

      expect(fetch).not.toHaveBeenCalled();
      expect(task?.statusReason?.text).toContain('needs a birth date');
    });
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

    test('Rejects a client not in the state member file, and an unknown caregiver', async () => {
      const saved = await medplum.readResource('Patient', patient.id);
      await medplum.updateResource<Patient>({ ...saved, identifier: [{ system: MO_DCN, value: '99912345' }] });
      const client = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: playgroundSecrets },
        MISSOURI_CONFIG
      );
      expect(client).toMatchObject({ status: 'failed', statusReason: { text: 'clients: -1021: Client_ID Not Found' } });

      await medplum.updateResource<Patient>({
        ...(await medplum.readResource('Patient', patient.id)),
        identifier: saved.identifier,
      });
      await medplum.updateResource<Practitioner>({
        ...caregiver,
        identifier: [{ system: MO_FCSR, value: '99900001' }],
      });
      const worker = await submit(
        medplum,
        { bot, input: await finishedVisit(), contentType, secrets: playgroundSecrets },
        MISSOURI_CONFIG
      );
      expect(worker).toMatchObject({ status: 'failed', statusReason: { text: 'visits: -1031: Worker_ID Not Found' } });
    });

    test('With a delay, waits for Check', async () => {
      const secrets = {
        ...playgroundSecrets,
        SANDATA_PLAYGROUND_DELAY_SECONDS: { name: 'SANDATA_PLAYGROUND_DELAY_SECONDS', valueString: '30' },
      };
      const encounter = await finishedVisit();
      expect((await submit(medplum, { bot, input: encounter, contentType, secrets }))?.status).toBe('in-progress');

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 31_000);
      await check(medplum, { bot, input: encounter, contentType, secrets }); // client and employee accepted, visit sent
      vi.setSystemTime(Date.now() + 31_000);
      const [done] = await check(medplum, { bot, input: encounter, contentType, secrets });
      expect(done.status).toBe('completed');
    });
  });
});

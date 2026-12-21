// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString } from '@medplum/core';
import type { BotEvent, MedplumClient, WithId } from '@medplum/core';
import type {
  Attachment,
  Encounter,
  Location,
  Patient,
  Practitioner,
  Reference,
  Task,
  TaskOutput,
} from '@medplum/fhirtypes';
import { checkStatus, createHttpTransport, formatError, postRecords } from './sandata-api';
import type { SandataError, SandataRecordType, SandataTransport } from './sandata-api';
import { buildRecords, SandataValidationError, toSequenceId } from './sandata-evv';
import type { SandataConfig, SandataRecords, VisitContext } from './sandata-evv';
import { createPlaygroundTransport } from './sandata-playground';

/*
 * The submission flow shared by the two Bots.
 *
 * Sandata answers a POST with a transaction UUID only; whether the records were accepted comes from a separate status
 * call later. Sandata also rejects a visit whose client or employee it doesn't have yet. So:
 *   - sendVisit (the Send Bot) posts the client and employee records and saves their UUIDs on a tracking Task.
 *   - checkVisit (the Check Bot) asks Sandata about those UUIDs, posts the visit once both are accepted, and marks the
 *     Task completed when the visit is accepted, or failed when Sandata rejects a record.
 * Neither waits inside a run. With the playground, which answers instantly, they check right after each POST, so one
 * Send finishes a visit.
 *
 * The tracking Task (code sandata-evv-submission, focus = the Encounter) keeps, for each record type, the status
 * (pending, accepted, or rejected), Sandata's transaction UUID, the last SequenceID sent, any errors, and the latest
 * request and response as attachments.
 */

export const SUBMISSION_IDENTIFIER_SYSTEM = 'https://example.com/fhir/sandata-visit-submission';
export const SUBMISSION_TASK_CODE = {
  system: 'https://example.com/fhir/CodeSystem/integration-task',
  code: 'sandata-evv-submission',
  display: 'Sandata EVV submission',
};

const RECORD_TYPES: readonly SandataRecordType[] = ['clients', 'employees', 'visits'];
/** Sandata's error code for a record whose SequenceID it already has. */
const DUPLICATE_SEQUENCE_ERROR = '-709';
const VOIDED = ['cancelled', 'entered-in-error'];

export interface RunOptions {
  readonly config: SandataConfig;
  readonly transport: SandataTransport;
  /** Check each transaction right after posting it. Only for the playground, which answers instantly. */
  readonly checkImmediately?: boolean;
}

/**
 * Chooses the Sandata transport from the Bot secrets: the playground if SANDATA_BASE_URL is "playground", otherwise
 * Sandata's REST API.
 * @param secrets - The Bot secrets.
 * @returns The transport, and whether it is the playground.
 */
export function getTransport(secrets: BotEvent['secrets']): { transport: SandataTransport; playground: boolean } {
  const read = (name: string): string => {
    const value = secrets[name]?.valueString;
    if (!value) {
      throw new Error(`Missing Bot secret ${name}`);
    }
    return value;
  };
  const baseUrl = read('SANDATA_BASE_URL').replace(/\/$/, '');
  if (baseUrl === 'playground') {
    const delaySeconds = Number(secrets['SANDATA_PLAYGROUND_DELAY_SECONDS']?.valueString ?? 0);
    return { transport: createPlaygroundTransport({ delaySeconds }), playground: true };
  }
  const credentials = {
    baseUrl,
    username: read('SANDATA_USERNAME'),
    password: read('SANDATA_PASSWORD'),
    account: read('SANDATA_ACCOUNT'),
  };
  return { transport: createHttpTransport(credentials), playground: false };
}

/**
 * Finds the tracking Task for an Encounter.
 * @param medplum - The Medplum client.
 * @param encounter - The Encounter.
 * @returns The Task, if the visit was ever submitted.
 */
export async function findSubmission(
  medplum: MedplumClient,
  encounter: WithId<Encounter>
): Promise<WithId<Task> | undefined> {
  return medplum.searchOne('Task', { identifier: `${SUBMISSION_IDENTIFIER_SYSTEM}|${getReferenceString(encounter)}` });
}

/**
 * Starts (or restarts) a visit's submission: validates the whole visit, then posts its client and employee records.
 * The visit itself is posted by checkVisit once both are accepted.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param options - The configuration and transport.
 * @returns The tracking Task, or undefined if there's nothing to send.
 */
export async function sendVisit(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  options: RunOptions
): Promise<WithId<Task> | undefined> {
  if (encounter.status !== 'finished' && !VOIDED.includes(encounter.status)) {
    return undefined;
  }
  const tracker = new Tracker(await findSubmission(medplum, encounter), encounter);
  // Find out what happened to a visit still in flight before replacing it, so an acceptance isn't lost
  if (tracker.get('visits', 'status') === 'pending') {
    await check(medplum, tracker, 'visits', options);
  }
  // A visit voided before it was ever sent has nothing to report
  if (VOIDED.includes(encounter.status) && !tracker.get('visits', 'sequence-id')) {
    return tracker.task?.status === 'in-progress' ? notSent(medplum, tracker) : tracker.task;
  }

  let records: SandataRecords;
  try {
    records = await buildVisit(medplum, encounter, options.config, tracker);
  } catch (err) {
    if (err instanceof SandataValidationError) {
      // Missing identifiers, unmapped codes, unexplained changes: nothing is sent. Fix the data and send again.
      return tracker.save(medplum, 'failed', 'invalid', [err.message]);
    }
    throw err;
  }

  // The visit waits for its client and employee
  tracker.reset('visits');
  for (const type of ['clients', 'employees'] as const) {
    await post(medplum, tracker, type, records[type], options);
  }
  await tracker.save(medplum, 'in-progress', 'awaiting-sandata');
  return options.checkImmediately ? checkVisit(medplum, encounter, options) : tracker.task;
}

/**
 * Advances a visit's submission: asks Sandata about pending transactions, posts the visit once its client and
 * employee are accepted, and records the outcome.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param options - The configuration and transport.
 * @returns The tracking Task, or undefined if the visit was never submitted.
 */
export async function checkVisit(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  options: RunOptions
): Promise<WithId<Task> | undefined> {
  const tracker = new Tracker(await findSubmission(medplum, encounter), encounter);
  if (tracker.task?.status !== 'in-progress') {
    return tracker.task;
  }

  for (const type of RECORD_TYPES) {
    if (tracker.get(type, 'status') === 'pending') {
      await check(medplum, tracker, type, options);
    }
  }

  const accepted = (type: SandataRecordType): boolean => tracker.get(type, 'status') === 'accepted';
  if (accepted('clients') && accepted('employees') && !tracker.get('visits', 'status')) {
    // Voided while waiting for its client and employee: don't send it
    if (VOIDED.includes(encounter.status) && !tracker.get('visits', 'sequence-id')) {
      return notSent(medplum, tracker);
    }
    try {
      const records = await buildVisit(medplum, encounter, options.config, tracker);
      await post(medplum, tracker, 'visits', records.visits, options);
    } catch (err) {
      if (err instanceof SandataValidationError) {
        return tracker.save(medplum, 'failed', 'invalid', [err.message]);
      }
      throw err;
    }
  }

  const rejected = RECORD_TYPES.filter((type) => tracker.get(type, 'status') === 'rejected');
  if (rejected.length > 0) {
    const reasons = rejected.map((type) => `${type}: ${tracker.get(type, 'errors')}`);
    return tracker.save(medplum, 'failed', `${rejected[0]}-rejected`, reasons);
  }
  if (accepted('visits')) {
    return tracker.save(medplum, 'completed', 'accepted');
  }
  return tracker.save(medplum, 'in-progress', 'awaiting-sandata');
}

/**
 * Closes the submission of a visit that was cancelled before it was ever sent to Sandata.
 * @param medplum - The Medplum client.
 * @param tracker - The tracking Task's outputs.
 * @returns The tracking Task.
 */
function notSent(medplum: MedplumClient, tracker: Tracker): Promise<WithId<Task>> {
  return tracker.save(medplum, 'cancelled', 'not-sent', ['The visit was cancelled before it was sent to Sandata']);
}

/**
 * Loads the visit and builds its records, with SequenceIDs higher than any sent before.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param config - The Sandata configuration.
 * @param tracker - The tracking Task's outputs.
 * @returns The records.
 */
async function buildVisit(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  config: SandataConfig,
  tracker: Tracker
): Promise<SandataRecords> {
  const now = new Date();
  const sequenceId = (type: SandataRecordType): number =>
    toSequenceId(now, Number(tracker.get(type, 'sequence-id')) || undefined);
  return buildRecords(config, await loadVisit(medplum, encounter), {
    sequenceIds: { clients: sequenceId('clients'), employees: sequenceId('employees'), visits: sequenceId('visits') },
    acceptedAt: tracker.get('visits', 'accepted-at'),
  });
}

async function post(
  medplum: MedplumClient,
  tracker: Tracker,
  type: SandataRecordType,
  record: SandataRecords[SandataRecordType],
  options: RunOptions
): Promise<void> {
  const { response, outcome } = await postRecords(options.transport, type, [record]);
  tracker.reset(type);
  tracker.set(type, 'status', 'pending');
  tracker.set(type, 'transaction-uuid', outcome.uuid);
  tracker.set(type, 'sequence-id', String(record.SequenceID));
  tracker.set(type, 'sent-at', new Date().toISOString());
  if (outcome.state === 'done') {
    recordOutcome(tracker, type, outcome.errors); // Rejected while validating the POST itself
  }
  tracker.setAttachment(type, 'request', await saveJson(medplum, tracker.encounter, type, 'request', [record]));
  tracker.setAttachment(type, 'response', await saveJson(medplum, tracker.encounter, type, 'response', response));
  if (outcome.state === 'pending' && options.checkImmediately) {
    await check(medplum, tracker, type, options);
  }
}

async function check(
  medplum: MedplumClient,
  tracker: Tracker,
  type: SandataRecordType,
  options: RunOptions
): Promise<void> {
  const { response, outcome } = await checkStatus(options.transport, type, tracker.get(type, 'transaction-uuid') ?? '');
  if (outcome.state === 'done') {
    recordOutcome(tracker, type, outcome.errors);
    tracker.setAttachment(type, 'response', await saveJson(medplum, tracker.encounter, type, 'response', response));
  }
}

function recordOutcome(tracker: Tracker, type: SandataRecordType, outcomeErrors: SandataError[]): void {
  // A client or employee that another visit sent in the same second is a duplicate of the same person
  const errors = outcomeErrors.filter((e) => type === 'visits' || e.code !== DUPLICATE_SEQUENCE_ERROR);
  tracker.set(type, 'status', errors.length > 0 ? 'rejected' : 'accepted');
  if (type === 'visits' && errors.length === 0) {
    // Later changes are updates to this version: they need a reason recorded after it was sent
    tracker.set('visits', 'accepted-at', tracker.get('visits', 'sent-at') ?? new Date().toISOString());
  }
  if (errors.length > 0) {
    tracker.set(type, 'errors', errors.map(formatError).join('\n'));
  }
}

/**
 * Stores a copy of what was sent or received. It contains identifiers and dates of birth (and in some states masked
 * Social Security numbers), so it is tied to the patient with a security context, which AccessPolicies can restrict.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param type - The record type.
 * @param kind - "request" or "response".
 * @param content - The JSON content.
 * @returns The attachment.
 */
async function saveJson(
  medplum: MedplumClient,
  encounter: Encounter,
  type: SandataRecordType,
  kind: 'request' | 'response',
  content: unknown
): Promise<Attachment> {
  return medplum.createAttachment({
    data: JSON.stringify(content, null, 2),
    contentType: 'application/json',
    filename: `${type}-${kind}.json`,
    securityContext: encounter.subject,
  });
}

/**
 * Loads everything about a visit that the Sandata records are built from.
 * @param medplum - The Medplum client.
 * @param encounter - The Encounter.
 * @returns The visit context.
 */
export async function loadVisit(medplum: MedplumClient, encounter: WithId<Encounter>): Promise<VisitContext> {
  const caregiverRef = encounter.participant?.[0]?.individual;
  if (!encounter.serviceProvider || !caregiverRef?.reference?.startsWith('Practitioner/')) {
    throw new SandataValidationError(
      `Encounter/${encounter.id} needs a serviceProvider (the agency) and a caregiver participant`
    );
  }
  // Corrections may target the Encounter or a specific version of it
  const history = await medplum.readHistory('Encounter', encounter.id);
  const targets = [
    getReferenceString(encounter),
    ...(history.entry ?? []).map((e) => `${getReferenceString(encounter)}/_history/${e.resource?.meta?.versionId}`),
  ];
  const [agency, patient, caregiver, tasks, corrections, locations] = await Promise.all([
    medplum.readReference(encounter.serviceProvider),
    medplum.readReference(encounter.subject as Reference<Patient>),
    medplum.readReference(caregiverRef as Reference<Practitioner>),
    medplum.searchResources('Task', { encounter: getReferenceString(encounter), _count: 100 }),
    medplum.searchResources('Provenance', { target: targets.join(','), _sort: 'recorded', _count: 100 }),
    Promise.all((encounter.location ?? []).map((l) => readLocation(medplum, encounter, l.location))),
  ]);
  return { encounter, agency, patient, caregiver, locations, tasks, corrections };
}

/**
 * Reads a Location, which may be contained in the Encounter.
 * @param medplum - The Medplum client.
 * @param encounter - The Encounter.
 * @param ref - The Location reference.
 * @returns The Location.
 */
async function readLocation(medplum: MedplumClient, encounter: Encounter, ref: Reference<Location>): Promise<Location> {
  if (ref.reference?.startsWith('#')) {
    const contained = encounter.contained?.find((r) => r.resourceType === 'Location' && `#${r.id}` === ref.reference);
    if (!contained) {
      throw new SandataValidationError(`Encounter/${encounter.id} references a missing contained ${ref.reference}`);
    }
    return contained as Location;
  }
  return medplum.readReference(ref);
}

/** The tracking Task's outputs, read and written by name. */
class Tracker {
  private readonly outputs = new Map<string, TaskOutput>();

  constructor(
    public task: WithId<Task> | undefined,
    readonly encounter: WithId<Encounter>
  ) {
    for (const output of task?.output ?? []) {
      this.outputs.set(output.type.text as string, output);
    }
  }

  get(type: SandataRecordType, name: string): string | undefined {
    return this.outputs.get(`${type}-${name}`)?.valueString;
  }

  set(type: SandataRecordType, name: string, value: string): void {
    this.outputs.set(`${type}-${name}`, { type: { text: `${type}-${name}` }, valueString: value });
  }

  setAttachment(type: SandataRecordType, kind: 'request' | 'response', attachment: Attachment): void {
    this.outputs.set(`${type}-${kind}`, { type: { text: `${type}-${kind}` }, valueAttachment: attachment });
  }

  /**
   * Clears a record type's status before it is sent again. Keeps its last SequenceID and acceptance time.
   * @param type - The record type.
   */
  reset(type: SandataRecordType): void {
    for (const name of ['status', 'transaction-uuid', 'errors']) {
      this.outputs.delete(`${type}-${name}`);
    }
  }

  async save(
    medplum: MedplumClient,
    status: Task['status'],
    businessStatus: string,
    reasons: string[] = []
  ): Promise<WithId<Task>> {
    const identifier = { system: SUBMISSION_IDENTIFIER_SYSTEM, value: getReferenceString(this.encounter) };
    const task: Task = {
      ...this.task,
      resourceType: 'Task',
      identifier: [identifier],
      status,
      intent: 'order',
      code: { coding: [SUBMISSION_TASK_CODE], text: SUBMISSION_TASK_CODE.display },
      focus: createReference(this.encounter),
      for: this.encounter.subject,
      businessStatus: { text: businessStatus },
      statusReason: reasons.length > 0 ? { text: reasons.join('\n') } : undefined,
      lastModified: new Date().toISOString(),
      output: [...this.outputs.values()],
    };
    this.task = this.task
      ? await medplum.updateResource({ ...task, id: this.task.id })
      : await medplum.createResourceIfNoneExist(task, `identifier=${identifier.system}|${identifier.value}`);
    return this.task;
  }
}

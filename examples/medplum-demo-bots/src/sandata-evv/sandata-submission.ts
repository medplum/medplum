// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString, getStatus, isOperationOutcome } from '@medplum/core';
import type { BotEvent, MedplumClient, WithId, OperationOutcomeError } from '@medplum/core';
import type { Attachment, Encounter, Patient, Practitioner, Reference, Task, TaskOutput } from '@medplum/fhirtypes';
import { checkStatus, createHttpTransport, formatError, postRecords } from './sandata-api';
import type { SandataError, SandataRecordType, SandataTransport } from './sandata-api';
import { buildRecords, fingerprint, SandataValidationError, toSequenceId } from './sandata-evv';
import type { SandataConfig, SandataRecords, VisitContext } from './sandata-evv';
import { createPlaygroundTransport } from './sandata-playground';

/*
 * The submission state machine shared by the two Bots.
 *
 * Each visit has one tracking Task (code sandata-evv-submission, focus = the Encounter). For each record type it keeps,
 * in Task.output: the status (pending, accepted, rejected, or retry), Sandata's transaction UUID, the last SequenceID
 * sent, a fingerprint of the content sent, and the latest request and response as attachments.
 *
 * A run never waits for Sandata. It does what it can right now and saves the Task after every POST, so a run that is
 * cut off (Bots time out after 10 seconds by default) never loses track of a transaction:
 *   - "send" runs (submit-visit-to-sandata, when a visit finishes or changes) POST whatever has changed.
 *   - "check" runs (check-sandata-submissions, on a schedule or from a button) ask Sandata about pending
 *     transactions, then POST the next record: the visit is only sent after its client and employee are accepted,
 *     because Sandata rejects visits for clients or employees it doesn't have.
 *
 * What to resend is decided by fingerprint, not by which resource was edited: a record is resent when what Sandata
 * would receive has changed, whether the change was to the Encounter, the Patient, the Practitioner, a correction, or
 * the configuration. "Done" is decided only by Sandata's answers.
 */

export const SUBMISSION_IDENTIFIER_SYSTEM = 'https://example.com/fhir/sandata-visit-submission';
export const SUBMISSION_TASK_CODE = {
  system: 'https://example.com/fhir/CodeSystem/integration-task',
  code: 'sandata-evv-submission',
  display: 'Sandata EVV submission',
};

const RECORD_TYPES: readonly SandataRecordType[] = ['employees', 'clients', 'visits'];
/** Sandata's error code for a record whose SequenceID it already has. */
const DUPLICATE_SEQUENCE_ERROR = '-709';
/** Minutes between status checks while Sandata is still processing: 5, 10, 20, 40, then hourly. */
const BACKOFF_MINUTES = [5, 10, 20, 40, 60];
/** Sandata processes queued data within 24 hours. After that, a person should look. */
const GIVE_UP_MS = 24 * 3600_000;
/** A record claimed by a run that didn't record its POST within this long is sent again. */
const SENDING_TIMEOUT_MS = 2 * 60_000;
/** How many times a record is sent, in all, while it gets retryable errors. */
const DEFAULT_RETRY_ATTEMPTS = 3;

type RecordStatus = 'sending' | 'pending' | 'accepted' | 'rejected' | 'retry';

/** Another run saved the tracking Task since this run read it. */
class ConcurrentRunError extends Error {}

export interface RunOptions {
  readonly config: SandataConfig;
  readonly transport: SandataTransport;
  /** Check a transaction right after posting it. Only for the playground, which answers instantly. */
  readonly checkImmediately?: boolean;
  readonly now?: Date;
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
  encounter: Reference<Encounter> | WithId<Encounter>
): Promise<WithId<Task> | undefined> {
  const reference = 'resourceType' in encounter ? getReferenceString(encounter) : (encounter.reference as string);
  return medplum.searchOne('Task', { identifier: `${SUBMISSION_IDENTIFIER_SYSTEM}|${reference}` });
}

/**
 * Advances a visit's submission as far as possible without waiting.
 * @param medplum - The Medplum client.
 * @param encounter - The visit.
 * @param mode - "send" when the visit was created or changed; "check" to ask Sandata about pending transactions.
 * @param options - The configuration and transport.
 * @returns The tracking Task, or undefined if the visit isn't finished.
 */
export async function runSubmission(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  mode: 'send' | 'check',
  options: RunOptions
): Promise<WithId<Task> | undefined> {
  if (!['finished', 'cancelled', 'entered-in-error'].includes(encounter.status)) {
    return undefined;
  }
  try {
    return await advance(medplum, encounter, mode, options);
  } catch (err) {
    if (err instanceof ConcurrentRunError) {
      // Another run is working on this visit right now; it will save the outcome
      return findSubmission(medplum, encounter);
    }
    throw err;
  }
}

async function advance(
  medplum: MedplumClient,
  encounter: WithId<Encounter>,
  mode: 'send' | 'check',
  options: RunOptions
): Promise<WithId<Task> | undefined> {
  const now = options.now ?? new Date();
  const existing = await findSubmission(medplum, encounter);
  const state = new SubmissionState(existing, encounter);
  const pending = (): SandataRecordType[] => RECORD_TYPES.filter((t) => state.get(t, 'status') === 'pending');
  const sentNow = new Set<SandataRecordType>();
  // Transactions Sandata hasn't processed in 24 hours (never ones posted in this run)
  const stale = (): SandataRecordType[] =>
    mode === 'check'
      ? pending().filter(
          (t) => !sentNow.has(t) && now.getTime() - new Date(state.get(t, 'sent-at') ?? 0).getTime() > GIVE_UP_MS
        )
      : [];
  const giveUp = (types: SandataRecordType[], reasons: string[]): Promise<WithId<Task>> =>
    state.save(medplum, 'failed', 'not-processed', [
      `Sandata hasn't processed this visit in 24 hours. Contact Sandata support with: ${types
        .map((t) => `${t} ${state.get(t, 'transaction-uuid')}`)
        .join(', ')}`,
      ...reasons,
    ]);

  // 1. Ask Sandata about pending transactions. This doesn't depend on the current data, so a visit whose data has
  //    since become invalid still finds out what happened to what was already sent.
  let checked = false;
  if (mode === 'check') {
    for (const type of pending()) {
      await checkOne(medplum, state, type, options, now);
      checked = true;
    }
  }

  // Missing identifiers, unmapped codes, unexplained changes: nothing new is sent. Fix the data and send again.
  const saveInvalid = async (message: string): Promise<WithId<Task>> => {
    const reasons = [message, ...state.rejectionMessages()];
    if (
      !checked &&
      sentNow.size === 0 &&
      existing &&
      state.businessStatus === 'invalid' &&
      state.statusReason === reasons.join('\n')
    ) {
      return existing; // Already recorded; don't write again
    }
    // Records still pending keep the Task in progress, so their results are still collected
    if (pending().length > 0) {
      const staleTypes = stale();
      if (staleTypes.length > 0) {
        return giveUp(staleTypes, reasons);
      }
      state.bumpBackoff(now);
      return state.save(medplum, 'in-progress', 'invalid', reasons);
    }
    return state.save(medplum, 'failed', 'invalid', reasons);
  };

  // 2. Build the records from the current data. Read errors (a transient server error, a deleted resource) are
  //    thrown, not recorded, so the next run tries again.
  let context: VisitContext;
  let records: SandataRecords;
  let fingerprints: Record<SandataRecordType, string>;
  try {
    context = await loadVisit(medplum, encounter);
    records = buildRecords(options.config, context, { sequenceId: 0, visitSequenceId: 0, isUpdate: false });
    fingerprints = Object.fromEntries(RECORD_TYPES.map((t) => [t, fingerprint(records[t])])) as Record<
      SandataRecordType,
      string
    >;
  } catch (err) {
    if (err instanceof SandataValidationError) {
      return saveInvalid(err.message);
    }
    throw err;
  }
  // Once Sandata has accepted the visit, every resend is an update, which must say who changed it and why
  const acceptedOnce = state.get('visits', 'accepted-once') === 'true';
  const visitRecord = (): SandataRecords['visits'] => {
    if (!acceptedOnce) {
      return records.visits;
    }
    // Throws SandataValidationError if no Provenance explains the change
    return buildRecords(options.config, context, { sequenceId: 0, visitSequenceId: 0, isUpdate: true }).visits;
  };

  // 3. Send what needs sending: clients and employees that changed or were never sent, then the visit once both are
  //    accepted (Sandata rejects visits for clients or employees it doesn't have)
  const prerequisites = options.config.sendOrder ?? ['employees', 'clients'];
  const needsSend = (type: SandataRecordType): boolean => {
    const status = state.get(type, 'status') as RecordStatus | undefined;
    const changed = state.get(type, 'fingerprint') !== fingerprints[type];
    switch (status) {
      case undefined:
        return true;
      case 'pending':
        return false;
      case 'sending':
        // Another run claimed this record. If it never finished, send again: a higher SequenceID is always safe.
        return now.getTime() - new Date(state.get(type, 'sent-at') ?? 0).getTime() > SENDING_TIMEOUT_MS;
      case 'retry':
        return changed || (state.get(type, 'retry-at') ?? '') <= now.toISOString();
      default:
        // Also resend a rejected visit after its client or employee was resent: the rejection may have been theirs
        return (
          changed ||
          (type === 'visits' &&
            status === 'rejected' &&
            prerequisites.some(
              (p) => Number(state.get(p, 'send-number')) >= Number(state.get('visits', 'send-number'))
            ))
        );
    }
  };
  const isAccepted = (type: SandataRecordType): boolean =>
    state.get(type, 'status') === 'accepted' && state.get(type, 'fingerprint') === fingerprints[type];

  const send = async (type: SandataRecordType): Promise<void> => {
    const changed = state.get(type, 'fingerprint') !== fingerprints[type];
    const sequenceId = toSequenceId(now, Number(state.get(type, 'sequence-id')) || undefined);
    const record = withSequenceId(type === 'visits' ? visitRecord() : records[type], sequenceId);

    // Claim the record first. If another run saved the Task since we read it, this fails and nothing is sent.
    state.set(type, 'status', 'sending');
    state.set(type, 'sent-at', now.toISOString());
    state.set(type, 'sequence-id', String(sequenceId));
    // Counts sends across record types, to tell which was sent last
    const sendNumber = Number(state.getTop('send-count') ?? 0) + 1;
    state.setTop('send-count', String(sendNumber));
    state.set(type, 'send-number', String(sendNumber));
    if (changed) {
      state.delete(type, 'retry-count');
    }
    await state.save(medplum, 'in-progress', 'awaiting-sandata');

    const { response, outcome } = await postRecords(options.transport, type, [record]);
    state.set(type, 'transaction-uuid', outcome.uuid);
    state.set(type, 'fingerprint', fingerprints[type]);
    state.set(type, 'status', 'pending');
    state.delete(type, 'retry-at');
    state.delete(type, 'errors');
    state.resetBackoff();
    sentNow.add(type);
    if (outcome.state === 'done') {
      recordOutcome(state, type, outcome.errors, options.config, now); // Rejected while validating the POST
    }
    // Save the transaction UUID before anything else can fail. If another run saved the Task meanwhile, merge
    // this record into its version rather than lose the transaction.
    await state.save(medplum, 'in-progress', 'awaiting-sandata', [], type);

    state.setAttachment(type, 'request', await saveJson(medplum, `${type}-request.json`, [record]));
    state.setAttachment(type, 'response', await saveJson(medplum, `${type}-response.json`, response));
    if (outcome.state === 'pending' && options.checkImmediately) {
      await checkOne(medplum, state, type, options, now);
    }
    await state.save(medplum, 'in-progress', 'awaiting-sandata', [], type);
  };

  try {
    for (const type of prerequisites) {
      if (needsSend(type)) {
        await send(type);
      }
    }
    if (prerequisites.every(isAccepted) && needsSend('visits')) {
      await send('visits');
    }
  } catch (err) {
    if (err instanceof SandataValidationError) {
      return saveInvalid(err.message);
    }
    throw err;
  }

  // 4. Work out the Task's status
  if (sentNow.size === 0 && !checked && existing && state.businessStatus !== 'invalid') {
    return existing; // Nothing changed since the last send, and nothing was checked: don't write
  }
  const stillPending = pending();
  const rejectionMessages = state.rejectionMessages();
  if (stillPending.length > 0) {
    const staleTypes = stale();
    if (staleTypes.length > 0) {
      return giveUp(staleTypes, rejectionMessages);
    }
    if (sentNow.size > 0) {
      state.setTop('next-check-at', new Date(now.getTime() + BACKOFF_MINUTES[0] * 60_000).toISOString());
    } else {
      state.bumpBackoff(now);
    }
    return state.save(medplum, 'in-progress', 'awaiting-sandata', rejectionMessages);
  }
  const rejected = RECORD_TYPES.find((t) => state.get(t, 'status') === 'rejected');
  if (rejected) {
    return state.save(medplum, 'failed', `${rejected}-rejected`, rejectionMessages);
  }
  if (isAccepted('visits')) {
    return state.save(medplum, 'completed', 'accepted');
  }
  const retries = RECORD_TYPES.filter((t) => state.get(t, 'status') === 'retry');
  if (retries.length > 0) {
    state.setTop('next-check-at', retries.map((t) => state.get(t, 'retry-at') as string).sort()[0]);
    return state.save(medplum, 'on-hold', 'retry-later', rejectionMessages);
  }
  state.bumpBackoff(now);
  return state.save(medplum, 'in-progress', 'awaiting-sandata');
}

async function checkOne(
  medplum: MedplumClient,
  state: SubmissionState,
  type: SandataRecordType,
  options: RunOptions,
  now: Date
): Promise<void> {
  const uuid = state.get(type, 'transaction-uuid') as string;
  const { response, outcome } = await checkStatus(options.transport, type, uuid);
  if (outcome.state === 'pending') {
    return;
  }
  recordOutcome(state, type, outcome.errors, options.config, now);
  state.setAttachment(type, 'response', await saveJson(medplum, `${type}-response.json`, response));
}

function recordOutcome(
  state: SubmissionState,
  type: SandataRecordType,
  outcomeErrors: SandataError[],
  config: SandataConfig,
  now: Date
): void {
  // A client or employee that another visit sent in the same second is a duplicate of the same person
  const errors = outcomeErrors.filter((e) => type === 'visits' || e.code !== DUPLICATE_SEQUENCE_ERROR);
  if (errors.length === 0) {
    state.set(type, 'status', 'accepted');
    state.delete(type, 'errors');
    state.delete(type, 'retry-count');
    if (type === 'visits') {
      state.set('visits', 'accepted-once', 'true');
    }
    return;
  }
  state.set(type, 'errors', errors.map(formatError).join('\n'));
  const retry = config.retry;
  const attempts = Number(state.get(type, 'retry-count') ?? 0) + 1;
  if (
    retry &&
    attempts < (retry.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS) &&
    errors.every((e) => e.code && retry.errorCodes.includes(e.code))
  ) {
    state.set(type, 'status', 'retry');
    state.set(type, 'retry-count', String(attempts));
    state.set(type, 'retry-at', new Date(now.getTime() + retry.afterMinutes * 60_000).toISOString());
  } else {
    state.set(type, 'status', 'rejected');
  }
}

function withSequenceId<T extends { SequenceID: number }>(record: T, sequenceId: number): T {
  const result = { ...record, SequenceID: sequenceId };
  const changes = (result as { VisitChanges?: { SequenceID: number }[] }).VisitChanges;
  if (changes) {
    (result as { VisitChanges?: { SequenceID: number }[] }).VisitChanges = changes.map((c) => ({
      ...c,
      SequenceID: sequenceId,
    }));
  }
  return result;
}

/**
 * Stores JSON as a Binary. These copies of what was sent and received can contain Medicaid IDs, dates of birth, and
 * (in some states) Social Security numbers: restrict who can read them with an AccessPolicy.
 * @param medplum - The Medplum client.
 * @param filename - The file name.
 * @param content - The JSON content.
 * @returns The attachment.
 */
async function saveJson(medplum: MedplumClient, filename: string, content: object): Promise<Attachment> {
  return medplum.createAttachment({
    data: JSON.stringify(content, null, 2),
    contentType: 'application/json',
    filename,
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
  const [agency, patient, caregiver, tasks, corrections, locations] = await Promise.all([
    medplum.readReference(encounter.serviceProvider),
    medplum.readReference(encounter.subject as Reference<Patient>),
    medplum.readReference(caregiverRef as Reference<Practitioner>),
    medplum.searchResources('Task', { encounter: getReferenceString(encounter), _sort: '_id', _count: 100 }),
    medplum.searchResources('Provenance', { target: getReferenceString(encounter), _sort: 'recorded' }),
    Promise.all((encounter.location ?? []).map((l) => medplum.readReference(l.location))),
  ]);
  return { encounter, agency, patient, caregiver, locations, tasks, corrections };
}

/** The tracking Task's outputs, read and written by name. */
class SubmissionState {
  private readonly outputs = new Map<string, TaskOutput>();
  private task: WithId<Task> | undefined;

  constructor(
    task: WithId<Task> | undefined,
    private readonly encounter: WithId<Encounter>
  ) {
    this.task = task;
    for (const output of task?.output ?? []) {
      this.outputs.set(output.type.text as string, output);
    }
  }

  get businessStatus(): string | undefined {
    return this.task?.businessStatus?.text;
  }

  get statusReason(): string | undefined {
    return this.task?.statusReason?.text;
  }

  get(type: SandataRecordType, name: string): string | undefined {
    return this.outputs.get(`${type}-${name}`)?.valueString;
  }

  set(type: SandataRecordType, name: string, value: string): void {
    this.setTop(`${type}-${name}`, value);
  }

  delete(type: SandataRecordType, name: string): void {
    this.outputs.delete(`${type}-${name}`);
  }

  getTop(name: string): string | undefined {
    return this.outputs.get(name)?.valueString;
  }

  setTop(name: string, value: string): void {
    this.outputs.set(name, { type: { text: name }, valueString: value });
  }

  setAttachment(type: SandataRecordType, name: 'request' | 'response', attachment: Attachment): void {
    this.outputs.set(`${type}-${name}`, { type: { text: `${type}-${name}` }, valueAttachment: attachment });
  }

  resetBackoff(): void {
    this.setTop('check-count', '0');
  }

  bumpBackoff(now: Date): void {
    const count = Number(this.outputs.get('check-count')?.valueString ?? 0);
    const minutes = BACKOFF_MINUTES[Math.min(count, BACKOFF_MINUTES.length - 1)];
    this.setTop('check-count', String(count + 1));
    this.setTop('next-check-at', new Date(now.getTime() + minutes * 60_000).toISOString());
  }

  rejectionMessages(): string[] {
    return RECORD_TYPES.flatMap((t) => {
      const errors = this.get(t, 'errors');
      return errors && ['rejected', 'retry'].includes(this.get(t, 'status') ?? '') ? [`${t}: ${errors}`] : [];
    });
  }

  /**
   * Saves the Task, with If-Match on the version this run read.
   * @param medplum - The Medplum client.
   * @param status - The Task status.
   * @param businessStatus - The business status.
   * @param errors - Messages for statusReason.
   * @param mergeType - After a POST: if another run saved the Task meanwhile, re-read it and save this record type's
   * outputs into it, instead of failing and losing the transaction UUID.
   * @returns The saved Task.
   */
  async save(
    medplum: MedplumClient,
    status: Task['status'],
    businessStatus: string,
    errors: string[] = [],
    mergeType?: SandataRecordType
  ): Promise<WithId<Task>> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.trySave(medplum, status, businessStatus, errors);
      } catch (err) {
        if (!(err instanceof ConcurrentRunError) || !mergeType || !this.task || attempt >= 3) {
          throw err;
        }
        const latest = await medplum.readResource('Task', this.task.id);
        const theirs = Number(latest.output?.find((o) => o.type.text === `${mergeType}-sequence-id`)?.valueString ?? 0);
        if (theirs > Number(this.get(mergeType, 'sequence-id') ?? 0)) {
          // Another run took over this record and sent a newer version; stop and keep its record of that
          throw new ConcurrentRunError('Another run sent a newer version of this record');
        }
        const mine = [...this.outputs.entries()].filter(([name]) => name.startsWith(`${mergeType}-`));
        const sendCount = Math.max(Number(this.getTop('send-count') ?? 0), 0);
        this.task = latest;
        this.outputs.clear();
        for (const output of latest.output ?? []) {
          this.outputs.set(output.type.text as string, output);
        }
        for (const [name, output] of mine) {
          this.outputs.set(name, output);
        }
        this.setTop('send-count', String(Math.max(sendCount, Number(this.getTop('send-count') ?? 0))));
      }
    }
  }

  private async trySave(
    medplum: MedplumClient,
    status: Task['status'],
    businessStatus: string,
    errors: string[]
  ): Promise<WithId<Task>> {
    const runId = this.task ? undefined : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (runId) {
      this.setTop('created-by-run', runId);
    }
    // A run got this far, so earlier failures to check this visit (counted by the scheduled Check Bot) are over
    this.outputs.delete('check-errors');
    const task: Task = {
      ...this.task,
      resourceType: 'Task',
      identifier: [{ system: SUBMISSION_IDENTIFIER_SYSTEM, value: getReferenceString(this.encounter) }],
      status,
      intent: 'order',
      code: { coding: [SUBMISSION_TASK_CODE], text: SUBMISSION_TASK_CODE.display },
      focus: createReference(this.encounter),
      for: this.encounter.subject,
      businessStatus: { text: businessStatus },
      statusReason: errors.length > 0 ? { text: errors.join('\n') } : undefined,
      lastModified: new Date().toISOString(),
      output: [...this.outputs.values()],
    };
    if (this.task) {
      // Optimistic locking: fail if another run saved the Task since this run read it
      try {
        this.task = await medplum.updateResource(
          { ...task, id: this.task.id },
          { headers: { 'If-Match': `W/"${this.task.meta?.versionId}"` } }
        );
      } catch (err) {
        if (
          isOperationOutcome((err as OperationOutcomeError).outcome) &&
          getStatus((err as OperationOutcomeError).outcome) === 412
        ) {
          throw new ConcurrentRunError('The tracking Task was updated by another run');
        }
        throw err;
      }
    } else {
      // Conditional create, so two runs that start at once share one Task. If the other run created it first, stop.
      const created = await medplum.createResourceIfNoneExist(
        task,
        `identifier=${SUBMISSION_IDENTIFIER_SYSTEM}|${getReferenceString(this.encounter)}`
      );
      if (created.output?.find((o) => o.type.text === 'created-by-run')?.valueString !== runId) {
        throw new ConcurrentRunError('The tracking Task was created by another run');
      }
      this.task = created;
    }
    return this.task;
  }
}

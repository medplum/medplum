// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * Finishes Sandata EVV submissions started by submit-visit-to-sandata.ts.
 *
 * Sandata never calls back: the result of each POST has to be fetched with a separate status call. This Bot does
 * that. For each visit it checks pending transactions, sends the visit once its client and employee are accepted,
 * retries errors the state configuration marks as temporary, and marks the tracking Task completed or failed.
 *
 * HOW TO RUN IT
 *   - With a specific visit, from a "Check" button: pass the Encounter, or its tracking Task, as the input. The
 *     visit is checked right away.
 *   - On a schedule (a Bot cron or a Cron resource, for example every 5 to 15 minutes): pass no input. The Bot
 *     finds unfinished submissions and checks each one that is due. A visit still processing is checked after 5,
 *     10, 20, and 40 minutes, then hourly, and is marked failed for a person to follow up after 24 hours.
 *     Each run handles at most 50 visits, to stay well within the Bot timeout; the rest wait for the next run.
 *     The Bot must run as an identity whose AccessPolicy can read and update these Tasks and read the visits.
 *
 * Uses the same secrets as submit-visit-to-sandata.ts.
 */

import { getReferenceString } from '@medplum/core';
import type { BotEvent, MedplumClient, WithId } from '@medplum/core';
import type { Encounter, Reference, Task } from '@medplum/fhirtypes';
import { loadConfig } from './sandata-config';
import type { SandataConfig } from './sandata-evv';
import { getTransport, runSubmission, SUBMISSION_TASK_CODE } from './sandata-submission';

const BATCH_SIZE = 50;
/** Hourly failures to check a visit (for example, its Encounter was deleted) before it is marked failed. */
const MAX_CHECK_ERRORS = 24;

/**
 * Checks one visit's submission, or every submission that is due.
 * @param medplum - The Medplum client.
 * @param event - The Bot event. The input is an Encounter or a tracking Task, or nothing to check everything due.
 * @param config - The Sandata configuration. By default, the one named by the SANDATA_CONFIG secret.
 * @returns The tracking Tasks that were checked.
 */
export async function handler(
  medplum: MedplumClient,
  event: BotEvent<Encounter | Task | Record<string, unknown> | undefined>,
  config?: SandataConfig
): Promise<WithId<Task>[]> {
  const { transport, playground } = getTransport(event.secrets);
  const options = {
    config: config ?? (await loadConfig(medplum, event.secrets)),
    transport,
    checkImmediately: playground,
  };
  const input = event.input as Encounter | Task | undefined;

  // One visit, from a button: check it now, whatever its schedule says
  if (input?.resourceType === 'Encounter' || input?.resourceType === 'Task') {
    const encounterRef =
      input.resourceType === 'Encounter'
        ? ({ reference: getReferenceString(input as WithId<Encounter>) } as Reference<Encounter>)
        : (input.focus as Reference<Encounter>);
    const task = await runSubmission(medplum, await medplum.readReference(encounterRef), 'check', options);
    return task ? [task] : [];
  }

  // On a schedule: unfinished submissions whose next check is due. Not-due ones (waiting on backoff or a retry) are
  // paged past, so they can't crowd out due ones.
  const now = new Date().toISOString();
  const results: WithId<Task>[] = [];
  let handled = 0;
  for await (const page of medplum.searchResourcePages('Task', {
    code: `${SUBMISSION_TASK_CODE.system}|${SUBMISSION_TASK_CODE.code}`,
    status: 'in-progress,on-hold',
    _sort: '_lastUpdated',
    _count: 100,
  })) {
    for (const task of page) {
      const nextCheck = task.output?.find((o) => o.type.text === 'next-check-at')?.valueString;
      if (nextCheck && nextCheck > now) {
        continue;
      }
      handled++;
      try {
        const encounter = await medplum.readReference(task.focus as Reference<Encounter>);
        const updated = await runSubmission(medplum, encounter, 'check', options);
        if (updated) {
          results.push(updated);
        }
      } catch (err) {
        // One visit's problem shouldn't stop the others. Push its next check back, so it doesn't take a place in every
        // run's batch.
        // After a day of failures, give up so a person looks at it.
        const message = (err as Error).message;
        console.log(`Failed to check ${getReferenceString(task)}: ${message}`);
        const errors = Number(task.output?.find((o) => o.type.text === 'check-errors')?.valueString ?? 0) + 1;
        const later = new Date(Date.now() + 60 * 60_000).toISOString();
        const giveUp = errors >= MAX_CHECK_ERRORS;
        await medplum
          .updateResource<Task>(
            {
              ...task,
              status: giveUp ? 'failed' : task.status,
              businessStatus: giveUp ? { text: 'check-failed' } : task.businessStatus,
              statusReason: giveUp
                ? { text: `Couldn't check this visit ${errors} times: ${message}` }
                : task.statusReason,
              output: [
                ...(task.output ?? []).filter(
                  (o) => !['next-check-at', 'check-errors'].includes(o.type.text as string)
                ),
                { type: { text: 'next-check-at' }, valueString: later },
                { type: { text: 'check-errors' }, valueString: String(errors) },
              ],
            },
            { headers: { 'If-Match': `W/"${task.meta?.versionId}"` } }
          )
          .catch(() => undefined);
      }
      if (handled >= BATCH_SIZE) {
        return results;
      }
    }
  }
  return results;
}

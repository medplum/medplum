// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * The Check Bot: finishes Sandata EVV submissions started by the Send Bot (submit-visit-to-sandata.ts).
 *
 * Sandata never calls back: the result of each POST has to be fetched with a separate status call. This Bot asks
 * Sandata about a visit's pending transactions, posts the visit once its client and employee are accepted, and marks
 * the tracking Task completed or failed.
 *
 * Run it with an Encounter (or its tracking Task) as the input to check that visit, for example from a Check button.
 * Run it with no input to check every submission still in progress, for example on a schedule. See "Running in
 * production" in README.md.
 *
 * Uses the same secrets as the Send Bot.
 */

import { getReferenceString } from '@medplum/core';
import type { BotEvent, MedplumClient, WithId } from '@medplum/core';
import type { Encounter, Reference, Task } from '@medplum/fhirtypes';
import { getConfig } from './sandata-config';
import type { SandataConfig } from './sandata-evv';
import { checkVisit, getTransport, SUBMISSION_TASK_CODE } from './sandata-submission';

/**
 * Checks one visit's submission, or every submission still in progress.
 * @param medplum - The Medplum client.
 * @param event - The Bot event. The input is an Encounter or a tracking Task, or nothing to check them all.
 * @param config - The Sandata configuration. By default, the one named by the SANDATA_CONFIG secret.
 * @returns The tracking Tasks that were checked.
 */
export async function handler(
  medplum: MedplumClient,
  event: BotEvent<Encounter | Task | Record<string, unknown> | undefined>,
  config?: SandataConfig
): Promise<WithId<Task>[]> {
  const { transport, playground } = getTransport(event.secrets);
  const options = { config: config ?? getConfig(event.secrets), transport, checkImmediately: playground };

  const input = event.input as Encounter | Task | undefined;
  let encounters: Reference<Encounter>[];
  if (input?.resourceType === 'Encounter') {
    encounters = [{ reference: getReferenceString(input as WithId<Encounter>) }];
  } else if (input?.resourceType === 'Task') {
    encounters = [input.focus as Reference<Encounter>];
  } else {
    const pending = await medplum.searchResources('Task', {
      code: `${SUBMISSION_TASK_CODE.system}|${SUBMISSION_TASK_CODE.code}`,
      status: 'in-progress',
      _count: 50,
    });
    encounters = pending.map((task) => task.focus as Reference<Encounter>);
  }

  const results: WithId<Task>[] = [];
  for (const reference of encounters) {
    try {
      const task = await checkVisit(medplum, await medplum.readReference(reference), options);
      if (task) {
        results.push(task);
      }
    } catch (err) {
      // One visit's problem shouldn't stop the others
      console.log(`Failed to check ${reference.reference}: ${(err as Error).message}`);
    }
  }
  return results;
}

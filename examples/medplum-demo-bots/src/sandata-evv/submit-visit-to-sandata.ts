// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * The Send Bot: submits a finished home care visit to a state's Sandata EVV aggregator.
 *
 * Many U.S. states collect Electronic Visit Verification (EVV) data for Medicaid home care through an aggregator run
 * by Sandata. Agencies that don't use Sandata's own app send their visits through Sandata's "alternate EVV" REST
 * interface. This Bot maps a visit recorded with the Medplum home care visit model
 * (https://www.medplum.com/docs/scheduling/home-care-visits) to that interface.
 *
 * It validates the visit, posts the visit's client (patient) and employee (caregiver) records, and saves Sandata's
 * transaction UUIDs on a tracking Task. The Check Bot (check-sandata-submissions.ts) finishes the submission. See
 * sandata-submission.ts for the flow and README.md for setup.
 *
 * Run it on a finished visit (the input is the Encounter), from an app or from a Subscription on
 * `Encounter?class=HH&status=finished,cancelled,entered-in-error`. Running it again resends the visit, for example
 * after a correction or after fixing data Sandata rejected.
 *
 * SECRETS
 *   SANDATA_BASE_URL   For example https://uat-api.sandata.com/interfaces/intake, or "playground" for the built-in
 *                      stand-in for Sandata, which needs no other Sandata secrets
 *   SANDATA_USERNAME   API credentials for the agency's Sandata account
 *   SANDATA_PASSWORD
 *   SANDATA_ACCOUNT    The agency's Sandata account number
 *   SANDATA_CONFIG     Optional: "example" (default) or "missouri"
 */

import type { BotEvent, MedplumClient, WithId } from '@medplum/core';
import type { Encounter, Task } from '@medplum/fhirtypes';
import { getConfig } from './sandata-config';
import type { SandataConfig } from './sandata-evv';
import { getTransport, sendVisit } from './sandata-submission';

export { EXAMPLE_CONFIG, MISSOURI_CONFIG } from './sandata-config';

/**
 * Submits a finished visit to Sandata.
 * @param medplum - The Medplum client.
 * @param event - The Bot event. The input is the Encounter.
 * @param config - The Sandata configuration. By default, the one named by the SANDATA_CONFIG secret.
 * @returns The Task that tracks the submission, or undefined if there's nothing to send.
 */
export async function handler(
  medplum: MedplumClient,
  event: BotEvent<Encounter>,
  config?: SandataConfig
): Promise<WithId<Task> | undefined> {
  const { transport, playground } = getTransport(event.secrets);
  return sendVisit(medplum, event.input as WithId<Encounter>, {
    config: config ?? getConfig(event.secrets),
    transport,
    checkImmediately: playground,
  });
}

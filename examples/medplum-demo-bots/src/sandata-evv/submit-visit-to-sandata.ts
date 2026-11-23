// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * Submits finished home care visits to a state's Sandata EVV aggregator.
 *
 * Many U.S. states collect Electronic Visit Verification (EVV) data for Medicaid home care through an
 * aggregator run by Sandata. Agencies that don't use Sandata's own app send their visits through Sandata's
 * "alternate EVV" REST interface. This Bot maps a visit recorded with the Medplum home care visit model
 * (https://www.medplum.com/docs/scheduling/home-care-visits) to that interface.
 *
 * TWO BOTS
 *   This Bot sends; check-sandata-submissions.ts finishes. Sandata answers a POST with a transaction UUID only, and
 *   the result comes from a separate status call later (states ask vendors to wait about five minutes). So:
 *     - This Bot runs when a visit finishes or changes. It creates the tracking Task, POSTs the employee and client
 *       records, saves their transaction UUIDs, and stops. It never waits for Sandata.
 *     - The check Bot runs on a schedule (or from a button). It asks Sandata about pending transactions, sends the
 *       visit once its client and employee are accepted (Sandata rejects visits for clients or employees it doesn't
 *       have), and marks the Task completed or failed.
 *   The logic for both is in sandata-submission.ts.
 *
 * TRIGGER
 *   A Subscription on `Encounter?class=HH&status=finished,cancelled,entered-in-error`, restricted to create and
 *   update. A record is resent only when what Sandata would receive has changed (compared by fingerprint), so the
 *   Bot can be run again safely. After fixing a Patient or Practitioner, run this Bot on the visit again (for
 *   example from a Resend button) to resend it.
 *
 * TRACKING
 *   The outcome is kept on a Task (code sandata-evv-submission) that points at the Encounter, so staff can see
 *   rejected visits and the transaction UUIDs Sandata support asks for. Task.output also holds the latest request
 *   and response for each record type, as attachments.
 *
 * SEQUENCEID
 *   Every client, employee, and visit record carries a SequenceID. It is a version number for that record, chosen
 *   by the sender: Sandata keeps the record with the highest SequenceID as current, files a lower one as history,
 *   and rejects an equal one as a duplicate (error -709). A record that was rejected must be resent with a higher
 *   SequenceID. This Bot uses the transmission time as YYYYMMDDHHMMSS (the format Sandata recommends), kept higher
 *   than the last one sent for that record.
 *
 * VISITCHANGES
 *   EVV rules require an audit trail for any visit that wasn't captured entirely by a device. The VisitChanges
 *   segment says who changed the visit (ChangeMadeBy), when (ChangeDateTime), and why (a state-defined ReasonCode,
 *   with ChangeReasonMemo when the code needs an explanation). Sandata requires it when:
 *     - a call is "Manual" (no GPS reading, for example because location services were unavailable),
 *     - the visit has adjusted times (a supervisor corrected the clock-in or clock-out time), or
 *     - the visit is an update to one Sandata already accepted.
 *   In Medplum, a correction is a Provenance that targets the Encounter, with the supervisor as the agent and the
 *   state's reason code in Provenance.reason. The Bot refuses to send a visit that needs VisitChanges but has no
 *   such Provenance, rather than let Sandata reject it.
 *
 * ADJUSTED TIMES
 *   The calls always carry the originally captured times, from Encounter.location[].period. If Encounter.period
 *   differs (because it was corrected), the corrected times go in AdjInDateTime and AdjOutDateTime, which
 *   supersede the calls.
 *
 * STATES
 *   Everything that differs by state is configuration (sandata-config.ts): identifiers and how to clean them up,
 *   extra fields, service codes, and which errors to retry. Choose one with the SANDATA_CONFIG secret.
 *
 * ASSUMPTIONS
 *   - The record structure is an amalgamation of Sandata's published Indiana, Connecticut, and Rhode Island
 *     specifications; Missouri's samples follow it too. Fields a state needs beyond it are added by configuration.
 *     Check your state's specification before going live, and test in Sandata's UAT environment.
 *   - Encounter.serviceProvider is the agency, with its state provider ID in Organization.identifier.
 *   - The first Encounter.participant is the caregiver, with the state's employee ID in Practitioner.identifier.
 *   - The patient's state client ID is in Patient.identifier and is also used as ClientOtherID, the
 *     vendor's own key, because Medplum's UUIDs are longer than the 24 characters Sandata allows.
 *   - One payer per visit type: the Encounter.type code chooses the payer, program, and procedure code. If your
 *     patients have different payers for the same service, look the payer up from their Coverage instead.
 *   - Completed Tasks become Tasks entries. Planned tasks that weren't performed are left out; Sandata's
 *     TaskRefused flag means the patient refused, which the visit model doesn't record.
 *   - The employee and client are sent with each visit's first submission, and again only if they change.
 *
 * SECRETS
 *   SANDATA_BASE_URL   For example https://uat-api.sandata.com/interfaces/intake, or "playground" for the built-in
 *                      stand-in for Sandata (sandata-playground.ts), which needs no other Sandata secrets
 *   SANDATA_USERNAME   API credentials for the agency's Sandata account
 *   SANDATA_PASSWORD
 *   SANDATA_ACCOUNT    The agency's Sandata account number
 *   SANDATA_CONFIG     Optional: "example" (default), "missouri", or "Binary/{id}"
 */

import type { BotEvent, MedplumClient, WithId } from '@medplum/core';
import type { Encounter, Task } from '@medplum/fhirtypes';
import { loadConfig } from './sandata-config';
import type { SandataConfig } from './sandata-evv';
import { getTransport, runSubmission } from './sandata-submission';

export { EXAMPLE_CONFIG, MISSOURI_CONFIG } from './sandata-config';

/**
 * Submits a finished visit to Sandata, or resends the parts of it that changed.
 * @param medplum - The Medplum client.
 * @param event - The Bot event. The input is the Encounter.
 * @param config - The Sandata configuration. By default, the one named by the SANDATA_CONFIG secret.
 * @returns The Task that tracks the submission, or undefined if the Encounter isn't finished.
 */
export async function handler(
  medplum: MedplumClient,
  event: BotEvent<Encounter>,
  config?: SandataConfig
): Promise<WithId<Task> | undefined> {
  const { transport, playground } = getTransport(event.secrets);
  return runSubmission(medplum, event.input as WithId<Encounter>, 'send', {
    config: config ?? (await loadConfig(medplum, event.secrets)),
    transport,
    checkImmediately: playground,
  });
}

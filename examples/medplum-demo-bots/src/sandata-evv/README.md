# Sandata EVV and Medplum

Many U.S. states collect [Electronic Visit Verification (EVV)](https://www.medicaid.gov/medicaid/home-community-based-services/guidance/electronic-visit-verification-evv) data for Medicaid home care through an aggregator run by [Sandata](https://www.sandata.com/). Agencies that use their own EVV system send visits to the aggregator through Sandata's alternate EVV REST interface.

This example submits visits recorded with the [Medplum home care visit model](https://www.medplum.com/docs/scheduling/home-care-visits) to that interface. It is a starting point, not a certified integration: each state requires vendors to pass testing with Sandata before sending production data.

## Files

- `submit-visit-to-sandata.ts`: the **Send** Bot. Runs when a visit finishes or changes. The comment at the top explains the flow, SequenceID, VisitChanges, and every assumption the example makes. Start there.
- `check-sandata-submissions.ts`: the **Check** Bot. Runs on a schedule, or for one visit from a button, to finish submissions.
- `sandata-submission.ts`: the submission logic both Bots share.
- `sandata-evv.ts`: maps FHIR resources to Sandata's employee, client, and visit records.
- `sandata-config.ts` and `configs/`: state configuration (the example configuration and Missouri).
- `sandata-api.ts`: sends records to Sandata and checks their status.
- `sandata-playground.ts`: a stand-in for Sandata for demos and tests.
- `submit-visit-to-sandata.test.ts`: tests against a fake Sandata API and the playground.

## How Submission Works

Sandata never calls back. A POST returns only a transaction UUID; whether the records were accepted comes from a separate status call later, and Sandata's state specifications ask vendors to wait about five minutes before the first one. Sandata also rejects a visit whose client or employee it doesn't have yet. So submission takes two Bots, and neither waits inside a run:

1. **Send** (when a visit finishes): creates the tracking Task, posts the employee and client records, saves their transaction UUIDs on the Task, and stops.
2. **Check** (later): asks Sandata about the saved UUIDs. Once the client and employee are accepted, it posts the visit. Once the visit is accepted, the Task is `completed`; if Sandata rejects a record, the Task is `failed` with the errors.

The tracking Task is created before anything is sent, a record is claimed on the Task before it is posted, and the transaction UUID is saved right after the POST, so a run that is cut off (Bots time out after 10 seconds by default) never loses track of what it sent.

**What gets resent.** A record is resent only when what Sandata would receive has changed. Each record's content is fingerprinted when it is sent, and compared on the next run, so a fix to the Patient or Practitioner is resent even though the Encounter didn't change, and saving an unchanged visit again sends nothing. A rejected visit is also resent after its client or employee is resent, since the rejection may have been theirs. After fixing a rejected visit's data, run the Send Bot on the visit again (for example from a Resend button).

**Updates to accepted visits.** Once Sandata accepts a visit, any later change (a corrected time, a cancellation) is sent as an update, which must carry VisitChanges. If there's no Provenance with a reason code explaining the change, the visit is marked `invalid` and not sent.

**Temporary errors.** Some errors clear on their own. In Missouri, `-1021 Client_ID Not Found` can mean the state's member file hasn't loaded the client yet. Errors listed in the configuration's `retry.errorCodes` put the Task `on-hold`, and the record is resent after `retry.afterMinutes`, for up to `retry.maxAttempts` sends in all (default 3) before it counts as rejected.

The tracking `Task` has code `sandata-evv-submission` and `focus` = the Encounter:

| `status`      | `businessStatus`   | Meaning                                                                                                                                                                 |
| ------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `in-progress` | `awaiting-sandata` | Waiting for Sandata, or for the client and employee before the visit is sent. A rejection already known shows in `statusReason`; the Task fails once nothing is pending |
| `completed`   | `accepted`         | Sandata accepted the visit                                                                                                                                              |
| `failed`      | `{type}-rejected`  | Sandata rejected a record; `statusReason` has the errors                                                                                                                |
| `failed`      | `invalid`          | The visit is missing data and wasn't sent; `statusReason` lists every problem                                                                                           |
| `failed`      | `not-processed`    | Sandata hasn't processed it in 24 hours; contact Sandata with the UUIDs                                                                                                 |
| `on-hold`     | `retry-later`      | A temporary error; the record will be resent                                                                                                                            |

`Task.output` holds, for each record type, the status, transaction UUID, SequenceID, fingerprint, and the latest request and response as JSON attachments. These copies can contain Medicaid IDs, dates of birth, and (in some states) Social Security numbers: restrict who can read them with an [AccessPolicy](https://www.medplum.com/docs/access/access-policies).

## How FHIR Maps to Sandata

| Sandata                                               | FHIR                                                                                                 |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ProviderID`                                          | `Encounter.serviceProvider` → `Organization.identifier`                                              |
| Employee record, `EmployeeIdentifier`                 | `Encounter.participant[0].individual` → `Practitioner` and its `identifier`                          |
| Client record, `ClientIdentifier`                     | `Encounter.subject` → `Patient`, its `identifier` and home `address`                                 |
| `VisitOtherID`                                        | `Encounter.id` (dashes removed)                                                                      |
| `PayerID`, `PayerProgram`, `ProcedureCode`, modifiers | `Encounter.type`, through the `services` configuration                                               |
| `Calls` (Time In and Time Out)                        | Clock-in and clock-out `Location`s in `Encounter.location`; times from `Encounter.location[].period` |
| `CallType`                                            | `Mobile` if the Location has a `position`, otherwise `Manual`                                        |
| `AdjInDateTime`, `AdjOutDateTime`                     | `Encounter.period`, when it differs from the captured clock times                                    |
| `VisitChanges`                                        | `Provenance` resources targeting the Encounter, with the state reason code in `reason`               |
| `Tasks`                                               | Completed `Task`s with `encounter` pointing at the Encounter, through the `taskIds` configuration    |
| `BillVisit`                                           | `false` when the Encounter is `cancelled` or `entered-in-error`                                      |
| State-specific fields                                 | The configuration's `fields`, for example Missouri's `ClientBirthDate` from `Patient.birthDate`      |

## Configuring for Your State

Sandata states share one record structure but differ in identifiers, codes, and a handful of extra fields. Everything that differs is configuration (`SandataConfig`, in JSON), so adding a state doesn't change code. Choose one with the `SANDATA_CONFIG` secret: `example` (the default), `missouri`, or `Binary/{id}` for a JSON configuration stored in Medplum, which can be changed without redeploying the Bots.

| Setting                                        | What it does                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`, `client`, `employee`               | The qualifier Sandata expects, the FHIR identifier system that holds the ID, and optional `transform` (cleanup) and `pattern` (check) |
| `services`                                     | Payer, program, procedure code, and modifiers (in the order the state lists them) for each `Encounter.type` code                      |
| `fields`                                       | Extra fields per record type, each with `from` (a FHIRPath expression), `transform`, `required`, `pattern`, or a fixed `value`        |
| `uppercaseCodes`                               | Send procedure codes and modifiers in upper case                                                                                      |
| `sendOrder`                                    | Whether clients or employees are sent first                                                                                           |
| `retry`                                        | Error codes that clear on their own, and how long to wait before resending                                                            |
| `timeZone`, `taskIds`, `reasonCodeSystem`, ... | As before: the visit timezone, the state's task IDs, and the CodeSystems used in your data                                            |

Field rules evaluate FHIRPath with the variables `%patient`, `%caregiver`, `%encounter`, and `%agency`. Transforms are `digitsOnly`, `uppercase`, `trim`, `maskSsn`, `date`, `utcDateTime`, `{ "padStart": [length, "0"] }`, and `{ "truncate": length }`. For example, Missouri's client ID and birth date:

```json
"client": {
  "qualifier": "ClientMedicaidID",
  "visitQualifier": "ClientMedicaidID",
  "identifierSystem": "https://example.com/fhir/mo-dcn",
  "transform": ["digitsOnly", { "padStart": [8, "0"] }],
  "pattern": "^\\d{8}$"
},
"fields": {
  "clients": {
    "ClientBirthDate": { "from": "%patient.birthDate", "transform": ["date"], "required": true }
  }
}
```

A required field that is empty, or an ID that doesn't match its pattern, stops the visit before anything is sent, with a message naming the problem. The configuration itself is checked when it is loaded.

States the samples come from:

| Setting                                    | Indiana / Connecticut DSS (sample)  | Rhode Island                                    | Connecticut DDS               | Missouri                                 |
| ------------------------------------------ | ----------------------------------- | ----------------------------------------------- | ----------------------------- | ---------------------------------------- |
| `ProviderQualifier` / `ProviderID`         | `MedicaidID` / Medicaid provider ID | `Other` / NPI                                   | `Other` / DDS provider ID     | `MedicaidID` / Medicaid provider ID      |
| `ClientQualifier` / `ClientIdentifier`     | `ClientMedicaidID` / Medicaid ID    | `ClientOtherID` / 10-digit Medicaid ID          | `ClientCustomID` / DDS number | `ClientMedicaidID` / 8-digit DCN         |
| `EmployeeQualifier` / `EmployeeIdentifier` | `EmployeeCustomID`                  | `EmployeeSSN`, masked as `0000` + last 5 digits | `EmployeeSSN`, masked         | `EmployeeCustomID` / 8-digit FCSR number |

### Adding a State

1. Copy `configs/missouri.json` and fill it in from the state's alternate EVV specification: qualifiers, identifier formats, payer/program/procedure combinations, extra required fields, and retryable errors.
2. Add it to `BUILT_IN_CONFIGS` in `sandata-config.ts`, or store it as a JSON Binary and point `SANDATA_CONFIG` at it.
3. Add tests that compare the records sent with the JSON samples in the state's specification.
4. Test in Sandata's UAT environment.

States on Sandata's other interface generation (Ohio's `intake/patient/v2`, `staff/v1`, `visit/v2`, with `Patient*` and `Staff*` field names) need a different record builder, not just configuration.

## Trying It: the Playground

Set `SANDATA_BASE_URL` to `playground` to use a built-in stand-in for Sandata. No other Sandata secrets are needed. It answers instantly, so one Send finishes a visit, and it rejects records the way Sandata does for a few common mistakes, with the error codes Missouri's vendor support guide documents:

| To see                         | Do this                                                        | Result                                                             |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------ |
| An accepted visit              | Submit any complete visit                                      | `completed`                                                        |
| A client not in the state file | Give the patient a client ID starting with `999`               | `-1021 Client_ID Not Found` (retried later with Missouri's config) |
| An unknown caregiver           | Give the caregiver an employee ID starting with `999`          | `-1031 Worker_ID Not Found`                                        |
| A bad service code             | Configure a lower case procedure code without `uppercaseCodes` | `-553 Error during retrieving service service_id entered`          |
| Sandata still processing       | Set `SANDATA_PLAYGROUND_DELAY_SECONDS`, for example `30`       | `in-progress` until the Check Bot runs after the delay             |

## Deploying

1. Create both Bots and add their secrets: `SANDATA_BASE_URL` (for example `https://uat-api.sandata.com/interfaces/intake`), `SANDATA_USERNAME`, `SANDATA_PASSWORD`, `SANDATA_ACCOUNT`, and optionally `SANDATA_CONFIG`. Sandata issues the credentials when an agency registers you as its EVV vendor.
2. Subscribe the Send Bot to finished home care visits, on create and update only:

   ```json
   {
     "resourceType": "Subscription",
     "status": "active",
     "reason": "Submit visits to Sandata",
     "criteria": "Encounter?class=HH&status=finished,cancelled,entered-in-error",
     "channel": { "type": "rest-hook", "endpoint": "Bot/YOUR_SEND_BOT_ID" },
     "extension": [
       {
         "url": "https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction",
         "valueCode": "create"
       },
       {
         "url": "https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction",
         "valueCode": "update"
       }
     ]
   }
   ```

3. Run the Check Bot on a schedule. See [Running in Production](#running-in-production).
4. Test against Sandata's UAT environment before switching `SANDATA_BASE_URL` to production.

## Running in Production

**Check on a timer.** Because Sandata can't notify you, run the Check Bot on a schedule with a [Bot cron or a `Cron` resource](https://www.medplum.com/docs/bots/bot-cron-job), every 5 to 15 minutes (for example `*/5 * * * *`). Each run is cheap: it only looks at Tasks still `in-progress` or `on-hold`, and skips any whose next check isn't due.

- **Backoff.** While Sandata says a transaction isn't ready, a visit is checked again after 5, 10, 20, and 40 minutes, then hourly. Most visits finish on the first or second check.
- **Give up after 24 hours.** Sandata processes even queued data within 24 hours. A visit still unprocessed after that is marked `failed` (`not-processed`) with the transaction UUIDs, for a person to raise with Sandata support.
- **Hourly is the slowest reasonable schedule.** A visit then takes about two hours to confirm (one check for the client and employee, one for the visit), and rejections reach staff later. That still meets the 24-hour and daily submission deadlines states set, but leaves less time to fix problems.
- **Batch size.** Each scheduled run checks at most 50 due visits, to stay well within the Bot timeout; the rest wait for the next run. Visits that aren't due are paged past, so they can't crowd out due ones.
- **Identity.** Run the schedule as an identity (`Cron.onBehalfOf`, or the Bot's own membership) whose AccessPolicy can read the visits and their resources and read and update the tracking Tasks.

**Retrying after fixes.** A rejected visit is resent when its data changes. Staff usually fix the Patient or Practitioner, which doesn't trigger the Send Bot, so either give staff a Resend action that runs the Send Bot on the visit, or add a Subscription on Patient and Practitioner updates that runs it for their failed visits.

**Keep an audit trail.** The tracking Task shows where a visit is now; earlier transmissions survive only in its history. For billing audits, consider also writing one `AuditEvent` per transmission, pointing at the Encounter and the request and response attachments, so you can answer "what did we report for this visit, and when?" with a search.

**Concurrent runs.** The tracking Task is created conditionally, and every update uses `If-Match` on the version the run read. A run claims a record on the Task before posting it, so if the schedule and a staff action run at once, the second one's claim fails with `412 Precondition Failed` and it sends nothing. If another run saves the Task between a POST and the save that records it, the run re-reads the Task and merges its transaction in rather than losing it. A claim left by a run that died before recording its POST is sent again after two minutes, with a higher SequenceID.

**Sensitive data.** The request and response attachments contain identifiers and dates of birth, and in some states Social Security numbers. Restrict them with an AccessPolicy, and decide how long to keep them; Medicaid records are often kept for years.

# Sandata EVV and Medplum

Many U.S. states collect [Electronic Visit Verification (EVV)](https://www.medicaid.gov/medicaid/home-community-based-services/guidance/electronic-visit-verification-evv) data for Medicaid home care through an aggregator run by [Sandata](https://www.sandata.com/). Agencies that use their own EVV system send visits to the aggregator through Sandata's alternate EVV REST interface.

This example shows how a visit recorded with the [Medplum home care visit model](https://www.medplum.com/docs/scheduling/home-care-visits) gets to that interface. It is a lightweight starting point, not a certified integration: each state requires vendors to pass testing with Sandata before sending production data, and [Running in Production](#running-in-production) lists what a production integration adds.

## Files

- `submit-visit-to-sandata.ts`: the **Send** Bot. Run it on a finished visit.
- `check-sandata-submissions.ts`: the **Check** Bot. Run it later to finish the submission.
- `sandata-submission.ts`: the flow both Bots share. Start here.
- `sandata-evv.ts`: maps FHIR resources to Sandata's client, employee, and visit records.
- `sandata-config.ts` and `configs/missouri.json`: state settings.
- `sandata-api.ts`: Sandata's REST API. `sandata-playground.ts`: a stand-in for Sandata, for demos and tests.

## How It Works

Sandata answers a POST with a transaction UUID only. Whether the records were accepted comes from a separate status call later, and Sandata never calls back. Sandata also rejects a visit whose client or employee it doesn't have yet. So:

1. **Send** (when a visit finishes): checks the visit's data, posts the client (patient) and employee (caregiver) records, saves their UUIDs on a tracking Task, and stops.
2. **Check** (later): asks Sandata about the saved UUIDs, posts the visit once its client and employee are accepted, and marks the Task `completed` when the visit is accepted, or `failed` when Sandata rejects a record.

Neither Bot waits inside a run (Bots time out after 10 seconds by default). Running Send again resends the visit, for example after a supervisor correction, or after fixing data Sandata rejected.

The tracking `Task` has code `sandata-evv-submission` and `focus` = the Encounter:

| `status`      | `businessStatus`   | Meaning                                                                                           |
| ------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| `in-progress` | `awaiting-sandata` | Waiting for Sandata, or for the client and employee before the visit is sent                      |
| `completed`   | `accepted`         | Sandata accepted the visit                                                                        |
| `failed`      | `{type}-rejected`  | Sandata rejected a record; `statusReason` has its errors                                          |
| `failed`      | `invalid`          | The visit's data can't be sent as it is; `statusReason` lists every problem, and nothing was sent |
| `cancelled`   | `not-sent`         | The visit was cancelled before it was ever sent to Sandata                                        |

`Task.output` holds, for each record type, the status, transaction UUID, last SequenceID, and the latest request and response as JSON attachments. The attachments contain Medicaid IDs and dates of birth, so they are saved with the patient as their [security context](https://www.medplum.com/docs/access/binary-security-context), which AccessPolicies can restrict.

## How FHIR Maps to Sandata

| Sandata                                               | FHIR                                                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderID`                                          | `Encounter.serviceProvider` → `Organization.identifier`                                                                         |
| Employee record, `EmployeeIdentifier`                 | `Encounter.participant[0].individual` → `Practitioner` and its `identifier`                                                     |
| Client record, `ClientIdentifier`                     | `Encounter.subject` → `Patient`, its `identifier`, name, and home `address`                                                     |
| `VisitOtherID`                                        | `Encounter.id` (dashes removed)                                                                                                 |
| `PayerID`, `PayerProgram`, `ProcedureCode`, modifiers | `Encounter.type`, through the `services` setting                                                                                |
| `Calls` (Time In and Time Out)                        | Clock-in and clock-out `Location`s in `Encounter.location` (referenced or contained); times from `Encounter.location[].period`  |
| `CallType`                                            | `Mobile` if the Location has a `position`, otherwise `Manual`                                                                   |
| `AdjInDateTime`, `AdjOutDateTime`                     | `Encounter.period`, when it differs from the captured clock times                                                               |
| `VisitChanges`                                        | `Provenance` targeting the Encounter (or one of its versions), with the person in `agent` and the state reason code in `reason` |
| `Tasks`                                               | Completed `Task`s with `encounter` pointing at the Encounter, through the `taskIds` setting                                     |
| `BillVisit`, `VisitCancelledIndicator`                | A `cancelled` or `entered-in-error` Encounter that Sandata already accepted: not billable, or cancelled if it has no calls      |

**VisitChanges.** EVV rules require a reason for any visit not captured entirely by a device: manual calls, corrected times, and any change to a visit Sandata already accepted. Each reason is a `Provenance`. For a change to an accepted visit, only Provenances recorded since Sandata accepted it count, so an old reason isn't reused. A visit that needs a reason and has none is marked `invalid` and not sent. A visit cancelled before it was ever sent isn't sent at all. Any change to an accepted visit, even to a field Sandata doesn't receive, marks it `invalid` until a reason is recorded: in production, trigger the Send Bot only for changes Sandata needs to hear about.

## Configuring for Your State

Sandata states share one record structure but differ in identifiers, codes, and a few extra fields, so each state is a settings object (`SandataConfig`). Choose one with the `SANDATA_CONFIG` secret: `example` (the default) or `missouri`. To add a state, add a settings file next to `configs/missouri.json` and list it in `sandata-config.ts`.

| Setting                                               | What it does                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`, `client`, `employee`                      | The qualifier Sandata expects and the FHIR identifier system that holds the ID. `idLength` pads an ID with leading zeros; `maskSsn` sends `0000` + the last 5 digits of an SSN |
| `services`                                            | Payer, program, procedure code, and modifiers (in the order the state lists them) for each `Encounter.type` code                                                               |
| `uppercaseCodes`                                      | Send procedure codes and modifiers in upper case                                                                                                                               |
| `clientExtras`                                        | Client fields only some states use: `birthDate` (then required), `phone`, `county`                                                                                             |
| `fixedClientFields`                                   | Fixed client values a state requires                                                                                                                                           |
| `timeZone`, `taskIds`, `reasonCodeSystem`, and others | The visit time zone, the state's task IDs, and the CodeSystems used in your data                                                                                               |

| Setting                                    | Example (Indiana-style)             | Rhode Island                                    | Missouri                                 |
| ------------------------------------------ | ----------------------------------- | ----------------------------------------------- | ---------------------------------------- |
| `ProviderQualifier` / `ProviderID`         | `MedicaidID` / Medicaid provider ID | `Other` / NPI                                   | `MedicaidID` / Medicaid provider ID      |
| `ClientQualifier` / `ClientIdentifier`     | `ClientMedicaidID` / Medicaid ID    | `ClientOtherID` / 10-digit Medicaid ID          | `ClientMedicaidID` / 8-digit DCN         |
| `EmployeeQualifier` / `EmployeeIdentifier` | `EmployeeSSN` (masked)              | `EmployeeSSN`, masked as `0000` + last 5 digits | `EmployeeCustomID` / 8-digit FCSR number |

Missouri's settings come from the JSON samples in Missouri's EVV vendor materials. Its payer, program, and procedure code (`MODSS` / `DSDS` / `S5120`) are sample values: verify them against the current specification.

**Check against your state's specification.** The specifications don't all agree on field-name casing: their field tables say `ClientTimeZone` and `Tasks`, while their JSON samples say `ClientTimezone` and `VisitTasks`, and Indiana's table says `VisitTimezone`. Confirm with Sandata's interface definition for your implementation before going live. States on Sandata's other interface generation (Ohio's `intake/patient/v2`, `staff/v1`, and `visit/v2`) need a different record builder, not just settings.

## Trying It: the Playground

Set `SANDATA_BASE_URL` to `playground` to use a built-in stand-in for Sandata. No other Sandata secrets are needed. It answers instantly, so one Send finishes a visit, and it rejects records the way Sandata does for a few common mistakes, with the error codes Missouri's vendor support guide documents:

| To see                         | Do this                                                        | Result                                                                                                             |
| ------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| An accepted visit              | Send any complete visit                                        | `completed`                                                                                                        |
| A client not in the state file | Give the patient a client ID starting with `999`               | `-1021 Client_ID Not Found` on the client                                                                          |
| An unknown caregiver           | Give the caregiver an employee ID starting with `999`          | `-1031 Worker_ID Not Found` on the visit (needs a custom employee ID, as in Missouri's settings, not a masked SSN) |
| A bad service code             | Configure a lower case procedure code without `uppercaseCodes` | `-553 Error during retrieving service service_id entered`                                                          |
| Sandata still processing       | Set `SANDATA_PLAYGROUND_DELAY_SECONDS`, for example `20`       | `in-progress` until Check runs after the delay                                                                     |

The [Sandata EVV demo app](../../../medplum-sandata-evv-demo/README.md) walks through these scenarios in a browser.

## Deploying

1. Create both Bots and add their secrets: `SANDATA_BASE_URL` (for example `https://uat-api.sandata.com/interfaces/intake`), `SANDATA_USERNAME`, `SANDATA_PASSWORD`, `SANDATA_ACCOUNT`, and optionally `SANDATA_CONFIG`. Sandata issues the credentials when an agency registers you as its EVV vendor.
2. Run the Send Bot when a visit finishes, for example with a Subscription on create and update:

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

3. Run the Check Bot with no input on a schedule (see below).
4. Test against Sandata's UAT environment before switching `SANDATA_BASE_URL` to production.

## Running in Production

This example keeps only what's needed to show the connection. A production integration typically adds:

- **Checking on a timer.** Run the Check Bot on a [schedule](https://www.medplum.com/docs/bots/bot-cron-job), every 5 to 15 minutes, as an identity whose AccessPolicy can read the visits and update the tracking Tasks. States ask vendors to wait about five minutes before the first status check. Check a slow transaction less often each time (for example after 5, 10, 20, and 40 minutes, then hourly), and flag visits still unprocessed after a day for someone to raise with Sandata support. Hourly checks still meet the daily or 24-hour submission deadlines states set, but surface rejections later.
- **Sending only what changed.** Sandata's interface is incremental: records that haven't changed shouldn't be resent. This example sends the client and employee with every visit (and treats Sandata's `-709` duplicate error for them as success). Track what was last sent for each Patient and Practitioner, and send them only when they change.
- **Resending after fixes.** Staff usually fix rejected data on the Patient or Practitioner, which doesn't trigger the Send Bot. Give staff a Resend action, or subscribe to Patient and Practitioner updates and resend their failed visits.
- **Retrying temporary errors.** Some errors clear on their own. In Missouri, `-1021 Client_ID Not Found` can mean the state's member file hasn't loaded the client yet, and Missouri suggests resubmitting after 24 hours.
- **Concurrent runs.** A Subscription and a scheduled check can run on the same visit at once. Update the tracking Task with [`If-Match`](https://www.medplum.com/docs/fhir-datastore/updating-data) on the version you read, and claim a record on the Task before posting it, so only one run sends it.
- **An audit trail.** The tracking Task shows where a visit is now. For billing audits, also record each transmission, for example as an `AuditEvent` pointing at the Encounter and the request and response attachments.
- **Field checks from your state's specification.** This example checks the data it needs (identifiers, names, address, service mapping, and reasons for changes) and trims names, address lines, and cities to Sandata's 30 characters. Check every required field, length, and format your state's specification lists before sending.

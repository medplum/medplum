# Medplum Profile Validation Bot

Reports which resources would fail a FHIR profile **without blocking writes**, so a team can find
and fix violations before turning on enforcement. Uses only existing Medplum features: a Bot, a
Subscription, and `$validate`. Related: [#11662](https://github.com/medplum/medplum/issues/11662).

## How it works

1. The profile being rolled out is **not** in `Project.defaultProfile` or any stored
   `meta.profile` for that resource type, so non-conforming writes succeed. Strict mode stays on
   for base FHIR and every enforced profile.
2. A `Subscription` on create/update of that type runs `profile-validation-bot`.
3. The Bot picks the configured profiles that **apply to this resource** (see
   [Choosing profiles per resource](#choosing-profiles-per-resource)). A resource can match several,
   such as `us-core-vital-signs` and `us-core-blood-pressure`, and is checked against each one.
4. For each applicable profile, the Bot checks that the URL resolves to exactly one
   StructureDefinition of the right type with a snapshot. Otherwise the run fails. (`$validate`
   skips profiles it can't find, so without this check a missing profile would look like a pass.)
5. It validates a temporary copy of the resource with `meta.profile` set to that one profile. The
   write already passed base validation, so any error comes from the profile.
6. It reports violations to the configured destinations (below). Anything that isn't a clear
   validation result (auth, throttling, server errors, FHIRPath processing errors) fails the run
   instead of being reported as a violation.

The Bot never edits the resource it validates.

## Reporting: log, Task, or both

|                       | `log` (default)                                                   | `task`                                                                                                     |
| --------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Where                 | One JSON line per violation in the run's `AuditEvent.outcomeDesc` | One `Task` per resource and profile                                                                        |
| Answers               | "What failed, and when?"                                          | "What's failing right now?"                                                                                |
| Fixed resources       | Old warnings stay                                                 | Task is completed; reopened if it regresses; cancelled if the profile stops applying                       |
| Searchable by         | Bot, time, resource (`AuditEvent.entity`)                         | Status, resource (`focus`), patient (`for`), profile (`input`)                                             |
| Bot writes            | Nothing                                                           | Tasks only                                                                                                 |
| Ready to enforce when | You run a backfill check                                          | `Task?identifier=https://medplum.com/profile-validation-task\|&status=requested` is empty for current data |

Use `task` when a team needs a worklist and a clear signal for when to enforce. Use `log` for a
quick, low-footprint look. `log,task` does both.

Task details:

- `identifier`:
  - system `https://medplum.com/profile-validation-task`, value `<resource reference>::<profile URL>`.
    Writes are conditional updates on this identifier, so retries and repeat writes keep one Task.
  - system `https://medplum.com/profile-validation-task-resource`, value `<resource reference>`.
    Finds all of a resource's Tasks in one search.
- `status`: `requested` while failing, `completed` once it conforms, `cancelled` (with
  `statusReason`) when the profile no longer applies, for example after a category change or
  after the profile is removed from the configuration.
- `code`: `https://medplum.com/profile-validation#profile-violation`.
- `for`: the patient, when the resource is a Patient or has a `subject` Patient, so patient-scoped
  access policies apply to the Task like they do to the resource.
- `note`: up to 20 issues, as `<path>: <message>`.

## Configuration (project secrets)

The Bot reads its configuration from the project's secrets (`Project.secret`), which all Bots in
the project can see.

| Secret                        | Example                                                                    | Notes                                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROFILE_VALIDATION_PROFILES` | `{"Patient": ["https://example.org/fhir/StructureDefinition/my-patient"]}` | **Required.** JSON object: resource type to a list of profiles. Each entry is an unversioned profile URL (always applies) or `{"url", "when"}` (see below). |
| `PROFILE_VALIDATION_REPORT`   | `log,task`                                                                 | Optional. `log` (default), `task`, or both.                                                                                                                 |

A malformed value fails every run with a clear error rather than validating nothing.

## Choosing profiles per resource

Some resource types have several profiles, each for a different kind of resource. US Core 6.1.0
has about 20 Observation profiles: lab results are identified by category, specific vital signs by
LOINC code, and some profiles build on others (`us-core-blood-pressure` is a `us-core-vital-signs`).
Validating every Observation against all of them would report false violations.

Give a profile a `when` FHIRPath condition, evaluated against the saved resource. The profile
applies when it returns `true`:

```json
{
  "Observation": [
    {
      "url": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-vital-signs",
      "when": "category.coding.where(system = 'http://terminology.hl7.org/CodeSystem/observation-category' and code = 'vital-signs').exists()"
    },
    {
      "url": "http://hl7.org/fhir/us/core/StructureDefinition/us-core-blood-pressure",
      "when": "code.coding.where(system = 'http://loinc.org' and code = '85354-9').exists()"
    }
  ]
}
```

- Every profile whose condition is `true` is validated, so a blood pressure Observation is checked
  against both profiles above.
- A resource that matches no rule isn't validated, and no Task or warning is created for it.
- An empty result (for example, the element is missing) counts as `false`.
- A condition that returns anything other than a single boolean fails the run. Use `.exists()`
  rather than relying on truthiness.
- Conditions are parsed when the configuration is read, so a syntax error fails every run.

**Catch-all profiles.** `{"url": "...", "fallback": true}` applies only when no other rule for
the resource type does. US Core's `us-core-simple-observation` is meant for Observations that no
other US Core profile covers, which is exactly this. A rule can't have both `when` and `fallback`.

## US Core 6.1.0: every resource profile

[examples/us-core-6.1.0.json](examples/us-core-6.1.0.json) covers all 49 US Core 6.1.0 resource
profiles across 26 resource types. Paste it into `PROFILE_VALIDATION_PROFILES` as is.

It is generated by [src/scripts/generate-us-core-config.ts](src/scripts/generate-us-core-config.ts)
from the published US Core 6.1.0 NPM package (`hl7.fhir.us.core#6.1.0`, from the
[US Core downloads page](https://hl7.org/fhir/us/core/STU6.1/downloads.html)):

```bash
curl -L -o /tmp/us-core-6.1.0.tgz https://hl7.org/fhir/us/core/STU6.1/package.tgz
mkdir -p /tmp/uscore && tar -xzf /tmp/us-core-6.1.0.tgz -C /tmp/uscore
npm run generate:us-core -- /tmp/uscore/package examples/us-core-6.1.0.json
```

The script records one decision per profile. Every code comes from the IG, read from the
profile's fixed or pattern values or from the ValueSet bound to the deciding element. The script
fails if the IG has a profile without a decision, so a new US Core version can't silently skip
one.

| Resource type                                                           | Rule                                                                                                                                                                                                      |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 21 types with one profile (Patient, Encounter, AllergyIntolerance, ...) | Always applies                                                                                                                                                                                            |
| CarePlan                                                                | Category `assess-plan` (the profile's required slice)                                                                                                                                                     |
| Condition                                                               | Encounter diagnosis: category `encounter-diagnosis`. Problems and health concerns: category `problem-list-item` or `health-concern`                                                                       |
| DiagnosticReport                                                        | Lab: category v2-0074 `LAB`. Note: one of the three LOINC categories in its bound ValueSet (radiology, cardiology, pathology)                                                                             |
| Device                                                                  | `patient.exists()`. The implantable device profile has no deciding code; this skips Devices not attached to a patient                                                                                     |
| Observation, by category                                                | Clinical result: any category in its bound ValueSet (laboratory, exam, therapy, imaging, procedure, vital-signs, activity). Lab: `laboratory`. Vital signs: `vital-signs`. Screening assessment: `survey` |
| Observation, by LOINC code                                              | Smoking status, occupation, pregnancy status and intent, sexual orientation, and each specific vital sign                                                                                                 |
| Observation, otherwise                                                  | `us-core-simple-observation` as the fallback                                                                                                                                                              |

What this means in practice:

- **Profiles stack.** A blood pressure Observation is checked against clinical result, vital
  signs and blood pressure. US Core defines them that way (blood pressure builds on vital signs),
  so each check is real, but one missing field can open several Tasks.
- **Rules follow the data, not intent.** A smoking status Observation with no social-history
  category still matches `us-core-smokingstatus` (by code) and is told about the missing category.
  An Observation with a category no rule names, such as `social-history` with an unlisted code,
  gets `us-core-simple-observation`.
- **Type-only rules catch every resource of that type,** including ones you never meant to
  exchange as US Core, such as internal Organizations, Locations or Practitioners.
- **Profiles must resolve.** The Bot fails a run if a profile URL isn't loaded exactly once in the
  project or a linked project. Load the US Core 6.1.0 StructureDefinitions, ValueSets and
  CodeSystems from the package into the project, or into a separate project linked to it.

**Known validator limits.** Medplum's validator can't check two US Core profiles today, and the
Bot fails the run (rather than reporting a violation) for every write of these types:

- `us-core-practitionerrole`: invariant pd-1, `telecom or endpoint`, throws in `@medplum/core`
  whenever either element is present.
- `us-core-provenance`: the profile fails to load ("Invalid slice start before discriminator").

Leave PractitionerRole and Provenance out of your Subscriptions, or remove them from the config,
until these are fixed.

**Sample data for manual testing:** [examples/us-core-6.1.0-samples.json](examples/us-core-6.1.0-samples.json)
is a batch Bundle of 78 resources built from the example resources in the published US Core
package (so the codes are real): one
per profile, what they reference, broken copies with a profile-required element removed, and
edge cases the rules skip. [examples/us-core-6.1.0-samples.md](examples/us-core-6.1.0-samples.md)
lists, for each sample, the profiles it should be checked against and the expected result,
confirmed with `$validate`. Rebuild with `npm run generate:us-core-samples -- /tmp/uscore/package examples`.

**Setup for the full set:** one Subscription per resource type you want checked (up to 26), and
read-only access to each of those types in the Bot's AccessPolicy. Start with a few types and add
more as each one's results look right.

## Setup

1. Build: `npm run build -w examples/medplum-profile-validation-bot`.
2. Create the Bot:
   ```bash
   npx medplum bot create profile-validation <project-id> src/bots/profile-validation-bot.ts dist/bots/profile-validation-bot.js
   ```
3. Set on the Bot: `"auditEventTrigger": "on-output"` and `"auditEventDestination": ["resource"]`.
   - `on-output` records an AuditEvent only when the run printed something: every `log` warning
     and every error, but not clean passes.
   - `on-error` **drops every `log` warning**, because a run that only warns still succeeds.
   - `log` as the destination writes AuditEvents to server logs instead of the project, so they
     can't be searched with the FHIR API.
4. Give the Bot's `ProjectMembership` a policy like this (drop the Task entry for `log` only, and
   add each observed resource type as read-only):
   ```json
   {
     "resourceType": "AccessPolicy",
     "name": "Profile validation bot",
     "resource": [
       { "resourceType": "Patient", "readonly": true },
       { "resourceType": "Observation", "readonly": true },
       { "resourceType": "StructureDefinition", "readonly": true },
       { "resourceType": "ValueSet", "readonly": true },
       { "resourceType": "CodeSystem", "readonly": true },
       { "resourceType": "Task", "criteria": "Task?identifier=https://medplum.com/profile-validation-task|" }
     ]
   }
   ```
5. Add the project secrets above.
6. Create one Subscription per observed resource type:
   ```json
   {
     "resourceType": "Subscription",
     "status": "active",
     "reason": "Advisory profile validation",
     "criteria": "Patient",
     "channel": { "type": "rest-hook", "endpoint": "Bot/<bot-id>" },
     "extension": [
       {
         "url": "https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction",
         "valueCode": "create"
       },
       {
         "url": "https://medplum.com/fhir/StructureDefinition/subscription-supported-interaction",
         "valueCode": "update"
       },
       { "url": "https://medplum.com/fhir/StructureDefinition/subscription-max-attempts", "valueInteger": 3 }
     ]
   }
   ```
7. When the profile is ready to enforce, add it to `Project.defaultProfile` and remove it from
   `PROFILE_VALIDATION_PROFILES`.

## Reading the results

```
GET Task?identifier=https://medplum.com/profile-validation-task|&status=requested
GET AuditEvent?entity=Bot/<bot-id>&_lastUpdated=ge<date>
```

For AuditEvents, `outcome` is `0` for a run with warnings and `4` for a failed run.

## Gotchas

- **Don't observe a profile that's also enforced.** Writes that fail it are rejected before the
  Bot runs, so nothing is reported and it looks like success.
- **Existing data isn't covered.** The Subscription only sees new writes. Backfill by sending
  existing resources through the Bot (for example `$resend` per resource).
- **Results arrive after the write.** Nothing is blocked.
- **Messages can contain data values.** Terminology issues quote the failing value, and both the
  AuditEvent and the Task store the message.
- **Failures that will always fail are retried.** A missing or duplicate profile fails every
  attempt (up to 4 with `subscription-max-attempts: 3`).
- **Deletes:** open Tasks for deleted resources stay open.
- **Cost:** per write and per _applicable_ profile, one StructureDefinition search plus one
  `$validate`. In `task` mode, one Task search per write plus a write for each Task that changes.
- **Up to 100 Tasks per resource** are considered when closing or cancelling, far more than any
  real profile set.
- **Runs on both Bot runtimes.** It works as `awslambda` and as `vmcontext` (servers with
  `vmContextBotsEnabled`). In `vmcontext` the server passes in its own ESM `MedplumClient`
  while the Bot's `require('@medplum/core')` loads the CommonJS build, so errors from the client
  fail `instanceof` checks against the Bot's classes. The Bot identifies `$validate` errors by
  shape for this reason; keep it that way when changing `validate.ts`.

## Tested

Against a Medplum server with strict mode on, the Bot limited by the policy above, `log,task`
and `on-output`, with a test Patient profile requiring `identifier` and `birthDate`:

| Step                          | Task               | AuditEvent        |
| ----------------------------- | ------------------ | ----------------- |
| Create a conforming Patient   | none               | none              |
| Create a Patient missing both | opened, 2 notes    | warning, 2 issues |
| Add `birthDate`               | same Task, 1 note  | warning, 1 issue  |
| Add `identifier` (conforms)   | completed          | none              |
| Remove `birthDate`            | same Task reopened | warning, 1 issue  |

A run that failed on a configuration error was retried by the Subscription and succeeded once the
fix was deployed. A duplicate profile fails the run.

Per-resource profile choice, same setup, with three test Observation profiles: lab (category
`laboratory`), vitals (category `vital-signs`) and blood pressure (LOINC `85354-9`):

| Step                                              | Profiles checked       | Tasks                                       |
| ------------------------------------------------- | ---------------------- | ------------------------------------------- |
| Create a lab Observation                          | lab                    | lab opened                                  |
| Create a blood pressure Observation               | vitals, blood pressure | both opened                                 |
| Create an exam Observation                        | none                   | none                                        |
| Change the lab Observation's category to exam     | none                   | lab cancelled                               |
| Add `performer` to the blood pressure Observation | vitals, blood pressure | blood pressure completed; vitals stays open |

Full US Core run: the Bot configured with `examples/us-core-6.1.0.json`, the US Core 6.1.0
profiles in a linked project (all 49 URLs resolve to exactly one StructureDefinition with a
snapshot), Subscriptions for 24 types (all but PractitionerRole and Provenance), and the
78-resource sample bundle loaded. The same build was run as `awslambda` and as `vmcontext`, with
identical results: 75 runs, none failed. Only the 3 broken copies were reported: the Patient
without `identifier` (`us-core-patient`), the lab result without `subject` (clinical result and
lab), and the blood pressure Observation without `category`. That opened 4 Tasks. The 70 IG
examples produced no warnings, and the skipped samples weren't checked.

Not tested: terminology bindings, backfill.

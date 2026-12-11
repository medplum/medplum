---
id: recording-ai-involvement
title: Recording AI Involvement
weight: 120
docs_tags: [ai, provenance, compliance]
---

When AI writes or changes a clinical record, store four facts in FHIR: that AI was involved, which AI release did it, what the AI was given, and who reviewed the result. This guide follows the [HL7 AI Transparency on FHIR implementation guide](https://hl7.org/fhir/uv/aitransparency/1.0.0/) (IG), version 1.0.0.

{{< info title="Example Pattern" >}}
This guide is one example of how to record AI involvement. It is not the only valid model and it does not certify compliance with any regulation. The AI Transparency IG is a Standard for Trial Use (STU 1), so its profiles and codes may change in later versions. Adapt the pattern to your workflow, and check your own regulatory and disclosure obligations with your compliance team.
{{< /info >}}

The example throughout is an AI scribe. A clinician sees a patient, the scribe drafts the assessment from the visit transcript, and the clinician reviews and signs it. The same pattern applies to any resource an AI writes.

```mermaid
flowchart TD
    Note["ClinicalImpression<br/>(AIAST label)"]
    AIProv["Provenance<br/>(AI write)"]
    SignProv["Provenance<br/>(sign-off)"]
    Device["Device<br/>(AI release)"]
    Input["DocumentReference (AI input)<br/>points to Binary"]
    Transcript["DocumentReference<br/>(visit transcript)"]
    Practitioner["Practitioner<br/>(clinician)"]

    AIProv -->|"target (AI version)"| Note
    AIProv -->|"agent (author)"| Device
    AIProv -->|"entity (derivation)"| Input
    AIProv -->|"entity (source)"| Transcript
    SignProv -->|"target (signed version)"| Note
    SignProv -->|"agent (legal)"| Practitioner
    SignProv -->|"agent (author)"| Device
    SignProv -->|"entity (source)"| AIProv
```

## The Rules

1. **Label every AI-influenced resource.** Add the `AIAST` security label from `http://terminology.hl7.org/CodeSystem/v3-ObservationValue` to `meta.security`. This is the IG's [baseline requirement](https://hl7.org/fhir/uv/aitransparency/1.0.0/requirements.html#resource-label).
2. **Never remove the label.** It stays after a clinician reviews, edits, or signs. It says AI was involved, not whether anyone reviewed the output.
3. **Represent each AI release as a `Device`.** A new model, prompt, or setting is a new `Device`.
4. **Record each AI write in a `Provenance`.** Name the `Device`, the input, and the resource version the AI wrote. Under the IG, `Provenance` is optional. If you record one, the IG profiles it as [`AI-Provenance`](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Provenance.html), and every target must carry `AIAST`.
5. **Keep AI output non-final until a person approves or signs it.**
6. **Enforce rules 1, 2, and 5 for the AI account with an [`AccessPolicy`](/docs/access/access-policies).** Profile validation does not enforce them, and human- or app-assisted writes depend on application code for rule 1.

## Identities

- **AI account:** a dedicated `Bot` or `ClientApplication` with its own `ProjectMembership` and `AccessPolicy`, not a project admin and not a user's token. If an existing `Bot` does other work, move AI writes to a separate `Bot` so its `AccessPolicy` stays narrow. Leave [`runAsUser`](/docs/bots/bot-run-as-user) unset, or the `Bot` writes under the caller's policy.
- **Assistant in the user's session:** some assistants, such as [Spaces](/docs/provider/spaces), run the AI's FHIR requests under the signed-in user's own `AccessPolicy`. Spaces does not add the `AIAST` label or write `Provenance` today. For any in-session assistant that writes clinical records, the app code (or a trusted service) must add the `AIAST` label and write a `CREATE` or `UPDATE` `Provenance` with both the AI `Device` and the user listed as agents. AI reads need neither a label nor a `Provenance`.
- **AI release:** a `Device` named in `Provenance` to identify the model, prompt, and settings. It is not an account and cannot authenticate.
- **Reviewer account:** each clinician's own account, used for review, approval, and sign-off.

## Step 1: Create a Device for Each AI Release

Create one `Device` per release, following the IG's [`AI-Device` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Device.html), and never edit it. A release is the product, the model version, the prompt or template version, and the generation settings. Declaring `meta.profile` (here and in Step 2) triggers server validation only when Medplum can resolve the corresponding `StructureDefinition` in your project or a linked project (see [Profiles](/docs/fhir-datastore/profiles)).

- `type` is `Artificial-Intelligence` from `http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS`.
- `identifier` is your release key.
- `version` holds the model, prompt, and settings versions. If a vendor hosts the model and exposes only a product or template version, record that and set the model version to `unknown`.

<details>
<summary>Example: the scribe release</summary>

```json
{
  "resourceType": "Device",
  "meta": {
    "profile": ["http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-Device"]
  },
  "identifier": [{ "system": "https://example.com/ai-release", "value": "example-scribe-2026.12.1" }],
  "type": {
    "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS", "code": "Artificial-Intelligence" }]
  },
  "manufacturer": "Example AI Vendor",
  "deviceName": [{ "name": "Example Scribe", "type": "manufacturer-name" }],
  "version": [
    { "type": { "text": "model" }, "value": "example-model-2026-11" },
    { "type": { "text": "prompt-template" }, "value": "assessment-v3" },
    { "type": { "text": "settings" }, "value": "default" }
  ],
  "owner": { "reference": "Organization/example-clinic" }
}
```

</details>

## Step 2: Store What the AI Was Given

Before calling the model, store the exact input as a `DocumentReference`, following the IG's [`AI-InputPrompt` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-InputPrompt.html), with `type` `AIInputPrompt` from `http://terminology.hl7.org/CodeSystem/AIinputsCS`, pointing to a [`Binary`](/docs/fhir-datastore/binary-data) that holds the content. Do not label the input with `AIAST`, unless it is itself AI output.

Set the `Binary`'s [security context](/docs/access/binary-security-context) to the input `DocumentReference`, not the `Patient` or `Encounter`, so only accounts that can read that `DocumentReference` can read the prompt. Create both in one `transaction` `Bundle` with `urn:uuid` references, `DocumentReference` first. Hosted Medplum does not process the `Bundle` atomically, so check both response entries before calling the model. If `DocumentReference` succeeds and `Binary` fails, leave that dangling `DocumentReference` unused (never cite it in a `Provenance`; let a project-admin cleanup job mark it `entered-in-error` or delete it) and send a fresh `Bundle` with a new `identifier` (retrying the same `Bundle` with `ifNoneExist` creates a new `Binary` ID that does not match the saved `DocumentReference` attachment URL). See [Batch Requests](/docs/fhir-datastore/fhir-batch-requests).

Inline `Binary.data` is limited to 1 MB decoded by default. For larger inputs, create the `DocumentReference` with a placeholder attachment (`contentType` set, no `url`), stream the prompt to `POST /fhir/R4/Binary` with `X-Security-Context` set to that `DocumentReference`, and update the `DocumentReference` to add `content[0].attachment.url`. That path requires a one-time `update` constraint on the input `DocumentReference` (see [Enforce the Rules with an AccessPolicy](#enforce-the-rules-with-an-accesspolicy)).

If a vendor hosts the model and you cannot see its prompt, store what you sent the vendor and any template ID.

<details>
<summary>Example: the scribe's input</summary>

```json
{
  "resourceType": "Bundle",
  "type": "transaction",
  "entry": [
    {
      "fullUrl": "urn:uuid:3f1c9a52-7b0e-4d6a-9c1e-2a8b5d4e6f01",
      "request": { "method": "POST", "url": "DocumentReference" },
      "resource": {
        "resourceType": "DocumentReference",
        "meta": {
          "profile": ["http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-InputPrompt"]
        },
        "identifier": [{ "system": "https://example.com/ai-input", "value": "example-encounter-scribe-input" }],
        "status": "current",
        "type": {
          "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/AIinputsCS", "code": "AIInputPrompt" }]
        },
        "subject": { "reference": "Patient/example-patient" },
        "content": [{ "attachment": { "contentType": "text/plain", "url": "urn:uuid:8d2e4b17-5c3a-4f9e-b6d0-7e1a2c3b4d02" } }],
        "context": { "encounter": [{ "reference": "Encounter/example-encounter" }] }
      }
    },
    {
      "fullUrl": "urn:uuid:8d2e4b17-5c3a-4f9e-b6d0-7e1a2c3b4d02",
      "request": { "method": "POST", "url": "Binary" },
      "resource": {
        "resourceType": "Binary",
        "contentType": "text/plain",
        "securityContext": { "reference": "urn:uuid:3f1c9a52-7b0e-4d6a-9c1e-2a8b5d4e6f01" },
        "data": "<base64 of the prompt>"
      }
    }
  ]
}
```

</details>

## Step 3: Write the Draft with the Label

The AI account writes its output with the `AIAST` label and a non-final status. The label goes in `meta.security` as a `Coding`:

```json
"meta": { "security": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationValue", "code": "AIAST" }] }
```

Use a [conditional create](/docs/fhir-datastore/working-with-fhir#creating-patient) keyed on `identifier` so a retry does not create a duplicate draft:

1. On `201 Created` (or an update), keep the `meta.versionId` from that response for Step 4.
2. On `200 OK` (an existing draft matched), do not use the returned current `meta.versionId`, because a reviewer or regeneration may have updated the draft. Recover the earliest creation version from extended `_history` (using `X-Medplum: extended` and verifying `meta.author` is the AI account) or from a durable write record, then write the Step 4 `Provenance` for that creation version.

| Resource                              | Non-final value                           |
| ------------------------------------- | ----------------------------------------- |
| `ClinicalImpression`                  | `status = in-progress`                    |
| `Composition`                         | `status = preliminary`                    |
| `DocumentReference`                   | `docStatus = preliminary`                 |
| `Observation`, `RiskAssessment`       | `status = preliminary`                    |
| `ServiceRequest`, `MedicationRequest` | `status = draft`                          |
| `Condition`, `AllergyIntolerance`     | `verificationStatus` coding `unconfirmed` |

On `DocumentReference`, pair `docStatus = preliminary` with `status = current`. Use `http://terminology.hl7.org/CodeSystem/condition-ver-status` for `Condition` and `http://terminology.hl7.org/CodeSystem/allergyintolerance-verification` for `AllergyIntolerance`.

To regenerate, update the draft with [`If-Match`](/docs/fhir-datastore/updating-data#preventing-lost-updates-with-version-checking) on the version the AI last wrote. For a `DocumentReference`, you can instead create a new resource with `relatesTo.code` set to `replaces` (targeting the old resource) and set the old resource's `status` to `superseded`. In both cases, keep the `AIAST` label and create a new `Provenance` for the new resource or version.

## Step 4: Write the AI Provenance

After each AI write, the AI account creates a `Provenance` with a conditional create (`If-None-Exist`) keyed on the exact versioned `target`, `activity`, and AI `Device`:

```
target={ResourceType}/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DataOperation|CREATE&agent=Device/{deviceId}
```

Use `CREATE` for new resources (including replacement `DocumentReference` resources) and `UPDATE` for in-place edits. Medplum runs that check and create in one serializable transaction, so retries do not create duplicate `Provenance` resources. Omit `meta.profile` on `Provenance`; see [Medplum Limitations](#medplum-limitations).

- `target`: the resource (`{ResourceType}/{id}`), so searches find the `Provenance`, and the version the AI wrote (`{ResourceType}/{id}/_history/{versionId}`).
- `occurredDateTime`: when the AI generated or updated the draft.
- `recorded`: when the `Provenance` was created.
- `agent`: the `Device`, with `type` `author`, `role` `Artificial-Intelligence`, and `onBehalfOf` the `Organization`.
- `entity`: each input prompt `DocumentReference` with `role` `derivation`, and other inputs, such as the transcript, with `role` `source`. Keep input `DocumentReference` resources immutable (as the `AccessPolicy` below enforces for prompts) or reference exact versions (`DocumentReference/{id}/_history/{versionId}`) for mutable sources. Because unversioned `Binary/{id}` `Attachment` URLs resolve to the current bytes, keep referenced `Binary` files create-only and create a new `Binary` ID whenever bytes change.
- `activity`: `CREATE` or `UPDATE` from `http://terminology.hl7.org/CodeSystem/v3-DataOperation`.
- `reason`: `AIAST`.

<details>
<summary>Example: the scribe's Provenance</summary>

```json
{
  "resourceType": "Provenance",
  "target": [
    { "reference": "ClinicalImpression/example-scribe-note" },
    { "reference": "ClinicalImpression/example-scribe-note/_history/11111111-1111-4111-8111-111111111111" }
  ],
  "occurredDateTime": "2026-12-02T15:04:00Z",
  "recorded": "2026-12-02T15:04:05Z",
  "reason": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationValue", "code": "AIAST" }] }],
  "activity": {
    "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-DataOperation", "code": "CREATE" }]
  },
  "agent": [
    {
      "type": {
        "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/provenance-participant-type", "code": "author" }]
      },
      "role": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS", "code": "Artificial-Intelligence" }] }],
      "who": { "reference": "Device/example-scribe-release" },
      "onBehalfOf": { "reference": "Organization/example-clinic" }
    }
  ],
  "entity": [
    { "role": "derivation", "what": { "reference": "DocumentReference/example-scribe-input" } },
    { "role": "source", "what": { "reference": "DocumentReference/example-transcript" } }
  ]
}
```

</details>

## Step 5: Review and Sign

1. Update the resource to its final status (`completed` for `ClinicalImpression`) with `If-Match`, keep the `AIAST` label, and set the reviewer field your `AccessPolicy` uses to lock out further AI edits (`assessor` in this example; see [Enforce the Rules with an AccessPolicy](#enforce-the-rules-with-an-accesspolicy)).
2. Create a signing `Provenance` that targets the resource and the signed version, with:
   - `activity` `LA` from `http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion`
   - the `Practitioner` as an agent with `type` `legal`, and the AI agent from Step 4
   - the latest AI `Provenance` in `entity` with `role` `source`
   - `reason` `AIAST`
   - `occurredDateTime` and `recorded`, when the clinician signed

<details>
<summary>Example: the signing Provenance</summary>

```json
{
  "resourceType": "Provenance",
  "target": [
    { "reference": "ClinicalImpression/example-scribe-note" },
    { "reference": "ClinicalImpression/example-scribe-note/_history/22222222-2222-4222-8222-222222222222" }
  ],
  "occurredDateTime": "2026-12-02T15:10:00Z",
  "recorded": "2026-12-02T15:10:02Z",
  "reason": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationValue", "code": "AIAST" }] }],
  "activity": {
    "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion", "code": "LA" }]
  },
  "agent": [
    {
      "type": {
        "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/provenance-participant-type", "code": "legal" }]
      },
      "who": { "reference": "Practitioner/example-clinician" },
      "onBehalfOf": { "reference": "Organization/example-clinic" }
    },
    {
      "type": {
        "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/provenance-participant-type", "code": "author" }]
      },
      "role": [{ "coding": [{ "system": "http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS", "code": "Artificial-Intelligence" }] }],
      "who": { "reference": "Device/example-scribe-release" },
      "onBehalfOf": { "reference": "Organization/example-clinic" }
    }
  ],
  "entity": [{ "role": "source", "what": { "reference": "Provenance/example-scribe-provenance" } }]
}
```

</details>

The two writes are not atomic. This signing `Provenance` records application sign-off, not a cryptographic FHIR [`Provenance.signature`](https://hl7.org/fhir/R4/provenance-definitions.html#Provenance.signature).

Treat the resource as signed only when all of these hold:

- The resource's current version has final status (`completed` for `ClinicalImpression`), and its reviewer field (`assessor`) matches the `legal` agent.
- A signing `Provenance` (activity `LA`) targets that exact current version.
- Sign-off identity is verified:
  - **Direct clinician write:** your `AccessPolicy` restricts `LA` `Provenance` creation to clinicians authorized to sign the target, and `meta.author` matches the `legal` agent. Medplum sets `meta.author` from the authenticated account, so an account cannot spoof the writer. Reading `meta.author` requires the `X-Medplum: extended` header (`MedplumClient` sends it automatically).
  - **Trusted service write:** if a service writes the signing `Provenance` on the clinician's behalf, `meta.author` names that service. The service must verify the clinician's authorization and attribute sign-off itself.

If someone approves AI output without signing it, use an agent of `type` `verifier` instead of `legal`, and leave out the `LA` activity.

To see what the reviewer changed, compare the AI's version with the signed version. Comparing versions requires the `vread` and `history` `AccessPolicy` interactions. See [Resource History](/docs/fhir-datastore/resource-history).

## When the Flow Is Different

- **One AI run writes several resources.** For example, a scribe also drafts `Condition` and order resources. Label each one, use its non-final status, and list them all as targets of one `Provenance`.
- **AI output is copied into another resource.** For example, an accepted draft becomes a `Composition`, or a signed note is rendered to a PDF `DocumentReference`. The new resource is AI-influenced, so it gets the `AIAST` label too. List the AI draft's version in the `entity` of that resource's `Provenance`.
- **One AI's output feeds another AI.** For example, a speech-to-text transcript that feeds a scribe is AI output. Label the transcript, write a `Provenance` for it, and list the transcript as a `source` entity on the next `Provenance`. If you also cite the upstream `Provenance` itself, grant the AI account `read` on `Provenance`.
- **A person saves the AI's suggestion.** For example, a clinician accepts a suggested code. The app path (or a trusted service) that saves it must add the `AIAST` label and write a `CREATE` or `UPDATE` `Provenance` listing the clinician as `author` and the AI `Device` as `informant`, even though a human account triggers the write.

## Enforce the Rules with an AccessPolicy

Use [write constraints](/docs/access/access-policies#write-constraints) with `%before` to enforce these rules regardless of what the account sends.

Turn on [`checkReferencesOnWrite`](/docs/self-hosting/project-settings) so an account can reference only resources it can read (see [FHIR Interactions](/docs/access/access-policies#fhir-interactions)). It skips absolute `http(s)` URLs, which is why the `Provenance` write constraint below requires relative references. It also verifies only that the referenced resource exists and is readable, not that a `/_history/{versionId}` version ID is valid.

In a multi-tenant project, scope each account to one tenant as [Tenant Assignment and Access](/docs/access/multi-tenant-access-policy) describes. A `Provenance` targeting a clinical resource is not in the FHIR Patient compartment, so it does not inherit the patient's tenants in `meta.accounts` and fails creation under a `_compartment` criterion unless a tenant is stamped on create:

- **Tenant-specific `Patient` with single-tenant memberships:** set top-level `AccessPolicy.compartment` on each single-tenant AI and clinician membership so Medplum stamps the tenant onto `meta.accounts` on create and preserves `meta.author`.
- **Multi-tenant memberships:** never set `AccessPolicy.compartment` on a membership with multiple tenant policies, because Medplum applies only the last policy's compartment. Instead, have a trusted project-admin service [assign `meta.accounts` during the write](/docs/api/fhir/operations/set-accounts#assign-accounts-during-a-resource-write).
- **Shared `Patient` records:** ordinary writes inherit all of the `Patient`'s tenants, which would expose drafts, input `DocumentReference` resources, and their `Binary` files to other tenants. Use [Clinical-record isolation](/docs/tenancy-design/patient-records#clinical-record-isolation) and assign `meta.accounts` during the write from the first write onward. See Step 5 for sign-off attribution when a trusted service writes the signing `Provenance`.

For the AI account:

- Grant only the resource types it writes, plus `read` on every resource type it references, `search` on any type it conditional-creates (conditional create runs a search), and `history` on draft types if it recovers lost create responses from `_history`. Grant no `delete`, no wildcard entry, and no write on `Device`, `AccessPolicy`, `ProjectMembership`, `ClientApplication`, or `Bot`.
- On each draft type, require the `AIAST` label, the non-final status, and an empty reviewer field (`assessor.empty()` for `ClinicalImpression`) on every write. On update, also require that the previous version already carried `AIAST`, was non-final, and had an empty reviewer field so the AI account cannot take over an unsigned clinician draft or edit a reviewed draft (for `ClinicalImpression`; swap in the non-final value from Step 3 and your reviewer field for other types):

  ```
  %before.exists() implies (%before.meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists() and %before.status = 'in-progress' and %before.assessor.empty())
  ```

  Reject any change of `subject` or `encounter`.

- Restrict supporting resources so the AI account cannot alter history or disguise clinical notes as input prompts:
  - **`Provenance` (`["create", "search"]`):** scope `search` by tenant or `agent-role=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS|Artificial-Intelligence` so conditional create can deduplicate retries without editing the policy on every release. Require relative `target` references to your draft types only (allowing `/_history/{versionId}`), relative `entity.what` references, the `AIAST` reason, and a `CREATE` or `UPDATE` activity. Reject `contained` and `signature`, and restrict every agent to a `Device` `author` so the AI account cannot forge approvals or use unchecked `#` references:

    ```
    contained.empty() and signature.empty() and agent.exists() and agent.all(who.reference.startsWith('Device/') and type.coding.count() = 1 and type.coding.code = 'author')
    ```

  - **Input `DocumentReference` (`["create", "read"]`):** scope the entry with `criteria` `DocumentReference?type=http://terminology.hl7.org/CodeSystem/AIinputsCS|AIInputPrompt` so `read` covers only input prompts (put readable sources such as transcripts on a separate read-only entry). In `writeConstraint`, require that single `AIInputPrompt` type coding and reject `docStatus` and `authenticator` so the AI account cannot write clinical notes under this rule. Include `read` so `checkReferencesOnWrite` allows `Binary.securityContext` and `Provenance.entity.what` to reference it. If you support inputs over 1 MB, also grant `update` constrained to setting one canonical `Binary/{id}` URL once (alongside checks keeping every other field unchanged except server-managed metadata):

    ```
    %before.exists() implies (%before.content.attachment.url.empty() and content.count() = 1 and content.attachment.data.empty() and content.attachment.url.matches('^Binary/[A-Za-z0-9.-]{1,64}$'))
    ```

  - **`Binary` (`["create"]`):** require a `DocumentReference` `securityContext`.

For reviewers and any other account that updates AI-drafted resources:

- Require the reviewer field to name the signed-in clinician on every write so the reviewer's first edit locks the AI account out and cannot name another clinician. Quote `%profile`, because Medplum substitutes it as raw text in policy JSON:

  ```
  assessor.reference = '%profile'
  ```

- Reject any update that removes the `AIAST` label:

  ```
  (%before.exists() and %before.meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()) implies meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()
  ```

- Grant no `delete` on AI-drafted resource types. Delete bypasses write constraints, which would let an account delete a labeled resource and create an unlabeled copy.
- Grant `create` on `Provenance` constrained to signing (`LA` with `legal`) or approval (`verifier` without `LA`) `Provenance`, requiring every `legal` or `verifier` agent to match the signed-in clinician:

  ```
  agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).exists() and agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).all(who.reference = '%profile') and activity.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-DataOperation').empty() and (agent.where(type.coding.where(code = 'legal').exists()).exists() implies activity.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion' and code = 'LA').exists()) and (agent.where(type.coding.where(code = 'legal').exists()).empty() implies activity.coding.where(code = 'LA').empty())
  ```

  Also grant `read` on draft target types, `read` and `search` on `Provenance`, and `read` on `Device`, `Organization`, and their own `Practitioner` so `checkReferencesOnWrite` passes, plus `vread` and `history` on draft types if reviewers compare versions. If clinicians also write `CREATE` or `UPDATE` `Provenance` directly for in-session assistants or accepted suggestions (instead of routing through a trusted service), allow that branch in the same `Provenance` `create` entry's `writeConstraint` by wrapping each branch in parentheses and joining them with `or` (or use separate entries with `activity` `criteria`). Pin that branch to `activity.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-DataOperation' and (code = 'CREATE' or code = 'UPDATE')).exists()`, forbid `legal` and `verifier` agents (`agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).empty()`), require `author` = `'%profile'` and a `Device` agent, and reject `signature`.

- Grant `read` on `Binary` and the input `DocumentReference` to whoever reviews what the AI was given.

Apply these rules to both policies:

- Place each `writeConstraint` on the entry that grants the write. The first matching entry wins, so an earlier broad entry bypasses later constraints.
- List `interaction` on every entry, because omitting `interaction` allows `delete` (unless `readonly: true` is set).
- `AccessPolicy` cannot require `If-Match`, so your application must send it.

## Find AI-Involved Data

The rows use the scribe's `ClinicalImpression`. For another type, swap the resource type and use the search parameter for its non-final value from Step 3.

| Question                          | Search                                                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| AI-involved resources             | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST`                      |
| AI drafts awaiting review         | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST&status=in-progress`   |
| `Provenance` naming an AI         | `Provenance?agent-role=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                |
| `Provenance` for one release      | `Provenance?agent=Device/{id}`                                                                                       |
| Everything one input produced     | `Provenance?entity=DocumentReference/{id}`                                                                           |
| All AI releases                   | `Device?type=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                          |
| A resource's signing `Provenance` | `Provenance?target=ClinicalImpression/{id}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion\|LA` |

Because the signing `Provenance` also lists the AI `Device` as an agent, `Provenance?agent=Device/{id}` returns both AI-write and signing `Provenance` resources. Add `&activity=` to filter by activity.

## Medplum Limitations

- **`Provenance?reason=AIAST` does not work.** Medplum has no `reason` search parameter on `Provenance`. Use `agent-role`.
- **`DocumentReference` has no `docStatus` search parameter.** Search AI-involved `DocumentReference` resources by `_security`, then filter by `docStatus` in application code.
- **Do not load the IG's [`AI-Provenance`](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Provenance.html) `StructureDefinition`.** Its `profile` discriminator is not supported by Medplum's [validator](/docs/fhir-datastore/profiles). If Medplum resolves it (uploaded to your project or exported by a linked project), writes claiming the profile fail in strict mode (the default) and log a warning in loose mode; if it is not loaded, Medplum skips profile validation. Write `Provenance` resources that conform to the profile, omit the profile URL from `meta.profile`, and validate against the IG externally if needed.
- **`Device.version` is not searchable.** Search by `Device.identifier` or `Device.type`.

## What Not to Do

- Do not rely on `meta.author` or `AuditEvent` to track AI involvement. `meta.author` identifies only the authenticated account, and `AuditEvent` logs API access; neither captures the AI model, release, or input.
- Do not mark AI involvement with a custom extension or a `meta.tag`. Use the `AIAST` label.
- Do not name the AI only by `display`. Reference a `Device`.
- Do not use the `assembler` agent type for a generative model. Match the agent type to the AI's role: use `author` when the AI drafts the resource, or `informant` when it supplies a suggestion that a person authors.

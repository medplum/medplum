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
    AIReceipt["Provenance<br/>(AI receipt)"]
    SignReceipt["Provenance<br/>(signing receipt)"]
    Device["Device<br/>(AI release)"]
    Input["DocumentReference + Binary<br/>(AI input)"]
    Transcript["DocumentReference<br/>(visit transcript)"]
    Practitioner["Practitioner<br/>(clinician)"]

    AIReceipt -->|"target (AI version)"| Note
    AIReceipt -->|"agent (author)"| Device
    AIReceipt -->|"entity (derivation)"| Input
    AIReceipt -->|"entity (source)"| Transcript
    SignReceipt -->|"target (signed version)"| Note
    SignReceipt -->|"agent (legal)"| Practitioner
    SignReceipt -->|"agent (author)"| Device
    SignReceipt -->|"entity (source)"| AIReceipt
```

## The Rules

1. **Label every AI-influenced resource.** Put the `AIAST` security label from `http://terminology.hl7.org/CodeSystem/v3-ObservationValue` in `meta.security`. This is the IG's [baseline requirement](https://hl7.org/fhir/uv/aitransparency/1.0.0/requirements.html#resource-label): every AI-influenced resource must carry it. A `Provenance` is optional, but if you record one it must conform to the IG's [`AI-Provenance` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Provenance.html), and every target must carry the label. Step 4 shows a receipt that conforms.
2. **Never remove the label.** It stays after a clinician reviews, edits, or signs. It says AI was involved, not whether anyone reviewed the output.
3. **Represent each AI release as a `Device`.** A new model, prompt, or setting is a new `Device`.
4. **Record each AI write in a `Provenance`.** Name the `Device`, the input, and the resource version the AI wrote.
5. **Keep AI output non-final until a person approves or signs it.**
6. **Enforce rules 1, 2, and 5 with an [AccessPolicy](/docs/access/access-policies).** Profile validation does not enforce them.

## Identities

- **AI login:** a `Bot` or `ClientApplication` with its own `ProjectMembership` and AccessPolicy, not a project admin and not a user's token. If a Bot also does other work, move the AI writes into a Bot that does only that, so its policy stays narrow. Leave [`runAsUser`](/docs/bots/bot-run-as-user) unset, or the Bot writes under the caller's policy.
- **Assistant in the user's session:** some assistants, such as [Spaces](/docs/provider/spaces), run the AI's FHIR requests under the signed-in user's own AccessPolicy. There is no separate AI login, so the user's policy is the only limit on what the AI can write. The app code that runs the AI's writes must add the `AIAST` label and write the receipt, with the user as a second agent. Reads need neither.
- **AI release:** a `Device`. It cannot log in.
- **Reviewer, such as a clinician:** their own login. Review, approval, and sign-off happen under it.

Turn on [`checkReferencesOnWrite`](/docs/self-hosting/project-settings) so a login can only reference resources it can read (see [FHIR Interactions](/docs/access/access-policies#fhir-interactions)). The check skips absolute `http(s)` URLs. In a multi-tenant project, scope each login to one tenant as [Tenant Assignment and Access](/docs/access/multi-tenant-access-policy) describes. A receipt does not inherit its target's tenant, so also set `AccessPolicy.compartment` on each per-tenant policy. The server then adds that tenant to `meta.accounts` on every resource the login creates.

## Step 1: Create a Device for Each AI Release

Create one `Device` per release, following the IG's [`AI-Device` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Device.html), and never edit it. A release is the product, the model version, the prompt or template version, and the generation settings.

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

Set the `Binary`'s [security context](/docs/access/binary-security-context) to the input `DocumentReference`, not the Patient or Encounter, so only logins that can read that `DocumentReference` can read the prompt. Create both in one `transaction` Bundle with `urn:uuid` references, `DocumentReference` first. Hosted Medplum does not process the Bundle atomically, so check both response entries. See [Batch Requests](/docs/fhir-datastore/fhir-batch-requests).

If a vendor hosts the model and you cannot see its prompt, store what you sent it and any template ID.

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

The AI login writes its output with the `AIAST` label and a non-final status. The label goes in `meta.security` as a `Coding`:

```json
"meta": { "security": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationValue", "code": "AIAST" }] }
```

Use a [conditional create](/docs/fhir-datastore/working-with-fhir#creating-patient) keyed on `identifier` so a retry does not make a second draft.

| Resource                              | Non-final value                           |
| ------------------------------------- | ----------------------------------------- |
| `ClinicalImpression`                  | `status = in-progress`                    |
| `Composition`                         | `status = preliminary`                    |
| `DocumentReference`                   | `docStatus = preliminary`                 |
| `Observation`, `RiskAssessment`       | `status = preliminary`                    |
| `ServiceRequest`, `MedicationRequest` | `status = draft`                          |
| `Condition`, `AllergyIntolerance`     | `verificationStatus` coding `unconfirmed` |

To regenerate, update the draft with [`If-Match`](/docs/fhir-datastore/updating-data#preventing-lost-updates-with-version-checking) on the version the AI last wrote. A `DocumentReference` can instead be replaced: create a new one with `relatesTo` `replaces` and set the old one's `status` to `superseded`. Either way, write a new receipt for the new version and keep the label.

## Step 4: Write the AI Receipt

After each AI write, the AI login creates a `Provenance`:

- `target`: the resource (`{ResourceType}/{id}`), so searches find the receipt, and the version the AI wrote (`{ResourceType}/{id}/_history/{versionId}`).
- `agent`: the `Device`, with `type` `author`, `role` `Artificial-Intelligence`, and `onBehalfOf` the Organization.
- `entity`: each input prompt `DocumentReference` with `role` `derivation`, and other inputs, such as the transcript, with `role` `source`.
- `activity`: `CREATE` or `UPDATE` from `http://terminology.hl7.org/CodeSystem/v3-DataOperation`.
- `reason`: `AIAST`.
- `recorded`: when the receipt was written.

<details>
<summary>Example: the scribe's receipt</summary>

```json
{
  "resourceType": "Provenance",
  "target": [
    { "reference": "ClinicalImpression/example-scribe-note" },
    { "reference": "ClinicalImpression/example-scribe-note/_history/11111111-1111-4111-8111-111111111111" }
  ],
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

1. Update the resource to its final status with `If-Match`, set the lock field your policy uses (in the example, `assessor`), and keep the label.
2. Create a signing `Provenance` that targets the resource and the signed version, with:
   - `activity` `LA` from `http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion`
   - the Practitioner as an agent with `type` `legal`, and the AI agent from Step 4
   - the latest AI receipt in `entity` with `role` `source`
   - `reason` `AIAST`
   - `recorded`, when the clinician signed

The two writes are not atomic. Treat the resource as signed only when an `LA` receipt targets its current version and that receipt's `meta.author` is the clinician named as the `legal` agent.

If someone approves AI output without signing it, use an agent of `type` `verifier` instead of `legal`, and leave out the `LA` activity.

To see what the reviewer changed, compare the AI's version with the signed version. This needs `vread` and `history`. See [Resource History](/docs/fhir-datastore/resource-history).

## When the Flow Is Different

- **One AI run writes several resources.** For example, a scribe also drafts Conditions and orders. Label each one, use its non-final status, and list them all as targets of one receipt.
- **AI output is copied into another resource.** For example, an accepted draft becomes a `Composition`, or a signed note is rendered to a PDF `DocumentReference`. The new resource is AI-influenced, so it gets the `AIAST` label too. List the AI draft's version in the `entity` of that resource's `Provenance`.
- **One AI's output feeds another AI.** For example, a speech-to-text transcript that feeds a scribe is AI output. Label it, write a receipt for it, and list it as a `source` entity on the next receipt.
- **A person saves the AI's suggestion.** For example, a clinician accepts a suggested code. The app path that saves it must add the `AIAST` label and write the receipt, even though a human login makes the write.

## Enforce It with the AccessPolicy

Use [write constraints](/docs/access/access-policies#write-constraints) with `%before` to make the rules hold no matter what the client sends.

For the AI login:

- Grant only the resource types it writes, plus read on the resources it references, and `search` on any type it conditional-creates. No delete, no wildcard entry, no write on `Device` or on access resources.
- On each draft type, require the label and the non-final status. On update, also require that the previous version was non-final and that its lock field is still empty, for example `%before.exists() implies %before.assessor.empty()`. Reject a change of subject or encounter.
- Make `Provenance`, the input `DocumentReference`, and `Binary` create-only. On `Provenance`, require relative `target` references to your draft types only, a `Device` as the only agent, the `AIAST` reason, and a `CREATE` or `UPDATE` activity, and reject `signature`. On the input, require the single `AIInputPrompt` type coding and no `docStatus` or `authenticator`. On `Binary`, require a `DocumentReference` security context.

For reviewers and any other login that updates AI-drafted resources:

- Require the lock field on every write, for example `assessor.exists()`, so the reviewer's first edit locks the AI out.
- Reject any update that removes the label:

  ```
  (%before.exists() and %before.meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()) implies meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()
  ```

- Grant no delete on AI-drafted resource types. Delete does not run write constraints, so it would let a login replace a labeled resource with an unlabeled copy.
- Grant read on `Binary` and the input `DocumentReference` to whoever reviews what the AI was given.

Put each constraint on the entry that grants the write. The first matching entry wins, so an earlier broad entry skips it. List `interaction` on every entry, because an entry without it allows delete. A policy cannot require `If-Match`, so the writer must send it.

## Find AI-Involved Data

The rows use the scribe's `ClinicalImpression`. For another type, swap the resource type and use the search parameter for its non-final value from Step 3. `DocumentReference` has no `docStatus` search parameter.

| Question                      | Search                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| AI-involved resources         | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST`                      |
| AI drafts awaiting review     | add `&status=in-progress`                                                                                            |
| Receipts that name an AI      | `Provenance?agent-role=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                |
| Receipts for one release      | `Provenance?agent=Device/{id}`                                                                                       |
| Everything one input produced | `Provenance?entity=DocumentReference/{id}`                                                                           |
| All AI releases               | `Device?type=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                          |
| A resource's signing receipts | `Provenance?target=ClinicalImpression/{id}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion\|LA` |

## Limits on Medplum

- **`Provenance?reason=AIAST` does not work.** Medplum has no `reason` search parameter on `Provenance`. Use `agent-role`.
- **Do not load the IG's [`AI-Provenance`](https://hl7.org/fhir/uv/aitransparency/1.0.0/StructureDefinition-AI-Provenance.html) StructureDefinition.** Its `profile` discriminator is not supported by Medplum's [validator](/docs/fhir-datastore/profiles), so every write that claims the profile fails. Write receipts that conform to the profile, as in Step 4, but leave it out of `meta.profile`.
- **`Device.version` is not searchable.** Search by `Device.identifier` or `Device.type`.
- **`meta.author` and AuditEvent are not the AI record.** They name the login and record access, not the model, release, or input.

## What Not to Do

- Do not mark AI involvement with a custom extension or a `meta.tag`. Use the `AIAST` label.
- Do not name the AI only by `display`. Reference a `Device`.
- Do not use the `assembler` agent type for a generative model. Use `author`.

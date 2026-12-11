---
id: recording-ai-involvement
title: Recording AI Involvement
weight: 120
docs_tags: [ai, provenance, compliance]
---

An AI scribe drafts a clinical assessment from a visit transcript. The clinician edits the assessment and signs it. Later, another clinician wants to know what changed between the draft and the signed assessment.

In this example, the scribe saves the assessment as a [`ClinicalImpression`](/docs/api/fhir/resources/clinicalimpression). Two [`Provenance`](/docs/api/fhir/resources/provenance) resources identify the version the scribe drafted and the version the clinician signed. You can compare those versions and trace the draft back to the AI release, prompt and transcript.

The [HL7 AI Transparency on FHIR implementation guide](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/requirements.html#resource-label) (IG) requires the `AIAST` security label in `meta.security` on every FHIR resource that AI helps create or change. Keep the label after a clinician edits or signs the resource. The label alone doesn't tell you whether anyone reviewed it.

The IG makes `Provenance` optional. If you use `Provenance` to describe AI involvement, follow the [`AI-Provenance` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Provenance.html) and apply `AIAST` to every resource that `Provenance.target` references.

```mermaid
flowchart TD
    Assessment["ClinicalImpression<br/>(AIAST label)"]
    AIProv["Provenance<br/>(scribe draft)"]
    SignProv["Provenance<br/>(sign-off)"]
    Device["Device<br/>(AI release)"]
    Input["DocumentReference (prompt)<br/>points to Binary"]
    Transcript["DocumentReference<br/>(visit transcript)"]
    Practitioner["Practitioner<br/>(clinician)"]

    AIProv -->|"target (draft version)"| Assessment
    AIProv -->|"agent.who (type: author)"| Device
    AIProv -->|"entity.what (role: derivation)"| Input
    AIProv -->|"entity.what (role: source)"| Transcript
    SignProv -->|"target (signed version)"| Assessment
    SignProv -->|"agent.who (type: legal)"| Practitioner
    SignProv -->|"agent.who (type: author)"| Device
    SignProv -->|"entity.what (role: source)"| AIProv
```

{{< info title="About this example" >}}
Version 1.0.0 of the IG is a Standard for Trial Use (STU 1). Its profiles and codes may change. This example doesn't establish regulatory compliance. Check disclosure requirements with your compliance team.
{{< /info >}}

## Set up access for the scribe and clinician

The scribe and the clinician need different permissions. The scribe can create and revise a draft until the clinician saves the first edit. Only the clinician can finalize and sign the assessment.

- **Scribe.** Run the scribe as a dedicated [`Bot`](/docs/api/fhir/medplum/bot) or authenticate an external scribe with a [`ClientApplication`](/docs/auth/client-credentials). Give the `Bot` or `ClientApplication` its own `ProjectMembership` and [`AccessPolicy`](/docs/access/access-policies). Leave `ProjectMembership.admin` unset or `false`. For a `Bot`, leave [`Bot.runAsUser`](/docs/bots/bot-run-as-user) unset or `false` so the `Bot` uses its own permissions.
- **Clinician.** Each clinician signs in with their own credentials. In this example, `ProjectMembership.user` references the clinician's `User`, and `ProjectMembership.profile` references their `Practitioner`. Use that `Practitioner` reference in `ClinicalImpression.assessor` and `Provenance.agent.who` when the clinician signs.

[Configure the access policies](#enforce-the-rules-with-an-accesspolicy) before you enable the scribe. Profile validation alone can't enforce who can edit or sign a `ClinicalImpression`. For an assistant that runs in the clinician's session, see [Other workflows](#other-workflows).

## Step 1: Create a Device for each AI release

The [`Device`](/docs/api/fhir/resources/device) identifies the AI release that generated the draft. The scribe's `Bot` or `ClientApplication` can stay the same across releases. In that case, neither `meta.author` nor the `AuditEvent` for the request tells you which release generated the draft.

As part of deploying the scribe, create a `Device` that follows the [`AI-Device` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Device.html). Whenever you change the product, model, prompt template or generation settings, create a new `Device`. Leave the previous `Device` unchanged so earlier `Provenance` resources still identify the release that produced each draft.

- Set `Device.type` to `Artificial-Intelligence` from `http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS`.
- Use `Device.identifier` to identify the release in your application.
- Use `Device.version` to record the versions of the model, prompt template and generation settings. If the vendor exposes only a product or template version, record it and set the model version to `unknown`.

Medplum validates the profiles in Steps 1 and 2 only if your project or a linked project supplies the `StructureDefinition` named in `meta.profile`. See [Profiles](/docs/fhir-datastore/profiles).

<details>
<summary>Example: Device for the scribe release</summary>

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

## Step 2: Store the prompt

Before calling the model, save the exact prompt in a [`Binary`](/docs/fhir-datastore/binary-data). If your vendor doesn't expose the prompt, save what you sent to the vendor and any template ID.

Create a `DocumentReference` for the prompt and follow the [`AI-InputPrompt` profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-InputPrompt.html). Set `DocumentReference.type` to `AIInputPrompt` from `http://terminology.hl7.org/CodeSystem/AIinputsCS`. Apply `AIAST` to the `DocumentReference` only if AI helped produce the prompt.

Link the two resources so the application can retrieve the prompt and Medplum can check access to it.

- `DocumentReference.content[0].attachment.url` points to the `Binary` that contains the prompt.
- [`Binary.securityContext`](/docs/access/binary-security-context) references the `DocumentReference`. Anyone reading the `Binary` also needs permission to read that `DocumentReference`.

Submit both resources in a `Bundle` with `type` set to `transaction`. Use `urn:uuid` references as shown below. Put the `DocumentReference` first so Medplum can check `Binary.securityContext` when it creates the `Binary`. `Project.checkReferencesOnWrite` checks FHIR `Reference` values. It skips `Attachment.url`.

On [hosted Medplum](/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions), either entry can fail independently. **Check both entries in the response `Bundle` before calling the model.**

<details>
<summary>Example: the Bundle for the scribe's prompt</summary>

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
        "identifier": [{ "system": "https://example.com/ai-input", "value": "example-encounter-scribe-prompt" }],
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
        "data": "U3VtbWFyaXplIHRoZSB2aXNpdC4="
      }
    }
  ]
}
```

</details>

<details>
<summary>If Medplum creates only the DocumentReference</summary>

Omit that `DocumentReference` from `Provenance.entity`. Submit a new `Bundle` with a new `DocumentReference.identifier`. If you retry with `ifNoneExist` and the original identifier, Medplum can reuse the original `DocumentReference` and create a new `Binary`. The original attachment URL won't point to the new `Binary`.

Have a project administrator set `DocumentReference.status` to `entered-in-error` on the unused `DocumentReference` or delete it.

</details>

<details>
<summary>When to upload the prompt separately</summary>

On hosted Medplum, the [synchronous batch request limit](/docs/fhir-datastore/fhir-batch-requests#asynchronous-batch-requests) is 8 MB. On a self-hosted server, [`maxJsonSize`](/docs/self-hosting/server-config#maxjsonsize) defaults to 1 MB. Count the entire `Bundle`, including the base64 encoding, which adds about a third to the prompt's size. Medplum also limits the size of decoded `Binary.data` to 1 MB by default.

If the decoded prompt exceeds the `Binary.data` limit or the entire `Bundle` exceeds your server's request size limit, [allow a one-time update](#input-files) to the `DocumentReference` and upload the prompt separately.

1. Create the `DocumentReference` with `content[0].attachment.contentType` set and `content[0].attachment.url` omitted.
2. Stream the prompt to `POST /fhir/R4/Binary`. Set `Content-Type` to the same value as `content[0].attachment.contentType`. Set `X-Security-Context` to `DocumentReference/{id}` using the ID from the first step.
3. Set `DocumentReference.content[0].attachment.url` to `Binary/{id}` using the ID from the upload.

</details>

## Step 3: Create the draft ClinicalImpression

The scribe sets `ClinicalImpression.status` to `in-progress` and adds `AIAST` to `meta.security`. Leave `ClinicalImpression.assessor` empty until the clinician edits or signs the draft. The scribe's `AccessPolicy` uses this field to prevent further edits by the scribe once the clinician takes over.

```json
{
  "resourceType": "ClinicalImpression",
  "meta": {
    "security": [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationValue", "code": "AIAST" }]
  },
  "identifier": [{ "system": "https://example.com/scribe-draft", "value": "example-draft-1" }],
  "status": "in-progress",
  "subject": { "reference": "Patient/example-patient" },
  "encounter": { "reference": "Encounter/example-encounter" },
  "note": [{ "text": "Draft assessment for clinician review." }]
}
```

Give each draft a unique `ClinicalImpression.identifier`. Before submitting the draft, save that identifier and the generation time in your application along with references to the `Device` and the `DocumentReference` resources for the prompt and transcript. Use the identifier for a [conditional create](/docs/fhir-datastore/working-with-fhir#creating-patient) and reuse it on retries. For the draft above, send `If-None-Exist: identifier=https://example.com/scribe-draft|example-draft-1`.

- **`201 Created`** means Medplum created the `ClinicalImpression`. Save the returned `meta.versionId` for Step 4.
- **`200 OK`** means Medplum found a matching `ClinicalImpression`. The returned version may include later edits. Retrieve the original version ID from your application's records or [`_history`](/docs/fhir-datastore/resource-history).

`MedplumClient.createResourceIfNoneExist` returns the resource without the HTTP status. If you use this helper, follow the `200 OK` instructions unless you already know the original version ID.

Medplum returns history newest first. If necessary, use `_count` and `_offset` to reach the earliest version. Send `X-Medplum: extended` and check `meta.author` on that version. For a direct write, it references the scribe's `Bot` or `ClientApplication`. If a trusted service created the draft, verify the run against the service's records.

On a retry, use the `Device`, inputs and generation time from the original run. Checking `meta.author` alone won't distinguish two releases that use the same `Bot` or `ClientApplication`. If you can't match the original version to the run, resolve the discrepancy before creating the `Provenance` resource.

### Draft status by resource type

| Resource                              | Draft status                                  |
| ------------------------------------- | --------------------------------------------- |
| `ClinicalImpression`                  | `status = in-progress`                        |
| `Composition`                         | `status = preliminary`                        |
| `DocumentReference`                   | `status = current`, `docStatus = preliminary` |
| `Observation`, `RiskAssessment`       | `status = preliminary`                        |
| `ServiceRequest`, `MedicationRequest` | `status = draft`                              |

For `Condition` and `AllergyIntolerance`, `verificationStatus` describes clinical certainty. A clinician can approve an assessment while the diagnosis remains uncertain. Track review separately, or create the `Condition` or `AllergyIntolerance` only after the clinician reviews the suggestion.

### Regenerate a draft

Treat regeneration as a new run. To avoid overwriting a clinician's edits, update the `ClinicalImpression` with [`If-Match: W/"{versionId}"`](/docs/fhir-datastore/updating-data#preventing-lost-updates-with-version-checking). Use the `meta.versionId` of the last version the scribe saved in the header. For Step 4, use the new `meta.versionId` from the update response.

If you use `DocumentReference` for the draft, you can create a replacement instead. Set `relatesTo.code` to `replaces` and use `relatesTo.target` to reference the previous `DocumentReference`. Mark the previous `DocumentReference` as `superseded` in `status`. Keep `AIAST` on both resources and create a `Provenance` resource for the replacement.

## Step 4: Record how the scribe created or updated the draft

Each time the scribe creates or updates a resource, create a `Provenance` resource to record the change. Set `Provenance.activity` to `CREATE` for a new resource, including a replacement `DocumentReference`. Use `UPDATE` when the scribe revises an existing resource.

Use a conditional create for the `Provenance` resource. Include the exact version of the draft, the activity and the `Device` in the `If-None-Exist` header. For a new draft, use the following header value.

```
target={ResourceType}/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DataOperation|CREATE&agent=Device/{deviceId}
```

Medplum searches for a match and, if it finds none, creates the `Provenance` resource in the same serializable transaction. To prevent duplicates, reuse the same header value on retries and make sure the scribe has permission to find the original `Provenance` resource.

Populate the following fields on `Provenance`.

- `target` contains two references. Use `{ResourceType}/{id}` so you can search by resource ID. Add `{ResourceType}/{id}/_history/{versionId}` to identify the exact version the scribe saved.
- `occurredDateTime` is when the scribe generated the draft. `recorded` is when the application recorded the activity.
- `agent.who` references the `Device` from Step 1. Set `agent.type` to `author` and `agent.role` to `Artificial-Intelligence`. Use `agent.onBehalfOf` to reference the `Organization` the scribe acts for.
- Add an `entity` entry for each input and reference its `DocumentReference` in `entity.what`. Set `entity.role` to `derivation` for the prompt and `source` for the visit transcript.
- `activity` uses `CREATE` or `UPDATE` from `http://terminology.hl7.org/CodeSystem/v3-DataOperation`.
- `reason` uses the same `AIAST` coding as `ClinicalImpression.meta.security`.

If the prompt or transcript can change, reference the version of the `DocumentReference` the scribe used (`DocumentReference/{id}/_history/{versionId}`). That version preserves the attachment URL. If the URL is `Binary/{id}`, it still points to the latest content. Prevent updates to the original `Binary` and create a new `Binary` whenever the content changes.

{{< note title="Validating AI-Provenance" >}}
Follow the `AI-Provenance` profile, but omit its URL from `Provenance.meta.profile`. Medplum's [validator](/docs/fhir-datastore/profiles) doesn't support the `profile` discriminator used to distinguish entries in `Provenance.agent` and `Provenance.entity`.

If Medplum can resolve the `StructureDefinition` in your project or a linked project, it rejects writes that declare this profile in strict mode (the default). In loose mode, it logs a warning. If Medplum can't resolve the `StructureDefinition`, it skips the profile check. Use an external validator to check conformance to the IG.
{{< /note >}}

<details>
<summary>Example: Provenance for the scribe's draft</summary>

```json
{
  "resourceType": "Provenance",
  "target": [
    { "reference": "ClinicalImpression/example-assessment" },
    { "reference": "ClinicalImpression/example-assessment/_history/11111111-1111-4111-8111-111111111111" }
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
    { "role": "derivation", "what": { "reference": "DocumentReference/example-scribe-prompt" } },
    { "role": "source", "what": { "reference": "DocumentReference/example-transcript" } }
  ]
}
```

</details>

## Step 5: Review and sign

This example records sign-off on a specific version of the `ClinicalImpression`. The [Visit Templates example](/docs/charting/visit-templates#signing-and-locking-notes) records sign-off on the `Encounter`. That alone doesn't identify which version of the assessment the clinician signed.

When the clinician signs the assessment, the application makes two requests.

First, update the `ClinicalImpression` using `If-Match` for the version the clinician reviewed. Set `status` to `completed` and `assessor` to a reference to the clinician's `Practitioner`. Keep `AIAST` in `meta.security`.

Next, use a conditional create for the sign-off `Provenance`. Set `If-None-Exist` to the following value, using `meta.versionId` from the update response.

```text
target=ClinicalImpression/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion|LA&agent=Practitioner/{practitionerId}
```

- In `target`, reference both the `ClinicalImpression` and the version the clinician signed. Use the two reference formats from Step 4.
- Set `activity` to `LA` from `http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion` and `reason` to `AIAST`.
- Add an `agent` entry with `type` set to `legal` and `who` referencing the clinician's `Practitioner`. Include the `agent` entry for the `Device` from Step 4.
- In `entity.what`, reference the `Provenance` resource for the draft the clinician reviewed. Set `entity.role` to `source`.
- Set `occurredDateTime` to the time the clinician signed and `recorded` to the time the application recorded the sign-off.

<details>
<summary>Example: Provenance for clinician sign-off</summary>

```json
{
  "resourceType": "Provenance",
  "target": [
    { "reference": "ClinicalImpression/example-assessment" },
    { "reference": "ClinicalImpression/example-assessment/_history/22222222-2222-4222-8222-222222222222" }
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

### Retry a sign-off

If you lose the response to the `Provenance` request, retry that request with the same `If-None-Exist` header, clinician and signing time.

If you lose the response to the `ClinicalImpression` update, check `_history` with `X-Medplum: extended` before creating the `Provenance` resource.

- If the reviewed version is still current, retry the update with the same `If-Match` value.
- Otherwise, check that the version immediately after the one reviewed matches the submitted assessment, including `status` and `assessor`. Verify that `meta.author` references the clinician's `Practitioner` or the trusted service that wrote the update. If a service wrote it, confirm the signer in the service's records.
- Use the verified version's `meta.versionId` for sign-off. If you can't identify that version, have the clinician review the current assessment again.

### Verify sign-off

The application can update the `ClinicalImpression` successfully and then fail to create the `Provenance` resource. A `status` of `completed` alone doesn't establish that the clinician signed the assessment. This example records sign-off in the application without a cryptographic [`Provenance.signature`](https://hl7.org/fhir/R4/provenance-definitions.html#Provenance.signature).

Treat the current version of the `ClinicalImpression` as signed only when all four checks pass.

1. `ClinicalImpression.status` is `completed`. The `assessor` reference matches `Provenance.agent.who` on the entry with `type` set to `legal`.
2. `Provenance.activity` includes the `LA` coding and `Provenance.target` references that exact version of the `ClinicalImpression`.
3. `Provenance.reason` includes `AIAST`. The `agent` entry for the `Device` references the same AI release as in Step 4 and includes `Artificial-Intelligence` in `agent.role`.
4. The application can verify who signed the assessment. To read `meta.author`, send `X-Medplum: extended`. `MedplumClient` sends this header automatically.
   - **The clinician signs directly.** Restrict permission to create the `Provenance` resource to clinicians authorized to sign the assessment. Verify that `Provenance.meta.author` references the same `Practitioner` as the `legal` entry.
   - **A trusted service records the sign-off.** Restrict sign-off writes to the trusted service. Verify that `Provenance.meta.author` references the service's `ClientApplication` or `Bot`. The service must verify the clinician's authority to sign and record the clinician's `Practitioner` in `Provenance.agent.who`.

To see what the clinician changed, compare the versions of the `ClinicalImpression` referenced in `Provenance.target` for drafting and sign-off. Use `vread` to fetch a [specific version](/docs/fhir-datastore/resource-history) and `history` to retrieve the version history.

## Search for AI-generated and AI-assisted records

Use the `_security` search parameter to find resources with `AIAST` in `meta.security`. To find out which AI release or inputs contributed to a particular version, search `Provenance`.

| What to find                                                         | Search                                                                                                               |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ClinicalImpression` resources labeled `AIAST`                       | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST`                      |
| `ClinicalImpression` drafts labeled `AIAST`                          | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST&status=in-progress`   |
| `Provenance` resources with `Artificial-Intelligence` in `agent.role` | `Provenance?agent-role=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                |
| `Provenance` resources for one `Device`                              | `Provenance?agent=Device/{id}`                                                                                       |
| `Provenance` resources that cite a `DocumentReference`               | `Provenance?entity=DocumentReference/{id}`                                                                           |
| `Device` resources for AI releases                                   | `Device?type=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS\|Artificial-Intelligence`                          |
| `Provenance` resources for clinician sign-off                        | `Provenance?target=ClinicalImpression/{id}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion\|LA` |

- To find drafts awaiting a first clinician edit, add `&assessor:missing=true` to the `in-progress` search. This works when every clinician edit sets `ClinicalImpression.assessor`.
- Match the reference stored in `Provenance.entity.what`. For a versioned input, use `Provenance?entity=DocumentReference/{id}/_history/{versionId}`.
- Both `Provenance` resources reference the same `Device`. Use the `activity` search parameter to distinguish drafting from sign-off. The sign-off search can return `Provenance` resources for earlier versions, so [verify the current version](#verify-sign-off) before displaying it as signed.

### Search limitations

- `Provenance` has no `reason` search parameter in Medplum. Use `agent-role` to find `Provenance` resources with `agent.role` set to `Artificial-Intelligence`.
- `DocumentReference` has no `docStatus` search parameter in Medplum. Search by `_security`, then check `DocumentReference.docStatus` in your application.
- To find a particular AI release, search `Device` by `identifier`. Medplum doesn't index `Device.version` for search.

## Other workflows

- **A clinician approves a draft without signing it.** Follow the `Provenance` example in Step 5. Keep the `Device` entry and `AIAST` in `reason`. Set the clinician's `agent.type` to `verifier` and omit `activity`. Check that `Provenance.target` references the approved version and that `agent.who` for the `verifier` entry references the clinician's `Practitioner`.
- **The scribe creates or updates several resources.** Apply `AIAST` to each resource. A single `Provenance` resource can reference all the resources that share the same activity and inputs. Use separate `Provenance` resources for `CREATE` and `UPDATE`.
- **The application copies AI-generated content.** If the application includes the assessment in a `Composition` or creates a `DocumentReference` for a PDF of the assessment, apply `AIAST` to the new resource too. Reference the source version of the `ClinicalImpression` in `Provenance.entity.what`.
- **Another model generates the transcript.** Apply `AIAST` to the `DocumentReference` for the transcript and create a `Provenance` resource for transcription. In the scribe's `Provenance` resource, reference that `DocumentReference` in `entity.what` with `entity.role` set to `source`. If you also reference the `Provenance` resource for transcription, grant the scribe `read` on `Provenance`.
- **A clinician accepts a suggested code.** Apply `AIAST` to the resource the clinician creates or updates. Create a `Provenance` resource as in Step 4, with `reason` set to `AIAST` and two `Provenance.agent` entries. In the first, set `who` to the clinician's `Practitioner` reference and `type` to `author`. In the second, set `who` to the `Device` reference, `type` to `informant` and `role` to `Artificial-Intelligence`.

<details>
<summary>Assistants that run in the clinician's session</summary>

Some assistants, including [Spaces](/docs/provider/spaces), use the signed-in clinician's `AccessPolicy`. Spaces doesn't add `AIAST` or create `Provenance` resources automatically.

When an assistant creates or updates a clinical resource in the clinician's session, have the application or a trusted service add `AIAST` and create a `Provenance` resource with `reason` set to `AIAST` and `activity` set to `CREATE` or `UPDATE`. Add a `Provenance.agent` entry for each participant. Use `agent.who` to reference the clinician's `Practitioner` in one entry and the `Device` in the other. Set `agent.type` according to each participant's contribution and include `Artificial-Intelligence` in `agent.role` for the `Device`. Reading a resource alone requires neither labeling nor `Provenance`.

</details>

## Enforce the rules with an AccessPolicy

Use separate `AccessPolicy` resources for the scribe and the clinician. Each FHIRPath example below covers one part of an `AccessPolicy`. Combine these checks with the permissions described in each section.

Use [`AccessPolicy.resource.writeConstraint`](/docs/access/access-policies#write-constraints) to check the contents of a resource when Medplum creates or updates it. In a FHIRPath expression, `%before` refers to the previous version. On create, `%before` is empty.

- Put each `writeConstraint` on the `AccessPolicy.resource` entry that grants the write. Medplum uses the first matching entry, so an earlier, broader entry can bypass later constraints.
- Specify `interaction` on every entry. Omitting it allows `delete` unless you set `readonly` to `true`.
- Send `If-Match` from your application. An `AccessPolicy` cannot require this header.

Enable [`Project.checkReferencesOnWrite`](/docs/self-hosting/project-settings) so Medplum checks whether the caller can read each referenced resource. This check skips references to contained resources and absolute HTTP and HTTPS URLs. It doesn't validate version IDs. Require relative references and verify the version IDs separately.

<details>
<summary>Access across tenants</summary>

Use [parameterized `_compartment` criteria](/docs/access/multi-tenant-access-policy) on each `AccessPolicy.resource` entry that needs tenant restrictions. Combine the tenant criterion with any type or role filters on that entry. These criteria restrict access, including reads and searches. They don't assign a resource to a tenant. For `Binary`, Medplum ignores `AccessPolicy.resource.criteria`. Restrict reads through the `DocumentReference` that `Binary.securityContext` references.

A `Provenance` resource that targets a `ClinicalImpression` doesn't inherit the tenant assignments of the `Patient`. If the tenant policy requires an explicit assignment, have a trusted service with project administrator privileges create `Provenance` resources for both the scribe and the clinician. Send `X-Medplum: extended` so the service can [set `meta.accounts` during the write](/docs/api/fhir/operations/set-accounts#assign-accounts-during-a-resource-write).

If tenants share a `Patient` but [keep clinical records separate](/docs/tenancy-design/patient-records#clinical-record-isolation), an ordinary update can restore all the tenant assignments of the `Patient`. If you use `meta.accounts` to isolate these records, route **every create and update** of the `ClinicalImpression` and the prompt's `DocumentReference` through the service. This includes prompt uploads, draft regeneration, clinician edits and sign-off. Access to the prompt's `DocumentReference` also controls who can read the `Binary`.

For writes that go through the service, omit the corresponding direct write permissions from the scribe's and clinician's policies. Medplum evaluates the service's permissions. The service must check the caller's access to the tenant and the referenced resources. Enforce the rules below in the service using the caller's role and profile. In the service's `AccessPolicy`, `%profile` identifies the service.

On each write, supply the complete list of intended accounts in `meta.accounts`. Preserve `If-Match` and `If-None-Exist` where applicable. Record who requested the write and [verify the signer](#verify-sign-off).

**Existing single-tenant memberships.** The [legacy `AccessPolicy.compartment` field](/docs/access/access-policies#migrating-from-top-level-compartments) adds a reference to `meta.accounts` on create. It doesn't restrict reads or searches. Leave it unset when a `ProjectMembership` uses multiple tenant policies because Medplum uses the last policy that sets `compartment`.

</details>

### Checks for all Provenance writes

For direct writes by the scribe or clinician, add this `writeConstraint` to the `AccessPolicy.resource` entry that grants `create` on `Provenance`. Add the role-specific constraint below as a second `writeConstraint` on the same entry. Both must pass.

This example requires `AIAST` in `reason`, accepts only relative references in `target` and `entity.what`, and rejects contained resources and signatures. It allows `ClinicalImpression` targets and `DocumentReference` or `Provenance` inputs. Adjust the allowed resource types for other workflows.

```
reason.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()
and target.exists() and target.all(
  reference.exists() and reference.matches('^ClinicalImpression/[A-Za-z0-9.-]{1,64}(/_history/[A-Za-z0-9.-]{1,64})?$')
)
and entity.all(
  what.reference.exists() and what.reference.matches('^(DocumentReference|Provenance)/[A-Za-z0-9.-]{1,64}(/_history/[A-Za-z0-9.-]{1,64})?$')
)
and contained.empty() and signature.empty()
```

### Permissions for the scribe

Configure these permissions in the `AccessPolicy` on the `ProjectMembership` for the scribe's `Bot` or `ClientApplication`. Grant `read` on the resources the scribe references, including the `Patient`, `Encounter`, `Device` and `Organization` in this example.

Avoid wildcard entries. Don't grant `delete` or allow the scribe to create or update `Device`, `AccessPolicy`, `ProjectMembership`, `ClientApplication` or `Bot` resources.

#### ClinicalImpression

Grant `create`, `update`, `read` and `search` on `ClinicalImpression`. The conditional create in Step 3 requires `search`. Grant `history` if the scribe uses `_history` to recover the original version ID.

Require `AIAST` in `meta.security`, `status` set to `in-progress` and an empty `assessor` on every write. Reject changes to `subject` or `encounter`.

On update, check that the previous version also had the `AIAST` label, `in-progress` status and an empty `assessor`. This prevents the scribe from editing an unlabeled assessment or one the clinician has already edited. The following constraint checks the proposed version on every write and compares it with the previous version on update.

```
meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()
and status = 'in-progress'
and assessor.empty()
and (%before.exists() implies (
  %before.meta.security.where(system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST').exists()
  and %before.status = 'in-progress'
  and %before.assessor.empty()
  and subject = %before.subject
  and ((encounter.empty() and %before.encounter.empty()) or encounter = %before.encounter)
))
```

#### Provenance

Grant `create` and `search` on `Provenance`. Within the tenant, you can restrict searches to `agent-role=http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS|Artificial-Intelligence`. Require the same coding in `Provenance.agent.role` on create so the conditional create can find the original `Provenance` resource on a retry.

In addition to the [shared checks](#checks-for-all-provenance-writes), require `CREATE` or `UPDATE` in `activity`. Each `agent` must reference a `Device` and specify `author` in `agent.type` and `Artificial-Intelligence` in `agent.role`.

```
activity.coding.where(code = 'LA').empty()
and activity.coding.where(
  system = 'http://terminology.hl7.org/CodeSystem/v3-DataOperation' and (code = 'CREATE' or code = 'UPDATE')
).exists()
and agent.exists() and agent.all(
  who.reference.startsWith('Device/')
  and type.coding.count() = 1
  and type.coding.system = 'http://terminology.hl7.org/CodeSystem/provenance-participant-type'
  and type.coding.code = 'author'
  and role.coding.where(
    system = 'http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS' and code = 'Artificial-Intelligence'
  ).exists()
)
```

#### DocumentReference and Binary {#input-files}

- Grant `create` and `read` on `DocumentReference` with `criteria` set to `DocumentReference?type=http://terminology.hl7.org/CodeSystem/AIinputsCS|AIInputPrompt`. Require that single coding in `DocumentReference.type` and reject `docStatus` and `authenticator`.
- Grant `read` on the transcript's `DocumentReference` in a separate entry. Restrict its `criteria` to the transcripts the scribe can read. For a single transcript, use `DocumentReference?_id={transcriptId}` with the actual ID. An unrestricted entry would grant access to every `DocumentReference` in the project.
- Grant `create` on `Binary` for the prompt. Set `Binary.securityContext` to a relative reference to the prompt's `DocumentReference`. Use this `writeConstraint` on the `Binary` entry to check the reference format.

```
securityContext.reference.matches('^DocumentReference/[A-Za-z0-9.-]{1,64}$')
```

If the scribe retrieves the transcript from a `Binary`, also grant `read` on `Binary` and on the resource its `securityContext` references. Before granting `read`, check that every restricted `Binary` in the project has a `securityContext`. Without one, anyone with `read` access to `Binary` in the project can read its contents.

Apply the following constraint to the prompt's `DocumentReference` on create and update. It requires one attachment, rejects inline data and allows only a relative `Binary` URL.

- **Bundle uploads only.** Require the URL on create by removing `content[0].attachment.url.empty() or` from the expression. Omit `update` permission.
- **Separate uploads.** Grant `update` so the scribe can set `content[0].attachment.url` once. Add constraints to keep all other fields unchanged except for metadata that Medplum manages.

```
type.coding.count() = 1
and type.coding.where(system = 'http://terminology.hl7.org/CodeSystem/AIinputsCS' and code = 'AIInputPrompt').exists()
and docStatus.empty() and authenticator.empty()
and content.count() = 1
and content.attachment.data.empty()
and (
  content[0].attachment.url.empty()
  or content[0].attachment.url.matches('^Binary/[A-Za-z0-9.-]{1,64}$')
)
and (%before.exists() implies (
  %before.content.attachment.url.empty()
  and %before.content.attachment.data.empty()
  and content[0].attachment.url.exists()
))
```

### Permissions for the clinician

The clinician needs access to the `ClinicalImpression` and the resources referenced during sign-off. Configure these permissions in the `AccessPolicy` for the clinician's `ProjectMembership`.

- Grant `read` and `update` on `ClinicalImpression`. Grant `search` if the clinician searches for drafts. Grant `history` to recover a lost update response. Grant `vread` to fetch a specific version.
- Grant `read` on the resources the `ClinicalImpression` references, including the `Patient` and `Encounter` in this example. With `checkReferencesOnWrite` enabled, Medplum checks those references even when they haven't changed.
- Grant `read` and `search` on `Provenance`. Restrict `create` as described below.
- Grant `read` on the `Device`, the `Organization` and the clinician's own `Practitioner`.
- If the clinician reviews the prompt, grant `read` on both the `DocumentReference` for the prompt and the `Binary` that contains it.

#### Editing the assessment

Each time the clinician updates the `ClinicalImpression`, require `assessor` to reference the signed-in clinician's `Practitioner`. The scribe's `%before.assessor.empty()` check then prevents further edits by the scribe. Quote `%profile` because Medplum substitutes the reference as raw text.

```
assessor.reference = '%profile'
```

Apply the following constraint to every `AccessPolicy` that allows updates to the `ClinicalImpression`. It prevents removal of the `AIAST` label. Also omit `delete` from the allowed interactions because deletion bypasses write constraints.

```
(%before.exists() and %before.meta.security.where(
  system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST'
).exists()) implies meta.security.where(
  system = 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue' and code = 'AIAST'
).exists()
```

#### Signing or approving the assessment

Grant `create` on `Provenance` for signing (`legal` with `LA`) or approval (`verifier` without `LA`). For each `Provenance.agent` entry with `type` set to `legal` or `verifier`, require `who` to reference the signed-in clinician's `Practitioner`. Keep `AIAST` in `reason` and the `Artificial-Intelligence` role on the `Device` entry in both cases.

Use the following expression alongside the [shared checks](#checks-for-all-provenance-writes). It allows both actions. For clinicians who can only approve, also require `agent.where(type.coding.where(code = 'legal').exists()).empty()` and `activity.empty()`.

```
agent.where(
  who.reference.startsWith('Device/')
  and role.coding.where(
    system = 'http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS' and code = 'Artificial-Intelligence'
  ).exists()
).exists()
and agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).exists()
and agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).all(who.reference = '%profile')
and activity.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-DataOperation').empty()
and (
  agent.where(type.coding.where(code = 'legal').exists()).exists()
  implies activity.coding.where(system = 'http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion' and code = 'LA').exists()
)
and (
  agent.where(type.coding.where(code = 'legal').exists()).empty()
  implies activity.coding.where(code = 'LA').empty()
)
```

<details>
<summary>Clinicians who also save AI suggestions directly</summary>

If a clinician accepts an AI suggestion in the application, the clinician may also need to create a `Provenance` resource with activity `CREATE` or `UPDATE`. Keep the shared `writeConstraint` in place. In the second `writeConstraint.expression`, combine the signing and approval check with the check below. Enclose each check in parentheses and join them with `or`. This lets a clinician approve a draft even when `Provenance.activity` is absent.

Require at least one `Provenance.agent` entry with `type` set to `author`. In every `author` entry, `who` must reference the signed-in clinician's `Practitioner`. Require a separate entry referencing the `Device` with `type` set to `informant` and `role` set to `Artificial-Intelligence`. Reject `LA` in `activity` and any `Provenance.agent.type` coding of `legal` or `verifier`.

```
activity.coding.where(code = 'LA').empty()
and activity.coding.where(
  system = 'http://terminology.hl7.org/CodeSystem/v3-DataOperation' and (code = 'CREATE' or code = 'UPDATE')
).exists()
and agent.where(type.coding.where(code = 'legal' or code = 'verifier').exists()).empty()
and agent.where(type.coding.where(code = 'author').exists()).exists()
and agent.where(type.coding.where(code = 'author').exists()).all(who.reference = '%profile')
and agent.where(
  who.reference.startsWith('Device/')
  and type.coding.where(code = 'informant').exists()
  and role.coding.where(
    system = 'http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS' and code = 'Artificial-Intelligence'
  ).exists()
).exists()
```

</details>

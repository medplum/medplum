---
id: recording-ai-involvement
title: Recording AI Involvement
description: Use the AIAST label to flag AI-assisted resources and Provenance to compare a scribe's draft with the assessment a clinician signed.
weight: 120
keywords:
  - ai
  - provenance
  - AIAST
  - ClinicalImpression
  - compliance
docs_tags: [ai, provenance, compliance]
---

An AI scribe writes "Fatigue has resolved" in a draft assessment. The clinician changes "resolved" to "improved" and signs the assessment. How can a colleague see what the scribe wrote and what the clinician changed?

Use the `AIAST` security label to show that AI helped write the assessment. The label alone doesn't tell you whether a clinician reviewed it. Two [`Provenance`](/docs/api/fhir/resources/provenance) resources identify the draft and the signed version so you can [compare their text](#compare-the-draft-with-the-signed-assessment).

## Label AI-Assisted Resources

The [HL7 AI Transparency on FHIR implementation guide (STU 1)](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/requirements.html#resource-label) requires `AIAST` in `meta.security` on every resource AI helps create or change. Keep the label when a clinician edits or signs the resource.

In this workflow, the scribe saves the draft as a [`ClinicalImpression`](/docs/api/fhir/resources/clinicalimpression) with `status` set to `in-progress` and the assessment text in `note`. Leave `assessor` empty until the clinician edits or signs the draft. This lets you [find drafts the clinician hasn't edited](#find-ai-assisted-assessments).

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
  "note": [{ "text": "Fatigue has resolved." }]
}
```

Give each assessment a unique `identifier` and keep it through edits and sign-off. Use a [conditional create](/docs/fhir-datastore/working-with-fhir#creating-patient) so retries don't create duplicate assessments.

```http
POST /fhir/R4/ClinicalImpression
If-None-Exist: identifier=https://example.com/scribe-draft|example-draft-1
```

## Record the Scribe's Draft

Before calling the model, identify the AI release and save the prompt and visit transcript. Link the draft to the release and both inputs with `Provenance`. At sign-off, a second `Provenance` links the signed assessment to the draft's `Provenance`.

{{< note title="What the HL7 guide requires" >}}

The HL7 guide makes `Provenance` optional. If you record AI involvement with `Provenance`, follow the [AI-Provenance profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Provenance.html). Include `AIAST` in `reason` and keep the label on each target. The AI agent must reference a `Device` that follows the AI-Device profile and have the `Artificial-Intelligence` role.

The profile requires `agent.type` for the AI and human agents shown here. Choose `agent.type` and `activity` codes that describe what each participant did. For example, this workflow uses `author` for the scribe and `legal` for the signer.

{{< /note >}}

```mermaid
flowchart TD
    Draft["Provenance<br/>(scribe's draft)"] -->|target| V1["ClinicalImpression<br/>(draft version)"]
    Signed["Provenance<br/>(sign-off)"] -->|target| V2["ClinicalImpression<br/>(signed version)"]
    Signed -->|source| Draft
    Signed -->|signer| Clinician["Practitioner<br/>(clinician)"]
    Draft -->|author| Release["Device<br/>(AI release)"]
    Draft -->|prompt| Prompt["DocumentReference<br/>(prompt)"]
    Draft -->|transcript| Transcript["DocumentReference<br/>(transcript)"]
    Signed -->|author| Release
```

### Identify the AI Release

The [`Bot`](/docs/api/fhir/medplum/bot) or [`ClientApplication`](/docs/auth/client-credentials) that saves the draft can stay the same when you change models. Identify each release with a separate [`Device`](/docs/api/fhir/resources/device).

The [AI-Device profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Device.html) requires `Artificial-Intelligence` in `Device.type`. In this workflow, give each release a unique `identifier`. Record the model, prompt template, and settings in `Device.version`. When any of these change, create a new `Device` so earlier drafts still point to the release that produced them.

<details>
<summary>Device for the scribe release</summary>

```json
{
  "resourceType": "Device",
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

### Save the Prompt and Transcript

Your transcription service stores the visit transcript in a [`Binary`](/docs/fhir-datastore/binary-data) and links to it from a [`DocumentReference`](/docs/api/fhir/resources/documentreference). If AI generated or edited the transcript, label both resources with `AIAST`.

The scribe saves the prompt separately. If your vendor doesn't provide the full prompt, save what you sent and include the template ID when available.

1. Create a `DocumentReference` with a unique `identifier` for the prompt. Set `type` to `AIInputPrompt` as specified in the [AI-InputPrompt profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-InputPrompt.html).
2. Upload the prompt as a `Binary`. Set [`Binary.securityContext`](/docs/access/binary-security-context) to reference the `DocumentReference` so readers need access to both resources.
3. Patch `DocumentReference.content[0].attachment.url` to `Binary/{id}`. Read the file back and check that it matches the prompt before calling the model or referencing the prompt in `Provenance`. Repeat this check on retries.

<details>
<summary>Save a prompt with the Medplum SDK</summary>

Reuse the identifier only for retries of the same prompt. The [version check](/docs/fhir-datastore/updating-data#patch-operation) prevents a second upload from replacing the first attachment.

```ts
import { createReference } from '@medplum/core';
import type { DocumentReference } from '@medplum/fhirtypes';

const promptText = 'Summarize the visit.';
const identifier = { system: 'https://example.com/ai-input', value: 'example-scribe-prompt-1' };
let prompt = await medplum.createResourceIfNoneExist<DocumentReference>(
  {
    resourceType: 'DocumentReference',
    identifier: [identifier],
    status: 'current',
    type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/AIinputsCS', code: 'AIInputPrompt' }] },
    subject: { reference: 'Patient/example-patient' },
    context: { encounter: [{ reference: 'Encounter/example-encounter' }] },
    content: [{ attachment: { contentType: 'text/plain' } }],
  },
  `identifier=${identifier.system}|${identifier.value}`
);

if (!prompt.content[0].attachment.url) {
  const binary = await medplum.createBinary({ data: promptText, contentType: 'text/plain', securityContext: createReference(prompt) }, { maxRetries: 0 });
  // Save binary.id before the patch so you can retry the patch on its own.
  prompt = await medplum.patchResource('DocumentReference', prompt.id, [
    { op: 'test', path: '/meta/versionId', value: prompt.meta?.versionId },
    { op: 'add', path: '/content/0/attachment/url', value: `Binary/${binary.id}` },
  ]);
}

const url = prompt.content[0].attachment.url;
const file = url ? await medplum.download(url) : undefined;
if ((await file?.text()) !== promptText) {
  throw new Error('The saved prompt is missing or does not match.');
}
```

If the patch fails, call `medplum.readResource('DocumentReference', prompt.id, { cache: 'reload' })`. If the attachment URL is set, check the file. Otherwise, retry the patch with the saved `Binary` ID and the current `meta.versionId`.

`maxRetries: 0` disables automatic retries of the upload. Losing the upload response can still leave a `Binary` with no link from the `DocumentReference`.

</details>

### Link the Draft to Its Inputs

Save the `id` and `meta.versionId` of the draft when you create it. On a retry, `medplum.createResourceIfNoneExist` can return a later version that includes the clinician's edits.

Use a [conditional create](#retry-a-provenance-write) to record the draft's `Provenance`.

- **Target version.** In `target`, include both `ClinicalImpression/{id}` for searches and `ClinicalImpression/{id}/_history/{versionId}` for the exact version the scribe saved.
- **Author.** In `agent.who`, reference the `Device`. Set `agent.type` to `author` and `agent.role` to `Artificial-Intelligence`.
- **Inputs.** In `entity.what`, reference each input's `DocumentReference`. The AI-Provenance profile requires `entity.role` to be `derivation` for the prompt. Use `source` for the transcript.
- **Activity and timing.** Set `activity` to `CREATE` for the first draft and `reason` to `AIAST`. Set `occurredDateTime` to when the scribe generated the draft and `recorded` to when your app wrote the `Provenance`.

<details>
<summary>Provenance for the scribe's draft</summary>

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

If an input can change, reference the exact version (`DocumentReference/{id}/_history/{versionId}`) the scribe used and leave its `Binary` unchanged.

To regenerate a draft, send [`If-Match: W/"{versionId}"`](/docs/fhir-datastore/updating-data#preventing-lost-updates-with-version-checking) with the version ID the scribe last saved. This prevents the scribe from overwriting a clinician's edits. If the update returns a new `meta.versionId`, create a `Provenance` for that version with `activity` set to `UPDATE`.

## Review and Sign the Assessment

In this workflow, the clinician who reviews the draft also signs it. When the clinician opens the draft, save its `meta.versionId` and the ID of its `Provenance`. Keep these IDs through subsequent edits. Set `ClinicalImpression.assessor` to the clinician's `Practitioner` reference on the first edit or at sign-off if the text hasn't changed.

A trusted service or `Bot` checks that the clinician can sign the assessment. If the clinician saved edits, the service uses [resource history](/docs/fhir-datastore/resource-history) to find the last `in-progress` version with an empty `assessor` before those edits. Otherwise, the version under review is the scribe's draft.

Before signing, check that the draft's `meta.versionId` matches the version ID saved when review began. The saved `Provenance` must record `CREATE` or `UPDATE` for that exact `ClinicalImpression` version.

The service saves the final text in `ClinicalImpression.note`, sets `status` to `completed`, and keeps `AIAST` in `meta.security`. For edits and sign-off, send `If-Match` with the version the clinician just reviewed. If that version is out of date, show the clinician the newer version for review. If the scribe regenerated the draft, use the new draft's IDs.

Once the update succeeds, the service records sign-off with a conditional create on `Provenance`. This workflow relies on [access controls](#control-who-can-edit-and-sign) and doesn't include a digital signature.

- **Signed version.** In `target`, reference both the `ClinicalImpression` and the version the service just saved. Set `activity` to [`LA`](https://hl7.org/fhir/R4/valueset-provenance-activity-type.html) for legal authentication and `reason` to `AIAST`.
- **Signer.** Reference the clinician's `Practitioner` in `agent.who` with `agent.type` set to [`legal`](https://hl7.org/fhir/R4/valueset-provenance-agent-type.html). Set `occurredDateTime` to the signing time.
- **Scribe's draft.** Keep the `Device` agent from the draft. In `entity.what`, reference the draft's `Provenance` saved at the start of review and set `entity.role` to `source`.

<details>
<summary>Provenance for clinician sign-off</summary>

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

{{< tip title="Signing at the Encounter level" >}}

An [`Encounter` sign-off](/docs/charting/visit-templates#signing-and-locking-notes) covers the visit. To show which version of the assessment the clinician signed, also record sign-off on that `ClinicalImpression` version.

{{< /tip >}}

## Retry a Provenance Write

If the assessment write succeeds but the `Provenance` request fails, retry only the `Provenance` request. Reuse the `If-None-Exist` header to match the version, activity, and participant.

<details>
<summary>Which headers to reuse and how to recover a version ID</summary>

For the first draft, match the `CREATE` activity and the `Device`.

```http
If-None-Exist: target=ClinicalImpression/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DataOperation|CREATE&agent=Device/{deviceId}
```

For a regenerated draft, change `CREATE` to `UPDATE` in both the header and `Provenance.activity`.

For sign-off, match the signed version, `LA`, and the clinician's `Practitioner`.

```http
If-None-Exist: target=ClinicalImpression/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion|LA&agent=Practitioner/{practitionerId}
```

**If you lose the response to the assessment write**, check [resource history](/docs/fhir-datastore/resource-history) before you create `Provenance`. Call `medplum.readHistory('ClinicalImpression', id, { offset }, { cache: 'reload' })`. Versions appear newest first. Start at offset `0` and increase it by the number of entries you read.

- **First draft.** Find the oldest version. Check that `meta.author` references the `Bot` or `ClientApplication` that saved the draft and that `note` matches the submitted text.
- **Regeneration.** Save the prior version ID, inputs, and submitted text before each attempt. Allow one regeneration at a time, including retries. Find the version immediately after the one you tried to update. Check `meta.author` and `note` as you would for the first draft. If you can't tell which attempt produced it, wait to record `Provenance` until you can confirm the inputs.
- **Sign-off.** Find the version immediately after the one the clinician reviewed. Check that `meta.author` identifies the service or `Bot` that saved it. Match `assessor` to the clinician who requested sign-off and confirm the final text and `completed` status.

</details>

## Compare the Draft with the Signed Assessment

In the Medplum App, open the `ClinicalImpression`, go to [**History**](/docs/fhir-datastore/resource-history#accessing-history-in-the-medplum-app), and select a version. **Diff** compares it with the previous version.

If the clinician saved an edit before signing, **Diff** compares the signed version with that edit. To compare it with the scribe's last draft, follow the links in `Provenance`.

1. Search for sign-offs by `target` and Medplum's `activity` search parameter.

   ```http
   GET /fhir/R4/Provenance?target=ClinicalImpression/{id}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion|LA
   ```

2. Check that `target` includes the signed version you're viewing and that the `legal` agent identifies the authorized signer. A `completed` assessment can still be missing its sign-off.
3. Follow `entity.what` from the sign-off to the draft's `Provenance`. Its versioned `target` identifies the last draft the scribe saved.
4. Read both versions with `medplum.readVersion`.

   ```ts
   const draft = await medplum.readVersion('ClinicalImpression', id, draftVersionId);
   const signed = await medplum.readVersion('ClinicalImpression', id, signedVersionId);
   ```

Compare `draft.note?.[0]?.text` with `signed.note?.[0]?.text`. In this example, the clinician changed "resolved" to "improved."

## Find AI-Assisted Assessments

| What to find                                             | Search                                                                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| AI-assisted assessments                                  | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST`                                          |
| Drafts the clinician hasn't edited                       | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST&status=in-progress&assessor:missing=true` |
| Draft and sign-off `Provenance` for one AI release       | `Provenance?agent=Device/{id}`                                                                                                           |
| `Provenance` for drafts that used a prompt or transcript | `Provenance?entity=DocumentReference/{id}`                                                                                               |

If `entity.what` points to a specific version, include `/_history/{versionId}` in the `entity` query parameter.

## Control Who Can Edit and Sign

Give the scribe its own non-admin `ProjectMembership` and [`AccessPolicy`](/docs/access/access-policies). For a `Bot`, leave [`Bot.runAsUser`](/docs/bots/bot-run-as-user) unset or `false` so it uses its own permissions. For each clinician, set `ProjectMembership.profile` to their `Practitioner` reference.

List the allowed [interactions](/docs/access/access-policies#fhir-interactions) on each policy entry. Omit `delete` for both roles. Use [criteria](/docs/access/access-policies#criteria-based-access-control) to limit which assessments and documents each user can access. Give the prompt and transcript separate `DocumentReference` entries.

| Resource                                             | Scribe                                          | Clinician                                      |
| ---------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| `ClinicalImpression`                                 | `create`, `read`, `search`, `update`, `history` | `read`, `search`, `update`, `history`, `vread` |
| `Provenance`                                         | `create`, `read`, `search`                      | `read`, `search`                               |
| `DocumentReference` for the prompt (`AIInputPrompt`) | `create`, `read`, `search`, `update`            | `read`, `search` if reviewing prompts          |
| `DocumentReference` for the transcript               | `read`, `search`                                | `read`, `search`                               |
| `Binary`                                             | `create`, `read`                                | `read`                                         |
| `Device` for an approved AI release                  | `read`, `search`                                | `read`, `search`                               |

Conditional creates require both `create` and `search`. Grant `vread` on `DocumentReference` to anyone who needs to read a specific input version. If your project checks references on write, grant the writer `read` on the resources it references, including the `Patient` and `Encounter`.

Medplum ignores policy criteria on `Binary`. For each restricted file, set [`Binary.securityContext`](/docs/access/binary-security-context) to a `DocumentReference` that only the intended readers can access. Limit `Device` access to the AI releases the team uses.

Use [write constraints](/docs/access/access-policies#write-constraints) to check each resource. Start update-only checks with `%before.exists() implies` because `%before` is empty on create.

- **Prompt.** Check that `Binary.securityContext.reference` has the form `DocumentReference/{id}`. The scribe can update the prompt's `DocumentReference` only to fill an empty `content[0].attachment.url` with `Binary/{id}`.
- **Assessment.** The scribe's and clinician's policies must both require `AIAST` on every version. Keep `identifier`, `subject`, and `encounter` unchanged on update. Enforce both rules at sign-off.
- **Scribe edits.** Allow the scribe to save only `in-progress` drafts with an empty `assessor`. Check both the previous and proposed versions so the scribe can't overwrite a clinician's edits.
- **Clinician edits.** Allow edits only while both versions are `in-progress`. Require the clinician's own `Practitioner` reference in `assessor`. Quote [`%profile`](/docs/access/access-policies#parameterized-policies) in FHIRPath, as in `assessor.reference = '%profile'`.
- **Provenance.** Limit the scribe to `CREATE` and `UPDATE` with the `Device` as the only agent. Reserve `LA` for the sign-off service.

A write constraint can check only one resource. The sign-off service compares the assessment with its draft `Provenance`. Give the service `read`, `update`, and `history` on `ClinicalImpression` and `read`, `search`, and `create` on `Provenance`.

{{< warning title="Restrict access to Provenance" >}}

The `Provenance` resources in this workflow target a `ClinicalImpression`. They don't inherit its `Patient` compartment or tenant accounts. Restrict access to both `Provenance` resources separately.

If your [multi-tenant project](/docs/access/multi-tenant-access-policy) uses `meta.accounts`, have a trusted service with project admin privileges create both `Provenance` resources. Remove the scribe's direct `create` permission on `Provenance`. The service must authorize the caller and [assign the tenant during creation](/docs/api/fhir/operations/set-accounts#assign-accounts-during-a-resource-write) with the `X-Medplum: extended` header.

To limit reads and searches to that tenant, use `Provenance?_compartment=%organization` and set the `organization` parameter in each reader's `ProjectMembership.access.parameter`.

If [tenants share a `Patient`](/docs/tenancy-design/patient-records#clinical-record-isolation), an ordinary update can give all those tenants access to the resource you edit. For a `ClinicalImpression` or `DocumentReference` that belongs to one tenant, let only the service create or update it. Have the service include the complete `meta.accounts` list each time.

{{< /warning >}}

## Other Workflows

Adjust the permissions above for each workflow. If you record `Provenance`, follow the same AI-Provenance profile.

- **A clinician approves a draft without signing it.** Use `verifier` for the clinician's `agent.type` and omit `activity`. Keep the `Device` agent and `AIAST` reason.
- **A clinician accepts a suggested code.** Label the created or updated resource with `AIAST`, and set `Provenance.reason` to `AIAST`. Set the clinician's `Practitioner` as `author` and the `Device` as `informant` with `agent.role` set to `Artificial-Intelligence`.
- **An app copies the assessment into another resource.** Label the new resource with `AIAST`. If you record `Provenance`, keep the `Device` agent and the `AIAST` reason. Reference the version you copied from in `entity.what` and set `entity.role` to `source`.

## See Also

- [Visit Templates and the SOAP Approach](/docs/charting/visit-templates)
- [Resource History](/docs/fhir-datastore/resource-history)
- [Access Policies](/docs/access/access-policies)
- [Binary Security Context](/docs/access/binary-security-context)
- [Tenant Assignment and Access](/docs/access/multi-tenant-access-policy)

---
id: recording-ai-involvement
title: Recording AI Involvement
weight: 120
docs_tags: [ai, provenance, compliance]
---

An AI scribe drafts a clinical assessment from a visit transcript. The scribe writes “Fatigue has resolved.” A clinician changes “resolved” to “improved” and signs the assessment. How can a colleague tell what the scribe wrote and what the clinician changed?

The `AIAST` security label tells you that AI contributed to the assessment. It doesn't tell you whether a clinician reviewed it. Use [`Provenance`](/docs/api/fhir/resources/provenance) to identify the draft and the signed version, then compare them.

## Label AI-Assisted Resources

The [HL7 AI Transparency on FHIR implementation guide (STU 1)](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/requirements.html#resource-label) requires `AIAST` in `meta.security` on each resource that AI helps create or change. Keep the label when a clinician edits or signs the resource.

In this workflow, the scribe saves the assessment as a [`ClinicalImpression`](/docs/api/fhir/resources/clinicalimpression) with `status` set to `in-progress` and the draft text in `note`. Leave `assessor` empty until the clinician who performs the assessment edits or signs it. That lets you search for drafts the clinician hasn't edited.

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

Give each assessment a unique `identifier` and keep it through edits and sign-off. Use a [conditional create](/docs/fhir-datastore/working-with-fhir#creating-patient) so a retry doesn't create a second assessment.

```http
POST /fhir/R4/ClinicalImpression
If-None-Exist: identifier=https://example.com/scribe-draft|example-draft-1
```

## Record the Scribe's Draft

Identify the AI release and save the prompt and transcript before calling the model. Once the scribe saves the draft, link it to those inputs. The clinician signs a later version of the same `ClinicalImpression`.

The HL7 guide makes `Provenance` optional. If you use it to record AI involvement, follow the [AI-Provenance profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Provenance.html). It requires `AIAST` in `reason` and a `Device` agent with the `Artificial-Intelligence` role. Keep `AIAST` on every resource in `target`. The `activity` and `agent.type` codes below describe this workflow.

```mermaid
flowchart TD
    Draft["Provenance<br/>(scribe's draft)"] -->|target| V1["ClinicalImpression<br/>(draft version)"]
    Signed["Provenance<br/>(sign-off)"] -->|target| V2["ClinicalImpression<br/>(signed version)"]
    Signed -->|source| Draft
    Signed -->|signer| Clinician["Practitioner<br/>(clinician)"]
    Draft -->|author| Release["Device<br/>(AI release)"]
    Draft -->|prompt| Prompt["DocumentReference<br/>(prompt)"]
    Draft -->|transcript| Transcript["DocumentReference<br/>(transcript)"]
    Signed -->|original author| Release
```

### Identify the AI Release

The [`Bot`](/docs/api/fhir/medplum/bot) or [`ClientApplication`](/docs/auth/client-credentials) that saves the draft can stay the same when you change models. Use a [`Device`](/docs/api/fhir/resources/device) to identify the release that generated each draft.

Create a `Device` that follows the [AI-Device profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-Device.html). Use `identifier` to look up the release and `version` to record the model, prompt template and settings. When any of these change, create a new `Device` so earlier drafts still point to the release that generated them.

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

Use one [`DocumentReference`](/docs/api/fhir/resources/documentreference) for the visit transcript and another for the prompt. If AI generated the transcript, label its `DocumentReference` with `AIAST` too.

If the vendor doesn't expose the full prompt, save what you sent and the template ID, if available.

1. Give each prompt a unique `identifier`. Set `DocumentReference.type` to `AIInputPrompt` as specified in the [AI-InputPrompt profile](https://hl7.org/fhir/uv/aitransparency/1.0.0/en/StructureDefinition-AI-InputPrompt.html).
2. Upload the prompt as a [`Binary`](/docs/fhir-datastore/binary-data). Set [`Binary.securityContext`](/docs/access/binary-security-context) to reference the `DocumentReference` so readers need access to both resources.
3. Set `DocumentReference.content[0].attachment.url` to `Binary/{id}`. Check that the attachment contains the expected prompt before calling the model or citing the prompt in `Provenance`.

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

If the upload succeeds but the update fails, read the `DocumentReference` again. If the attachment URL is set, verify the existing file. Otherwise, retry just the update with the saved `Binary` ID and current version ID.

</details>

### Link the Draft to Its Inputs

Save the `id` and `meta.versionId` from the first draft. On a retry, `medplum.createResourceIfNoneExist` can return the current assessment, including later edits.

If you lost the first response, use [`medplum.readHistory`](/docs/fhir-datastore/resource-history) to find the original version. Medplum lists versions newest first. If the results span multiple pages, increase `offset` in `readHistory` until you reach the oldest version. Before recording `CREATE`, check that `meta.author` identifies the scribe's `Bot` or `ClientApplication` and that `note` matches the draft the scribe submitted.

Use a [conditional create](#retry-a-provenance-write) for the draft's `Provenance`. Replace the example IDs with the IDs Medplum returned.

- **Which version?** In `target`, include both `ClinicalImpression/{id}` for searches and `ClinicalImpression/{id}/_history/{versionId}` for the exact version the scribe saved.
- **Who wrote it?** In `agent.who`, reference the `Device`. Set `agent.type` to `author` and `agent.role` to `Artificial-Intelligence`.
- **What did the scribe use?** In `entity.what`, reference each input's `DocumentReference`. Set `entity.role` to `derivation` for the prompt and `source` for the transcript.
- **What happened?** Set `activity` to `CREATE` for the first draft and `reason` to `AIAST`. Use `occurredDateTime` for when the scribe generated the draft and `recorded` for when your application recorded it.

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

If an input can change, reference the version of the `DocumentReference` the scribe used and keep its `Binary` unchanged.

To regenerate a draft, send [`If-Match: W/"{versionId}"`](/docs/fhir-datastore/updating-data#preventing-lost-updates-with-version-checking) with the last version ID the scribe saved. If the update returns a new `meta.versionId`, create another `Provenance` resource with `activity` set to `UPDATE`.

## Review and Sign the Assessment

In this example, the clinician who performs the assessment also signs it. Set `ClinicalImpression.assessor` to their `Practitioner` reference when they first edit the draft or sign it without edits.

At sign-off, save the final text in `ClinicalImpression.note`, set `status` to `completed` and keep `AIAST` in `meta.security`. Send `If-Match` with the version the clinician reviewed. If the assessment has changed, have the clinician review the new version before signing.

Record the sign-off in a second `Provenance` with a conditional create. This example relies on [access policies](#control-who-can-edit-and-sign) to restrict who can sign. It doesn't include a digital signature.

- **Signed version.** In `target`, reference both the `ClinicalImpression` and the version returned by the update. Set `activity` to [`LA`](https://hl7.org/fhir/R4/valueset-provenance-activity-type.html) for legal authentication and `reason` to `AIAST`.
- **Signer.** Reference the clinician's `Practitioner` in `agent.who` with `agent.type` set to [`legal`](https://hl7.org/fhir/R4/valueset-provenance-agent-type.html). Use `occurredDateTime` for the signing time.
- **Scribe's draft.** Keep the `Device` agent from the draft. In `entity.what`, reference the `Provenance` for the last version the scribe saved. Set `entity.role` to `source`.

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

If you already [record sign-off on the `Encounter`](/docs/charting/visit-templates#signing-and-locking-notes), the `Encounter` reference alone won't tell you which version of the assessment the clinician signed.

### Retry a Provenance Write

If the assessment was saved but the `Provenance` request failed, retry just that request. Reuse the original `If-None-Exist` header to match the version, activity and participant.

<details>
<summary>Conditional create headers for drafts and sign-off</summary>

For the scribe's first draft, use the following header. For a revision, change `CREATE` to `UPDATE` in both the header and `Provenance.activity`.

```http
If-None-Exist: target=ClinicalImpression/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DataOperation|CREATE&agent=Device/{deviceId}
```

For sign-off, use the version returned by the clinician's update. If you lost that response, use resource history to find the next version after the one the clinician reviewed. Verify the author, signed text, `assessor` and `completed` status before recording the sign-off.

```http
If-None-Exist: target=ClinicalImpression/{id}/_history/{versionId}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion|LA&agent=Practitioner/{practitionerId}
```

</details>

## Compare the Draft with the Signed Assessment

In the Medplum App, open the `ClinicalImpression` and select [**History**](/docs/fhir-datastore/resource-history#accessing-history-in-the-medplum-app). Select a version. **Diff** shows what changed since the previous version.

If the clinician saved several edits before signing, compare the signed assessment with the scribe's last draft. Search for sign-offs by `target` and `activity`.

```http
GET /fhir/R4/Provenance?target=ClinicalImpression/{id}&activity=http://terminology.hl7.org/CodeSystem/v3-DocumentCompletion|LA
```

1. Check that `target` includes the exact version you're viewing and that the `legal` agent identifies the authorized signer. A `completed` assessment can still be missing its sign-off.
2. Follow `entity.what` from the sign-off to the draft's `Provenance`. Its versioned `target` identifies the last draft the scribe saved.
3. Use the two version IDs to retrieve both versions of the `ClinicalImpression` with `medplum.readVersion`.

```ts
const draft = await medplum.readVersion('ClinicalImpression', id, draftVersionId);
const signed = await medplum.readVersion('ClinicalImpression', id, signedVersionId);
```

Compare `draft.note?.[0]?.text` with `signed.note?.[0]?.text`. In this example, the clinician changed “resolved” to “improved.”

## Find AI-Assisted Assessments

| What to find                                             | Search                                                                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| AI-assisted assessments                                  | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST`                                          |
| Drafts the clinician hasn't edited                       | `ClinicalImpression?_security=http://terminology.hl7.org/CodeSystem/v3-ObservationValue\|AIAST&status=in-progress&assessor:missing=true` |
| Draft and sign-off `Provenance` for one AI release       | `Provenance?agent=Device/{id}`                                                                                                           |
| `Provenance` for drafts that used a prompt or transcript | `Provenance?entity=DocumentReference/{id}`                                                                                               |

For a versioned input, use the full reference from `entity.what`, including `/_history/{versionId}`.

## Control Who Can Edit and Sign

Give the scribe its own non-admin `ProjectMembership` and [`AccessPolicy`](/docs/access/access-policies). If you use a `Bot`, leave [`Bot.runAsUser`](/docs/bots/bot-run-as-user) unset or `false` so the `Bot` uses its own permissions. Each clinician signs in with their own account.

List the allowed [interactions](/docs/access/access-policies#fhir-interactions) in each `AccessPolicy.resource` entry. Omit `delete` for both roles and `update` on `Device`, `Provenance` and `Binary`.

Use separate [criteria](/docs/access/access-policies#criteria-based-access-control) for the prompt and transcript `DocumentReference` entries. For prompts (`type` set to `AIInputPrompt`), give the scribe `create`, `read`, `search` and `update`. Grant `create` and `read` on `Binary` for the upload and verification. Keep the transcript read-only for both roles.

Use [write constraints](/docs/access/access-policies#write-constraints) to enforce the following rules.

- **Prompt.** Require `Binary.securityContext.reference` to have the form `DocumentReference/{id}`. Use `%before` to check the previous version of the `DocumentReference`. Allow an update only to fill an empty attachment URL with `Binary/{id}`.
- **Draft.** The scribe can save a `ClinicalImpression` only with `AIAST`, `in-progress` status and an empty `assessor`. Check both the previous and proposed versions on update so the scribe can't overwrite a clinician's edits. For the scribe's `Provenance`, require `CREATE` or `UPDATE` and the `Device` as the only agent.
- **Review and sign-off.** Require the clinician's own `Practitioner` reference in `assessor` on every edit and preserve `AIAST`. Restrict sign-off to authorized clinicians and require the `legal` agent to match the signed-in clinician.

Conditional creates require both `create` and `search`. On `ClinicalImpression`, grant `history` for draft recovery and comparisons in the Medplum App, and `vread` for `medplum.readVersion`.

In a [multi-tenant project](/docs/access/multi-tenant-access-policy), a `Provenance` targeting a `ClinicalImpression` doesn't inherit the tenant assignments of the `Patient`. If you use `meta.accounts`, route both `Provenance` writes through a trusted service with project admin privileges. The service must authorize the caller and [assign the tenant during creation](/docs/api/fhir/operations/set-accounts#assign-accounts-during-a-resource-write).

## Other Workflows

- **A clinician approves a draft without signing it.** Use `verifier` for the clinician's `agent.type` and omit `activity`. Keep the `Device` agent and `AIAST` reason.
- **A clinician accepts a suggested code.** Add `AIAST` to the resource the clinician creates or updates. Set `Provenance.reason` to `AIAST`. Identify the clinician's `Practitioner` as the `author` and the `Device` as the `informant` with `agent.role` set to `Artificial-Intelligence`.
- **An application copies the assessment into another resource.** Apply `AIAST` to that resource too. If you record `Provenance`, keep the `Device` agent and the `AIAST` reason. Reference the version you copied in `entity.what` and set `entity.role` to `source`.

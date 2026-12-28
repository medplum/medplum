---
id: appointment-cancel
title: Appointment $cancel
---

{{< info title="Beta" >}}

The `$cancel` operation is currently in [beta](/docs/compliance/alpha-beta).

{{< /info >}}

The `$cancel` operation cancels an [`Appointment`](/docs/api/fhir/resources/appointment) by atomically setting its status to `cancelled` and deleting all [`Slot`](/docs/api/fhir/resources/slot) resources it references in a single database transaction. An optional `cancelationReason` records why the Appointment was canceled, and an optional `comment` replaces the Appointment's notes.

## Use Cases

- **Patient-initiated cancellation**: Cancel a scheduled appointment at the patient's request and free the provider's time
- **Staff-initiated cancellation**: Cancel an appointment from an admin or scheduling workflow
- **Automated cancellation**: Programmatically cancel appointments based on external triggers (e.g., provider unavailability, EHR integration)

## Invoke the `$cancel` operation

```
[base]/R4/Appointment/:id/$cancel
```

{{< tabs >}}
{{< tab value="ts" label="TypeScript" >}}

```typescript
import { MedplumClient } from '@medplum/core';
import type { Appointment, Parameters } from '@medplum/fhirtypes';

const medplum = new MedplumClient();

const appointment = await medplum.post<Appointment>(
  medplum.fhirUrl('Appointment', 'my-appointment-id', '$cancel')
);

// Optionally, record why the Appointment was canceled
const appointmentWithReason = await medplum.post<Appointment>(
  medplum.fhirUrl('Appointment', 'my-appointment-id', '$cancel'),
  {
    resourceType: 'Parameters',
    parameter: [
      {
        name: 'cancelationReason',
        valueCodeableConcept: {
          coding: [
            {
              system: 'http://terminology.hl7.org/CodeSystem/appointment-cancellation-reason',
              code: 'pat-cpp',
              display: 'Patient: Canceled via Patient Portal',
            },
          ],
        },
      },
    ],
  } satisfies Parameters
);
```

{{< /tab >}}
{{< tab value="curl" label="cURL" >}}

```bash
curl -X POST 'https://api.medplum.com/fhir/R4/Appointment/my-appointment-id/$cancel' \
  -H "Authorization: Bearer MY_ACCESS_TOKEN"
```

Optionally, record why the Appointment was canceled:

```bash
curl -X POST 'https://api.medplum.com/fhir/R4/Appointment/my-appointment-id/$cancel' \
  -H "Authorization: Bearer MY_ACCESS_TOKEN" \
  -H "Content-Type: application/fhir+json" \
  -d '{
    "resourceType": "Parameters",
    "parameter": [
      {
        "name": "cancelationReason",
        "valueCodeableConcept": {
          "coding": [
            {
              "system": "http://terminology.hl7.org/CodeSystem/appointment-cancellation-reason",
              "code": "pat-cpp",
              "display": "Patient: Canceled via Patient Portal"
            }
          ]
        }
      }
    ]
  }'
```

{{< /tab >}}
{{< /tabs >}}

## Parameters

The appointment to cancel is identified by the `id` in the URL.

| Name                | Type              | Description                                                                               | Required |
| ------------------- | ----------------- | ----------------------------------------------------------------------------------------- | -------- |
| `cancelationReason` | `CodeableConcept` | The coded reason the Appointment was canceled. Stored on `Appointment.cancelationReason`. | No       |
| `comment`           | `string`          | Notes on the Appointment. Replaces `Appointment.comment`.                                 | No       |
| `remove`            | `code` (repeats)  | Elements to clear from the Appointment. Only `comment` is supported.                      | No       |

### Cancelation Reason

When `cancelationReason` is provided, it is written to [`Appointment.cancelationReason`](/docs/api/fhir/resources/appointment) on the canceled Appointment. When it is omitted, the field is left untouched.

{{< note >}}

FHIR R4 spells this element `cancelationReason`, with a single `l`. The operation parameter uses the same spelling as the resource element.

{{< /note >}}

FHIR recommends coding this with the [appointment-cancellation-reason](http://terminology.hl7.org/CodeSystem/appointment-cancellation-reason) CodeSystem, but any `CodeableConcept` is accepted.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {
      "name": "cancelationReason",
      "valueCodeableConcept": {
        "coding": [
          {
            "system": "http://terminology.hl7.org/CodeSystem/appointment-cancellation-reason",
            "code": "pat-cpp",
            "display": "Patient: Canceled via Patient Portal"
          }
        ]
      }
    }
  ]
}
```

### Comment

When `comment` is provided, it replaces [`Appointment.comment`](/docs/api/fhir/resources/appointment) on the canceled Appointment, in the same update that cancels it. When it is omitted, the existing comment is left untouched. To add to the Appointment's notes rather than replace them, include the existing text in `comment`.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {
      "name": "comment",
      "valueString": "Patient called to cancel; will rebook after travel"
    }
  ]
}
```

FHIR does not allow empty strings, so `comment` cannot clear the notes. Pass `remove` with `comment` instead. A request cannot both set and remove `comment`.

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {
      "name": "remove",
      "valueCode": "comment"
    }
  ]
}
```

### Preventing Conflicting Cancellations

If another user may have changed the Appointment since you read it, send its version in the `If-Match` header. The Appointment is canceled only if it is still at that version; otherwise the request fails with `412 Precondition Failed` and nothing is changed. This also turns a repeated submission of the same cancellation into a `412`, since the first one moved the Appointment to a new version.

```bash
curl -X POST 'https://api.medplum.com/fhir/R4/Appointment/my-appointment-id/$cancel' \
  -H "Authorization: Bearer MY_ACCESS_TOKEN" \
  -H 'If-Match: W/"<versionId>"'
```

```typescript
const appointment = await medplum.readResource('Appointment', 'my-appointment-id');
await medplum.post(medplum.fhirUrl('Appointment', appointment.id, '$cancel'), undefined, undefined, {
  headers: { 'If-Match': `W/"${appointment.meta?.versionId}"` },
});
```

### Constraints

- If an `If-Match` header is sent, the Appointment must still be at that version.
- The Appointment must have `status: booked` or `status: pending`. All other statuses are rejected.
- All `Slot` resources referenced by `Appointment.slot` must exist and be readable by the caller.

## Output

Returns `200 OK` with the updated [`Appointment`](/docs/api/fhir/resources/appointment) resource directly:

- One [`Appointment`](/docs/api/fhir/resources/appointment) with `status: cancelled`, and `cancelationReason` and `comment` set if they were provided

All `Slot` resources that were referenced by the Appointment are deleted and do not appear in the response.

### Example Response

```json
{
  "resourceType": "Appointment",
  "id": "my-appointment-id",
  "status": "cancelled",
  "cancelationReason": {
    "coding": [
      {
        "system": "http://terminology.hl7.org/CodeSystem/appointment-cancellation-reason",
        "code": "pat-cpp",
        "display": "Patient: Canceled via Patient Portal"
      }
    ]
  },
  "start": "2026-03-10T09:00:00.000Z",
  "end": "2026-03-10T10:00:00.000Z",
  "participant": [
    { "actor": { "reference": "Practitioner/dr-smith" }, "status": "tentative" },
    { "actor": { "reference": "Patient/my-patient-id" }, "status": "accepted" }
  ]
}
```

## Cancellation Logic

`$cancel` performs the following steps atomically inside a database transaction, ensuring safety when concurrent scheduling requests are received.

1. Reads the Appointment identified by the URL `id`
2. If an `If-Match` header was sent, validates that the Appointment is still at that version
3. Loads all `Slot` resources listed in `Appointment.slot`
4. Validates that the Appointment's `status` is `booked` or `pending`
5. Sets the Appointment's `status` to `cancelled`, along with `cancelationReason` and `comment` if they were provided, and saves it
6. Deletes all referenced Slots
7. Returns the updated Appointment

## Error Responses

### Appointment Not Found

```json
{
  "resourceType": "OperationOutcome",
  "issue": [{ "severity": "error", "code": "not-found", "details": { "text": "Not found" } }]
}
```

### Appointment Changed Since It Was Read

Returned with `412 Precondition Failed` when the `If-Match` version is not the Appointment's current version.

```json
{
  "resourceType": "OperationOutcome",
  "issue": [{ "severity": "error", "code": "processing", "details": { "text": "Precondition Failed" } }]
}
```

### Appointment Not in Cancelable State

```json
{
  "resourceType": "OperationOutcome",
  "issue": [{ "severity": "error", "code": "invalid", "details": { "text": "Appointment cannot be canceled in 'arrived' status" } }]
}
```

### Referenced Slot Not Found

```json
{
  "resourceType": "OperationOutcome",
  "issue": [{ "severity": "error", "code": "invalid", "details": { "text": "Loading slots failed" } }]
}
```

## Related

- [Appointment `$book`](/docs/scheduling/appointment-book) - Book an Appointment (the inverse operation)
- [Appointment `$find`](/docs/scheduling/appointment-find) - Find available slots
- [Scheduling Overview](/docs/scheduling) - High-level scheduling concepts
- [`Appointment` resource](/docs/api/fhir/resources/appointment)
- [`Slot` resource](/docs/api/fhir/resources/slot)

---
id: deleting-data
title: Deleting Data
toc_max_heading_level: 5
weight: 50
---

The FHIR [`delete`](https://hl7.org/fhir/R4/http.html#delete) operation preserves previous versions so you can [restore the resource](#restoring-data). Use [`$expunge`](#expunge-operation) to permanently erase the resource and its previous versions.

## Delete Operation

Send an HTTP `DELETE` request to soft-delete a resource.

```
DELETE [base]/[resourceType]/[id]
```

For example, `DELETE Patient/123` marks the patient as deleted and removes it from default search results.

If you have [access to deleted resources](/docs/access/access-policies#access-to-deleted-resources), `GET Patient/123` returns `410 Gone`. With the corresponding [FHIR permissions](/docs/access/access-policies#fhir-interactions), you can still read earlier versions.

- Use `GET Patient/123/_history` to list the patient's history.
- Use `GET Patient/123/_history/<versionId>` to read a specific version from before the deletion.

If your policy hides deleted resources, all three requests return `404 Not Found`. Trying to restore the patient or delete it again also returns `404 Not Found`.

For auditing and data warehouse sync, Medplum stores a minimal record of the deletion (a tombstone) in the `_History` table. It includes `resourceType`, `id`, and metadata such as `versionId`, `lastUpdated`, `author`, `project`, and `meta.deleted: true`. In a history response, the delete entry contains status `410` and an `OperationOutcome` without a resource body.

### Preventing Conflicting Deletes

If another user may have changed a resource since you read it, send its version in the `If-Match` header. The delete only succeeds if the resource is still at that version; otherwise it fails with `412 Precondition Failed` and nothing is deleted.

```bash
curl -X DELETE 'https://api.medplum.com/fhir/R4/Patient/123' \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'If-Match: W/"<versionId>"'
```

```typescript
const patient = await medplum.readResource('Patient', '123');
await medplum.deleteResource('Patient', '123', {
  headers: { 'If-Match': `W/"${patient.meta?.versionId}"` },
});
```

{{< warning title="Referential Integrity on Deletes" >}}

Referential integrity is **not** supported for deletes at this time.

{{< /warning >}}

## Expunge Operation

The Medplum `$expunge` operation performs a "hard" or "physical" delete. The resource data and all prior history versions are permanently removed.

```
POST [base]/[resourceType]/[id]/$expunge
```

Subsequent requests for the resource will result in HTTP 404 Not Found, as if the resource never existed.

A minimal tombstone remains in the resource's history table. It contains only the resource type, id, version metadata, the author who performed the expunge, and a `meta.tag` with the ISO 21089 lifecycle code [`destroy`](https://hl7.org/fhir/R4/valueset-audit-event-type.html), which means that the record content was permanently erased. If no actor is present (for example, a system repository with no user context), the tombstone falls back to the system author.

The `$expunge` operation is only available to users with administrator access to the Project in which the resource belongs.

### Expunge Everything Option

The Medplum `$expunge` operation supports an optional `everything` flag to systematically expunge everything in the resource [compartment](https://hl7.org/fhir/R4/compartmentdefinition.html). Currently, only the "Patient" and "Project" compartments are supported. The job iterates every resource type in that compartment and hard-deletes matching rows in batches. Each deleted id still gets a history tombstone.

```
POST [base]/[resourceType]/[id]/$expunge?everything=true
```

{{< warning title="Expunging a Project" >}}

If you expunge a [`Project`](/docs/api/fhir/medplum/project), it will be _permanently_ deleted and you will no longer be able to sign in or access it in any way.

{{< /warning >}}

## Restoring Data

To restore a soft-deleted resource, send a `PUT` request with the last version before deletion. You need [access to deleted resources](/docs/access/access-policies#access-to-deleted-resources) and two [FHIR permissions](/docs/access/access-policies#fhir-interactions).

- `update` on the last version before deletion
- `create` on the restored resource

Omit `If-Match`. A deleted resource has no current version to match, so sending the header returns `412 Precondition Failed`. Medplum sets `meta.lastUpdated` to the time of restoration.

This example also requires `history` access. It checks the two most recent history entries. If the latest entry has status `410`, the example restores the preceding version.

```typescript
import type { MedplumClient } from '@medplum/core';
import type { Resource, ResourceType } from '@medplum/fhirtypes';

async function restoreDeletedResource(
  medplum: MedplumClient,
  resourceType: ResourceType,
  resourceId: string
): Promise<Resource | undefined> {
  const history = await medplum.readHistory(resourceType, resourceId, { count: 2 }, { cache: 'no-cache' });
  const [latest, previous] = history.entry ?? [];
  if (latest?.response?.status !== '410' || !previous?.resource) {
    return undefined;
  }

  return medplum.updateResource(previous.resource);
}
```

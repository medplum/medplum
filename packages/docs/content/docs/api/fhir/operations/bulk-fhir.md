---
id: bulk-fhir
title: Bulk FHIR API
weight: 70
---

Medplum supports the [Bulk FHIR API 2.0.0](https://hl7.org/fhir/uv/bulkdata/STU2/). The Bulk FHIR API uses [Backend Services Authorization](https://www.hl7.org/fhir/smart-app-launch/backend-services.html).

## Use Cases

- **Population Health Reporting**: Export data for entire patient populations for analytics and reporting dashboards
- **Data Migration**: Transfer large datasets between FHIR-compliant systems during system migrations
- **Regulatory Compliance**: Meet ONC, MIPS, and other regulatory requirements for bulk data access
- **Research Data Extraction**: Export de-identified or consented patient data for clinical research studies
- **Data Warehousing**: Populate analytics data warehouses with comprehensive FHIR data exports

The premise of the Bulk FHIR API is that it allows you to create a **bulk export of data for multiple patients**. There are different ways to export data:

- From a Group of patients, which will export everything in each patient's compartment
- As a system level export of all FHIR resources in a Project

The export process is asynchronous, and you will need to poll a status URL returned when you start the export. After the [BulkDataExport resource](/docs/api/fhir/medplum/bulkdataexport) with the export results is available, it will contain a set of URLs where you can download the exported data in [NDJSON][ndjson] format.

[ndjson]: https://jsonlines.org/

## Access Policy Requirements

Because the bulk export process is asynchronous, your [AccessPolicy](/docs/access/access-policies) must grant you access to the `AsyncJob` resourceType. This is required to poll the status of the export operation. Without access to `AsyncJob`, you will not be able to check the status of your export or retrieve the results.

Your AccessPolicy should include an entry like this:

```json
{
  "resourceType": "AccessPolicy",
  "resource": [
    {
      "resourceType": "AsyncJob",
      "readonly": true
    }
  ]
}
```

## Group Export

To specify which patients need to be included in the export, construct a [Group](/docs/api/fhir/resources/group) resource and add specific patients as `Group.member.entity.`

To start the process of exporting the resources, make an HTTP `GET` request for `/fhir/R4/Group/<GROUP_ID>/$export?_outputFormat=ndjson`. This initiates a Bulk Data Export transaction and return links to download URLs for requested resources.

```bash
curl 'https://api.medplum.com/fhir/R4/Group/<GROUP_ID>/$export?_outputFormat=ndjson' \
  -H 'Authorization: Bearer <ACCESS_TOKEN>'
```

| Resource in Medplum App                | Usage in Bulk FHIR                                                       |
| -------------------------------------- | ------------------------------------------------------------------------ |
| [Group](https://app.medplum.com/Group) | All patients you want to include must be included as Group.member.entity |

## System Level Export

An export can also be performed for all resources in a Project by making a `GET` request for `/fhir/R4/$export`.

{{< code-example file="packages/examples/src/api/fhir/operations/bulk-fhir.py" language="py" lineNumbers="true" >}}

## Incremental Export

To export only what changed since an earlier export, set `_since` to the `transactionTime` in that export's completed status response:

```bash
curl 'https://api.medplum.com/fhir/R4/$export?_since=<TRANSACTION_TIME>' \
  -H 'Authorization: Bearer <ACCESS_TOKEN>'
```

By default, `transactionTime` is one minute before Medplum starts reading data. Changes made after `transactionTime` appear in the next incremental export.

### Deleted Resources

System level exports and patient level exports (`/fhir/R4/Patient/$export`) can also list the resources deleted since `_since`. To receive this list:

- Set `_since`.
- Run the export as a [project admin](/docs/access/admin).
- Use an access policy that allows [access to deleted resources](/docs/access/access-policies#access-to-deleted-resources).

The completed status response then links to the list under `deleted`:

```json
{
  "transactionTime": "2026-01-02T00:00:00.000Z",
  "request": "https://api.medplum.com/fhir/R4/$export",
  "requiresAccessToken": false,
  "output": [{ "type": "Patient", "url": "https://storage.example.com/patient.ndjson" }],
  "error": [],
  "deleted": [{ "type": "Bundle", "url": "https://storage.example.com/deleted.ndjson" }]
}
```

Each line of the `deleted` file is a `transaction` Bundle with one `DELETE` entry per deleted resource:

```json
{ "resourceType": "Bundle", "type": "transaction", "entry": [{ "request": { "method": "DELETE", "url": "Patient/123" } }] }
```

Use these entries to remove the resources from your copy of the data. A resource that was deleted and then restored before the export appears in `output` instead.

Some deletions are never listed:

- Deletions of any resource type you filter with `_typeFilter`. Other types in the same export are still listed.
- Deletions in a [Group export](#group-export).
- Resources permanently erased with [`$expunge`](/docs/fhir-datastore/deleting-data#expunge-operation).

{{< warning title="`deleted` can be missing even when resources were deleted" >}}

Medplum omits `deleted` when nothing was deleted, when the export does not meet the requirements, or when none of the deletions can be listed. It does not return an error in any of these cases.

{{< /warning >}}

## Deleting an Export

Export files are kept until you delete the export. Once you have downloaded them, send a `DELETE` request to the status URL:

```bash
curl -X DELETE 'https://api.medplum.com/fhir/R4/bulkdata/export/<JOB_ID>' \
  -H 'Authorization: Bearer <ACCESS_TOKEN>'
```

This permanently deletes the export's files, and the status URL then returns `404`. A `DELETE` sent while the export is still running cancels it, and its files are deleted when it stops. Deleting an export updates its `AsyncJob`, so your AccessPolicy must grant write access to `AsyncJob`.

## Related Reading

- [Reporting and Analytics](/docs/analytics) overview
- [ONC Certification](/docs/compliance/onc) compliance docs
- [Standardized API for patient and population services](https://www.healthit.gov/test-method/standardized-api-patient-and-population-services) on HealthIT.gov

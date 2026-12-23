---
id: fhir-batch-requests
title: FHIR Batch Requests
weight: 80
---

FHIR allows users to create batch requests to bundle multiple API calls into a single HTTP request. Batch requests can improve speed and efficiency and can reduce HTTP traffic when working with many resources.

{{< tip title="Cloning a project" >}}
If you want to create a copy of a project, say for a new environment, this can be done using the `$clone` operation rather than by creating a batch request. For more details [see the Projects guide](/docs/access/projects#cloning-and-expunging-projects).
{{< /tip >}}

## Batches vs Transactions

Use a `batch` Bundle for operations that can succeed independently. Some entries may succeed while others fail. For imports and synchronization, prefer [conditional upserts](#performing-upserts) keyed by stable identifiers, inspect every response entry, and retry failed operations when appropriate.

FHIR also defines `transaction` for an all-or-nothing commit: every operation succeeds or the entire group rolls back. Use atomicity only when a partially committed group would violate a business rule, even temporarily. Resources referring to one another does not, by itself, establish that requirement. See [References in Bundles](#references-in-bundles) for dependency handling.

{{< warning title="Atomic transaction Bundles are unavailable on hosted Medplum" >}}

The `transaction-bundles` feature is currently unavailable on Medplum-hosted deployments.

Without this feature, a Bundle with `type: "transaction"` is processed with batch semantics. Entries can fail independently, successful writes are not rolled back, and the server returns no warning about the loss of atomicity. The response can still be labeled `transaction-response`; that label does not prove atomic processing occurred.

Use `type: "batch"` when partial success is acceptable. If your workflow requires an all-or-nothing commit, a batch with retries does not satisfy that requirement. Revisit the workflow before relying on it in a hosted deployment.

{{< /warning >}}

### Choosing a write pattern

| Requirement                                                                | Pattern                                                                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Import or synchronize independent records                                  | Batch conditional upserts; inspect each result and handle failures individually                                           |
| Link new resources                                                         | Write dependencies first, confirm success, then write dependents using the saved references                               |
| Prevent another writer's changes from being overwritten                    | Version checking with `ifMatch`, including on individual batch entries                                                    |
| Book or hold an appointment across schedules                               | Use the [scheduling operations](/docs/scheduling), which validate availability and manage their own database transactions |
| Commit several resource changes together with no partially committed state | Requires atomic transaction support; currently unavailable for general Bundle submissions on hosted Medplum               |

Atomicity does not replace idempotency, conflict handling, or response inspection. It also does not make downstream subscriptions, external services, or separate client reads observe all changes simultaneously.

### Transaction Limits

For deployments that enable atomic transactions, configuration and limits are documented in the [administrator reference](/docs/self-hosting/project-settings#atomic-transaction-bundles). These settings do not change hosted availability.

## How to Perform a Batch Request

Batch requests are performed by sending a POST request to `[baseURL]/` with a FHIR Bundle. The Medplum SDK provides the `executeBatch` helper function to simplify this operation.

The details of your request will be in the `entry` field of the `Bundle`, which is an array of `BundleEntry` objects. Each `BundleEntry` should have the details of the resource you are working with, as well as additional information about the request you are making.

| Element               | Description                                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `request.url`         | The URL to send your request to. This is relative to the base R4 FHIR URL (e.g. https://api.medplum.com/fhir/R4).                  |
| `request.method`      | The type of HTTP request: **GET** (read a resource or perform a search), **POST** (create), **PUT** (update), **DELETE** (delete). |
| `request.ifNoneExist` | [See below](#conditional-batch-actions)                                                                                            |
| `resource`            | The details of the FHIR resource that is being created/updated.                                                                    |
| `fullUrl`             | [See below](#internal-references)                                                                                                  |

<details>
<summary>Example: A simple batch request to simultaneously search for two patients</summary>

{{< tabs groupId="language" >}}
{{< tab value="ts" label="Typescript" >}}
{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="simpleBatchTs" >}}
{{< /tab >}}
{{< tab value="cli" label="CLI" >}}
{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="bash" blocks="simpleBatchCli" >}}
{{< /tab >}}
{{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="bash" blocks="simpleBatchCurl" >}}
{{< /tab >}}
{{< /tabs >}}
</details>

<details>
<summary>Example: Create multiple resources in one batch request</summary>

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="batchCreate" >}}
</details>

<details>
<summary>Example: Make multiple calls to the _history endpoint in one batch request</summary>

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="historyEndpoint" >}}
</details>

### Asynchronous Batch Requests

Synchronous batch requests are subject to an 8 MB request size limit (Medplum-hosted) and a 60 second timeout. If your use case exceeds these constraints, Medplum offers asynchronous batch requests. There are two main reasons you may want to process a batch asynchronously:

1. **Large or slow bundles** — Bundles that exceed the 8 MB size limit or take more than 15 seconds to process may fail mid-request due to the request timeout. Async processing raises the size limit to 50 MB and removes the timeout by enqueuing the bundle for background processing.
2. **FHIR quota avoidance** — Asynchronous batch requests do not count against a user's [FHIR interaction quota](/docs/rate-limits#fhir-interaction-load-rate-limit). This makes async the preferred approach for large data seeding or import jobs where quota limits would otherwise be a concern.

In both cases, the `Bundle` is enqueued on the server and a response is sent back to the client immediately with a URL where it can receive status updates around the batch processing job. Successful entries are written as the job runs; no additional step is required to apply those writes. Job completion does not mean every entry succeeded.

{{< warning title="Data availability" >}}
Because async batches are processed in the background, data is not immediately available after the request returns. Poll the `AsyncJob` status URL, then inspect every entry in the result Bundle and resolve failures before treating the import as complete. This makes async batches best suited for scheduled or pre-planned jobs rather than last-minute operations where changes are needed immediately.
{{< /warning >}}

#### When to use async vs. sync

| Scenario                                             | Recommendation                                                                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Bundle is small and inexpensive                      | Sync (default)                                                                                                              |
| Bundle is large (approaching 5 MB+) or risks timeout | Async                                                                                                                       |
| Seeding demo or test data ahead of time              | Async (avoids quota, schedule in advance)                                                                                   |
| Data must be available immediately                   | Sync (ensure quota headroom or raise [`userFhirQuota`](/docs/rate-limits#how-to-view-and-configure-fhir-quota-rate-limits)) |
| High-volume import where quota is the bottleneck     | Async                                                                                                                       |

For a full, step-by-step guide detailing how to submit and poll for the results of asynchronous operations, see **[Processing asynchronous bundles](/docs/fhir-datastore/processing-async-bundles)**.

To opt into asynchronous handling of the batch request, add the `Prefer: respond-async` header to the HTTP request for
the batch:

{{< tabs groupId="language" >}}

{{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="bash" blocks="asyncBatchCurl" >}}
{{< /tab >}}
{{< /tabs >}}

See the [FHIR Asynchronous Request pattern](http://hl7.org/fhir/R5/async-bundle.html) for more information.

## Response Structure

When you submit a batch request, the server returns a `Bundle` with `type` set to `batch-response`. A request labeled `transaction` produces a `transaction-response` label even when the feature is disabled. Always apply the [availability and atomicity rules](#batches-vs-transactions), rather than inferring guarantees from the response label.

The response Bundle contains an `entry` array that corresponds one-to-one with the entries in the request Bundle. The order of entries in the response matches the order in the request.

Each entry in the response Bundle contains a `response` element with the following fields:

| Field      | Description                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| `status`   | The HTTP status code for the operation (e.g., "200", "201", "404").                                                      |
| `outcome`  | An [OperationOutcome](/docs/api/fhir/resources/operationoutcome) resource containing details about the operation result. |
| `location` | For successful create operations, the location of the created resource.                                                  |

If the operation returned a resource (e.g., a `read` or `search` operation, or a `create` operation returning the created resource), it will be included in the `resource` field of the entry.

### Error Handling

Error handling depends on whether atomic transaction processing is enabled, as well as the requested Bundle type. On hosted Medplum, handle partial failures for both request types.

**Batch Requests (`type: batch`)**

In a batch request, operations are independent. If one operation fails, it does **not** stop the processing of other operations. A batch whose total [FHIR quota](/docs/rate-limits#fhir-interaction-load-rate-limit) cost exceeds the remaining quota is rejected as a whole with `429 Too Many Requests` before any entry is processed, without consuming any quota; one that costs more than the entire per-minute limit is rejected with `400 Bad Request` and must be split into smaller batches. Quota charged for entries that are rejected before doing any work (such as a malformed request) is refunded when the batch finishes; entries that fail while being processed (such as a failed validation or a read of a missing resource) still consume their cost. An entry whose work costs more than its up-front charge (such as a large GraphQL query) can still run out of quota; that `429` stops the batch, and the entry and every remaining entry get the same `429` response.

- **Success**: The entry will have a `2xx` status code.
- **Failure**: The entry will have a `4xx` or `5xx` status code. The `response.outcome` will contain an `OperationOutcome` describing the error.

Example of a batch response with one success and one failure:

```json
{
  "resourceType": "Bundle",
  "type": "batch-response",
  "entry": [
    {
      "response": {
        "status": "201",
        "location": "Patient/123"
      },
      "resource": {
        "resourceType": "Patient",
        "id": "123"
        // ...
      }
    },
    {
      "response": {
        "status": "404",
        "outcome": {
          "resourceType": "OperationOutcome",
          "issue": [
            {
              "severity": "error",
              "code": "not-found",
              "diagnostics": "Not found"
            }
          ]
        }
      }
    }
  ]
}
```

**Transaction Requests (`type: transaction`)**

The following behavior applies **only when atomic transaction support is enabled**. It is currently unavailable on hosted Medplum. If **any** operation fails, the entire transaction is rolled back, and the server returns an error for the whole request.

- **Success**: All operations succeeded. The response Bundle contains results for all entries.
- **Failure**: The server returns an `OperationOutcome` describing the error that caused the transaction to fail. No partial results are returned.

## References in Bundles

When using batch requests, it is common to require resources to refer to one another: either between two resources within the Bundle, or to resources outside the Bundle. FHIR provides ways to automatically link the resources together, without needing to know the exact resource IDs up front.

### Internal References

Resources within the same Bundle often need to link to one another, such as an Encounter referring to a new Patient. On hosted Medplum, prefer writing the Patient first, confirming success, and then writing the Encounter with the saved Patient reference. This separates dependency ordering from atomicity.

Creating internal references is done by assigning temporary IDs to each bundle entry. The `fullUrl` field is set to `'urn:uuid:'` followed by a temporary UUID.

Other Bundle entries can refer to this resource using the temporary `urn:uuid:` string. Medplum replaces these placeholders with real references in both `batch` and `transaction` Bundles. The transaction example below can partially succeed on hosted Medplum; inspect every response entry before using the created resources.

`reorderBundle()` from `@medplum/core` can help put prerequisites before dependents. The server also groups entries by interaction type; resolving a reference does not confirm that its target was saved. Ordering does not provide rollback or prevent a dependent write after a prerequisite fails.

<details>
<summary>Example: Create a patient and encounter whose subject is the created patient</summary>

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="internalReference" >}}
</details>

### External \(Conditional) References

Additionally, it may be necessary to link to resources that already exist on the server outside of the Bundle, for which the ID of the
target resource is not known. To handle this use case, FHIR allows populating the reference with a search query string,
which will be resolved by Medplum server at resource creation time. This search must resolve to a single resource, otherwise
an error will be returned. For example:

<details>
<summary>Example: Create multiple patients that link to the same provider</summary>

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="externalReference" >}}
</details>

## Conditional Batch Actions

There may be situations where you would only like to create a a resource as part of a batch request if it does not already exist.

You can conditionally perform batch actions by adding the `ifNoneExist` property to the `request` element of your `Bundle`.

Conditional creates do not require atomic transaction support. The linked-resource example below can partially succeed on hosted Medplum. Prefer saving the Organization first and then writing the Patient with its returned reference when you need to recover the steps independently.

The `ifNoneExist` property uses [search parameters](/docs/search/basic-search#search-parameters) to search existing resources and only performs the action if no match is found. Since you are already defining the `url` to send the request to, you only need to enter the actual parameter in this field (i.e., everything that would come after the `?` when submitting an actual search).

<details>
<summary>Example: Create a patient and organization, only if the organization does not already exist</summary>

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="conditionalCreate" >}}
</details>

### Preventing Lost Updates with Version Checking

Use the `ifMatch` property on individual batch entry requests to prevent **lost updates**. Each update succeeds only if the resource has not changed since the version you read. This protection does not require the `transaction-bundles` feature.

<details>
<summary>Example: Version Checking in a Batch</summary>

{{< tabs groupId="language" >}}
{{< tab value="ts" label="Typescript" >}}
{{< code-example file="packages/examples/src/fhir-datastore/updating-data.ts" language="ts" blocks="batchIfMatchTs" >}}
{{< /tab >}}
{{< /tabs >}}
</details>

If a resource version no longer matches, that entry returns `412 Precondition Failed`; other batch entries can still succeed. Inspect each response, reload conflicting resources, and review the intended changes before trying again. Do not replay stale resource bodies automatically.

`ifMatch` works the same way on `DELETE` entries, so a delete only succeeds if the resource is still at the version you read.

## Performing Upserts

An upsert creates or updates one resource through a [conditional update](/docs/fhir-datastore/working-with-fhir#upsert). Group independent upserts in a batch to reduce HTTP requests. Match on a stable `identifier` and include that identifier in the resource body. Each upsert is a separate operation; the batch has no all-or-nothing guarantee.

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="batchUpserts" >}}

Persist the submitted entries and their results. Retry the selected transient failures with bounded exponential backoff, honoring `Retry-After` when available. Correct validation or authorization failures before retrying; reload and review version conflicts. A missing response is an unknown outcome that needs reconciliation, not proof of failure.

This example assumes independent records and that the source still owns the fields being replaced. Upserts avoid duplicate resource identities; they can still overwrite newer edits or retrigger automation. If a request times out before returning results, reconcile outcomes before retrying. For linked resources, confirm prerequisite writes and replace temporary references with saved IDs before retrying dependent entries.

{{< note title="Upsert URLs" >}}

Because resolving the search request in the upsert URL is a prerequisite to determine which ID should be assigned as
part of handling [internal references](#internal-references), the `urn:uuid:` syntax for internal references **cannot**
be used in the `Bundle.entry.request.url` for a conditional update within a batch.

Instead, upsert URLs should link to other resources within the Bundle consistently through conditions on the target
resource itself, not its server-assigned ID.

The examples below illustrate URL construction. For dependency ordering and partial-failure handling, see [Internal References](#internal-references).

<details>
<summary>Example</summary>

❌ **Incorrect**

```js
{
  "resourceType": "Bundle",
  "type": "batch",
  "entry": [
    {
      "fullUrl": "urn:uuid:4410cb87-4a38-4d3f-bee8-3c3556e6debc",
      "request": {
        "method": "PUT",
        "url": "Patient?identifier=http://example.com/mrn|1234567"
      },
      "resource": {
        "resourceType": "Patient",
        "identifier": [{ "system": "http://example.com/mrn", "value": "1234567" }]
      }
    },
    {
      "fullUrl": "urn:uuid:b122a53c-9c0d-4654-9260-c0b67b7bc5d4",
      "request": {
        "method": "PUT",
        // Incorrect: Upsert URL cannot use replaced urn:uuid: syntax
        "url": "CareTeam?subject=urn:uuid:4410cb87-4a38-4d3f-bee8-3c3556e6debc"
      },
      "resource": {
        "resourceType": "CareTeam",
        "subject": { "reference": "urn:uuid:4410cb87-4a38-4d3f-bee8-3c3556e6debc" }
      }
    }
  ]
}
```

✅ **Correct**

```js
{
  "resourceType": "Bundle",
  "type": "batch",
  "entry": [
    {
      "fullUrl": "urn:uuid:4410cb87-4a38-4d3f-bee8-3c3556e6debc",
      "request": {
        "method": "PUT",
        "url": "Patient?identifier=http://example.com/mrn|1234567"
      },
      "resource": {
        "resourceType": "Patient",
        "identifier": [{ "system": "http://example.com/mrn", "value": "1234567" }]
      }
    },
    {
      "fullUrl": "urn:uuid:b122a53c-9c0d-4654-9260-c0b67b7bc5d4",
      "request": {
        "method": "PUT",
        // Correct: Refer to subject via chained search,
        // using same identifier as its own upsert URL
        "url": "CareTeam?subject.identifier=http://example.com/mrn|1234567"
      },
      "resource": {
        "resourceType": "CareTeam",
        "subject": { "reference": "urn:uuid:4410cb87-4a38-4d3f-bee8-3c3556e6debc" }
      }
    }
  ]
}
```

</details>

{{< /note >}}

## PATCH actions in a Batch

Because the request body of a PATCH request is an array of [JSON Patch](https://jsonpatch.com/) operations, not a resource,
some extra conversion is required to represent these actions in a batch request. The [FHIR recommended pattern](http://hl7.org/fhir/R5/http.html#jsonpatch-transaction)
for this use case is to [base64 encode](https://datatracker.ietf.org/doc/html/rfc4648#section-4) the JSON Patch array
and represent it as a [Binary](/docs/api/fhir/resources/binary) resource:

```js
{
  "request": {
    "method": "PATCH",
    "url": "Patient/6ffaaab4-ff7e-4416-80c7-8fce95c3e31c"
  },
  "resource": {
    "resourceType": "Binary",
    "contentType": "application/json-patch+json",
    // Encoded: [{"op":"test","path":"/active","value":false}]
    "data": "W3sib3AiOiJyZXBsYWNlIiwicGF0aCI6Ii9hY3RpdmUiLCJ2YWx1ZSI6ZmFsc2V9XQo="
  },
}
```

Additionally, Medplum supports passing JSON Patch formatted as a [Parameters](/docs/api/fhir/resources/parameters)
resource, making it easier to see what operations are happening in the batch.

{{< note title="Value Formatting" >}}

To avoid parsing ambiguity and simplify the format of the `Parameters`, all values are passed as
JSON strings, via the `valueString` field on each corresponding `Parameter.parameter.part` with `"name": "value"`.

All types of values, including booleans, strings, objects, and arrays, should be passed to `JSON.stringify()`
or equivalent rather than being included directly in the `Parameters`.

{{< /note >}}

```js
{
  "request": {
    "method": "PATCH",
    "url": "Patient/6ffaaab4-ff7e-4416-80c7-8fce95c3e31c"
  },
  "resource": {
    "resourceType": "Parameters",
    "parameter": [
      {
        "name": "operation",
        "part": [
          { "name": "op", "valueCode": "test" },
          { "name": "path", "valueString": "/active" },
          { "name": "value", "valueString": "false" }
        ]
      },
      {
        "name": "operation",
        "part": [
          { "name": "op", "valueCode": "add" },
          { "name": "path", "valueString": "/name/-" },
          // Note that values must be JSON encoded
          { "name": "value", "valueString": "{\"given\":[\"Dave\"],\"family\":\"Smith\"}" }
        ]
      }
    ]
  }
}
```

## Medplum Autobatching

The Medplum Client provides the option to automatically batch FHIR `read` and `search` requests using the `autoBatchTime` parameter. This field allows you to set a time window during which to batch up any `GET` requests. After this window expires, the `MedplumClient` will add them to a `Bundle` behind the scenes and then execute them as a batch request.

Autobatching works by creating a queue of `Promises` issued within the `autoBatchTime` window and then creating a bundle out of these requests. To allow the queue to be created, you must make sure that the main thread continues to run, so you should not use `await` after each request. Using `await` will pause the main thread each time a request is made, so a queue cannot be created.

Instead you should create the queue of `Promise` requests and then use `Promise.all()` to resolve all of them at once.

<details>
<summary>Resolving Promises with autobatching</summary>

**❌ WRONG**

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="autobatchingWrong" >}}

**✅ CORRECT**

{{< code-example file="packages/examples/src/fhir-datastore/fhir-batch-requests.ts" language="ts" blocks="autobatchingCorrect" >}}
</details>

---
id: reading-data
title: Reading Data
toc_max_heading_level: 5
weight: 30
---

A very common operation is reading the data of a specified resource given its `id`. The FHIR `read` operation is used by sending an HTTP `GET` request.

Medplum also provides the `readResource` helper function as a part of the `MedplumClient`. This function takes a `resourceType` and `id` of the resource you would like to read.

{{< tabs groupId="language" >}}
  {{< tab value="ts" label="Typescript" >}}
{{< code-example file="packages/examples/src/fhir-datastore/reading-data.ts" language="ts" blocks="readTs" >}}
  {{< /tab >}}
  {{< tab value="cli" label="CLI" >}}
{{< code-example file="packages/examples/src/fhir-datastore/reading-data.ts" language="bash" blocks="readCli" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/fhir-datastore/reading-data.ts" language="bash" blocks="readCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

{{< note title="Reading a Deleted Resource" >}}

Reading a deleted resource returns `410 Gone` if you have [access to deleted resources](/docs/access/access-policies#access-to-deleted-resources). Otherwise, you get `404 Not Found`, the same response as for an ID that never existed.

{{< /note >}}
{{< note title="Reading Multiple Resources" >}}

If you want to read multiple resources, you should use Medplum's search functionality. For more info see the [Search Basics docs](/docs/search/basic-search)

{{< /note >}}

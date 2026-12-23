---
id: basic-search
title: Basic Search
weight: 20
---

## Intro

One of the most basic operations when working with the Medplum FHIR API is to query resources that fulfill certain criteria.

The FHIR specification defines [rich search semantics](https://www.hl7.org/fhir/R4/search.html) to support these use cases, and this guide will cover some of the basic search operations to get you started. If you're new to FHIR, we'd recommend checking out our [FHIR Basics](/docs/fhir-basics) page first.

## Search Parameters

To maintain performance, FHIR doesn't allow Resources to be queried by arbitrary elements. Instead, it defines a set of **search parameters** for each Resource Type.

Let's look at a few examples with the `Patient` resource. The [`Patient` reference docs](/docs/api/fhir/resources/patient#search-parameters) have a table that list out all the available search parameters.

<br />

| Search Parameter | Type   | Description                 | Expression        |
| ---------------- | ------ | --------------------------- | ----------------- |
| birthdate        | `date` | The patient's date of birth | Patient.birthDate |

Some search parameters, such as `birthdate`, map directly to a top-level element, `Patient.birthDate` . (Note that the search parameter is **all lowercase**, even though the element is camel case)

<br />

| Search Parameter | Type     | Description                    | Expression           |
| ---------------- | -------- | ------------------------------ | -------------------- |
| address-city     | `string` | A city specified in an address | Patient.address.city |

Some search parameters map to nested elements, such as `address-city`, which maps to `Patient.address.city`. Since `Patient.address`
is an array element, this search parameter will search _all_ addresses saved to the `Patient`.

<br />

| Search Parameter | Type   | Description                                                         | Expression       |
| ---------------- | ------ | ------------------------------------------------------------------- | ---------------- |
| death-date       | `date` | The date of death has been provided and satisfies this search value | Patient.deceased |

Lastly, _some_ search parameters rename/alias the target element. For example, the `death-date` maps to the `Patient.deceased` element.

## Basic Search

To search for resources, you can simply add search parameters and values as query parameters in your `GET` request.

The [Medplum Client SDK](/docs/sdk/core.medplumclient) also provides the `search` helper method, which accepts a `string` or `object`.

{{< tabs groupId="language" >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchSingle" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchSingleCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

This request will return a [FHIR `Bundle`](/docs/api/fhir/resources/bundle) resource, which contains the query results as well as some metadata. The `Bundle.entry` element will contain an array with each `Bundle.entry[i].resource` being a search result.

{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchSingleReturn" >}}

Because iterating over the `Bundle.entry` array is such a common pattern, the Medplum SDK provides the `searchResources` convenience method that unwraps the bundle and returns an array of resources.

{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchAnd" >}}

The array returned by `searchResources` also includes a `bundle` property that contains the original `Bundle` resource. You can use this to access bundle metadata such as `Bundle.total` and `Bundle.link`.

## Searching Multiple Criteria

You can perform an AND search by specifying multiple query parameters

{{< tabs groupId="language" >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchAnd" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchAndCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

Specifying comma separated values performs an OR operation for that search parameter

{{< tabs groupId="language" >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchOr" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchOrCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

## Searching by Reference

You can use `reference` search parameters to search for resources based on the resources they refer to.

The syntax for this kind of search is `[parameter]=[resourceType]/[id]`. You can use the [`getReferenceString()`](/docs/sdk/core.getreferencestring) utility method to help with construct your query.

For example, to search for all `Observation` resources that reference a `Patient` with the ID `"1234"`:

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchReference" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchReferenceCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

An absolute URL of a resource on the same server matches the same references. For example, on Medplum's hosted
service `subject=https://api.medplum.com/fhir/R4/Patient/1234` is equivalent to `subject=Patient/1234`.

## Strings vs. Tokens

FHIR defines two different types of "string" search parameters: `string` and `token`. Their search behaviors are quite different, and it's important to understand the difference.

| `string`                                                                                  | `token`                                                                      |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| <p>Case insensitive</p><p>Match strings that _start with_ query</p><p>No `system` URL</p> | <p>Case sensitive</p><p>_Exact_ string match</p><p>Optional `system` URL</p> |

### string

A `string` search parameter is used when searching for a specific word or phrase within a resource. This type of search is more general and allows for partial matches, such as searching for patients whose names contain the word "Smith". Searches are **case insensitive**, and any result that **starts with** the query string will be returned.

{{< note title="Example" >}}

For example, the following search will return patients with the names `"eve"`, `"Eve"`, `"Evelyn`", but _not_ `"Steve"`

`medplum.search('Patient', 'name=eve')`

You can use the `:contains` modifier to search _anywhere_ inside the target string, and the `:exact` modifier to perform a case-sensitive, exact string match (see below)

{{< /note >}}

### token

A `token` search parameter is used when searching for exact matches of a specific code or identifier, such as a medical terminology code ([`CodeableConcept`](/docs/api/fhir/datatypes/codeableconcept)) or a unique patient identifier ( [`Identifier`](/docs/api/fhir/datatypes/identifier) ). By default, searching a `token` performs a **case-sensitive, exact string match.**

Additionally, many `token` elements are namespaced by a `system` string. This is because FHIR resources often contain codes or identifiers that come from different code systems, such as LOINC or SNOMED CT, which may use the same code or identifier for different concepts.

You can restrict your `token` search to a specific system by using the syntax `<parameter>=<system>|<value>`

{{< tip title="Example" >}}

The following search would find all patients with _any_ identifier that equals `"12345"`

```ts
medplum.searchResources('Patient', 'identifier=12345');
```

If we only wanted to search for patients whose social security number was `"12345"`, we could use the system string `"http://hl7.org/fhir/sid/us-ssn"` as follows:

```ts
medplum.searchResources('Patient', 'identifier=http://hl7.org/fhir/sid/us-ssn|12345');
```

{{< /tip >}}

We can also check for the _presence_ of a particular identifier by dropping the `<value>` and using the syntax `<parameter>=<system>|`.

{{< tip title="Example" >}}

To find all `Patients` that _have_ a social security number:

```ts
medplum.searchResources('Patient', 'identifier=http://hl7.org/fhir/sid/us-ssn|');
```

{{< /tip >}}

## Search Modifiers {#search-modifiers}

The FHIR spec includes a set of **modifiers** to change the way a specific search parameters behave. They are used by appending the string `:<modifier-name>` to the search parameter. While the [FHIR search specification](http://hl7.org/fhir/R4/search.html) details all the available modifiers, we'll describe some of the most common modifiers here.

### `:not`

`:not` excludes the specified values from results.
For example, search for all `Tasks` where status _is not_ `completed`:

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchNot" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchNotCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

### `:missing`

`:missing` specifies whether or not to include values where the specified search parameter is present/absent

For example, searching for all `Patients` with missing `birthDates`.

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchMissing" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchMissingCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

### `:contains`

`:contains` allows you to perform a partial match on `string` search parameters.

For example, searching for `Patients` whose name includes the substring `"stein"`

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchContains" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchContainsCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

## Searching by Comparison

FHIR provides a mechanism to search for resources that have a value greater or less than a certain threshold, or that have a value within a specific range, by adding a prefix to your query value. The table below lists the common prefixes used for `quantity`, `number`, and `date` search parameters:

| Prefix | Description              |
| ------ | ------------------------ |
| `eq`   | equal                    |
| `ne`   | not equal                |
| `gt`   | greater than             |
| `lt`   | less than                |
| `ge`   | greater than or equal to |
| `le`   | less than or equal to    |
| `sa`   | starts after             |
| `eb`   | ends before              |

<br />

This example shows how to find all [`RiskAssessments`](/docs/api/fhir/resources/riskassessment) with a `probability` greater than 0.8.

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchGreaterThan" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchGreaterThanCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

<br />
You can search an inclusive range using an AND search

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchInclusiveRange" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchInclusiveRangeCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

{{< warning title="Note" >}}

Because we are specifying the `value-quantity` parameter twice in this query, we must pass a `string[][]` as the second argument to `searchResources()`

{{< /warning >}}

<br />
You can search an exclusive range using an OR search

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchExclusiveRange" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchExclusiveRangeCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

## Sorting the Results

You can sort your search results by using the special search parameter `_sort`.

The `_sort` parameter allows you specify a list of [search parameters](#search-parameters) to sort by, in order.

The example below searches for all [`RiskAssessments`](/docs/api/fhir/resources/riskassessment), sorted by their `probability`, then by `date`.

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchSort" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchSortCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

### Reversing the sort order

To sort in _descending_ order, prepend the search parameter with a minus sign `-`. The following example returns [`RiskAssessments`](/docs/api/fhir/resources/riskassessment), in _descending_ order of `probability`:

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchSortDescending" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchSortDescendingCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

### Sorting by updated time

FHIR also provides the special search parameter, `_lastUpdated`, to search by the last updated time for a resource. The following example searches for the most recently updated [`RiskAssessments`](/docs/api/fhir/resources/riskassessment) resources:

{{< tabs >}}
  {{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="ts" blocks="searchSortByLastUpdated" >}}
  {{< /tab >}}
  {{< tab value="curl" label="cURL" >}}
{{< code-example file="packages/examples/src/search/basic-search.ts" language="bash" blocks="searchSortByLastUpdatedCurl" >}}
  {{< /tab >}}
{{< /tabs >}}

## Getting the total number of results

You can use the special search parameter, `_total`, to include the total number of matching resources in your search results. This information is particularly useful for [pagination](./paginated-search) and understanding the scope of the data you are dealing with.

See the [paginated search](/docs/search/paginated-search#getting-the-total-number-of-results-with-_total) guide for more info.

## Conclusion

This article covers the basic FHIR search functionality needed to build a healthcare application. The next guides will cover more advanced topics such as paginated search and using GraphQL for retrieving linked Resources.

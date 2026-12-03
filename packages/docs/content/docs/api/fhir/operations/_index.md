---
id: index
title: FHIR Operation Framework
---

In addition to the standard API endpoints for creating, reading, and updating resources, FHIR offers a variety of
RPC-like [Operation APIs](https://www.hl7.org/fhir/operations.html) to expose arbitrary functionality as a FHIR API.
Each API endpoint is defined by an [`OperationDefinition`](http://hl7.org/fhir/R4/operationdefinition.html) resource,
which provides information about how to call the API and what to expect in response.

## Operation Definition

For example, consider the [`ValueSet/$validate-code` operation](https://www.hl7.org/fhir/R4/valueset-operation-validate-code.html),
which is summarized below:

<details open>
<summary>OperationDefinition JSON</summary>

```js
{
  "resourceType": "OperationDefinition",
  "url": "http://hl7.org/fhir/OperationDefinition/ValueSet-validate-code",
  "status": "active",
  "kind": "operation",
  // Endpoint configuration
  "code": "validate-code",
  "resource": ["ValueSet"],
  "system": false,
  "type": true,
  "instance": true,
  "parameter": [
    // Input Parameters
    {
      "use": "in",
      "name": "url",
      "documentation": "Value set canonical URL",
      "min": 0,
      "max": "1",
      "type": "uri"
    },
    {
      "use": "in",
      "name": "valueSet",
      "documentation": "The value set is provided directly as part of the request",
      "min": 0,
      "max": "1",
      "type": "ValueSet"
    },
    {
      "use": "in",
      "name": "code",
      "documentation": "The code that is to be validated",
      "min": 0,
      "max": "1",
      "type": "code"
    },
    {
      "use": "in",
      "name": "system",
      "documentation": "The system for the code that is to be validated",
      "min": 0,
      "max": "1",
      "type": "uri"
    },
    {
      "use": "in",
      "name": "display",
      "documentation": "The display associated with the code, if provided",
      "min": 0,
      "max": "1",
      "type": "string"
    },
    {
      "use": "in",
      "name": "coding",
      "documentation": "A coding to validate",
      "min": 0,
      "max": "1",
      "type": "Coding"
    },
    {
      "use": "in",
      "name": "codeableConcept",
      "documentation": "A full codeableConcept to validate",
      "min": 0,
      "max": "1",
      "type": "CodeableConcept"
    },
    // Output Parameters
    {
      "use": "out",
      "name": "result",
      "documentation": "True if the concept details supplied are valid",
      "min": 1,
      "max": "1",
      "type": "boolean"
    },
    {
      "use": "out",
      "name": "message",
      "documentation": "Error details, if result = false; otherwise may contain hints and warnings",
      "min": 0,
      "max": "1",
      "type": "string"
    },
    {
      "use": "out",
      "name": "display",
      "documentation": "A valid display for the concept if the system wishes to display this to a user",
      "min": 0,
      "max": "1",
      "type": "string"
    }
  ]
}
```

</details>

This definition supplies the information needed to correctly call the operation API endpoint:

- All operation requests can be made using the `POST` HTTP method
- The `validate-code` operation is available as type- and instance-level endpoints for `ValueSet` resources, i.e.
  - `[baseUrl]/ValueSet/$validate-code`
  - `[baseUrl]/ValueSet/[id]/$validate-code`
- Input parameters are passed via a [`Parameters`](/docs/api/fhir/resources/parameters) resource in the request body

## Invoking an Operation

Given the information from the `OperationDefinition`, we can construct a request to the operation API endpoint. For
each `in` parameter, corresponding entries may appear in the request `Parameters.parameter` array. Value types must
match the `OperationDefinition`.

**Request**:

{{< tabs >}}
{{< tab value="ts" label="TypeScript" >}}
{{< code-example file="packages/examples/src/api/fhir/operations/operation-framework.ts" language="ts" blocks="request" >}}
{{< /tab >}}
{{< tab value="curl" label="cURL" >}}

```bash
curl 'https://api.medplum.com/fhir/R4/ValueSet/$validate-code' \
  -X POST \
  -H "Content-Type: application/fhir+json" \
  -H "Authorization: Bearer $MY_ACCESS_TOKEN" \
  -d '{"resourceType":"Parameters","parameter":[{"name":"url","valueUri":"http://hl7.org/fhir/ValueSet/condition-severity"},{"name":"coding","valueCoding":{"system":"http://snomed.info/sct","code":"255604002"}}]}'
```

{{< /tab >}}
{{< /tabs >}}

**Response**: (200 OK)

```js
{
  "resourceType": "Parameters",
  "parameter": [
    { "name": "result", "valueBoolean": true },
    { "name": "display", "valueString": "Mild (qualifier value)" }
  ]
}
```

### Via GET Request

In some cases, it may be simpler to invoke an operation with a GET request and encode the input parameters in the query
string of the request URL. For example, the following operation requests are equivalent:

```bash
curl 'https://api.medplum.com/fhir/R4/ValueSet/$validate-code' \
  -X POST \
  -H "Content-Type: application/fhir+json" \
  -H "Authorization: Bearer $MY_ACCESS_TOKEN" \
  -d '{"resourceType":"Parameters","parameter":[{"name":"url","valueUri":"http://hl7.org/fhir/ValueSet/condition-severity"},{"name":"system","valueUri":"http://snomed.info/sct"},{"name":"code","valueCode":"255604002"}]}'

curl 'https://api.medplum.com/fhir/R4/ValueSet/$validate-code' \
  --get \
  -H "Authorization: Bearer $MY_ACCESS_TOKEN" \
  -d 'url=http://hl7.org/fhir/ValueSet/condition-severity' \
  -d 'system=http://snomed.info/sct' \
  -d 'code=255604002'
```

This is possible when the request is idempotent and contains only simple input parameter types, i.e.

- The `OperationDefinition` must not contain `"affectsState": true`
- The request may only contain `in` parameters with a simple `type`
  (one starting with a lower-case letter, like `string` or `positiveInt` - but not `Coding`)

## Reading the Response

For each `out` parameter in the response, the typed value(s) are recorded in the `Parameters.parameter` array. Multiple
values for a given output parameter will appear as multiple entries in the array, **not** a nested array in the `value[x]`
field.

{{< info title="Returning Resources" >}}

Many operations return a specific resource type, instead of the usual `Parameters` resource. These cases are marked by
a single, required `return` output parameter with `type` specifying the returned resource type.

{{< /info >}}

### Error Responses

In case of an error, the server will return an HTTP status code in the 4xx-5xx range. The response body will contain
an `OperationOutcome` resource with details about the error.

For example, if the specified `ValueSet` could not be found by URL:

```js
{
    "resourceType": "OperationOutcome",
    "issue": [
        {
            "severity": "error"
            "code": "invalid",
            "details": {
                "text": "ValueSet http://example.com/ValueSet/missing not found"
            },
        }
    ]
}
```

## Operation Documentation

Details about the FHIR Operations supported by Medplum server are organized below by category. For information about other available
operations, see the [complete list](https://www.hl7.org/fhir/R4/operationslist.html) from the FHIR specification.

### Terminology Operations

Operations for managing CodeSystem, ConceptMap, and ValueSet resources.

**CodeSystem:**

- [CodeSystem/$import](/docs/api/fhir/operations/codesystem-import) - Import codes into a CodeSystem
- [CodeSystem/$lookup](/docs/api/fhir/operations/codesystem-lookup) - Look up code details
- [CodeSystem/$subsumes](/docs/api/fhir/operations/codesystem-subsumes) - Test subsumption relationship
- [CodeSystem/$validate-code](/docs/api/fhir/operations/codesystem-validate-code) - Validate a code in a CodeSystem

**ConceptMap:**

- [ConceptMap/$import](/docs/api/fhir/operations/conceptmap-import) - Import mappings into a ConceptMap
- [ConceptMap/$translate](/docs/api/fhir/operations/conceptmap-translate) - Translate a code using a ConceptMap

**ValueSet:**

- [ValueSet/$expand](/docs/api/fhir/operations/valueset-expand) - Expand a ValueSet
- [ValueSet/$validate-code](/docs/api/fhir/operations/valueset-validate-code) - Validate a code against a ValueSet

**Capabilities:**

- `GET /fhir/R4/metadata?mode=terminology` returns a [`TerminologyCapabilities`](https://www.hl7.org/fhir/R4/terminologycapabilities.html)
  resource listing the available code systems and their versions. Authenticated requests list every non-retired `CodeSystem` readable by the caller, including linked projects.

### Patient Operations

Operations specific to Patient resources.

- [Patient/$everything](/docs/api/fhir/operations/patient-everything) - Retrieve all patient data
- [Patient/$summary](/docs/api/fhir/operations/patient-summary) - Generate International Patient Summary (IPS)

### Bot Operations

Deploy, execute, and extend Medplum Bots.

- [Bot/$deploy](/docs/api/fhir/operations/bot-deploy) - Deploy bot code
- [Bot/$execute](/docs/api/fhir/operations/bot-execute) - Execute a bot
- [Custom Bot Operations](/docs/api/fhir/operations/custom-operations) - Create custom FHIR operations with Bots

### Resource Validation & Transformation

Validate resources and transform data structures.

- [$graph](/docs/api/fhir/operations/resource-graph) - Fetch related resources via GraphDefinition
- [GraphQL](/docs/api/fhir/operations/graphql) - Query resources using GraphQL
- [Questionnaire/$assemble](/docs/api/fhir/operations/assemble) - Assemble a modular Questionnaire into a complete form
- [Questionnaire/$extract](/docs/api/fhir/operations/extract) - Extract data from QuestionnaireResponse
- [Resource/$validate](/docs/api/fhir/operations/validate-a-resource) - Validate a resource against profiles
- [StructureDefinition/$expand-profile](/docs/api/fhir/operations/structuredefinition-expand-profile) - Expand a StructureDefinition with nested profiles

### Data Export & Import

Bulk data operations and format conversions.

- [$csv](/docs/api/fhir/operations/csv) - Export resources as CSV
- [Bulk Data Export](/docs/api/fhir/operations/bulk-fhir) - FHIR Bulk Data Access
- [CCDA Export](/docs/api/fhir/operations/ccda-export) - Export data as C-CDA documents
- [Claim/$export](/docs/api/fhir/operations/claim-export) - Export claims as CMS-1500 PDFs

### Clinical Decision Support

Operations for measures, clinical plans, charges, and AI assistance.

- [AI Assistant](/docs/api/fhir/operations/ai) - AI-powered clinical assistance
- [ChargeItemDefinition/$apply](/docs/api/fhir/operations/chargeitemdefinition-apply) - Apply pricing rules to ChargeItem
- [Measure/$evaluate-measure](/docs/api/fhir/operations/evaluate-measure) - Evaluate a clinical quality measure
- [PlanDefinition/$apply](/docs/api/fhir/operations/plandefinition-apply) - Apply a PlanDefinition to generate resources

### Project & System Administration

Project management and system operations.

- [AsyncJob/$cancel](/docs/api/fhir/operations/asyncjob-cancel) - Cancel an asynchronous job
- [Project/$clone](/docs/api/fhir/operations/project-clone) - Clone a Medplum project
- [Project/$init](/docs/api/fhir/operations/project-init) - Initialize a new project
- [Project/$rate-limits](/docs/api/fhir/operations/project-rate-limits) - View FHIR interaction quota usage
- [Project/$security-health-check](/docs/api/fhir/operations/project-security-health-check) - Review project security configuration
- [Project/$security-health-check-report](/docs/api/fhir/operations/project-security-health-check#get-the-last-saved-report) - Get the last saved security health check report
- [$expunge](/docs/api/fhir/operations/expunge) - Permanently delete resources
- [$resend](/docs/api/fhir/operations/resend) - Resend a subscription notification
- [$set-accounts](/docs/api/fhir/operations/set-accounts) - Set resource account references

### Authentication & Security

Client application, credential, and user management operations.

- [ClientApplication/$rotate-secret](/docs/api/fhir/operations/rotate-client-secret) - Rotate client secrets
- [ClientApplication/$smart-launch](/docs/api/fhir/operations/clientapplication-smart-launch) - SMART on FHIR app launch
- [User/$rescope](/docs/api/fhir/operations/user-rescope) - Move a user between server and project scope
- [User/$update-email](/docs/api/fhir/operations/user-update-email) - Update user email address

---
id: aws
title: AWS Textract/Comprehend
weight: 210
---

This documentation explains how Medplum integrates with **AWS Textract** for optical character recognition (OCR) and **AWS Comprehend Medical** for extracting clinical entities from text. This powerful combination allows developers to process and analyze unstructured medical documents, such as scanned PDFs or images, directly within their Medplum projects.

### Overview

Medplum's integration with AWS Textract and AWS Comprehend is implemented as a custom operation on FHIR `Media` and `DocumentReference` resources. This integration is designed to handle asynchronous processing of documents, making it ideal for large files.

The workflow is as follows:

1.  A `Media` or `DocumentReference` resource is created, referencing a `Binary` resource that contains the document (e.g., a PDF, JPEG, or PNG).
2.  A `POST` request is sent to the `$aws-textract` operation on the `Media` or `DocumentReference` resource.
3.  Medplum sends the document to AWS Textract for text detection. Textract processes the document and returns a job ID.
4.  Medplum polls Textract using the job ID until the processing is complete.
5.  Once Textract successfully processes the document, Medplum stores the raw JSON output as a new `Binary` and `Media` resource.
6.  If the request includes the `comprehend: true` option, Medplum extracts the text from the Textract output and sends it to AWS Comprehend Medical for entity detection.
7.  The raw JSON output from AWS Comprehend is also stored as a new `Binary` and `Media` resource.
8.  The final result of the Textract operation is returned in the API response.

This approach ensures that the original document remains untouched while the processed outputs (Textract and Comprehend JSON) are persistently stored as new FHIR resources. This allows for easy retrieval and auditing of the OCR and NLP results. For a `DocumentReference` input, you can optionally ask Medplum to add the outputs to the document's `context.related` (see [Finding the outputs](#finding-the-outputs)).

### Prerequisites

To use this feature, your Medplum project must have the `aws-textract` feature flag enabled. This can be configured in your project settings. Additionally, your Medplum server must be configured to use **AWS S3 storage** for binaries, as Textract requires an S3 object location to process documents.

If you self-host Medplum, the server's IAM role needs `textract:StartDocumentTextDetection` and `textract:GetDocumentTextDetection`. To use [Queries](#queries), it also needs `textract:StartDocumentAnalysis` and `textract:GetDocumentAnalysis`. Deployments created with the Medplum CDK stack include all four actions.

### Usage

The integration is exposed via the `$aws-textract` operation on `Media` and `DocumentReference` resources.

#### Request

To start the text and entity detection process, send a `POST` request to one of the following endpoints:

**For Media resources:**
`POST /fhir/R4/Media/<id>/$aws-textract`

**For DocumentReference resources:**
`POST /fhir/R4/DocumentReference/<id>/$aws-textract`

The `<id>` is the unique identifier of the `Media` or `DocumentReference` resource containing the document you wish to process.

The request body is optional. It can enable the AWS Comprehend Medical integration and, for a `DocumentReference`, linking the outputs from the document.

- **To run Textract only:**
  ```json
  {}
  ```
- **To run both Textract and Comprehend Medical:**
  ```json
  {
    "comprehend": true
  }
  ```
- **To also link the outputs from the source `DocumentReference`** (see [Finding the outputs](#finding-the-outputs)):
  ```json
  {
    "comprehend": true,
    "linkResults": true
  }
  ```

#### Queries

Instead of parsing values out of the detected text, you can ask Textract natural-language questions with [Queries](https://docs.aws.amazon.com/textract/latest/dg/API_Query.html). Queries are opt-in: add a `queries` array to the request body.

```json
{
  "queries": [
    { "text": "What is the patient's full name?", "alias": "name" },
    { "text": "What is the patient's date of birth?", "alias": "dob", "pages": ["*"] }
  ]
}
```

Each query needs a `text` question and can have an `alias` and the `pages` to apply it to, such as `["2-4"]` or `["*"]` for all pages. If `pages` is omitted, Textract only applies the query to page 1. A request can include up to 30 queries, and `queries` can be combined with `comprehend: true`.

With `queries`, Medplum runs Textract document analysis instead of plain text detection. The response still includes the `LINE` and `WORD` blocks, plus a `QUERY` block for each question and a `QUERY_RESULT` block for each answer, with the answer's `Text` and `Confidence` (0 to 100). Each `QUERY` block links to its answers through a `Relationships` entry of type `ANSWER`. See [Textract query response objects](https://docs.aws.amazon.com/textract/latest/dg/queryresponse.html) for the full format.

AWS charges a different per-page price for Queries than for plain text detection. See [Amazon Textract pricing](https://aws.amazon.com/textract/pricing/).

#### Response

The API will return the raw JSON response from AWS Textract. The response will be a JSON object that includes an array of `Blocks` representing the detected text, tables, and forms in the document.

A successful response will have a status code of `200 OK`. With `"linkResults": true`, the operation returns `403 Forbidden` before Textract runs if the caller cannot update the `DocumentReference` (see [Finding the outputs](#finding-the-outputs)).

Simultaneously, Medplum will have created new `Binary` and `Media` resources for the Textract output. If Comprehend was enabled, additional resources will be created for its output as well.

#### Finding the outputs

Each output `Media` records where it came from and which tool produced it:

- `Media.subject` is copied from the input (usually the `Patient`).
- `Media.partOf` references the input `Media` or `DocumentReference`.
- `Media.content.title` is `textract.json` or `comprehend.json`.

FHIR R4 does not define a search parameter for `Media.partOf`. To find a document's outputs later, send `"linkResults": true` with a `DocumentReference` input. Medplum then appends each output `Media` to the document's `context.related`, and you can use the `related` search parameter:

```http
# A document together with its outputs
GET /fhir/R4/DocumentReference?_id=<id>&_include=DocumentReference:related

# The document an output came from
GET /fhir/R4/DocumentReference?related=Media/<media-id>
```

Linking is off by default because it updates the `DocumentReference`. The document gets a new version, and the update can trigger `Subscription`s that watch `DocumentReference` updates. If such a Subscription runs a Bot that calls `$aws-textract` with `linkResults`, each run triggers the next. Restrict that Subscription to `create` with the [`subscription-supported-interaction` extension](/docs/subscriptions/subscription-extensions), or don't link from it. Each run adds its outputs, so running the operation again on the same document adds more `context.related` entries.

With `linkResults`, the caller must be able to update the document. If its `AccessPolicy` does not allow that, the operation returns `403 Forbidden` before Textract runs, and no outputs are saved.

Linking is skipped when Textract does not return a result. It is also skipped if the Comprehend step fails: the operation returns an error, and the `textract.json` output it already saved is not linked.

If the link fails after Textract has run, the operation still returns `200 OK` with the Textract result, and the outputs are still saved with `partOf`; only the `context.related` entry is missing. This happens if the document keeps changing concurrently, or if an `AccessPolicy` `writeConstraint` rejects the updated document. The entry is also missing if the caller's `AccessPolicy` makes `DocumentReference.context` read-only or hidden.

For a `Media` input there is no `context.related` link. The outputs reference the input only through `Media.partOf`, which you can read from an output but cannot search on.

#### Examples

Here are examples of how to use the integration with both `Media` and `DocumentReference` resources:

##### Media Resource Example

```typescript
// Import necessary types and client
import { BotEvent, MedplumClient } from '@medplum/core';
import { Media } from '@medplum/fhirtypes';

/**
 * Example function to send a Media resource to the `$aws-textract` operation.
 * @param medplum The Medplum client instance.
 * @param event The BotEvent containing the Media resource.
 * @returns A string containing all the detected text, separated by newlines.
 */
export async function handler(medplum: MedplumClient, event: BotEvent<Partial<Media>>): Promise<string> {
  const media = event.input;

  // Post the Media to the `$aws-textract` operation.
  // The second argument is the request body, here we enable Comprehend.
  const textractResponse = await medplum.post(medplum.fhirUrl('Media', media.id as string, '$aws-textract'), {
    comprehend: true,
  });

  // The response contains the raw AWS Textract output.
  // You can now process this output as needed.
  const lines = textractResponse.Blocks.map((b: { Text?: string }) => b.Text).filter(Boolean);

  console.log(lines);

  return lines.join('\n');
}
```

##### DocumentReference Resource Example

```typescript
// Import necessary types and client
import { MedplumClient } from '@medplum/core';
import { DocumentReference } from '@medplum/fhirtypes';

/**
 * Example function to send a DocumentReference resource to the `$aws-textract` operation.
 * @param medplum The Medplum client instance.
 * @param docRefId The ID of the DocumentReference resource.
 * @returns A string containing all the detected text, separated by newlines.
 */
export async function processDocumentReference(medplum: MedplumClient, docRefId: string): Promise<string> {
  // Post the DocumentReference to the `$aws-textract` operation.
  // The second argument is the request body, here we enable Comprehend.
  const textractResponse = await medplum.post(medplum.fhirUrl('DocumentReference', docRefId, '$aws-textract'), {
    comprehend: true,
  });

  // The response contains the raw AWS Textract output.
  // You can now process this output as needed.
  const lines = textractResponse.Blocks.map((b: { Text?: string }) => b.Text).filter(Boolean);

  console.log(lines);

  return lines.join('\n');
}
```

These examples demonstrate how to call the `$aws-textract` operation on both `Media` and `DocumentReference` resources and process the resulting text. They're great starting points for building more complex workflows, such as extracting specific data points from a document and mapping them to other FHIR resources.

##### Key Differences Between Media and DocumentReference

- **Media**: Represents captured or recorded content (images, videos, documents)
- **DocumentReference**: A "pointer" to external documents, used for indexing and searching
- **Binary**: The actual file data storage (referenced by both Media and DocumentReference)

Both resource types can reference the same `Binary` resource, so you can use either approach depending on your use case. If you're working with documents that need OCR processing, you can now use either `Media` or `DocumentReference` resources directly.

### Matching Documents to Patients

To file a document such as an inbound fax to the right patient, extract the patient's demographics and look the patient up with [Patient $match](/docs/api/fhir/operations/patient-match). [Matching Patients from Extracted Data](/docs/fhir-datastore/patient-deduplication/matching-extracted-data) explains how to combine extraction confidence with match results so that documents are filed automatically only when it's safe.

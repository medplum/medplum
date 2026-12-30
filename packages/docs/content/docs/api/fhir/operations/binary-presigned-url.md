---
id: binary-presigned-url
title: Binary $presigned-url
weight: 300
---

Binary resources containing non-FHIR data such as images or PDF documents are often used to enrich and add context
to clinical resources. If an unauthenticated user needs to read or write those files, this can be allowed by generating
a pre-signed URL for the Binary. Any user can access this temporary secure URL to either read the contents of the file,
or to write new data to the Binary.

## Invocation

```
GET [base]/Binary/[id]/$presigned-url
```

## Input Query Parameters

| Parameter | Cardinality | Type      | Description                                                                     |
| --------- | ----------- | --------- | ------------------------------------------------------------------------------- |
| `upload`  | 0..1        | `boolean` | Whether the link is used for reading (default = false) or writing (set to true) |

## Output Parameters

| Parameter | Cardinality | Type     | Description                                                            |
| --------- | ----------- | -------- | ---------------------------------------------------------------------- |
| `url`     | 1..1        | `string` | The presigned URL granting read or write access to the Binary contents |

## Example

### Request

**Read URL:**

```http
GET /fhir/R4/Binary/[id]/$presigned-url
```

**Write URL:**

```http
GET /fhir/R4/Binary/[id]/$presigned-url?upload=true
```

Requesting a write URL updates the Binary, even though the request is a `GET`. Medplum creates a new Binary version,
copies the current content to it, and returns a URL that writes to that version. The earlier version and its content
remain available at `Binary/[id]/_history/[versionId]`.

The caller needs read and update access to the Binary. The request returns `403 Forbidden` if the caller cannot update
the Binary or if a [write constraint](/docs/access/access-policies#write-constraints) rejects the update. It returns
`412 Precondition Failed` if another update changes the Binary while the request is being processed. In that case,
request the URL again.

### Response

```json
{
  "resourceType": "Parameters",
  "parameter": [
    {
      "name": "url",
      "valueUri": "https://storage.medplum.com/binary/c138a343-02e1-40f0-801f-e3d7f5317d4e/f4609304-c1ca-4a5b-af7d-77a289a2ac55?Signature=RJKaFn[...]"
    }
  ]
}
```

### Using the Presigned URL

{{< warning >}}

The generated presigned URLs are **unauthenticated**, and can be accessed by anyone who has the URL
without an access token. Care should be taken to ensure that the URLs are restricted to the intended users.

{{< /warning >}}

For reads/downloads, the URL can be accessed directly to retrieve the Binary contents:

```bash
curl 'https://storage.medplum.com/binary/c138a343-02e1-40f0-801f-e3d7f5317d4e/f4609304-c1ca-4a5b-af7d-77a289a2ac55?Signature=RJKaFn[...]'
```

To send data to a presigned upload URL, use an HTTP PUT request with the same content type as defined in the resource's `Binary.contentType` field:

```bash
curl -X PUT 'https://storage.medplum.com/binary/c138a343-02e1-40f0-801f-e3d7f5317d4e/f4609304-c1ca-4a5b-af7d-77a289a2ac55?Signature=RJKaFn[...]' \
    -H 'Content-Type: text/plain'
    --data-raw 'lorem ipsum dolor sit amet...'
```

Until the upload finishes, reading the Binary returns the previous content, if there was any. Uploading again with the
same URL overwrites the content of the same version without adding a history entry.

Each URL applies to one Binary version. A read URL keeps returning the version it was issued for. Updating the Binary or
requesting another write URL creates a newer version, so upload only with the most recent write URL. The result of using
an older write URL depends on where it points:

- **Medplum server's `/storage/` endpoint:** The upload fails with `412 Precondition Failed`. This applies to write URLs
  that start with the Medplum server's base URL, and to all write URLs from servers that use file system storage.
- **Storage provider, such as Amazon S3:** The upload can succeed, but it changes the older version. The current version
  keeps its content. This applies to all other write URLs.

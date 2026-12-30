---
id: binary-presigned-url
title: Binary $presigned-url
weight: 300
---

Use `$presigned-url` to let someone download or upload a file without a Medplum access token. A download URL reads a specific version of a [`Binary`](/docs/fhir-datastore/binary-data). Requesting an upload URL creates a new version before the upload starts.

## Invocation

```
GET [base]/Binary/[id]/$presigned-url
```

## Input Query Parameters

| Parameter | Cardinality | Type      | Description                                                               |
| --------- | ----------- | --------- | ------------------------------------------------------------------------- |
| `upload`  | 0..1        | `boolean` | Set to `true` for an upload URL. The default (`false`) is a download URL. |

## Output Parameters

| Parameter | Cardinality | Type  | Description                                              |
| --------- | ----------- | ----- | -------------------------------------------------------- |
| `url`     | 1..1        | `uri` | The presigned URL in the `valueUri` field of the result. |

## Example

### Request

To request either URL, you need read access to the `Binary` and its `securityContext` resource, if set.

For a **download URL**, omit the `upload` parameter.

```http
GET /fhir/R4/Binary/[id]/$presigned-url
```

For an **upload URL**, you also need update access to the `Binary`.

```http
GET /fhir/R4/Binary/[id]/$presigned-url?upload=true
```

This `GET` updates the `Binary`. Medplum copies any existing file into the new version and signs the URL for that version. You can still retrieve the earlier file at `Binary/[id]/_history/[versionId]`.

- `403 Forbidden` means you lack update access or a [write constraint](/docs/access/access-policies#write-constraints) rejected the update.
- `412 Precondition Failed` means another update changed the `Binary` while Medplum was generating the URL. Check the latest version before requesting another URL.

### Response

Both requests return a `Parameters` resource. This example shows a download URL.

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

Anyone with the URL can use it until it expires. Share it only with the intended recipient and keep it out of logs.

{{< /warning >}}

For a download, set `READ_URL` to the returned `valueUri`. The URL reads the version that was current when you requested it.

```bash
curl --fail "$READ_URL" --output report.txt
```

For an upload, set `UPLOAD_URL` to the `valueUri` from the request with `upload=true`. Use `PUT` with a `Content-Type` that matches `Binary.contentType`. This example uploads a text file through Medplum's storage endpoint.

```bash
curl --fail --upload-file replacement.txt -H 'Content-Type: text/plain' "$UPLOAD_URL"
```

Until the upload succeeds, the new version still contains the previous file, if any. A second successful `PUT` to the same URL replaces that version's contents without adding a history entry.

Stop using the upload URL if the `Binary` version changes, including when someone requests another upload URL.

- **Medplum's `/storage/` endpoint** rejects uploads to an older version with `412 Precondition Failed`. This applies when the URL starts with the Medplum server's base URL or the server uses file system storage.
- **Direct storage URLs**, such as Amazon S3 URLs, can still accept the upload. The bytes then replace the older version's contents while the current version stays unchanged.

---
id: dicomweb-api
title: DICOMweb API
weight: 40
---

Medplum serves [DICOMweb](https://www.dicomstandard.org/using/dicomweb) under `/dicomweb` on the same
host as the FHIR API. On Medplum's hosted service that is:

```
https://api.medplum.com/dicomweb
```

Every endpoint requires the same authentication as the rest of the Medplum API — an OAuth2 bearer
token in the `Authorization` header — and resolves against the authenticated user's project and
[access policy](/docs/access/access-policies). There is no separate DICOM credential to manage, and a
user who cannot read a `DicomStudy` cannot retrieve it over DICOMweb either. CORS is enabled on the
`/dicomweb/` prefix so browser-based viewers can call it directly.

{{< info title="Beta" >}}

The implemented surface is the subset needed to store and retrieve DICOM files and for a DICOMweb viewer to display a study.

{{< /info >}}

## Implemented endpoints

| Service     | Method | Path                                                                                     |
| ----------- | ------ | ---------------------------------------------------------------------------------------- |
| **STOW-RS** | `POST` | `/dicomweb/studies`                                                                      |
| **STOW-RS** | `POST` | `/dicomweb/studies/{studyUid}`                                                           |
| **QIDO-RS** | `GET`  | `/dicomweb/studies`                                                                      |
| **QIDO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series`                                                    |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}`                                                           |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series/{seriesUid}`                                        |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}`                |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/metadata`                                                  |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series/{seriesUid}/metadata`                               |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}/metadata`       |
| **WADO-RS** | `GET`  | `/dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}/frames/{frame}` |

## SMART scopes

To limit an app to imaging, request `user/ImagingStudy.rs`, or `system/ImagingStudy.rs` for a client that acts without
a user. An `ImagingStudy` [SMART scope](/docs/access/smart-scopes) also applies to `DicomStudy`, `DicomSeries`, and
`DicomInstance`, within what the caller's access policy already allows.

- **Request both `r` and `s` to retrieve files and frames.** Every QIDO-RS and WADO-RS request searches for the study, so
  a token with only `ImagingStudy.r` gets a `403`.
- **You do not need a `Binary` scope to retrieve files stored through STOW-RS, or their frames.** The caller's access
  policy must still grant read access to both `ImagingStudy` and `Binary`. If a file's
  [`securityContext`](/docs/access/binary-security-context) is not its `DicomInstance`, the token also needs a `Binary`
  read scope, such as `system/Binary.r`, and read access to any resource the `securityContext` names.
- **Do not rely on `patient/ImagingStudy.rs` for DICOMweb.** DICOM resources are not in the Patient compartment by
  default, so study searches return no results and retrieval returns `404`.
- **Scopes with search parameters**, such as `user/ImagingStudy.rs?status=available`, do not apply to the DICOM resources.
- **To store files with STOW-RS, request scopes that can create and search `DicomInstance` and create `Binary`**, such as
  `system/DicomInstance.cs` and `system/Binary.c`. `ImagingStudy` scopes do not grant `Binary` creation.

## STOW-RS: Store instances

```
POST /dicomweb/studies
POST /dicomweb/studies/{studyUid}
Content-Type: multipart/related; type="application/dicom"; boundary={boundary}
```

The request body is a `multipart/related` body with one part per DICOM instance, each part carrying
`Content-Type: application/dicom` and a complete DICOM Part 10 file. Both forms behave identically —
the `{studyUid}` in the path is accepted for spec compatibility but the study is always determined
from each instance's own Study Instance UID.

Parts are processed as they stream in, so a multi-instance upload does not have to be buffered in
memory. Each part is simultaneously written to a `Binary` and parsed for metadata.

```bash
curl -X POST https://api.medplum.com/dicomweb/studies \
  -H "Authorization: Bearer $MEDPLUM_TOKEN" \
  -H 'Content-Type: multipart/related; type="application/dicom"; boundary=boundary' \
  --data-binary @body.multipart
```

Constructing that multipart body by hand is tedious; the [Medplum CLI](/docs/dicom/cli) and the
[Agent](/docs/dicom/agent-dimse) both do it for you.

**Response `200`** — a DICOM JSON dataset containing a Referenced SOP Sequence `(0008,1199)` with one
item per stored instance, each carrying the Referenced SOP Class UID `(0008,1150)`, Referenced SOP
Instance UID `(0008,1155)`, and a Retrieve URL `(0008,1190)`.

**Response `415`** — the `Content-Type` was not `multipart/related`.

**Response `400`** — the multipart body could not be parsed, or an instance failed to store.

{{< warning >}}

The Retrieve URL returned in the response is currently a placeholder of the form `/instances/{id}/raw`, which is not a resolvable endpoint. Use the QIDO-RS and WADO-RS routes below to retrieve stored instances.

{{< /warning >}}

## QIDO-RS: Search for studies

```
GET /dicomweb/studies
Accept: application/dicom+json
```

Returns the `DicomStudy` resources visible to the caller that match the query, as a DICOM JSON array, one
dataset per study, with the study-level attributes described in the [data model](/docs/dicom/data-model#dicomstudy).

Matching keys can be named by keyword or by tag, for example `StudyInstanceUID` or `0020000D`:

| Attribute                | Tag           | Matching                                                                       |
| ------------------------ | ------------- | ------------------------------------------------------------------------------ |
| `StudyInstanceUID`       | `(0020,000D)` | Exact. A list of UIDs separated by `\` or `,` matches any of them              |
| `PatientID`              | `(0010,0020)` | Exact, or a wildcard match                                                     |
| `AccessionNumber`        | `(0008,0050)` | Exact, or a wildcard match                                                     |
| `StudyID`                | `(0020,0010)` | Exact, or a wildcard match                                                     |
| `PatientName`            | `(0010,0010)` | Exact, or a wildcard match, for example `DOE*` or `*doe*`                      |
| `ReferringPhysicianName` | `(0008,0090)` | Exact, or a wildcard match                                                     |
| `ModalitiesInStudy`      | `(0008,0061)` | Any of the codes separated by `\` or `,`                                       |
| `StudyDate`              | `(0008,0020)` | A date (`YYYYMMDD`) or a range (`YYYYMMDD-YYYYMMDD`, `YYYYMMDD-`, `-YYYYMMDD`) |

A wildcard match is `x*` for a prefix or `*x*` for a substring, both case-insensitive. An empty value or a value made
only of `*` matches every study. A key that is repeated must match on every value. `limit` and
`offset` page through the results, and every stored study attribute is returned regardless of `includefield`.

Other matching keys, other wildcard positions, and `fuzzymatching=true` are not applied. The response then includes a
`Warning: 299` header that lists them, as the DICOM standard requires. For other queries, use the
[FHIR search API](/docs/dicom/data-model#search-parameters) against `DicomStudy`.

**Response `400`** — a `StudyDate` value or range is malformed.

## QIDO-RS: Search for series

```
GET /dicomweb/studies/{studyUid}/series
Accept: application/dicom+json
```

Returns the series in one study, as a DICOM JSON array. Each series dataset also repeats the
study-level attributes, which is what viewers expect when building a study/series tree.

The series can be filtered by `SeriesInstanceUID` (`0020000E`), with the same UID list matching as
`StudyInstanceUID`, and by `SeriesNumber` (`00200011`). Other matching keys, including `Modality`, are not
applied and are listed in a `Warning: 299` header.

**Response `404`** — no study with that Study Instance UID is visible to the caller.

**Response `400`** — the study UID was missing or malformed.

## WADO-RS: Retrieve DICOM files

```
GET /dicomweb/studies/{studyUid}
GET /dicomweb/studies/{studyUid}/series/{seriesUid}
GET /dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}
Accept: multipart/related; type="application/dicom"; transfer-syntax=*
```

Returns the original DICOM files for a study, a series, or one instance as a `multipart/related` body, with one
part per instance. Each part's `Content-Type` names the file's transfer syntax, which is how its data is encoded,
for example `application/dicom; transfer-syntax=1.2.840.10008.1.2.1`.

Medplum returns files as stored and does not convert them, so the `Accept` header determines which files you can
retrieve:

| `Accept`                                                             | Transfer syntaxes accepted                                      |
| -------------------------------------------------------------------- | --------------------------------------------------------------- |
| Omitted, `*/*`, or `multipart/related; type="application/dicom"`     | Explicit VR Little Endian (`1.2.840.10008.1.2.1`) only          |
| `multipart/related; type="application/dicom"; transfer-syntax={uid}` | The one named. Separate several media ranges with commas        |
| `multipart/related; type="application/dicom"; transfer-syntax=*`     | Any except Implicit VR Little Endian and Explicit VR Big Endian |

Use `transfer-syntax=*` when a study may contain compressed images. In this example, set `STUDY_UID` to the Study
Instance UID `(0020,000D)` and `MEDPLUM_TOKEN` to your access token:

```bash
curl --fail "https://api.medplum.com/dicomweb/studies/$STUDY_UID" \
  -H "Authorization: Bearer $MEDPLUM_TOKEN" \
  -H 'Accept: multipart/related; type="application/dicom"; transfer-syntax=*' \
  --output study.multipart
```

The output is a multipart body, not a single `.dcm` file. Split it into parts before opening the files in a DICOM tool.

If the caller has an access policy, it must grant read access to `Binary` as well as the DICOM resources. If the token
has SMART scopes, see [which scopes allow retrieval](#smart-scopes).

| Status | Meaning                                                                                     |
| ------ | ------------------------------------------------------------------------------------------- |
| `200`  | Files returned                                                                              |
| `404`  | Study, series, or instance not found or not yet processed, or the caller cannot read a file |
| `406`  | Unsupported media type in `Accept`, or an instance has no acceptable transfer syntax        |

One instance without an acceptable transfer syntax makes the whole request return `406`. To retrieve the others,
request them by series or instance.

Files stored in Implicit VR Little Endian (`1.2.840.10008.1.2`) or Explicit VR Big Endian (`1.2.840.10008.1.2.2`)
always return `406`, because DICOMweb does not allow those transfer syntaxes. Read the `Binary` referenced by
`DicomInstance.raw` through the FHIR API instead.

Right after an upload, a study or series response contains only the instances that the
[background worker](/docs/dicom/data-model#pixel-data-extraction) has linked so far.

### Instances without a recorded transfer syntax

Instances with no `DicomInstance.transferSyntaxUid`, such as ones stored by an earlier Medplum version, return `406`.
Sending the file through STOW-RS again does not fix this, because Medplum keeps the existing instance. Instead, update
the `DicomInstance` and set `transferSyntaxUid` to the Transfer Syntax UID `(0002,0010)` in its `raw` file.

## WADO-RS: Retrieve series metadata

```
GET /dicomweb/studies/{studyUid}/series/{seriesUid}/metadata
Accept: application/dicom+json
```

Returns a DICOM JSON array with the full metadata dataset for every instance in the series — the
cleaned dataset stored in [`DicomInstance.metadata`](/docs/dicom/data-model#what-lands-in-metadata). This is
the call a viewer makes to learn the geometry of a series before it starts pulling frames.

**Response `404`** — the study or the series could not be found.

## WADO-RS: Retrieve study and instance metadata

```
GET /dicomweb/studies/{studyUid}/metadata
GET /dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}/metadata
Accept: application/dicom+json
```

The same DICOM JSON array as series metadata, for every instance in the study, or for one instance.

**Response `404`** — the study, series, or instance could not be found.

## WADO-RS: Retrieve frames

```
GET /dicomweb/studies/{studyUid}/series/{seriesUid}/instances/{instanceUid}/frames/{frame}
```

Returns one frame of pixel data as a `multipart/related` body. Frame numbers are **1-based**, as in
the DICOM standard. The part's `Content-Type` reflects the encoding the frame was stored in — see
[pixel data extraction](/docs/dicom/data-model#pixel-data-extraction).

| Status | Meaning                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------ |
| `200`  | Frame returned                                                                                               |
| `400`  | Missing or malformed study UID, series UID, instance UID, or a frame number below 1                          |
| `404`  | Study, series, or instance not found, pixel data not extracted yet, or the caller cannot read the frame file |
| `416`  | The requested frame number exceeds the number of frames available for the instance                           |

A `404` immediately after upload usually means the background worker has not finished extracting
pixel data. Retry, or check that the `dicom` worker is running.

Only a single frame number is supported per request. The standard's comma-separated frame list
(`/frames/1,2,3`) is not implemented.

## See also

- [DICOM Standard Part 18: Web Services](https://dicom.nema.org/medical/dicom/current/output/html/part18.html)
- [STOW-RS](https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.5) ·
  [WADO-RS](https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4) ·
  [QIDO-RS](https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.6)

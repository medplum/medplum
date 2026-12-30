---
id: receiving-results
title: Receiving Results
weight: 30
---

This guide explains how laboratory results are handled in the Medplum-Health Gorilla labs integration.

When Health Gorilla receives results from performing laboratories (Quest, Labcorp, regional labs, etc.), they are synchronized into your Medplum project as structured FHIR resources. The sections below describe the resulting data model and how results are matched to orders and patients.

Orders placed through the [Lab Ordering iFrame](/docs/integration/health-gorilla/iframe) also require this results integration. The iframe is for ordering only, and its browser callback does not deliver results. The iframe bot does not create Medplum orders or sync patient identifiers, so verify [order and patient matching](#resolving-orders-with-results) when setting up this flow.

## How results arrive in Medplum

There are two ways results and related resources get into your project:

| Mechanism | Bot | When to use |
| --------- | --- | ----------- |
| **Real-time (webhooks)** | `receive-from-health-gorilla` | Default path. Health Gorilla notifies Medplum when `DiagnosticReport`, `ServiceRequest`, or `RequestGroup` resources change. Configure subscriptions with `setup-subscriptions`. |
| **Manual backfill** | `sync-resources-from-health-gorilla` | Pull resources from Health Gorilla for a `_lastUpdated` date range. Use after webhook failures, for historical imports, or to verify parity with Health Gorilla. |

## Key Concepts

Understanding how results are structured and connected is essential for building clinical workflows and displaying results to providers.

| Concept                   | Description                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Unsolicited Results       | Lab values delivered as machine-readable FHIR `Observations`                                                       |
| Performing Lab Details    | `Organization` information for the specific lab that processed specimens                                           |
| Health Gorilla PDF Report | `DocumentReference` containing CLIA-certified lab report in a format that is consistent across all performing labs |
| Clinical Lab PDF Report   | `DocumentReference` containing the original lab report delivered by the performing lab                             |
| Structured Lab Results    | Lab values delivered as machine-readable FHIR `Observations`                                                       |

## FHIR Data Model

Laboratory results are represented as a suite of resource that preserves both structured and unstructured data for clinical workflows and original documentation for regulatory compliance.

In this section, we describe the primary resources used in Health Gorilla lab results.

```mermaid
graph TD
    DR[DiagnosticReport<br/>Lab Results Summary] -->|result| Obs1[Observation<br/>CBC - WBC Count<br/>Value: 7.2 K/uL]
    DR -->|result| Obs2[Observation<br/>CBC - RBC Count<br/>Value: 4.5 M/uL]
    DR -->|result| Obs3[Observation<br/>CBC - Hemoglobin<br/>Value: 14.2 g/dL]
    DR -->|result| CLR[Observation<br/>Clinical Lab Report<br/>Links to branded PDF]

    DR -->|presentedForm| PDF1[DocumentReference<br/>HG Standard PDF]
    CLR -->|derivedFrom| PDF2[DocumentReference<br/>Quest Branded PDF]

    DR -->|basedOn| SR[ServiceRequest<br/>Original Order]

    Obs1 -->|performer| Lab1[Organization<br/>Quest Lab - Location A]
    Obs2 -->|performer| Lab1
    Obs3 -->|performer| Lab1

    DR -->|subject| Patient[Patient]

    DI[DetectedIssue<br/>Critical Value Alert] -->|implicated| Obs1

    classDef report fill:#9C36B5,stroke:#333,stroke-width:2px,color:#fff
    classDef observation fill:#45bb2a,stroke:#333,stroke-width:2px,color:#fff
    classDef document fill:#a9722e,stroke:#333,stroke-width:2px,color:#fff
    classDef organization fill:#684bab,stroke:#333,stroke-width:2px,color:#fff
    classDef issue fill:#f5a64e,stroke:#333,stroke-width:2px,color:#fff
    classDef patient fill:#cab6fa,stroke:#333,stroke-width:2px,color:#000
    classDef serviceRequest fill:#20982e,stroke:#333,stroke-width:2px,color:#fff

    class DR report
    class Obs1,Obs2,Obs3,CLR observation
    class PDF1,PDF2 document
    class Lab1 organization
    class DI issue
    class Patient patient
    class SR serviceRequest
```

## Result Resource Types

### DiagnosticReport

The `DiagnosticReport` serves as the primary container for all results related to a specific order, providing summary information and organizing individual observations.

**Key Fields:**

| Field                                | Description                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DiagnosticReport.basedOn`           | References the original [order `ServiceRequest`](./sending-orders#order-structure) that generated this result                                                                                                                                                                                                                                                |
| `DiagnosticReport.identifier`        | Contains multiple identifiers: <ul><li>Health Gorilla's unique identifier for the report</li><li>**Placer ID**: The order identifier assigned by the _ordering system_ (e.g., your EMR).</li><li>**Filler ID**: The order identifier assigned by the _performing lab_.</li><li>**Lab's accession number**: A unique identifier assigned by the performing laboratory to the specific _specimen_ when it is received.</li></ul> |
| `DiagnosticReport.result`            | Array of references to individual `Observation` resources containing lab values                                                                                                                                                                                                                                                                              |
| `DiagnosticReport.presentedForm`     | References to PDF reports from Health Gorilla                                                                                                                                                                                                                                                                                                                |
| `DiagnosticReport.status`            | Result status (`preliminary`, `final`, `amended`, `corrected`)                                                                                                                                                                                                                                                                                               |
| `DiagnosticReport.effectiveDateTime` | When specimens were collected                                                                                                                                                                                                                                                                                                                                |
| `DiagnosticReport.issued`            | When results were released by the lab                                                                                                                                                                                                                                                                                                                        |

**Example Structure:**

```js
{
  "resourceType": "DiagnosticReport",
  "identifier": [
    // Health Gorilla Unique ID
    {
      "system": "https://www.healthgorilla.com",
      "value": "7890"
    },
    // Accession Id
    {
      "type": {
        "coding": [
          {
            "system": "http://terminology.hl7.org/CodeSystem/v2-0203",
            "code": "ACSN",
            "display": "Accession ID"
          }
        ],
        "text": "Accession Number"
      },
      "value": "CF020052R"
    },
    // Placer Id
    {
      "type": {
        "coding": [
          {
            "system": "http://terminology.hl7.org/CodeSystem/v2-0203",
            "code": "PLAC",
            "display": "Placer"
          }
        ],
        "text": "Placer"
      },
      "value": "1452503"
    }
  ]
  // Result status
  "status": "final",

  // Report type
  "code": {
    "coding": [
      {
        "system": "http://loinc.org",
        "code": "58410-2",
        "display": "Complete blood count (CBC) panel"
      }
    ]
  },
  // Reference to original Order
  "basedOn": [
    {
      "reference": "ServiceRequest/original-order-123"
    }
  ],

  // Reference to Patient
  "subject": {
    "reference": "Patient/4556",
    "display": "Homer Simpson"
  },

  // Reference to top-level performing lab
  "performer": [
    {
      "reference": "Organization/abcdef",
      "display": "Quest"
    }
  ],

  // Time of specimen receipt
  "effectiveDateTime": "2025-06-27T00:41:00Z",
  // Time of result release
  "issued": "2025-06-30T15:34:54Z",

  // Structured Lab results
  "result": [
    { "reference": "Observation/wbc-count-456" },
    { "reference": "Observation/rbc-count-789" },
    { "reference": "Observation/clinical-lab-report-999" }
  ],

  // Link to Health Gorilla PDF Report
  "presentedForm": [
    {
      "contentType": "application/pdf",
      "url": "https://storage.medplum.com/binary/123",
      "title": "DiagnosticReport-7890.pdf"
    }
  ]
}
```

### Observations

Individual lab values are represented as `Observation` resources, with each test result getting its own observation. Health Gorilla provides rich metadata including reference ranges, abnormal flags, and performing lab details.

**Standard Lab Value Observations:**

| Field                        | Description                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `Observation.code`           | LOINC code for the specific test                                              |
| `Observation.value[x]`       | The measured value (Quantity, CodeableConcept, or string)                     |
| `Observation.referenceRange` | Normal ranges provided by the performing lab                                  |
| `Observation.interpretation` | Abnormal flags (High, Low, Critical, etc.)                                    |
| `Observation.note`           | Additional clinical notes or comments about the test result                   |
| `Observation.performer`      | `Organization` reference to the specific lab location that performed the test |

```js
{
  "resourceType": "Observation",

  // Result status
  "status": "final",

  // Health Gorilla Unique ID
  // Consists of the Report ID + the code value
  "identifier": [
    {
      "system": "https://www.healthgorilla.com",
      "value": "7890-6690-2"
    }
  ],

  // Reference to Patient
  "subject": {
    "reference": "Patient/4556",
    "display": "Homer Simpson"
  },

  // LOINC code
  "code": {
    "coding": [
      {
        "system": "http://loinc.org",
        "code": "6690-2",
        "display": "Leukocytes [#/volume] in Blood by Automated count"
      }
    ]
  },

  // Result value
  "valueQuantity": {
    "value": 7.2,
    "unit": "10*3/uL",
    "system": "http://unitsofmeasure.org"
  },

  // Abnormal Flags
  "interpretation": [
    {
      "coding": [
        {
          "system": "http://terminology.hl7.org/CodeSystem/v2-0078",
          "code": "H",
          "display": "Above high normal"
        },
        {
          "system": "http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation",
          "code": "H",
          "display": "Above high normal"
        },
        {
          "system": "https://www.healthgorilla.com/observation-interpretation",
          "code": "H",
          "display": "Above high normal"
        }
      ],
      "text": "Above high normal"
    }
  ],

  // Additional Free-text notes
  "note": [
    {
      "text": "Fasting reference interval. "
    }
  ],

  // Normal range for this patients age/sex/weight
  "referenceRange": [
    {
      "low": { "value": 4.5 },
      "high": { "value": 11.0 }
    }
  ],

  // Performing Lab Location
  "performer": [
    {
      "reference": "Organization/quest-lab-location-123"
    }
  ]
}
```

**Clinical Lab Report Observation:**
Health Gorilla creates a special observation called "clinical lab report" that serves as a bridge between structured data and the lab's branded PDF documentation.

| Field                     | Description                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `Observation.derivedFrom` | References a `DocumentReference` with the lab's branded PDF (Quest, Labcorp, etc.) |

### DocumentReference

Unstructured PDF reports are stored as `DocumentReference` resources, with different types serving different purposes in the clinical workflow.

**Health Gorilla Standard PDF:**

- Referenced by `DiagnosticReport.presentedForm`
- Standardized format across all labs
- Optimized for electronic health record display
- `DocumentReference.category` set to:
  - **system:** `https://www.medplum.com/integrations/health-gorilla/document-type`
  - **value**: `DiagnosticReport`

**Lab-Branded PDFs:**

- Referenced by the "clinical lab report" observation via `derivedFrom`
- Original lab formatting (Quest, Labcorp, regional lab branding)
- May include additional lab-specific information and marketing
- Preferred for patient communication and external sharing

**Example:**

```json
{
  "resourceType": "DocumentReference",
  "status": "current",
  "docStatus": "final",
  "category": [
    {
      "coding": [
        {
          "system": "https://www.medplum.com/integrations/health-gorilla/document-type",
          "code": "DiagnosticReport"
        }
      ]
    }
  ],

  // Reference to Patient
  "subject": {
    "reference": "Patient/4556",
    "display": "Homer Simpson"
  },

  // Health Gorilla unique ID
  "identifier": [
    {
      "system": "https://www.healthgorilla.com",
      "value": "123456"
    }
  ],

  "content": [
    {
      "attachment": {
        "contentType": "application/pdf",
        "url": "https://storage.medplum.com/binary/87654",
        "title": "DiagnosticReport-123456.pdf"
      }
    }
  ]
}
```

### Detected Issues

The Medplum Health Gorilla integration creates `DetectedIssue` resources to flag clinical workflow concerns.

Currently, the main source of `DetectedIssues` are unsolicited reports (see below)

**Common Issue Types:**

| Issue Type                | Description                                                                 |
| ------------------------- | --------------------------------------------------------------------------- |
| **Unsolicited Report**    | Results received for a patient without a corresponding order in your system |
| **Unknown Patient**       | Results received for a patient not found in your patient database           |
| **Multiple Requisitions** | Results associated with more than one lab requisition                       |

The `LabOrdersPanel` React component shows these issues as warnings on the lab report. "Mark reviewed" adds a `mitigation` entry to the `DetectedIssue`.

**Example Unsolicited Report:**

```js
{
  "resourceType": "DetectedIssue",
  // Code is `unsolicited-diagnostic-report`, `unknown-patient`, or `multiple-requisitions`
  "code": {
    "coding": [
      {
        "system": "https://www.medplum.com/integrations/health-gorilla/issue-type",
        "code": "unsolicited-diagnostic-report"
      }
    ]
  },
  // Reference to the offending report (for `unknown-patient`, the newly created Patient instead)
  "implicated": [
    {
      "reference": "DiagnosticReport/123abc"
    }
  ]
}
```

### Organizations

Health Gorilla returns detailed information about the performing laboratory for each observation. If the corresponding lab does not exist inside your Medplum project, `receive-from-health-gorilla` will create the corresponding `Organization` resource and link it to each observation.

**Key Information Captured:**

- Lab name and location details
- Physical address
- Lab director contact information

**Example:**

```js
{
  "resourceType": "Organization",
  "name": "Quest Diagnostics - Regional Lab 123",
  "address": [
    {
      "line": ["1234 Lab Drive"],
      "city": "San Francisco",
      "state": "CA",
      "postalCode": "94102"
    }
  ],
  "partOf": {
    "reference": "Organization/quest-lab-location-123",
    "display": "Quest"
  },
  "contact": [
    {
      "purpose": {
        "coding": [
          {
            "system": "http://hl7.org/fhir/contactentity-type",
            "code": "ADMIN"
          }
        ]
      },
      "name": {
        "text": "Ronald McDonald CLS"
      }
    }
  ],
}
```

## Resolving Orders with Results {#resolving-orders-with-results}

When a result is received, Medplum attempts to match it to an existing order (`ServiceRequest`).

**Processing Logic:**

1. `receive-from-health-gorilla` first attempts to match the incoming result to an existing order by checking:
   - `basedOn` references (which contain the requisition ID)
   - **Accession number (`ACSN` identifier)**: A unique identifier assigned by the _performing laboratory_ (e.g., Quest, Labcorp) to the specific specimen(s) when they are received and logged into their system.
   - **Placer number (`PLAC` identifier)**: The order ID assigned by the _ordering system_ (e.g., your EMR, Medplum, or the clinic) that placed the order.
   - **Filler number (`FILL` identifier)**: The order ID assigned by the _fulfilling system_ (the performing laboratory) that carries out the order.
2. If a matching order is found, the result is linked to that order. The patient associated with that order is used, preventing duplicate patients or `unknown-patient` issues.
3. If no matching order is found, the result is considered "unsolicited". The bot then attempts to match the result to a patient using the patient's Health Gorilla identifier.
4. If a matching patient exists, the result is imported normally, but without a `DiagnosticReport.basedOn` reference, and a `DetectedIssue` with code `unsolicited-diagnostic-report` is created.
5. If no patient match is found, a new `Patient` resource is created using the demographic information provided by the lab, and a `DetectedIssue` with code `unknown-patient` is created.

## Backfilling missed results

If results are missing in Medplum but visible in the Health Gorilla portal, check that subscriptions are active (`setup-subscriptions`) and that the callback bot URL is current. When webhooks were down or never configured for a period, use [`sync-resources-from-health-gorilla`](./sync-resources-from-health-gorilla) to backfill:

1. Choose a `startDate` and `endDate` that bracket the gap (based on `_lastUpdated` in Health Gorilla).
2. Run a `DiagnosticReport` sync with `syncOnlyMissing: true` to avoid re-processing resources already in Medplum.
3. Review `DetectedIssue` resources for any remaining [unsolicited or unknown-patient](#resolving-orders-with-results) cases, especially in receive-only migrations without placeholder orders.

For receive-only migrations, syncing placeholder `ServiceRequest` orders with matching Placer or Accession identifiers before backfilling results reduces unsolicited reports.

## Lab-specific Behavior

### Quest

- **Preliminary Results**: Quest sends preliminary results on a rolling basis, and will send the same report multiple times, updating Medplum's `DiagnosticReport` resource *in-place*. Monitor the value of `DiagnosticReport.status` to see when the report has been finalized. The same in-place updates apply when the report is imported via manual sync.

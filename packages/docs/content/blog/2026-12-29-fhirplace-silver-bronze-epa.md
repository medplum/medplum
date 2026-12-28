---
id: 2026-12-29-fhirplace-silver-bronze-epa
slug: fhirplace-silver-bronze-q4-2026
title: 'Medplum Earns Drummond Validated FHIRplace Silver and Bronze Status for ePA'
description: 'Medplum v5 earned Drummond Validated FHIRplace Silver (CRD Order Sign) and Bronze (CRD-DTR-PAS) status in both the provider and payer roles for Q4 2026.'
authors: cody
blog_tags: [compliance, interoperability]
---

Medplum v5 has earned **Drummond Validated™ – FHIRplace Silver (CRD Order Sign)** and **Drummond Validated™ – FHIRplace Bronze (CRD-DTR-PAS)** status in both the **provider and payer roles** for the **Q4 2026** testing cycle. Drummond determined all four statuses on **December 27, 2026**.

<!--more-->

<div style="display: flex; flex-wrap: wrap; align-items: center">
  <a href="https://www.drummondgroup.com/certified-products/fhirplace-validated-products/" style="display: inline-block; padding: 0.5in">
    <img src="/img/compliance/drummond-validated-fhirplace-silver-crd-order-sign-q4-2026.svg" alt="Medplum v5, Drummond Validated FHIRplace Silver, CRD Order Sign, Q4 2026" width="220" />
  </a>
  <a href="https://www.drummondgroup.com/certified-products/fhirplace-validated-products/" style="display: inline-block; padding: 0.5in">
    <img src="/img/compliance/drummond-validated-fhirplace-bronze-crd-dtr-pas-q4-2026.svg" alt="Medplum v5, Drummond Validated FHIRplace Bronze, CRD-DTR-PAS, Q4 2026" width="220" />
  </a>
</div>

_Seals issued to Medplum v5 for the Q4 2026 testing cycle._

## Four tested roles

In July we [announced our participation in FHIRplace](/blog/fhirplace-participant-2026), and in October we earned [Silver CRD validation in the provider and payer roles](/blog/fhirplace-silver-crd-2026) for Q3. The Q4 cycle adds Documentation Templates and Rules (DTR) and Prior Authorization Support (PAS) alongside Coverage Requirements Discovery (CRD), in both roles:

| Product and version | Role     | Status                                             | Validation ID  |
| ------------------- | -------- | -------------------------------------------------- | -------------- |
| Medplum v5          | Provider | Drummond Validated – FHIRplace Silver (CRD Order Sign) | FP-2026-Q4-001 |
| Medplum v5          | Provider | Drummond Validated – FHIRplace Bronze (CRD-DTR-PAS)    | FP-2026-Q4-002 |
| Medplum v5          | Payer    | Drummond Validated – FHIRplace Silver (CRD Order Sign) | FP-2026-Q4-003 |
| Medplum v5          | Payer    | Drummond Validated – FHIRplace Bronze (CRD-DTR-PAS)    | FP-2026-Q4-004 |

Each status applies only to Medplum v5, the role, use case, tier and quarter stated above. Other products, other versions, other use cases and later quarters are not covered, and none of this establishes compliance with every [CMS-0057-F](/docs/compliance/cms-0057-f) requirement. Validation records and testing reports are published on [Drummond's FHIRplace Validated Products and Participants page](https://www.drummondgroup.com/certified-products/fhirplace-validated-products/). This validation does not represent an endorsement by any governing body.

## What the Q4 cycle exercised

FHIRplace evaluates exchanges between participating systems rather than against a reference implementation. Two things changed from Q3 for us.

The first is the sequence. Silver covers the CRD order sign workflow, where a provider discovers a payer's coverage requirements during ordering. Bronze covers CRD, DTR and PAS together: the coverage check, the questionnaire the payer returns for the provider to complete, and the prior authorization submission that follows. Testing both tiers in both roles means Medplum ran each side of those exchanges.

The second is the path. Exchanges ran through intermediaries rather than point to point, which is closer to how prior authorization traffic moves between a provider organization and a payer. Our registered endpoint supports DTR `$questionnaire-package` and PAS `Claim/$submit`, and the same exchanges work through an intermediary.

We also automated test runs against the FHIRplace API, so the suite runs without anyone queueing cases by hand in the portal.

## Testing with Medplum

Our payer-side implementation is available to other FHIRplace participants who need a counterparty for CRD, DTR and PAS testing, and our provider-side implementation can exercise a payer's endpoints the same way. If you are a payer, provider organization, intermediary or health IT vendor preparing for the 2027 compliance dates and you want a partner to test against, we would like to hear from you.

Our [electronic prior authorization guide](/docs/integration/electronic-prior-auth) covers connectivity and CRD testing with Medplum, including [CDS Hooks](/docs/integration/cds-hooks), OAuth2 client credentials, JWT client assertion and optional [mTLS](/docs/auth/mtls). Our [CMS-0057-F page](/docs/compliance/cms-0057-f) lays out which payers the rule touches and when, and our [HTI-4 page](/docs/compliance/hti-4) covers the ONC certification criteria.

To set up testing, contact [hello@medplum.com](mailto:hello@medplum.com).

Medplum is pursuing ONC certification for all three ePA criteria: CRD, DTR and PAS. We have not announced a certification timeline. FHIRplace validation is separate from that certification work.

## About Medplum

Medplum is an open source healthcare developer platform with FHIR APIs, authentication, and tools for building healthcare applications. We support developers building workflows for providers, payers, and the organizations connecting them.

## About Drummond Group, LLC

Drummond has more than 25 years of experience in testing and certification. Its work includes healthcare interoperability, regulatory compliance, and information security. It offers testing, assessments, and advisory services across standards and programs such as ONC Health IT, FHIR, EPCS, HIPAA, and SOC 2. Learn more at [Drummond Group](https://www.drummondgroup.com/).

---

_The Drummond Validated™ seal is a trademark of Drummond Group, LLC. HL7® and FHIR® are the registered trademarks of Health Level Seven International, used under license by Drummond. Drummond's use of these trademarks does not constitute an endorsement by HL7._

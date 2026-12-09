---
id: provider-credentials
title: Modeling Provider Qualifications
weight: 30
---

## Introduction

For providers that operate across multiple regions and specialties, properly representing provider credentials is critical for regulatory compliance, insurance billing, and referral management. In the U.S., virtual providers must ensure that physicians are licensed in the same state as their patients. Another important operational consideration is making sure that care coordinators, nurses, and doctors are practicing at the top of their license.

## Key Elements

The key FHIR element for storing all licenses and degrees is the `Practitioner.qualifications` element. This is an array of all degrees, licenses, and certifications achieved achieved by the provider.

The two most important sub-elements are:

| Element                                 | Description                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `Practitioner.qualifications[i].code`   | This [`CodeableConcept`](/docs/fhir-basics#standardizing-data-codeable-concepts) is used to identify the type of certification |
| `Practitioner.qualifications[i].issuer` | The organization responsible for issuing the certification                                                                     |

The next sections discuss how to populate these elements for state medical licenses and specialty board certifications.

{{< tip title="Looking up provider data" >}}

Rather than entering NPI, taxonomy, and license data by hand, you can pull much of it from the public [NPPES NPI Registry](https://npiregistry.cms.hhs.gov/api-page) maintained by CMS. The [NPPES Lookup Bot](https://github.com/medplum/medplum/tree/main/examples/medplum-demo-bots/src/nppes-lookup.ts) searches the registry and returns a FHIR Bundle of `Practitioner` and `PractitionerRole` resources, without saving anything. It populates `Practitioner.identifier` (NPI), `Practitioner.qualification` (state licenses with the `practitioner-qualification` extension described below, plus credentials such as MD), and `PractitionerRole.specialty` (NUCC taxonomy codes). NPPES doesn't report whether a license is active, so the bot sets the extension's `status` to `unknown`; verify licenses with the issuing state before relying on them.

{{< /tip >}}

## Medical Licensure

In the U.S., medical licenses are issued by each state's medical board, and are only valid for patients in that state.

Use the HL7 `degreeLicenseCertificate` code system (http://terminology.hl7.org/CodeSystem/v2-0360) to model the license level achieved by the provider (MD, DO, RN, NP, etc.).

The `issuer` is typically the state (e.g., "State of New York"). Although this element is typically a reference to an `Organization`, in for the sake of simplicity we recommend simply use the `display` element, rather than creating an `Organization` resource for each state.

To augment the `issuer`, the Davinci PDEX implementation guide [defines an extension](https://build.fhir.org/ig/HL7/davinci-pdex-plan-net/StructureDefinition-practitioner-qualification.html) for `Practitioner.qualification`, named `practitioner-qualification`. This extension contains an element, `whereValid` , which allows you to represent medical license jurisdictions using USPS postal codes for convenience.

<details>
<summary>Example</summary>

{{< code-example file="packages/examples/src/fhir-datastore/provider-credentials.ts" language="ts" blocks="practitioner-head,qualifications-head,license,qualifications-tail,practitioner-tail" >}}
</details>

## DEA Registrations

Prescribers of controlled substances must hold a Drug Enforcement Administration (DEA) registration in each state where they prescribe. A practitioner licensed in several states will often have several DEA numbers, each with its own state and expiration date.

Neither the base FHIR specification nor [US Core](https://hl7.org/fhir/us/core/StructureDefinition-us-core-practitioner.html) defines a DEA-specific element. Following the Da Vinci PDEX Plan-Net pattern used for medical licenses above, model each DEA registration as its own `Practitioner.qualification` entry:

| Element                                     | Value                                                                                                                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qualification[i].identifier`               | The DEA number, with `system` set to the [HL7 DEA NamingSystem](https://terminology.hl7.org/NamingSystem-USDEANumber.html) `http://terminology.hl7.org/NamingSystem/USDEANumber` |
| `qualification[i].code`                     | `DEA` from the HL7 identifier type code system (`http://terminology.hl7.org/CodeSystem/v2-0203`)                                                                                 |
| `qualification[i].period`                   | The registration's validity period. Set `period.end` to the expiration date                                                                                                      |
| `qualification[i].issuer`                   | The Drug Enforcement Administration (not the state)                                                                                                                              |
| `practitioner-qualification` → `whereValid` | The state the registration covers, as a USPS postal code                                                                                                                         |

Keeping each registration in its own `qualification` entry ties the DEA number, state, and expiration date together, which a flat list in `Practitioner.identifier` cannot do.

<details>
<summary>Example</summary>

{{< code-example file="packages/examples/src/fhir-datastore/provider-credentials.ts" language="ts" blocks="practitioner-head,qualifications-head,dea,qualifications-tail,practitioner-tail" >}}
</details>

{{< note >}}

The standard `identifier` search parameter only searches `Practitioner.identifier`, not `Practitioner.qualification.identifier`. If you need to look up practitioners by DEA number, also copy each DEA number into `Practitioner.identifier` with the same `system`. Some integrations, such as [DoseSpot](/docs/integration/dosespot/enroll-user#dea-number-identifier), read DEA numbers from `Practitioner.identifier`.

{{< /note >}}

## Medical Specialty

A provider's specialty certifications can also be represented Unlike licensure, medical specialties are determined by professional boards of physicians, not governments. Here are the key points to consider:

- **Specialty Code**: The PDEX implementation guide requires selecting a provider's specialty code from the [NUCC provider taxonomy](https://taxonomy.nucc.org/) (system: `http://nucc.org/provider-taxonomy`).
- **Issuer: **The issuer for specialist certifications are typically professional certification boards (e.g. American Board of Internal Medicine or American College of Obstetricians and Gynecologists )

<details>
<summary>Example</summary>

{{< code-example file="packages/examples/src/fhir-datastore/provider-credentials.ts" language="ts" blocks="practitioner-head,qualifications-head,specialty,qualifications-tail,practitioner-tail" >}}
</details>

{{< tip title="`Practitioner.qualification` vs. `PractitionerRole.specialty`" >}}

Both the `Practitioner.qualification` and `PractitionerRole.specialty` elements can be used to represent a provider's specialization, but there are important differences between how they are used.

- `Practitioner.qualification` indicates the specific qualifications that a provider has obtained, and are associated with the provider's _person_. This is useful for illustrating a provider's overall skill set, education, and training, regardless of their current role or where they're practicing.

- `PractitionerRole.specialty` indicates the particular specialty a provider is currently practicing in a specific context or organization. This is more flexible as a provider can have different roles in different organizations or at different times. For example, a practitioner who is qualified as both a cardiologist and an internist might serve as a cardiologist at one hospital and an internist at another. See our guide on [Modeling Practitioner Organizations](./provider-organizations) for more information about modeling providers who work across multiple organizations.

```mermaid
graph LR
    A[<b>Practitioner</b>\nJohn Smith\n\nQualifications:\n<ul><li> Medical Doctor</li><li>Internal Medicine</li><li>Cardiology</li></ul>]

    E[<b>PractitionerRole</b><br/>Specialty: Internal Medicine]
    F[<b>PractitionerRole</b><br/>Specialty: Cardiology]
    G[<b>PractitionerRole</b><br/>Specialty: Internal Medicine, Cardiology]

    A ---> E
    A ---> F
    A ---> G

    H[<b>Organization</b> 1]
    I[<b>Organization</b> 2]
    J[<b>Organization</b> 3]

    E -- organization --> H
    F -- organization --> I
    G -- organization --> J

```

{{< /tip >}}

## Conclusion

The `Practitioner.qualification` element is the place to store all Practitioner licenses and credentials. The key is to use standard code systems to support data exchange with other systems. In this guide we've summarized the main points of the [Davinci PDEX Payer Network](https://build.fhir.org/ig/HL7/davinci-pdex-plan-net/index.html) IG to serve a starting point for your implementation.

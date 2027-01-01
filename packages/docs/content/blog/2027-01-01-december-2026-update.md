---
id: 2027-01-01-december-2026-update
slug: december-2026-update
title: "Medplum Monthly Update - December 2026"
authors: reshma
blog_tags: [monthly-update]
---

**In San Francisco for JPM?** Join us at the Medplum office on Monday, January 11 for [New Year, New Regs with Brendan Keeler and the Medplum team](https://luma.com/huyjkyip), a session on the new EHR regulations including HTI-5 and HTI-6. Doors open at 4:00 PM PT and the talk starts around 5.

Another busy month at Medplum, here's what we have been up to.

**The section we most want you to read this month is [Security: Review Your Project](#security-review-your-project).** There is a new Security Health Check in the Medplum App, and we are asking every customer to run it and to review their access policies and client credentials.

December brought 278 commits from 30 contributors, with six releases, v5.2.19 through v5.3.2.

All of this continues to drive forward our [2026 roadmap priorities](/blog/2026-roadmap).

<!--more-->

## Security: Review Your Project

<img src="https://github.com/techdavidy.png" alt="David Yanez" width="50" height="50" style="border-radius: 50%" /> **[David Yanez](https://github.com/techdavidy)**, <img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="50" height="50" style="border-radius: 50%" /> **[Cody Ebberson](https://github.com/codyebberson)**, <img src="https://github.com/mattlong.png" alt="Matt Long" width="50" height="50" style="border-radius: 50%" /> **[Matt Long](https://github.com/mattlong)**, and <img src="https://github.com/finnbergquist.png" alt="Finn Bergquist" width="50" height="50" style="border-radius: 50%" /> **[Finn Bergquist](https://github.com/finnbergquist)**

This is an intense time for security across healthcare and the wider software ecosystem. Many of the most important protections are settings inside your own project: who has an access policy, and which credentials can be used from where. We recommend setting aside time in January to go through the list below.

### Take action

- **Run the Security Health Check**: Project admins will find a new **Security Health Check** tab in the [project admin page](https://app.medplum.com/admin/security). It reviews the project and lists findings by severity, for example: client applications with no access policy or no IP restriction, client secrets that have not been rotated in 180 days, patients with no access policy or a wildcard one, members with no access policy, a high number of staff who are project admins, staff accounts on public email addresses, and staff email domains that are not locked with the `allowedPractitionerEmailDomain` project setting. The last report is saved, so you can work through the findings and run it again
- **Give every membership an access policy**: [Access policies](/docs/access/access-policies) allow you to ensure that minimal access is given to applications and staff members. It is crucial that all memberships have the appropriate low scoped policy
- **Lock down and rotate client credentials**: A new guide to [server-to-server communication](/docs/auth/server-to-server-communication) covers the recommended setup for API clients, and the [IP access rules](/docs/access/ip-access-rules) page now explains how to restrict a client to known addresses. We recommend both for every `ClientApplication` that runs on infrastructure you control. For client authentication, we recommend mTLS, and the [mTLS guide](/docs/auth/mtls) walks through certificates, `ClientApplication` configuration, and load balancer setup. Make sure your integrations support TLS 1.3 and use current runtimes and libraries that support [post-quantum cryptography](/blog/post-quantum-cryptography)
- **Read the Shared Responsibility Model**: The [Shared Responsibility Model](/docs/compliance/shared-responsibility-model) page describes what Medplum operates and what you configure, for Medplum Cloud, self-hosted Enterprise, and self-hosted Community
- **If you self-host, stay current**: Releases carry security fixes. v5.3.2 is the current release, and the [versions policy](/docs/compliance/versions) describes how to upgrade one minor version at a time

_If you have questions, please reach out to your FDE, contact us on [Discord](https://discord.gg/medplum), or email [hello@medplum.com](mailto:hello@medplum.com)._

### Also new this month

- **Server-issued state for external sign-in**: The SDK and React components start an external identity provider login through a new `/auth/external/start` endpoint. The server issues a single-use `state` and, when the provider uses PKCE, keeps the code verifier and sends only the challenge. Upgrade `@medplum/core` and `@medplum/react` to v5.2.21 or later. Self-hosted deployments also need Medplum Server v5.2.19 or later
- **Multiple audiences per identity provider**: `IdentityProvider.audiences` accepts several audience values, for resource servers that have more than one identifier, such as CDS Hooks services. The single `audience` field still works and is deprecated
- **Microsoft Entra object IDs**: External logins can be matched on the Entra `oid` claim, which is the same across app registrations, so users can be [provisioned by external ID](/docs/user-management/external-ids#microsoft-entra-id) before they first sign in ([Maddy Li](https://github.com/maddyli))
- **Default access policies**: The default `Patient` and `RelatedPerson` policies are more specific about `Communication` updates and about `Patient` references on clinical resources ([Philip Knott](https://github.com/Filupnot)), and the project owner receives the default Admin access policy ([Ian Plunkett](https://github.com/ianplunkett))
- **Approval for new projects**: With the [`newProjectsActiveByDefault`](/docs/self-hosting/server-config#newprojectsactivebydefault) server setting turned off, a project created through self-service registration starts inactive until a super admin activates it ([Maddy Li](https://github.com/maddyli))
- **WAF settings in the CDK**: `wafBlockRules` switches AWS managed rule groups from count to block, `wafBlockedIpAddresses` blocks addresses through managed IP sets, and `wafLogFilterLabels` keeps WAF logging to blocked and labeled requests. See [CDK settings](/docs/self-hosting/aws-cdk-settings)
- **Audit and logging**: `$expunge` records an `AuditEvent`, and `AuditEvent` ids are time-ordered v7 UUIDs

## Getting Ready for v6

<img src="https://github.com/mattlong.png" alt="Matt Long" width="50" height="50" style="border-radius: 50%" /> **[Matt Long](https://github.com/mattlong)**, <img src="https://github.com/ThatOneBro.png" alt="Derrick Farris" width="50" height="50" style="border-radius: 50%" /> **[Derrick Farris](https://github.com/ThatOneBro)**, <img src="https://github.com/mattwiller.png" alt="Matt Willer" width="50" height="50" style="border-radius: 50%" /> **[Matt Willer](https://github.com/mattwiller)**, and <img src="https://github.com/noahsilas.png" alt="Noah Silas" width="50" height="50" style="border-radius: 50%" /> **[Noah Silas](https://github.com/noahsilas)**

v5.3.0 adds server warnings for several upcoming breaking changes. If you self-host, check your logs and review the changes below before upgrading to v6. These changes have merged for v6:

- **Linked projects**: A shared `Project` that omits `exportedResourceType` exports no resource types in v6. v5.3 logs a warning when a linked project relies on the old default, and the [Projects](/docs/access/projects#exported-resource-types-v6) page describes how to find affected projects
- **Patient default access policy**: `Project.defaultPatientAccessPolicy` is removed. v5.3.0 migrates existing values into the `Patient` entry of `Project.defaultAccessPolicies`
- **Bots**: `Bot.cronTiming` is removed in favor of `cronString`, with existing values migrated in v5.3.0 ([cron jobs](/docs/bots/bot-cron-job)), and [`storeBotInput`](/docs/self-hosting/server-config#storebotinput) defaults to off
- **Runtime support**: Node 26 is supported as of v5.3.0. v6 drops Node 22 and Postgres 14, is tested on Postgres 15 and 19, and moves to npm 12. Data migrations v33 through v57 must be complete before upgrading to 6.0.0
- **[`useResource`](/docs/react/use-resource)**: The hook returns `[resource, { loading, outcome }]`, matching the search hooks, in place of the bare resource
- **SDK types and mocks**: `MedplumClient` request generics default to `unknown` in place of `any`, and deprecated `MockClient` methods that moved to the `.mock` namespace are removed
- **React 18**: Support is deprecated and will be removed in Medplum v7

## Features

### Scheduling

<img src="https://github.com/Filupnot.png" alt="Philip Knott" width="50" height="50" style="border-radius: 50%" /> **[Philip Knott](https://github.com/Filupnot)** and <img src="https://github.com/noahsilas.png" alt="Noah Silas" width="50" height="50" style="border-radius: 50%" /> **[Noah Silas](https://github.com/noahsilas)**

- **Booking beside the calendar**: The booking pane is docked beside the calendar and open at launch, in place of a drawer. Its time search follows the period the calendar shows, and the form's facility, visit type, and providers decide which calendars are displayed. See the [scheduling components](/docs/scheduling/react-components)
- **Shading where a booking could go**: Once you select a provider, the calendar highlights available times in the visit type's color. Hover to preview an appointment and click to select a start time, including a time that sits behind an existing appointment
- **Rescheduling on the calendar**: Moving a visit works the way booking does, with the same shading, preview, and click to pick. The visit stays drawn where it is and the new time is drawn as a draft labeled "Moving to"
- **Filtering by several facilities and visit types**: The Service Facility and Visit Type filters each hold any number of values
- **Edits that do not overwrite each other**: Saving an appointment's details checks that it has not changed since it was opened, shows a conflict alert when it has, and the `Appointment` instance operations honor `If-Match`
- **Notes on cancelation**: [`$cancel`](/docs/scheduling/appointment-cancel) takes an optional `comment`, so notes written while canceling are saved on the canceled version, and a `remove` code to clear them
- **Manual times that override the rules**: When a manually entered time is not one the schedule offers, the booking and reschedule forms show a warning before the visit is booked
- **Smaller changes**: A refused time is explained in plain language with an offer to refresh times, [`$find`](/docs/scheduling/appointment-find) offers times whose buffers fall outside the search range, procedure and diagnosis rows take one code each, manual reschedules can use schedules that offer all visit types, block time controls the calendar from its pane, and the booking form carries `data-tour-id` targets for product tours

### Provider App

<img src="https://github.com/techdavidy.png" alt="David Yanez" width="50" height="50" style="border-radius: 50%" /> **[David Yanez](https://github.com/techdavidy)**, <img src="https://github.com/finnbergquist.png" alt="Finn Bergquist" width="50" height="50" style="border-radius: 50%" /> **[Finn Bergquist](https://github.com/finnbergquist)**, and <img src="https://github.com/oleg-mp.png" alt="Oleg Rocklin" width="50" height="50" style="border-radius: 50%" /> **[Oleg Rocklin](https://github.com/oleg-mp)**

- **[Spaces](/docs/provider/spaces)**: Results, resources, and generated components open in a single inspector panel, and generated charts show a tooltip with each series in its own color
- **Existing conditions on an encounter**: An encounter can include the patient's existing conditions
- **Lab order diagnoses on the claim**: Diagnoses on a lab order are linked to the claim lines
- **Practice location on lab orders**: The lab order form takes an optional practice location
- **Warnings on lab results that need review**: A lab report shows a warning when the result arrived unsolicited, matched no known patient, or matched more than one requisition. "Mark reviewed" records the review and keeps the warning visible as reviewed. See [receiving results](/docs/integration/health-gorilla/receiving-results#detected-issues)
- **A Settings menu**: The app includes a Settings menu
- **Patient summary**: Saving an allergy, problem, or goal keeps the clinical details that were not edited, including partial dates, encounter references, reaction details, and goal targets ([stayce](https://github.com/stayce))
- **Smaller changes**: Faster voice dictation in the real-time questionnaire form, the patient set as subject on a `QuestionnaireResponse` saved from a task, the earliest fill date stored on the prescription, unreported (`DNR`) lab results hidden when the lab sends units with them, and navbar links that stay active on nested routes

### Platform and API

<img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="50" height="50" style="border-radius: 50%" /> **[Cody Ebberson](https://github.com/codyebberson)**, <img src="https://github.com/mattwiller.png" alt="Matt Willer" width="50" height="50" style="border-radius: 50%" /> **[Matt Willer](https://github.com/mattwiller)**, and <img src="https://github.com/ThatOneBro.png" alt="Derrick Farris" width="50" height="50" style="border-radius: 50%" /> **[Derrick Farris](https://github.com/ThatOneBro)**

- **[AI gateway](/docs/ai/ai-gateway)**: The new AI gateway supports the Anthropic Messages and OpenAI Chat Completions APIs using a Medplum access token. Requests go to the project's configured AI provider, with support for streaming responses. The gateway requires the `ai` project feature ([David Yanez](https://github.com/techdavidy))
- **[DICOMweb](/docs/dicom/dicomweb-api) retrieval**: WADO-RS retrieves a study, series, or instance as stored, and returns study, series, and instance metadata as DICOM JSON. SMART `ImagingStudy` scopes grant DICOMweb retrieval, the SMART configuration advertises SMART Imaging Access, and QIDO-RS matching keys apply to study and series search
- **FHIRPath**: `repeat`, `children`, `descendants`, more string functions, date arithmetic, `sort`, and `aggregate` are implemented, and quantities convert between UCUM units when compared or combined. Quantities with units that cannot be compared now evaluate to empty. Parsing and evaluation are also faster
- **Retries for Bot subscriptions**: A `Subscription` that targets a Bot honors [`subscription-max-attempts`](/docs/subscriptions/subscription-extensions#retry-policy), counted the same way as for rest-hooks ([Darren Eam](https://github.com/deam65))
- **[Project-scoped URLs](/docs/access/project-scoped-urls)**: Subscription, FHIRcast, and AI realtime WebSockets are available on project-scoped URLs, and an authenticated caller on one receives a project-scoped `CapabilityStatement`
- **Searching project members**: The admin users table has a search box that filters members by profile name or email ([Alex Lin](https://github.com/alexanderxlin))
- **Reads on the reader database**: A `searchOnReaderResourceTypes` [project setting](/docs/self-hosting/project-settings) routes searches for the listed resource types, such as `AuditEvent`, to the reader pool, and bulk export runs there too
- **Performance**: Batch reads and writes, resource validation, and membership reference checks were optimized, and background jobs are rate limited
- **Correctness**: Canonical URL searches accept a `|version` suffix, reference searches match absolute URLs on the same server, `base64Binary` values accept whitespace, vital-sign validation accepts `effectivePeriod`, nested slice discriminators validate correctly, and non-numeric quantity and number searches return a 400 ([Karl Pietrzak](https://github.com/The-Alchemist))
- **CLI**: `medplum login` keeps the profile's settings, with conventional precedence between flags, environment, and profile

### Enterprise: Scale, Database, and Self-Hosting

<img src="https://github.com/mattlong.png" alt="Matt Long" width="50" height="50" style="border-radius: 50%" /> **[Matt Long](https://github.com/mattlong)** and <img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="50" height="50" style="border-radius: 50%" /> **[Cody Ebberson](https://github.com/codyebberson)**

- **GCP and Azure**: The [GCP](/docs/self-hosting/install-on-gcp) and [Azure](/docs/self-hosting/install-on-azure) install options are no longer labeled Beta
- **Private networking on AWS**: The [CDK](/docs/self-hosting/aws-cdk-settings) takes `s3GatewayEndpointEnabled` and `vpcInterfaceEndpoints`, so private subnets reach S3 and other AWS services through VPC endpoints in place of NAT
- **DICOM at scale**: Instances are linked and study aggregates computed in the worker, with new indexes for study and series lookups, and studies with more than 1,000 instances are read in a stable order
- **Binary versions**: Every raw upload writes a new `Binary` version, and files from a bulk export are deleted when the export is deleted

### Integrations

<img src="https://github.com/oleg-mp.png" alt="Oleg Rocklin" width="50" height="50" style="border-radius: 50%" /> **[Oleg Rocklin](https://github.com/oleg-mp)** and <img src="https://github.com/sanjana-medplum.png" alt="Sanjana Badhya" width="50" height="50" style="border-radius: 50%" /> **[Sanjana Badhya](https://github.com/sanjana-medplum)**

- **Document intake**: `$aws-textract` outputs are linked to their source document and labeled by the tool that produced them, so a consumer can tell which document an output came from
- **Provider lookup**: The NPPES lookup returns a FHIR `Bundle` of `Practitioner` and `PractitionerRole` resources, with NPI, name, practice address, and specialties, in place of raw JSON. A new [example app](https://github.com/medplum/medplum/tree/main/examples/medplum-nppes-lookup-demo) searches NPPES and refers a patient to the provider selected
- **E-prescribing**: The SDK now identifies prescription drafts that have changed since they were first queued. Updated guides cover linking prescriber accounts and syncing discontinued medications
- **CDS Hooks**: A Bot's CDS service can declare the CDS Hooks extension object ([Cody Ebberson](https://github.com/codyebberson))

## Documentation

<img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="50" height="50" style="border-radius: 50%" /> **[Cody Ebberson](https://github.com/codyebberson)** and <img src="https://github.com/finnbergquist.png" alt="Finn Bergquist" width="50" height="50" style="border-radius: 50%" /> **[Finn Bergquist](https://github.com/finnbergquist)**

- **[Shared Responsibility Model](/docs/compliance/shared-responsibility-model)**: What Medplum operates and what you configure, by deployment model
- **[Server-to-Server Communication](/docs/auth/server-to-server-communication)**: Security best practices for API clients ([Finn Bergquist](https://github.com/finnbergquist))
- **[IP Access Rules](/docs/access/ip-access-rules)**: How to use them ([Finn Bergquist](https://github.com/finnbergquist))
- **[AI Gateway](/docs/ai/ai-gateway)** and **[`useResource`](/docs/react/use-resource)**: New reference pages
- **[Matching Patients from Extracted Data](/docs/fhir-datastore/patient-deduplication/matching-extracted-data)**: How to file faxes, scans, and referrals to the right patient with `$match`, using demographics extracted by OCR or AI ([Maddy Li](https://github.com/maddyli))
- **[Processing async bundles](/docs/fhir-datastore/processing-async-bundles)**: Completion time expectations for async bundles ([Darren Eam](https://github.com/deam65))
- **Reference updates**: [Multiple DEA registrations](/docs/administration/provider-directory/provider-credentials) modeled as `Practitioner` qualifications ([Maddy Li](https://github.com/maddyli)), who can read and restore [deleted resources](/docs/fhir-datastore/deleting-data), when a [presigned upload](/docs/api/fhir/operations/binary-presigned-url) creates a `Binary` version, `sendEmail: false` for [custom password reset emails](/docs/user-management/custom-emails) ([Aanish Sachdev](https://github.com/aanishs)), a corrected seed bundle in the [scheduling](/docs/scheduling) quickstart ([小卡塔克](https://github.com/Goldloli)), pagination documented in the OpenAPI description, and a simpler DCO sign-off guide for contributors

## Bug Fixes

- C-CDA immunizations honor `negationInd`, CVX vaccine codes import with the FHIR system URI, and the ICD-10-CM system is preserved on import and export ([Marco Argentieri](https://github.com/yllaw))
- C-CDA numeric `REAL` observation values import with their value ([Jack Przybyl](https://github.com/jacekprzybyl))
- C-CDA lab results keep their status on import, observation quantities export with UCUM codes, and allergies keep every reaction on import and export ([Marco Argentieri](https://github.com/yllaw))
- `formatTiming` shows frequency and period ranges, such as "1-2 times per day" ([Marco Argentieri](https://github.com/yllaw))
- `formatSearchQuery` includes `_summary` ([Kruti Vijay](https://github.com/kvijay5))
- Invalid HL7 date and time values return `undefined` ([Rajdeep Bandyopadhaya](https://github.com/rxxj25))
- Reading an HL7 field repetition that is not present returns an empty string, and the Agent's HL7 connection pool handles clients that are removed ([Marco Argentieri](https://github.com/yllaw))
- A custom operation Bot that fails without returning a resource returns a 400
- `MedplumClient` clears cached reads and searches after an `executeBatch` that writes ([breken](https://github.com/breken-ai)), and requests queued for an automatic batch are rejected with the error when the batch fails ([Marco Argentieri](https://github.com/yllaw))
- FHIRPath `replace()` inserts the substitution text literally, including `$` patterns ([Abedel Hamdan](https://github.com/ahamdan-dev))
- `SearchControl` date filters: "Next Month" and "Last Month" select the right month on the last day of a month ([Marden Melo](https://github.com/marden-melo)), and the day filters end at local midnight on days when the clock changes ([Marco Argentieri](https://github.com/yllaw))
- Sexual orientation saved from the patient summary carries the US Core profile ([Marco Argentieri](https://github.com/yllaw))
- `usePharmacySearch` checks every entry in the pharmacy search response ([Lenin Mookiah](https://github.com/leninworld))
- The server handles errors on database connections that are in use ([Joshua Kelly](https://github.com/jdjkelly))
- `MedplumClient` falls back to in-memory storage when Node's `localStorage` is unusable ([Karl Pietrzak](https://github.com/The-Alchemist))

## From the Blog

Longer-form writing published this month:

- <img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="24" height="24" style="border-radius: 50%; vertical-align: middle" /> **[Preparing for a Post-Quantum World](/blog/post-quantum-cryptography)** by Cody Ebberson
- <img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="24" height="24" style="border-radius: 50%; vertical-align: middle" /> **[Why Medplum is Adopting FAPI 2 in 2027](/blog/fapi-2)** by Cody Ebberson
- <img src="https://github.com/reshmakh.png" alt="Reshma Khilnani" width="24" height="24" style="border-radius: 50%; vertical-align: middle" /> **[Medplum Year in Review 2026](/blog/2026-year-in-review-medplum)** by Reshma Khilnani and Everett Williams
- <img src="https://github.com/codyebberson.png" alt="Cody Ebberson" width="24" height="24" style="border-radius: 50%; vertical-align: middle" /> **[Medplum Earns Drummond Validated FHIRplace Silver and Bronze Status for ePA](/blog/fhirplace-silver-bronze-q4-2026)** by Cody Ebberson

## Releases

- [**v5.2.19**](https://github.com/medplum/medplum/releases/tag/v5.2.19): December 11
- [**v5.2.20**](https://github.com/medplum/medplum/releases/tag/v5.2.20): December 14
- [**v5.2.21**](https://github.com/medplum/medplum/releases/tag/v5.2.21): December 16
- [**v5.3.0**](https://github.com/medplum/medplum/releases/tag/v5.3.0): December 17
- [**v5.3.1**](https://github.com/medplum/medplum/releases/tag/v5.3.1): December 17
- [**v5.3.2**](https://github.com/medplum/medplum/releases/tag/v5.3.2): December 30

## Progress Against the 2026 Roadmap

In January we published the [2026 roadmap](/blog/2026-roadmap). Here is where each priority stands at the end of the year, with more in the [Year in Review](/blog/2026-year-in-review-medplum).

- **Compliance**
  - [HITRUST e1 certification](/blog/hitrust-e1-certification) for the platform on AWS
  - HTI-4 and CMS-0057-F: Medplum v5 earned Drummond FHIRplace Silver validation for [Coverage Requirements Discovery](/blog/fhirplace-silver-crd-2026) in both provider and payer roles
  - [Silver and Bronze status for ePA](/blog/fhirplace-silver-bronze-q4-2026)
- **Enterprise Scale and Infrastructure**
  - 24.7 billion FHIR interactions on Medplum Cloud in the 12 months leading up to PlumCon ([Scaling to 100M Patients](https://youtu.be/oycWsVzjK4s))
  - Data Warehouse Connector shipped: FHIR resources synchronized on a schedule to open Apache Iceberg tables that [Snowflake](/docs/analytics/snowflake), [Amazon Redshift](/docs/analytics/redshift), and Amazon Athena read directly ([analytics](/docs/analytics))
  - [GCP](/docs/self-hosting/install-on-gcp) and [Azure](/docs/self-hosting/install-on-azure) install options out of Beta this month
  - [Database sharding](/blog/october-2026-update#enterprise-scale-database-and-self-hosting) is in development
- **Scheduling**
  - [FHIR Scheduling API in beta](/blog/scheduling-beta), with [multi-resource booking](/docs/scheduling/appointment-book) and [overbooking limits](/docs/scheduling/defining-availability#overbooking)
  - [React components for enterprise scheduling](/docs/scheduling/react-components) in alpha
  - Storybook
    - Workspaces: [`SchedulingWorkspace`](https://storybook.medplum.com/?path=/story/medplum-schedulingworkspace--basic), [`SchedulingConfigWorkspace`](https://storybook.medplum.com/?path=/docs/medplum-schedulingconfigworkspace--docs)
    - Availability and configuration: [`SchedulingParametersEditor`](https://storybook.medplum.com/?path=/docs/medplum-schedulingparameterseditor-overview--docs), [`ScheduleAvailabilityEditor`](https://storybook.medplum.com/?path=/docs/medplum-scheduleavailabilityeditor--docs)
    - Calendars: [`MultiCalendar`](https://storybook.medplum.com/?path=/docs/medplum-multicalendar--docs), [`Scheduler`](https://storybook.medplum.com/?path=/story/medplum-scheduler--basic), [`Calendar`](https://storybook.medplum.com/?path=/story/medplum-calendar--basic), [`CalendarInput`](https://storybook.medplum.com/?path=/story/medplum-calendarinput--basic), [`CalendarDateInput`](https://storybook.medplum.com/?path=/story/medplum-calendardateinput--basic)
    - Booking and rescheduling: [`AppointmentBookingForm`](https://storybook.medplum.com/?path=/story/medplum-appointmentbookingform--basic), [`AppointmentRescheduleForm`](https://storybook.medplum.com/?path=/story/medplum-appointmentrescheduleform--basic), [`AppointmentActorSelect`](https://storybook.medplum.com/?path=/story/medplum-appointmentactorselect--provider), [`AppointmentActorSelections`](https://storybook.medplum.com/?path=/story/medplum-appointmentactorselections--all-roles), [`AppointmentServiceSelect`](https://storybook.medplum.com/?path=/story/medplum-appointmentserviceselect--basic), [`AppointmentDayTimes`](https://storybook.medplum.com/?path=/story/medplum-appointmentdaytimes--one-provider), [`AppointmentSlotGroupCard`](https://storybook.medplum.com/?path=/story/medplum-appointmentslotgroupcard--one-provider), [`UnavailableNote`](https://storybook.medplum.com/?path=/story/medplum-unavailablenote--suggestions-unavailable)
- **Provider Application**
  - [Medplum Provider](/docs/provider) covers patient registration, scheduling, [visits](/docs/provider/visits), [tasks](/docs/provider/tasks), [prescriptions](/docs/provider/medications), and [labs and imaging](/docs/provider/labs)
- **Integrations**
  - E-prescribing through ScriptSure, in partnership with [DAW Systems](/docs/integration/scriptsure) ([demo video](https://youtu.be/Yw05lnNOtpE))
  - Refreshed lab experience in Provider
    - [Orders and results](/docs/provider/labs) in one panel, with orders saved as drafts
    - [Results shown in encounters and tasks](https://youtu.be/LiqA9ybT_68)
    - [Revoked orders](https://youtu.be/evEhIeZstbY)
    - The lab network's [hosted ordering interface](/docs/integration/health-gorilla/iframe)
  - [DICOM and DICOMweb](/blog/dicom-beta) in beta
  - HL7 message processing improved for high-volume integrations
  - US Core profiles updated
- **Revenue Cycle and Billing**
  - Eligibility checks, charge capture, claim submission, and status tracking in Provider
  - Professional claims through [Candid Health](/docs/provider/submitting-claims) or [Stedi](/docs/integration/stedi)
  - Videos
    - [Submit Claim to Candid Health](https://youtu.be/nG03K6Ps_mE)
    - [Benefits and Eligibility Checks](https://youtu.be/K3q8DkdWs6I)
- **AI**
  - Live speech-to-text for clinical documentation
  - Interactive charts in [Spaces](/docs/provider/spaces)
  - The [AI gateway](/docs/ai/ai-gateway), new this month
  - [Decision guides](/blog/ai-coding-agents-on-medplum) for developers and their coding agents
  - Videos
    - [Medplum AI Spaces Walkthrough](https://youtu.be/f2Hv79Irew8)
    - [Medplum + Deepgram voice intake](https://youtu.be/zbc5M5-2zms)
    - [Sandy Health ambient scribe](https://youtu.be/7kwnQfhglM0)
    - [Medplum AI Concierge](https://youtu.be/p1f8BVgtJ40) from Vinta Software
    - [MediMind](https://youtu.be/v7lRW_ZYDmc)
    - [Teaching EHR Built on Medplum](https://youtu.be/1jtdGlkYyPM)
    - Hackathon demos: [Lamina](https://youtu.be/Mw8AnRAy0R8), [MedTrace AI](https://youtu.be/A15wWTqn194), and the [playlist of hacks](https://www.youtube.com/playlist?list=PLKMKXQQFc9aI)

## Looking Ahead

January is a good month to run the [Security Health Check](https://app.medplum.com/admin/security) and to review the [changes coming in v6](#getting-ready-for-v6). If the health check lists a finding you are not sure how to resolve, or it misses something you expected it to catch, we would like to hear about it.

If you are in San Francisco for JPM, [join us at the office on January 11](https://luma.com/huyjkyip). Upcoming events are on the [events calendar](/blog/events-calendar).

Join us on [Discord](https://discord.gg/medplum) to share feedback or follow along on [GitHub](https://github.com/medplum/medplum). To learn more about anything in this update, or to talk through how it applies to what you are building, contact us at [hello@medplum.com](mailto:hello@medplum.com).

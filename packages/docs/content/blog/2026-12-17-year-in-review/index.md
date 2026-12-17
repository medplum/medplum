---
id: 2026-12-17-year-in-review
slug: 2026-year-in-review-medplum
title: Medplum Year in Review 2026
authors: [reshma, everett]
blog_tags: [community, fhir-datastore]
---

Thank you to everyone who made 2026 such a great year for Medplum. We loved meeting so many of you at PlumCon, at our hackathon with Y Combinator, and at events throughout the year.

At [PlumCon](/blog/plumcon-2026-materials#community-demos) alone, teams showed us how they use Medplum to run pathology labs, turn conversations into clinical notes, and help physicians review a patient’s genome alongside their medical history. That’s just a glimpse of what this community built on our open-source FHIR platform this year.

<!--more-->

<style>
/*! Tabler Icons
MIT License

Copyright (c) 2020-2026 Paweł Kuna

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
/* Reflow the home page's stats-bento into the narrower blog column. */
.yr-stats {
  container-type: inline-size;
  margin: 3rem 0 3.5rem;
  --yr-rule: var(--oc-indigo-0);
  --yr-accent: var(--oc-grape-8);
  --yr-value: var(--oc-indigo-6);
  --yr-inset: clamp(18px, 3.45cqi, 30px);
}
.yr-stats h2.yr-caption {
  color: var(--landing-color-heading);
  font: 700 clamp(1.8rem, 5.35cqi, 2.4rem)/1.25 var(--landing-font-display);
  letter-spacing: -0.025em;
  margin: 0 0 1.85rem;
}
.yr-stats .stats-bento {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  background-color: var(--landing-surface-elevated);
}
@media (min-width: 600px) {
  .yr-stats .stats-bento {
    margin-inline: -8px;
  }
}
.yr-stats .yr-tile {
  min-width: 0;
  padding: clamp(32px, 5.7cqi, 46px) var(--yr-inset);
}
/* Align illustrations, numbers, labels and descriptions across each row when labels wrap. */
@supports (grid-template-rows: subgrid) {
  .yr-stats .yr-tile {
    display: grid;
    grid-row: span 4;
    grid-template-rows: subgrid;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
  }
}
.yr-stats .card.yr-tile {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}
.yr-scene {
  width: 100%;
  height: clamp(57px, 10.9cqi, 82px);
  margin-bottom: clamp(18px, 3.25cqi, 25px);
}
.yr-scene svg {
  display: block;
  height: 100%;
  width: auto;
  max-width: 100%;
}
.yr-video {
  margin-bottom: 2rem;
  border-radius: 12px;
}
.yr-video iframe {
  border: 0;
}
.yr-photo {
  container-type: inline-size;
  scroll-margin-top: calc(var(--ifm-navbar-height, 60px) + 1.25rem);
  margin: 1.25rem 0 1.5rem;
  color: var(--ifm-color-emphasis-700);
  font: 400 0.87rem/1.5 system-ui;
}
.yr-photo img {
  display: block;
  width: 100%;
  height: auto;
  border-radius: 12px;
  margin: 0 0 0.55rem;
}
.yr-photo-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 12px;
}
@container (width < 510px) {
  .yr-photo-pair {
    grid-template-columns: 1fr;
  }
}
.yr-stats .stats-bento .yr-tile::before,
.yr-stats .stats-bento .yr-tile::after {
  content: '';
  display: none;
  position: absolute;
  pointer-events: none;
  inset: auto;
  background: var(--yr-rule);
}
.yr-stats .stats-bento .yr-tile::before {
  left: 0;
  right: 0;
  bottom: 0;
  height: 1px;
}
.yr-stats .stats-bento .yr-tile::after {
  right: 0;
  top: var(--yr-inset);
  bottom: var(--yr-inset);
  width: 1px;
}
@container (width > 600px) {
  .yr-stats .stats-bento .yr-tile:nth-child(-n + 3)::before {
    display: block;
  }
  .yr-stats .stats-bento .yr-tile:nth-child(3n + 1)::before {
    left: var(--yr-inset);
  }
  .yr-stats .stats-bento .yr-tile:nth-child(3n)::before {
    right: var(--yr-inset);
  }
  .yr-stats .stats-bento .yr-tile:not(:nth-child(3n))::after {
    display: block;
  }
}
.yr-stats .yr-count {
  white-space: nowrap;
  color: var(--yr-value);
  font-size: clamp(2.35rem, 8.85cqi, 4.45rem);
  font-weight: 600;
  font-variant-numeric: normal;
  letter-spacing: normal;
  line-height: 1.12;
  margin-bottom: 16px;
}
.yr-stats .yr-feature .yr-count {
  color: var(--yr-accent);
}
/* Match the cap height of the B to the digits in Poppins Semibold. */
.yr-stats .yr-suffix {
  font-size: 1.047em;
  line-height: 1;
}
.yr-stats .yr-label {
  display: block;
  font-size: clamp(0.99rem, 2.76cqi, 1.24rem);
  line-height: 1.3;
  margin: 0 0 8px;
  text-wrap: balance;
}
.yr-stats .yr-detail {
  font-size: clamp(0.9rem, 2.38cqi, 1.04rem);
  line-height: 1.45;
  margin: 0;
  text-wrap: balance;
}
.yr-stats :is(.yr-sdk, .yr-docker, .yr-versions) .yr-detail {
  text-wrap: pretty;
}
.yr-stats .yr-phrase {
  white-space: nowrap;
}
[data-theme='dark'] .yr-stats {
  --yr-rule: var(--oc-gray-8);
  --yr-accent: var(--oc-grape-4);
  --yr-value: var(--oc-indigo-3);
}
@container (width <= 600px) {
  .yr-scene {
    height: clamp(42px, 15.4cqi, 67px);
    margin-bottom: clamp(15px, 4.5cqi, 20px);
  }
  .yr-stats .stats-bento {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    --yr-inset: clamp(13px, 4.85cqi, 26px);
  }
  .yr-stats .yr-tile {
    padding-block: clamp(24px, 7.5cqi, 36px);
  }
  .yr-stats .stats-bento .yr-tile:nth-child(-n + 4)::before {
    display: block;
  }
  .yr-stats .stats-bento .yr-tile:nth-child(odd)::before {
    left: var(--yr-inset);
  }
  .yr-stats .stats-bento .yr-tile:nth-child(even)::before {
    right: var(--yr-inset);
  }
  .yr-stats .stats-bento .yr-tile:nth-child(odd)::after {
    display: block;
  }
  .yr-stats .yr-count {
    font-size: min(12.45cqi, 3.72rem);
    margin-bottom: 12px;
  }
  .yr-stats .yr-label {
    font-size: clamp(0.865rem, 4.15cqi, 1.14rem);
    margin-bottom: 6px;
  }
  .yr-stats .yr-detail {
    font-size: clamp(0.8rem, 3.86cqi, 0.99rem);
  }
}
@container (width <= 290px) {
  .yr-stats .stats-bento {
    --yr-inset: 10px;
  }
  .yr-stats .yr-label {
    font-size: 0.84rem;
  }
}
@media print {
  .yr-stats .stats-bento {
    break-inside: avoid;
    box-shadow: none;
  }
}
/* Leave room for nested headings when the desktop sidebar is narrow. */
@media (max-width: 1120px) {
  .main-content:has(.yr-stats) + .main-toc ul ul {
    padding-inline-start: 1rem;
  }
}
/* Post title, project examples and community call to action */
article:has(.yr-stats) {
  container-type: inline-size;
}
article:has(.yr-stats) h1 {
  font-size: clamp(2rem, 6.68cqi, 2.75rem);
  letter-spacing: -0.025em;
  line-height: 1.22;
  text-wrap: balance;
  margin-bottom: 1rem;
}
article:has(.yr-stats) .blog-post-meta {
  color: var(--ifm-color-emphasis-700);
}
p:has(> .yr-glyph) {
  position: relative;
  margin-bottom: 1.45rem;
  padding-left: 54px;
}
p:has(> .yr-glyph) > strong:first-of-type {
  display: block;
  text-wrap: pretty;
  font-size: 1.08rem;
  color: var(--ifm-heading-color);
  line-height: 1.42;
  font-weight: 600;
  margin-bottom: 5px;
}
.yr-glyph {
  position: absolute;
  left: 0;
  top: 1px;
  width: 39px;
  height: 39px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  background: var(--oc-grape-0);
  color: var(--oc-grape-8);
}
.yr-glyph svg {
  width: 23px;
  height: 23px;
  stroke-width: 1.7;
}
.yr-glyph:has(.icon-tabler-heartbeat) {
  color: var(--oc-indigo-8);
  background: var(--oc-indigo-1);
}
.yr-glyph:has(.icon-tabler-phone-call) {
  color: var(--oc-orange-9);
  background: var(--oc-orange-1);
}
.yr-close {
  border-top: 1px solid var(--ifm-color-emphasis-200);
  padding-top: 1.4rem;
  margin-top: 1.65rem;
}
a.yr-action {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  background: var(--oc-grape-8);
  border-radius: 9px;
  font-size: 0.91rem;
  font-weight: 500;
  padding: 0.7rem 1.1rem;
  width: fit-content;
  margin-top: 0.9rem;
  color: white;
  line-height: 1.5;
  text-decoration: none;
}
.yr-action span {
  display: flex;
}
.yr-action svg {
  width: 21px;
  height: 21px;
}
a.yr-action:hover {
  background: var(--oc-grape-9);
}

@media (max-width: 560px) {
  article:has(.yr-stats) h1 {
    font-size: clamp(2rem, 8.6vw, 2.3rem);
    margin-bottom: 14px;
    line-height: 1.2;
    letter-spacing: -0.025em;
  }
  article:has(.yr-stats) h2 {
    font-size: 1.68rem;
    line-height: 1.25;
  }
  p:has(> .yr-glyph) {
    padding-left: 0;
  }
  .yr-glyph {
    position: static;
    float: left;
    margin-right: 10px;
    width: 32px;
    height: 32px;
    border-radius: 10px;
  }
  .yr-glyph svg {
    width: 19px;
    height: 19px;
  }
  p:has(> .yr-glyph) > strong:first-of-type {
    display: flex;
    align-items: center;
    min-height: 32px;
    margin-bottom: 9px;
  }
}

.yr-photo-pair p {
  margin: 0;
}
</style>

<section class="yr-stats" aria-labelledby="yr-title">
<h2 id="yr-title" class="yr-caption">2026 in Numbers</h2>
<div class="stats-bento">
{{< card class="stats-bento-item yr-tile yr-cloud yr-feature" >}}
<div class="yr-scene">{{< inline-svg src="cloud.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">25<span class="yr-suffix">B</span></div>
<div class="stats-bento-label yr-label">FHIR Interactions</div>
<p class="stats-bento-description yr-detail">47,000 a minute on Medplum Cloud</p>
{{< /card >}}
{{< card class="stats-bento-item yr-tile yr-sdk" >}}
<div class="yr-scene">{{< inline-svg src="sdk.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">5.2×</div>
<div class="stats-bento-label yr-label">TypeScript SDK Downloads</div>
<p class="stats-bento-description yr-detail">From 1.7M to 8.9M <span class="yr-phrase">on npm</span></p>
{{< /card >}}
{{< card class="stats-bento-item yr-tile yr-docker yr-feature" >}}
<div class="yr-scene">{{< inline-svg src="docker.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">2.4M</div>
<div class="stats-bento-label yr-label">Total Pulls on Docker Hub</div>
<p class="stats-bento-description yr-detail">3× growth between PlumCons</p>
{{< /card >}}
{{< card class="stats-bento-item yr-tile yr-builders" >}}
<div class="yr-scene">{{< inline-svg src="builders.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">221</div>
<div class="stats-bento-label yr-label">Total GitHub Contributors</div>
<p class="stats-bento-description yr-detail">82 active in 2026</p>
{{< /card >}}
{{< card class="stats-bento-item yr-tile yr-versions yr-feature" >}}
<div class="yr-scene">{{< inline-svg src="versions.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">75</div>
<div class="stats-bento-label yr-label">Releases</div>
<p class="stats-bento-description yr-detail">One every <span class="yr-phrase">five days</span> <span class="yr-phrase">on average</span></p>
{{< /card >}}
{{< card class="stats-bento-item yr-tile yr-stars" >}}
<div class="yr-scene">{{< inline-svg src="stars.svg" width="126" >}}</div>
<div class="stats-bento-value yr-count">823</div>
<div class="stats-bento-label yr-label">New GitHub Stars</div>
<p class="stats-bento-description yr-detail">33% more than last year</p>
{{< /card >}}
</div>
</section>

## What Our Community Built

<span class="yr-glyph" aria-hidden="true">{{< icon "outline/users-group" >}}</span>**A shared chart for PACE teams.** [Seen Health](/blog/plumcon-2026-materials#fireside-chat-realtime-applications-in-healthcare-pace) built an EHR on Medplum for the Program of All-Inclusive Care for the Elderly (PACE). Members of a patient’s care team can edit the same chart together in real time.

<div class="responsive-iframe-wrapper yr-video">
  <iframe
    src="https://www.youtube-nocookie.com/embed/2me9-79aNYA"
    title="Technology That Makes Care More Human | Seen Health"
    loading="lazy"
    referrerpolicy="strict-origin-when-cross-origin"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
    allowfullscreen
  ></iframe>
</div>

<span class="yr-glyph" aria-hidden="true">{{< icon "outline/file-invoice" >}}</span>**Teledermatology with billing built into the chart.** [Piction Health](/solutions#pictionhealth) uses Medplum Provider to check eligibility, capture charges, and submit claims through Candid Health from a single visit record.

<span class="yr-glyph" aria-hidden="true">{{< icon "outline/heartbeat" >}}</span>**A single timeline for obesity care.** Everself built [Orbit](/blog/everself-case-study) so dietitians and physicians can see smart scale readings alongside prescriptions, lab results, and patient messages.

<span class="yr-glyph" aria-hidden="true">{{< icon "outline/phone-call" >}}</span>**A shared worklist for post-discharge calls.** Guideway Care expanded [Awell Panels](/blog/awell-panels-case-study) on self-hosted Medplum from two hospitals to 180 in nine months. Care teams and a voice AI agent reached 56% of discharged patients, up from just under 30%.

<span class="yr-glyph" aria-hidden="true">{{< icon "outline/building-hospital" >}}</span>**A multilingual hospital system built on FHIR.** [MediMind](/blog/medimind-case-study) migrated records for about 1.1 million patients. Clinicians in the Republic of Georgia can read each chart in Georgian, Russian, or English.

## Platform Highlights

By December 14, we’d shipped [75 releases](https://github.com/medplum/medplum/releases), one every five days on average. The challenges our [forward-deployed engineers](/blog/fde) tackled alongside your teams helped shape our roadmap. Here are a few highlights, with more in our [monthly updates](/blog/tags/monthly-update).

### Enterprise Scale

This year we scaled [Medplum Cloud](/docs/self-hosting/considerations#what-medplum-cloud-provides) to support larger, more complex deployments. Our hosted platform processed **24.7 billion FHIR interactions** in the 12 months leading up to [PlumCon in September](https://drive.google.com/file/d/10cd5FCUCOuj4naMkjDtjSSORvzSBsopL/view?usp=sharing).

We sped up [common searches in patient charts](/blog/september-2026-update#enterprise-scale-database-and-self-hosting), made [real-time updates more reliable](/blog/february-2026-update#websocket-subscriptions-scale-and-observability), and [reduced interruptions during upgrades](/blog/august-2026-update#enterprise-sharding-database-and-scale).

Medplum supports [multi-tenant deployments](/docs/tenancy-design) serving millions of patients. A network can bring new practices online with their own access rules while clinicians work across sites with a single account. On Medplum Cloud, we handle upgrades, monitoring, and scaling as the network grows.

We’re also developing [database sharding](/blog/october-2026-update#enterprise-scale-database-and-self-hosting) to support even larger deployments. Stay tuned for updates.

### Compliance and Security

We earned [HITRUST e1 certification](/blog/hitrust-e1-certification) for the Medplum platform on AWS. Teams pursuing their own certification can use [evidence of our controls](/docs/compliance/hitrust) in their assessments.

Admins can now [require multi-factor authentication](/docs/auth/mfa#requiring-mfa-for-all-project-users) for all password sign-ins across a project. We also released [Security Health Check](https://github.com/medplum/medplum/pull/11553) in alpha. It flags security risks in a project’s configuration and recommends what to fix first.

Patient records can remain sensitive for decades. Medplum Cloud supports [hybrid post-quantum TLS](/blog/post-quantum-cryptography) to help keep data sent today private as quantum computing advances. Compatible clients use it automatically.

### Scheduling

Our [FHIR Scheduling API entered beta](/blog/scheduling-beta) this year. Teams can build patient self-scheduling and staff booking tools around the same calendars and rules, even across locations and [time zones](/docs/scheduling/timezones).

With [multi-resource booking](/docs/scheduling/appointment-book), staff can find a shared opening and reserve clinicians, rooms, and equipment together. Practices set availability, visit lengths, and [overbooking limits](/docs/scheduling/defining-availability#overbooking) by visit type or resource.

We also released [React components for enterprise scheduling](/docs/scheduling/react-components) in alpha. Developers can embed complete workspaces for booking and administration or build their own with calendars, booking forms, and availability editors.

### Medplum Provider

[Medplum Provider](/docs/provider) gives practices an end-to-end EHR out of the box. Care teams can register patients, schedule appointments, [document visits](/docs/provider/visits), and [coordinate follow-up](/docs/provider/tasks) in one place.

Our integrations let clinicians [send prescriptions](/docs/provider/medications), [order labs and imaging](/docs/provider/labs), and review results right in the chart.

We expanded Provider’s billing capabilities across the claims lifecycle, from insurance eligibility checks and charge capture to claim submission and status tracking. Teams can submit professional claims directly from Provider through [Candid Health](/docs/provider/submitting-claims) or [Stedi](/docs/integration/stedi).

Teams building a custom EHR can start with a [standalone copy of Provider](/docs/provider#building-a-custom-ehr) and adapt the open-source code to their clinical workflows.

### A Few More Highlights {#more-from-2026}

- **Interoperability.** We improved [HL7 message processing](/blog/august-2026-update#fhircast-and-the-agent) for high-volume integrations and released [DICOM and DICOMweb](/blog/dicom-beta) in beta for medical imaging. We also updated our [US Core profiles](/blog/october-2026-update#integrations) and added [new ICD-10-CM codes](/blog/terminology-2026#umls-release-2026aa).
- **Clinical AI.** We added [live speech-to-text](/blog/may-2026-update#ai-real-time-clinical-documentation) for clinical documentation and [interactive charts](/blog/february-2026-update#provider-app-ai-powered-spaces-and-chat) in [Spaces](/docs/provider/spaces), where clinicians can ask questions about a patient’s history, summarize visits, and explore trends over time.
- **Developer Experience.** Our new [decision guides](/blog/ai-coding-agents-on-medplum) help developers and their coding agents plan workflows from patient intake to care coordination. The Medplum CLI can now [generate TypeScript types from FHIR profiles](/docs/fhir-datastore/profiles#typescript-types-for-profiles) to catch errors as teams write code.
- **Prior Authorization.** Coverage Requirements Discovery lets clinicians check a payer’s requirements as they place an order. Medplum v5 earned [Drummond FHIRplace Silver validation](/blog/fhirplace-silver-crd-2026) for both provider and payer roles.

## Our Community

We co-hosted the [Agentic Healthcare Hackathon](/blog/yc-medplum-hackathon-2026-recap) with Y Combinator in San Francisco. **160+ builders** spent a Saturday creating tools to connect healthcare AI agents, help patients prepare for visits, and explore care options and costs.

<figure class="yr-photo">
  <img src="/blog/yc-medplum-hackathon-2026-recap/hacking.jpeg" width="2048" height="1152" loading="lazy" alt="Teams working together at long tables in the Y Combinator office." />
  <figcaption>Agentic Healthcare Hackathon · San Francisco · August 1, 2026</figcaption>
</figure>

A month later, we gathered for our [second PlumCon](/blog/plumcon-2026-materials). Teams shared what they’d learned building voice applications, scaling healthcare software, and [teaching medical students with an open-source EHR](/blog/an-ehr-that-teaches).

<figure class="yr-photo" id="plumcon-2026">
<div class="yr-photo-pair">

![Two PlumCon speakers present a slide on patient scheduling and care coordination.](plumcon-talk.jpeg)

![Members of the Medplum team gather onstage for a group photo at PlumCon.](plumcon-group.jpeg)

</div>
  <figcaption>PlumCon · San Francisco · September 3, 2026</figcaption>
</figure>

By December 14, we’d merged **2,247 pull requests** in the [Medplum repository](https://github.com/medplum/medplum), up 56% year over year. Those contributions came from **82 people**, up from 49 over the same period last year. Together, we also closed **531 issues**.

Downloads of [@medplum/core on npm](https://www.npmjs.com/package/@medplum/core?activeTab=versions) jumped from 1.7 million to 8.9 million over the same period. Total pulls of our [server image](https://hub.docker.com/r/medplum/medplum-server) on Docker Hub tripled between PlumCons, from over 500,000 in 2025 to over 1.5 million this September. By December, the total had reached nearly **2.4 million**.

Every demo you shared, pull request you reviewed, and question you answered made it easier for the next team to get started. Thank you for building Medplum with us.

<div class="yr-close">
  What did you build this year?
  <a class="yr-action" href="https://discord.gg/medplum"><span aria-hidden="true">{{< icon "outline/brand-discord" >}}</span> Show us on Discord</a>
</div>

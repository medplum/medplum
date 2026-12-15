---
id: 2026-09-02-awell-panels-case-study
slug: awell-panels-case-study
title: 'Awell Panels: Worklists That Update Themselves'
authors: thomas
blog_tags: [case-study, fhir-datastore, self-host, careplan]
---

[Awell](https://www.awellhealth.com/) builds care orchestration infrastructure, and on top of it **[Panels](https://panels.health)**, a work surface where care teams define a patient population, configure how they work it, and trigger what happens next. Panels is population and workflow agnostic by design: intake, surgery prep, prescription refill, chronic care management and post-discharge follow-up each need to see different data and follow different steps.

At a national post-acute provider running 180+ inpatient facilities, post-discharge follow-up runs on Panels at roughly 250,000 discharges a year, with about 500 weekly users. A voice AI agent handles routine outreach; case manager assistants handle everyone the eligibility rules exclude. Both work the same panel. Panels did not exist before this project. It went from its first two hospitals to all 180 in nine months, on self-hosted Medplum. [Guideway Care](https://www.guidewaycare.com/) assembled the solution, implemented it, and ran the rollout.

<!--more-->

<div class="responsive-iframe-wrapper">
  <iframe src="https://www.youtube-nocookie.com/embed/pH7ME9FRPLY" title="Awell Panels - Patient worklists that update themselves" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>
</div>

## The load profile

![Daily discharges enter Awell orchestration, which drives the Bland.ai voice agent and writes to Awell Panels on Medplum, where the care team works the list.](/img/blog/awell-panels-architecture.png)

Awell's orchestration engine runs the 14-day post-discharge episode and owns every step in it; [Bland.ai](https://www.bland.ai/) places the calls; Panels is the single surface where every discharge lands, the ones the voice agent handles and the ones it does not.

Discharges arrive as two files each morning. Each file starts a care flow for every discharged patient, and every flow writes as it goes: risk score, discharge disposition, enrolment, facility defaults, local timezone, contact order, scheduled call attempts. Panel rows have to carry the right values, in the right views, before anyone looks at them.

People are already looking. Facilities run from Puerto Rico to the west coast, so by the time the second batch lands, care teams on the east coast are working their queues. The writing never stops during the day either: a call connects, a call reaches voicemail, an assistant completes a task that fires the next step in the flow.

One data store and one set of views serve all 180 facilities, with access controls scoping each to its own patients and leadership to the whole enterprise. No per-tenant database, no per-timezone shard. The store absorbs a batch write spike, continuous orchestration writes, and live filtered reads from care teams simultaneously, all day, and worklists still load in under two seconds.

## Why an operational FHIR store

In early 2024 Awell evaluated FHIR stores for a different product. One line from a conversation with Medplum's team ended up shaping the architecture two years later: if you need a sub-second answer when someone clicks a button, pagination, and a system that reacts to events, that is one kind of store. If you need to compute quality measures across a million joins, that is a different kind of store.

Most FHIR conversations start with exchange: can I receive a Bundle, expose an API, pass certification. A store can do all of that well and still be the wrong place to run an operation.

|                       | Analytical               | Operational                                       |
| --------------------- | ------------------------ | ------------------------------------------------- |
| Who waits on the read | A report                 | A care team member with a phone in hand           |
| Write pattern         | Scheduled bulk load      | Continuous mutation from an orchestration engine  |
| Consistency           | Yesterday is fine        | Read your writes: the agent's output is the human's input |
| Change                | Re-run the job           | The store fires an event                          |

The failure mode is not simply slowness. It is building an operational product on an analytical foundation, then compensating with a cache and a second database.

## Built on Medplum

- **[Subscriptions](/docs/subscriptions)**: change events leave the store as webhooks and queue through BullMQ, updating only affected panel rows. Reacting to change is a property of the data layer instead of a polling loop.
- **[Bots](/docs/bots)**: care flows emit data through webhooks, and Bots turn that data into FHIR resources.
- **[Access policies](/docs/access/access-policies)**: facility-scoped visibility over one shared configuration, which is how 180 hospitals run on a single panel and four views without seeing each other's patients.
- **[FHIR search](/docs/search/basic-search) and [GraphQL](/docs/graphql)**: a patient detail view assembles the discharge summary, care team, task history and episode timeline in one retrieval instead of six.
- **[Self-hosting](/docs/self-hosting)**: Awell runs Medplum on GCP. Self-hosting an open source store leaves trades available that a managed store cannot offer. Not because managed stores are worse, but because the option does not exist. The ceiling on what you can build is set by how much of the system you can see.

## How Panels evolved

The Awell team wanted to move quickly and learn while scale was happening, without overengineering early. Two things changed on the way to 180 facilities.

### A projection layer

FHIR normalizes a patient's record into resources and joins them with references. A [Task](/docs/api/fhir/resources/task) points at the patient it is for. An [Encounter](/docs/api/fhir/resources/encounter) points at the organization that provided it. Nothing is repeated, which means almost nothing you want in a column lives on the resource the row is built from.

Take D/C Days, the number of days since a patient was discharged. It is on every row of the task list. The row is a Task, and the Task does not store when the patient went home. The discharge date is on the Encounter, as the end of the admission period, so the column follows the reference and subtracts. That is one reference, and a panel routinely has 15+ columns, each a different walk across resource types.

No resource holds D/C Days. It is a walk plus a subtraction, and it changes every morning while all three resources stay exactly as they were. Nothing was written, so nothing fires an event. Columns like these are recomputed on read.

![A Panels view with each column labelled by the FHIR resource it is assembled from: Patient, Task, Encounter, Communication and CarePlan.](/img/blog/awell-panels-fhir-mapping.png)

Call Status behaves the opposite way. It is written to an Observation when a call ends: pending, unable to contact, successful. It goes stale the instant that write lands, and it can land three times for one patient in a day. Same panel, two reasons to go stale: something happened that triggered a write, or the day moved on.

Neither can be sorted or filtered where it lives. Nothing can index a value that has not been computed, and FHIR search cannot filter on the result of an arbitrary expression. So Panels materialises what a worklist needs into a projection built for that shape: one indexed, denormalised row per resource per panel, column values as JSONB keyed by column id, GIN indexes for containment filters. Interactive sorting and filtering run against the projection, and the read-time arithmetic runs on top of it.

Two more fields came out of the same problem. A computed value arrives with no record of what it depends on or where it came from. One field records which resources feed each row, which is memoization with an explicit dependency set: when a resource changes, only the rows that depend on it recompute. The other records which resource and which expression produced each value. Nothing invalidates on it. It answers "where did this number come from", which is the first thing anyone asks about a number they do not believe.

### Deleting the cache

Building a row means walking references across several resources, so the second version of Panels kept its own copy of the raw FHIR to walk: a local table of resources, kept current from Medplum by Subscriptions, that the build worker read while evaluating expressions. That copy came with three sync paths, an initial bulk load, incremental updates as resources changed, and a full re-materialisation whenever someone changed a column definition, plus a table to track how far behind each of them was. It also opened a window in which Medplum was right and Panels was not. Short, usually. Not always.

The copy was a second materialisation of data Medplum already held. Medplum is the operational source of truth and it is already queryable, so the only thing Panels actually needs to maintain is the projection. The build worker now resolves the resources it needs from Medplum as it builds a panel, evaluates the expressions, and upserts the panel rows in one pass. The raw FHIR copy is gone, and so is the sync-state table. Subscriptions still do the incremental work: a write lands, the affected rows recompute. They just no longer feed a copy.

One materialised representation instead of two, and it is the one that has to exist. Removing the duplicate removed three sync paths, the table that tracked how far behind each of them was, and the window in which the two could disagree.

<div class="responsive-iframe-wrapper">
  <iframe src="https://www.youtube-nocookie.com/embed/e_jwOw4lo8E" title="Awell Panels - build a Panel from scratch" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>
</div>

## What the care team gets

- **Live worklists, not reports.** Views for every discharge, outreach pending, outreach completed, and follow-up needed. Current state, filtered and sorted on demand.
- **One surface for humans and agents.** The voice agent's output is the assistant's input minutes later, on the same resources under the same access model. No second console to reconcile.
- **Rules that change without code.** Adding an exclusion to the eligibility logic takes under five minutes and is live in the next flow that starts. Guideway does it themselves.

56% of discharged patients are now reached, up from just under 30% under the previous manual process. Medication was the most common problem the calls surfaced: over eight months, a little over 3,000 patients reported a barrier to taking their medication, whether cost, difficulty collecting a prescription, or a question about what they were meant to be taking. All of them had been classified as non-high risk at discharge.

None of this is exotic clinical work. A prescription that was never collected is fixed by a phone call, a refill, or somebody arranging delivery. What makes these problems dangerous is that they are silent: the hospital does not find out, the patient does not call, and the first anyone hears of it is at the next admission. Finding them means asking every patient the same questions and writing down what they say, at 250,000 discharges a year, in a form somebody can act on the same morning.

{{< info title="From the Medplum team" >}}

Panels maintains its own projection because of a gap we are working on. Medplum's new database sharding architecture is in Early Access, and it brings custom search parameters, custom resource types, and indexes on compound search parameters, which move much of this work back behind the FHIR API. It is [pre-GA](/docs/compliance/alpha-beta), so if you are running an operational workload like this one and want to try it, tell us at [hello@medplum.com](mailto:hello@medplum.com). Thanks to the Awell and Guideway teams for sharing this, and for the feedback that makes Medplum better for everyone.

{{< /info >}}

## References

- [Awell](https://www.awellhealth.com/) and [Awell Panels](https://panels.health)
- [Guideway Care](https://www.guidewaycare.com/)
- [Awell Panels walkthrough](https://youtu.be/pH7ME9FRPLY) and [building a Panel](https://youtu.be/e_jwOw4lo8E)
- [Medplum Subscriptions](/docs/subscriptions) and [Bots](/docs/bots)
- [Medplum Access Policies](/docs/access/access-policies)
- [Medplum Self-Hosting](/docs/self-hosting)
- [Medplum FHIR Datastore](/docs/fhir-datastore)

---
id: defining-availability
title: Defining Availability
sidebar_label: Defining Availability (Beta)
weight: 110
---

{{< info title="Beta" >}}

Medplum Scheduling APIs are currently in [beta](/docs/compliance/alpha-beta).

{{< /info >}}

This guide covers how to configure availability using the `SchedulingParameters` extension — at both the actor level (per Schedule) and the service type level (via HealthcareService). It covers scheduling constraints, field-level inheritance, override behavior, timezone handling, and multi-resource scheduling patterns.

Parameters may be defined on a HealthcareService and shared amongst all Schedules that book that type
of appointment. Each Schedule may also override these parameters to define behaviors specific to that
schedule as needed.

A few constraints trip people up most often — see [Common Pitfalls](#common-pitfalls) for a quick reference before you start.

The diagram below shows how availability can be defined at both
- The [actor level](/docs/scheduling/defining-availability#actor-level-availability) (via Schedule)
- The [service level](/docs/scheduling/defining-availability#service-level-availability) (via HealthcareService)

```mermaid
%%{init: {'flowchart': {'useMaxWidth': false}}}%%
graph TD
    C1[Practitioner<br/><i>Dr. Smith</i>] --> B1
    A[HealthcareService<br/><i>Initial Visit Defaults</i><br/><br/><b>Service-level defaults</b><br/>ex. <i>1hr slot duration, 10min buffer</i><br/><i>Mon–Fri 9am–5pm availability</i>] -.->|inherited by| B1[Schedule<br/><i>Dr. Smith's Schedule</i><br/><br/><b>Actor-level overrides</b><br/>ex. <i>availability: Mon–Wed only</i>]
    A -.->|inherited by| B2[Schedule<br/><i>Dr. Johnson's Schedule</i><br/><br/><b>no overrides</b><br/><i>uses all service defaults</i>]
    C2[Practitioner<br/><i>Dr. Johnson</i>] --> B2

    B1 --> D1[Slot<br/><i>status: busy</i>]
    B1 --> D2[Slot<br/><i>status: busy-unavailable</i>]
    B2 --> D3[Slot<br/><i>status: busy</i>]
    B2 --> D4[Slot<br/><i>status: busy-unavailable</i>]

    D1 --> E1[Appointment 1<br/><i>status: booked</i>]
    D3 --> E2[Appointment 2<br/><i>status: booked</i>]

    style A fill:#e1f5fe,stroke:#01579b,stroke-width:2px
    style B1 fill:#f3e5f5,stroke:#4a148c,stroke-width:2px
    style B2 fill:#f3e5f5,stroke:#4a148c,stroke-width:2px
    style C1 fill:#fce4ec
    style C2 fill:#fce4ec
    style D1 fill:#fff3e0
    style D2 fill:#fff3e0
    style D3 fill:#fff3e0
    style D4 fill:#fff3e0
    style E1 fill:#e8f5e8
    style E2 fill:#e8f5e8
```

## The Scheduling Parameters Extension

All scheduling constraints are managed through a single consolidated extension: `SchedulingParameters`. This extension can appear on both [HealthcareService](/docs/api/fhir/resources/healthcareservice) (for shared configuration) and [Schedule](/docs/api/fhir/resources/schedule).

To use scheduling APIs for a Schedule and HealthcareService, at least one of them must define the `duration` attribute (used to set how long the scheduled appointment will last). There must be a `timezone` attribute, which may also be defined on the Schedule's actor. (See [Timezone Resolution](#timezone-resolution))

When using scheduling APIs to interact with multiple `Schedule` resources at once, they must be configured with matching `duration`, `alignmentInterval`, `alignmentTimezone`, and `alignmentOffset` parameters. For this reason, Medplum recommends that these parameters only be set on `HealthcareService` resources.

#### Extension Fields

| Url                 | Type                                                        | Default Value                               | Description                                                                                                                                                             | `HealthcareService` usage notes                               | `Schedule` usage notes                                    |
| ------------------- | ----------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------- |
| `duration`          | [Duration](/docs/api/fhir/datatypes/duration)               | *none*                                      | Determines how long the time increments for a Slot are                                                                                                                  |                                                               | Recommended to prefer setting this on `HealthcareService` |
| `timezone`          | Code                                                        | *none*                                      | Specifies the timezone (IANA timezone identifier, e.g., `America/New_York`) for interpreting availability. When not set, falls back to the `Schedule.actor`'s timezone. | Not recommended; set on `Schedule` or `Schedule.actor` instead |                                                           |
| `bufferBefore`      | [Duration](/docs/api/fhir/datatypes/duration)               | 0 minutes (no buffer needed)                | Sets prep-time needed before appointment start. It must be free at booking time, and will be reserved with a Slot.                                                      |                                                               |                                                           |
| `bufferAfter`       | [Duration](/docs/api/fhir/datatypes/duration)               | 0 minutes (no buffer needed)                | Sets cleanup time needed after appointment end. It must be free at booking time, and will be reserved with a Slot.                                                      |                                                               |                                                           |
| `alignmentInterval` | [Duration](/docs/api/fhir/datatypes/duration)               | 60 minutes (appointments start on-the-hour) | Start times must align to this interval (e.g., every 15 minutes)                                                                                                        |                                                               | Recommended to prefer setting this on `HealthcareService` |
| `alignmentOffset`   | [Duration](/docs/api/fhir/datatypes/duration)               | 0 minutes                                   | Shifts allowed start times by this offset (e.g., with a 15-minute alignmentInterval and a 5-minute alignmentOffset, valid starts are :05, :20, :35, :50)                |                                                               | Recommended to prefer setting this on `HealthcareService` |
| `alignmentTimezone` | Code                                                        | 'Etc/UTC'                                   | Anchors the alignment grid to local midnight of the given timezone, keeping start times stable across DST transitions.                                                  |                                                               | Recommended to prefer setting this on `HealthcareService` |
| `alignmentAnchor`   | Code                                                        | 'midnight'                                  | Where the alignment grid starts: `midnight`, or `availability-start` to count from the start of availability. See [`alignmentAnchor`](#alignmentanchor).                |                                                               | Recommended to prefer setting this on `HealthcareService` |
| `service`           | `Reference(HealthcareService)`                              | *none*                                      | Pointer to the `HealthcareService` that these parameters  should override.                                                                                              | Not permitted                                                 | Required; parameters without it are ignored               |
| `slotCapacity`      | positiveInt                                                 | 1 (no overbooking)                          | Maximum number of appointments that may occupy a time concurrently. A value above 1 enables [overbooking](#overbooking).                                                |                                                               |                                                           |
| `availability`      | [Nested Extension](#availability-extension)                 | Always available                            | Recurring availability windows: weekly, on [alternate weeks](#alternate-weeks), or on the [Nth weekday of the month](#nth-weekday-of-the-month). When set, appointments must fit inside these windows. | Not permitted (use `HealthcareService.availableTime` instead) |                                                           |

<details>
<summary>Example of the <code>SchedulingParameters</code> extension on a <code>HealthcareService</code></summary>

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="schedulingParamsHealthcareService" >}}

</details>

<details>
<summary>Example of the <code>SchedulingParameters</code> extension on a <code>Schedule</code></summary>

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="schedulingParamsSchedule" >}}

</details>

### Alignment grid

Medplum Scheduling APIs generate possible appointments by projecting a repeating daily grid. These parameters control that grid:

| Parameter           | Description                            | Default    |
| ------------------- | -------------------------------------- | ---------- |
| `alignmentInterval` | How frequently slot start times occur  | 60 minutes |
| `alignmentOffset`   | Shifts slot start times by this amount | 0 minutes  |
| `alignmentTimezone` | What timezone the grid is anchored to  | `Etc/UTC`  |
| `alignmentAnchor`   | Where the grid starts                  | `midnight` |

#### `alignmentInterval`

Sets how frequently appointments may begin. For back-to-back scheduling without gaps, set this value to match the `duration` parameter.

#### `alignmentOffset`

Example: to align your appointments starting at 9:15, 10:15, ..., set `alignmentOffset` to 15 minutes (with a 60-minute `alignmentInterval`).

#### `alignmentTimezone`

When clocks change for DST, slots appear to shift by an hour in local time — for example, a 9:00am slot may appear at 8:00am or 10:00am. Setting `alignmentTimezone` anchors the grid to local midnight instead, keeping slot times consistent year-round.

**Relationship to `timezone`:** The two fields serve distinct purposes and can be set independently:
- `timezone` — which timezone to use when reading `availableStartTime`/`availableEndTime` values
- `alignmentTimezone` — which timezone's midnight to use as the alignment grid anchor

The rare case in which they differ: a provider whose availability hours and appointment grid are managed in different timezones.

#### `alignmentAnchor`

Sets where the grid starts counting:

- `midnight` (the default) counts from midnight every day.
- `availability-start` counts from the start of each `availability` entry.

Use `availability-start` when hours don't start on the grid. With 60-minute visits on an hourly grid and hours of 8:30am–12pm and 1pm–3pm:

| `alignmentAnchor`    | Start times offered            |
| -------------------- | ------------------------------ |
| `midnight`           | 9:00, 10:00, 11:00, 1:00, 2:00 |
| `availability-start` | 8:30, 9:30, 10:30, 1:00, 2:00  |

An `alignmentOffset` of 30 minutes would fix the morning, but the afternoon would then offer only 1:30. No single offset fits both, or a Monday starting at 8:30 and a Tuesday starting at 9:00.

```json
{ "url": "alignmentAnchor", "valueCode": "availability-start" }
```

With `availability-start`, the grid is placed as follows:

- **Recurring hours.** Each `availability` entry's grid starts at the entry's start. Where entries overlap, including an entry that runs past midnight into the next day's hours, the earlier one keeps its grid until it ends. With 60-minute visits and entries for 9am–1pm and 12:30pm–4pm, visits start at 9:00, 10:00, 11:00, and 12:00, then 1:30 and 2:30. A single 9am–4pm entry would keep one grid all day.
- **Free Slots.** A `free` Slot that overlaps or touches an entry continues that entry's grid, backward or forward as needed. If it touches two entries, it continues the earlier one. A Slot that touches no entry gets its own grid, starting at the Slot's start. Free Slots never change an entry's grid, and free Slots next to each other don't share one.
- **Buffers.** Each grid starts `bufferBefore` later, so the buffer fits inside the availability.
- **Daylight saving time.** Grids count elapsed time, so visits stay evenly spaced on the nights the clocks change. With 45-minute visits from 10:30pm, the night the clocks spring forward offers 1:30 and then 3:15.

Different grids can offer overlapping start times. For example, a free Slot covering the lunch break above continues the morning's grid and offers 12:30, while the afternoon still offers 1:00.

How a lunch break is written matters. A gap between two `availability` entries restarts the grid after lunch. A busy Slot inside one entry keeps the morning's grid running into the afternoon.

Changing availability or free Slots moves the grid. Appointments booked under the old grid stay where they are, and may leave gaps that no new start time fills. Booking itself never moves the grid.

Current limitations of `availability-start`:

- Requests must name a single `Schedule`; requests naming several are rejected.
- `alignmentOffset` must be 0, and `alignmentTimezone` is ignored.
- Round-the-clock availability restarts the grid at each midnight, since each day's hours start their own grid.

## Actor Level Availability

Actor-level availability is defined per [`Schedule`](/docs/api/fhir/resources/schedule) and is resolved **field-by-field against** the [service-level parameters](#service-level-availability) on the [HealthcareService](/docs/api/fhir/resources/healthcareservice):

- For each parameter (`duration`, buffers, alignment, **and `availability`**), the value set on the Schedule **overrides** the HealthcareService value for that field; any field the Schedule does not set is **inherited** from the service. This is an override, not a merge — a Schedule that sets its own `availability` fully replaces the service's `availableTime`, rather than narrowing it. See [Override Behavior](#override-behavior) for the full resolution order.
- A separate **intersection** applies only when [booking across multiple Schedules at once](#example-3-location-specific-complex-surgical-scheduling) (e.g. surgeon + room + anesthesiologist): a time is offered only when *every* required Schedule is available. That intersection is between Schedules — not between a Schedule and its HealthcareService.

### The Concept of Implicit Availability

Medplum's scheduling model uses **implicit availability**: time is assumed to be free by default. You define availability rules using extensions that specify when resources are available based on recurring patterns. [`Slot`](/docs/api/fhir/resources/slot) resources are only used for explicit overrides—either to mark time as busy (when an appointment is booked) or to block out unavailable time.

This approach avoids the need to pre-generate thousands of Slot resources for every possible time slot. Instead, the system calculates available windows dynamically based on the availability rules you define.

### The Schedule Resource

The [`Schedule`](/docs/api/fhir/resources/schedule) resource is the foundation for defining actor-level availability for a provider, location, or device.

The Schedule resource should define the service types that it is capable of acting on in its `serviceType` attribute. To use Medplum Scheduling APIs, this should include the extension `https://medplum.com/fhir/service-type-reference` holding a reference to the matching HealthcareService, or the code that marks the Schedule as [offering all service types](#offering-all-service-types).

Here is an example of a [Schedule](/docs/api/fhir/resources/schedule) resource that defines availability for a [Practitioner](/docs/api/fhir/resources/practitioner).

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="scheduleResource" >}}

{{< note title="`Schedule` has no `name` element" >}}

In FHIR R4, [`Schedule`](/docs/api/fhir/resources/schedule) has no `name` element. This is easy to trip over because `Organization`, `HealthcareService`, and `Location` all *do* have `name`. Sending `name` on a `Schedule` fails validation with `Invalid additional property "name"`.

Instead, use `comment` — a free-text field that's a good place for a human-readable description or label (for example, `"Dr. Smith's Office Visit availability"`).

{{< /note >}}

#### Choosing the actor

`Schedule.actor` may reference a [`Practitioner`](/docs/api/fhir/resources/practitioner), [`Location`](/docs/api/fhir/resources/location), or [`Device`](/docs/api/fhir/resources/device). When the actor is a person, reference the **`Practitioner`** — a provider's availability lives on their Schedule regardless of how many services or locations they work across.

To vary a provider's availability by location, model the variation on the service rather than the actor: create one [`HealthcareService`](/docs/api/fhir/resources/healthcareservice) per location (for example "Office Visit — Downtown" and "Office Visit — Northside", each pointing at its own `HealthcareService.location`), and put that site's hours on each service's `availableTime`. The practitioner's Schedule lists both services in `serviceType`, and `$find` is called with the service for the location the patient is booking into.

If a provider's hours at one site differ from that site's default, add a [per-service override](#override-behavior) on their Schedule. Scope the override to that service: scheduling matches a Schedule's `SchedulingParameters` by its `service` pointer, so one without that pointer is ignored for every service rather than applying to all of them.

### `availability` Extension

The `availability` sub-extension mirrors the FHIR R5+ [`Availability`](https://hl7.org/fhir/R5/metadatatypes.html#Availability) datatype shape.  It is encoded using nested R4 extensions (because R4 does not have a native `Availability` data type).  This is close to the R4 definition of `HealthcareService.availabileTime`, which is another possible source of scheduling availability data. If this sub-extension is not present, availability is constrained only by the presence of existing `Slot` resources for the schedule.

| Sub-extension         | Type          | Description                                          | Repeatable |
| --------------------- | ------------- | ---------------------------------------------------- | ---------- |
| `availableTime`       | (nested)      | One entry per availability window                    | Yes        |
| ↳ `daysOfWeek`        | `valueCode`   | One entry per day (`mon`–`sun`)                      | Yes        |
| ↳ `allDay`            | `valueBoolean`| If `true`, window spans the full day                 | No         |
| ↳ `availableStartTime`| `valueTime`   | Opening time (not allowed  when `allDay` is present) | No         |
| ↳ `availableEndTime`  | `valueTime`   | Closing time (not allowed  when `allDay` is present) | No         |
| ↳ `weekInterval`      | `valuePositiveInt` | `2` to repeat on [alternate weeks](#alternate-weeks) | No |
| ↳ `weekOffset`        | `valueUnsignedInt` | With `weekInterval`: `0` or `1`, which of the alternate weeks (default `0`) | No |
| ↳ `nthWeekOfMonth`    | `valueCode`   | `first`, `second`, `third`, `fourth` or `last`: repeat only on that [weekday of the month](#nth-weekday-of-the-month) | Yes |
| `notAvailableTime`    | (nested)      | Typed for future use; not yet processed              | Yes        |

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="scheduleAvailability" >}}

#### Windows that cross midnight

When `availableEndTime` is less than or equal to `availableStartTime`, the window is read as continuing into the following day. An entry of `{ daysOfWeek: ['tue'], availableStartTime: '22:00:00', availableEndTime: '06:00:00' }` means 10pm Tuesday until 6am Wednesday. This is also how 24-hour availability is expressed without `allDay`: `00:00:00` to `00:00:00` on all seven days, since the FHIR [`time`](https://hl7.org/fhir/R4/datatypes.html#time) type does not permit `24:00`.

Because `00:00:00` is read as the following midnight rather than as the start of the same day, it is the correct way to say "until end of day". Do not use `23:59:59` for this: it leaves a one-second gap that splits the window in two, which prevents booking anything that spans midnight.

A window is keyed to the day it **starts** on, and only that day needs to appear in `daysOfWeek`. An entry on `fri` ending at `06:00:00` makes Saturday morning bookable without `sat` being listed anywhere.

{{< note title="Windows that cross midnight and other FHIR systems" >}}

This reading is Medplum's convention. The FHIR specification does not define what an end time before a start time means, and imposes no invariant either way, so the data is valid FHIR but other systems may not interpret it the same way.

{{< /note >}}

#### Windows that repeat less often than weekly

An `availableTime` entry repeats every week on its `daysOfWeek` unless it narrows which weeks it applies to, in one of two ways. An entry may use one of them, not both. Like the weekday, the week is that of the day a window **starts** on, read in the [scheduling timezone](#timezone-resolution).

##### Alternate weeks

`weekInterval: 2` repeats an entry every other week, and `weekOffset` (`0` or `1`) says which of the two weeks. Weeks are counted from Monday, 5 January 1970: a week whose count is even has offset `0`, and the week after it has offset `1`. For example, the week of Monday, 4 January 2027 has offset `0`, and the week of 11 January 2027 has offset `1`. To find a week's offset, divide the days between 1970-01-05 and its Monday by 7, and take the remainder of the result divided by 2.

Medplum counts weeks this way, rather than by ISO week number, because ISO week numbers don't alternate across every new year. Years such as 2026 have 53 weeks, so ISO weeks 53 and 1 would both be odd.

Entries that repeat weekly and on alternate weeks may sit side by side. This Schedule offers Monday to Thursday every week, and Fridays on alternate weeks:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="alternatingWeeksSchedule" >}}

##### Nth weekday of the month

`nthWeekOfMonth` limits an entry to one occurrence of each of its weekdays in the month: `third` on a `thu` entry is the third Thursday. Days 1–7 of a month hold each weekday's `first` occurrence, days 8–14 its `second`, and so on. `last` is a weekday's final occurrence, whether that is its fourth or its fifth: a fifth occurrence matches only `last`.

`nthWeekOfMonth` may repeat: `first` and `third` give the first and third Thursdays. The codes are those of the R5 [`week-of-month`](https://hl7.org/fhir/R5/valueset-week-of-month.html) value set.

Entries add to each other, and none can take hours away from another, so a weekly Tuesday entry still applies on the first Tuesday. To give one occurrence of a weekday different hours from the rest, give it its own entry, and list the other occurrences on a second entry. This Schedule offers afternoons on the first Tuesday of each month and mornings on its other Tuesdays:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="firstTuesdaySchedule" >}}

The second entry lists `last` as well as `fourth`, because a month's fifth Tuesday matches only `last`. In a month with four Tuesdays, the fourth matches both, and is offered once. If the first Tuesday only adds hours, such as a longer day, a weekly Tuesday entry and a `first` entry are enough.

##### On a HealthcareService

The native `HealthcareService.availableTime` element can't hold these sub-extensions directly. Each entry instead carries one `https://medplum.com/fhir/StructureDefinition/SchedulingAvailableTimeWeeks` extension, holding the same `weekInterval`, `weekOffset` or `nthWeekOfMonth`:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="nthWeekdayService" >}}

{{< warning title="Weekly series and other readers" >}}

- A [recurring series](/docs/scheduling/appointment-find#finding-a-recurring-series) repeats weekly, and each of its occurrences must be available. `$find` with `occurrence-count` therefore finds no series that relies on hours repeating less often than weekly.
- These sub-extensions are Medplum's own. FHIR systems that don't know them read such an entry as repeating every week, and so do Medplum's React scheduling components for now. Saving hours with those components rewrites every entry and removes its week selection.

{{< /warning >}}

## Service Level Availability

### Service Types and HealthcareService

A [HealthcareService](/docs/api/fhir/resources/healthcareservice) gives a mechanism to define common scheduling parameters for an appointment type, which can then be used by multiple [Practitioner](/docs/api/fhir/resources/practitioner)'s [Schedules](/docs/api/fhir/resources/schedule). This allows you to define standard appointment durations, buffer times, and grid alignment settings once and apply them across multiple providers.

In Medplum scheduling, **one HealthcareService represents one bookable appointment type** (e.g. "Office Visit", "New Patient Visit", "Bariatric Surgery"). It is the place where the shared `SchedulingParameters` extension lives, so the same `duration`, buffers, and alignment apply everywhere the type is booked.

#### Coding a HealthcareService

A `HealthcareService` carries several `CodeableConcept` fields. The most relevant for scheduling is `type` (the specific appointment/service type that the `Schedule.serviceType` matches against). The full set:

| Field       | Meaning                                  | Conventional code system                                                                                                                  |
| ----------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `category`  | Broad category of service                | HL7 [`service-category`](https://hl7.org/fhir/R4/valueset-service-category.html)                                                          |
| `type`      | The specific service / appointment type  | HL7 [`service-type`](https://hl7.org/fhir/R4/valueset-service-type.html), or [SNOMED CT](https://www.snomed.org/) procedure codes         |
| `specialty` | Clinical specialties handled by the site | [SNOMED CT](https://www.snomed.org/) practice-setting codes ([c80-practice-codes](https://hl7.org/fhir/R4/valueset-c80-practice-codes.html)) |

These bindings are **example/preferred, not required** — FHIR does not force a particular terminology here. You can use a code from the HL7 `service-type` value set, a SNOMED CT code (as the surgical examples below do), or your own local system (as the `http://example.org/appointment-types` examples below do). What matters is that the same code/system you put on `HealthcareService.type` is what the `Schedule.serviceType` declares and what `$find` is queried with.

{{< note title="LOINC is not used here" >}}

LOINC codes describe observations, lab tests, and documents — not services. Use the HL7 `service-type`/`service-category` systems or SNOMED CT for a `HealthcareService`, not LOINC.

{{< /note >}}

For a `Schedule` to use the `HealthcareService`'s scheduling parameters, the `Schedule.serviceType` must include a reference to the HealthcareService in its extensions.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="healthcareServiceServiceLevel" >}}

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="scheduleServiceTypeLink" >}}

### Offering All Service Types

A `Schedule` that should be bookable for every `HealthcareService` does not have to list each one. Give its `serviceType` the code `all` from the `https://medplum.com/fhir/CodeSystem/scheduling-service-type` system instead, with no HealthcareService reference:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="scheduleAllServiceTypes" >}}

`$find` and `$reschedule` accept this Schedule for any active HealthcareService the caller can read, including ones created later. The proposed and booked `Appointment` still records the specific HealthcareService in its own `serviceType`; it never carries the `all` code.

This is always an explicit opt-in. A Schedule with an empty or missing `serviceType` offers nothing. The `all` code may sit alongside entries that reference specific services, which changes nothing: the Schedule already offers them.

To find these Schedules, search by token: `Schedule?service-type=https://medplum.com/fhir/CodeSystem/scheduling-service-type|all`. To find every Schedule that offers a particular service, combine that token with the service's own `type` codes in one comma-separated `service-type` parameter.

{{< warning title="The `all` code grants eligibility, not hours" >}}

It decides which services the Schedule accepts and nothing else. Hours resolve exactly as described under [Override Behavior](#override-behavior): the Schedule's `SchedulingParameters` for that service, then the HealthcareService's own, then the system default of always available.

A Schedule that offers all service types is therefore bookable around the clock for any HealthcareService that sets no `availableTime`, unless the Schedule carries its own `availability` for that service. Before using it, either set `availableTime` on every HealthcareService, or add a per-service `SchedulingParameters` override with `availability` to the Schedule for each service.

{{< /warning >}}

### Override Behavior

A [Practitioner](/docs/api/fhir/resources/practitioner)'s [Schedule](/docs/api/fhir/resources/schedule) can override individual scheduling parameters for a specific service type by adding a `SchedulingParameters` extension that references that service. **Only the fields explicitly set on the Schedule override the HealthcareService defaults** — all other fields are inherited.

This means you only need to specify what differs. For example, to restrict availability to Tuesday and Thursday mornings while keeping all other parameters (duration, buffers, alignment) from the HealthcareService:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="scheduleOverride" >}}

**Field-level inheritance**: When a Schedule has a `SchedulingParameters` extension for a service, each field is resolved independently using this priority order (highest to lowest):

1. The field value from the Schedule's `SchedulingParameters` extension for that service
2. The field value from the HealthcareService's `SchedulingParameters` extension
3. The system default (0 for buffers and offset; 60 minutes for alignment interval; 1 for slot capacity; always-available for availability)
4. Per-actor timezone information (via `Schedule.actor`; only for `timezone` attribute)

If a Schedule has **no** `SchedulingParameters` extension at all, all parameters are inherited from this chain.

### Blocking Time by Service Type

Here is an example of a [Slot](/docs/api/fhir/resources/slot) resource that blocks time for a specific service type.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="slotBlocking" >}}

- **With serviceType**: Blocks only that specific service
- **Without serviceType**: Blocks all services

## Overbooking

By default each time holds a single appointment: once a `busy` Slot covers it, `$find` stops offering that time and `$book` rejects it. Setting `slotCapacity` above 1 lets that many appointments occupy the same time concurrently. This supports:

- **Intentional double-booking** — offer the same slot to more than one patient to absorb expected no-shows.
- **Group visits** — a single session that seats several patients (e.g. a shared medical appointment).
- **Shared resources with multiple stations** — an infusion suite with several chairs or a lab bay with multiple stations, modeled as one `Schedule` whose capacity equals the number of stations.

`slotCapacity` may be set on the `HealthcareService` (applying to every Schedule that books the type) or on an individual `Schedule` (overriding the service for that actor).

{{< info title="Overbooking and buffers" >}}

Slots created to reserve time for `bufferBefore` or `bufferAfter` settings do not get `slotCapacity` applied to them. When combining these settings, the blocks created by the buffers would prevent a second appointment with the same settings from overbooking (as it could not overlay the buffer slots).

{{< /info >}}

<details>
<summary>Example: a Schedule that allows overbooking</summary>

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="overbookingSchedule" >}}

</details>

### How capacity is counted

Each booking carries the overlap tolerance it was made under — its resolved `slotCapacity`. A time admits a new booking only when the number of bookings already covering it stays below **both** the new booking's capacity **and** the tolerance of every booking already there. The **strictest** limit among the bookings sharing a time wins. Two consequences:

- **A `slotCapacity: 1` booking is exclusive.** Nothing may overlap it — not even a higher-capacity service booked afterward. This holds regardless of order: whichever booking is placed first, an incompatible one is rejected.
- **Overbooking only stacks among bookings that all permit it.** Two `slotCapacity: 2` bookings can share a time; a `slotCapacity: 2` and a `slotCapacity: 3` booking cap each other at 2 (the stricter of the two) while they overlap.
- **A Slot without explicit capacity is exclusive.** Unqualified slots are treated as though they have `slotCapacity: 1`.

`$find` keeps offering a time until it is full by this rule, and `$book` enforces the same limit atomically, so concurrent requests cannot push a time past capacity. `$book` automatically applies the extension tracking this capacity to Slot resources it creates.

When [booking across multiple Schedules at once](#example-3-location-specific-complex-surgical-scheduling), each Schedule's capacity applies independently: a time is offered only while **every** required Schedule still has room, so the Schedule with the least remaining capacity gates the result.

{{< warning title="Changing `slotCapacity` does not affect existing bookings" >}}

`slotCapacity` is resolved and stamped onto each Slot at the moment it is booked — the Slot carries its own capacity from then on. Raising or lowering `slotCapacity` on the `HealthcareService` or `Schedule` only changes the limit applied to *new* bookings; it does not retroactively change the capacity of Slots that were already booked under the old value.

{{< /warning >}}

## Timezone Resolution

### Timezone per Scheduling Parameters Entry

The `timezone` parameter allows you to specify different timezones for different service types within the same Schedule. This is useful when a provider needs to define availability in different timezones for different services (e.g., a doctor who provides cardiac surgery where they might travel to in one time zone and call center availability in another time zone).

**Fallback Logic:** If no time zone is specified in the `scheduling-parameters` extension, then the availability will be interpreted in the time zone defined on the Schedule's actor reference (Practitioner, Location, or Device). It looks for the FHIR sanctioned time zone extension:

{{< tip title="Adding a Timezone to an Actor" >}}

There is no native timezone field on [`Practitioner`](/docs/api/fhir/resources/practitioner), [`Location`](/docs/api/fhir/resources/location), or [`Device`](/docs/api/fhir/resources/device), so you must add it via the FHIR timezone extension:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="actorTimezone" >}}

{{< /tip >}}

{{< warning title="Set `timezone` on the `Schedule`, not the `HealthcareService`" >}}

A visit type is usually offered by calendars in more than one place, and `timezone` says where a calendar's
hours are kept, so it belongs on the [`Schedule`](/docs/api/fhir/resources/schedule) or on its actor. Setting
it on a `HealthcareService` applies one place's clock to every calendar offering that service, including
calendars in other time zones.

A value already stored on a `HealthcareService` stays in force, since resolution still reads it. To stop it
taking effect, remove it and set `timezone` on each `Schedule` instead.

{{< /warning >}}

**Timezone Resolution Order:**

1. If `timezone` is specified in the `scheduling-parameters` extension of a `Schedule` resource, use that time zone
2. If `timezone` is specified in the `scheduling-parameters` extension of a `HealthcareService` resource, use that time zone (supported, but not recommended; see above)
3. Otherwise, fall back to the time zone defined on the Schedule's actor reference (Practitioner, Location, or Device)

**Important Notes:**

- The time zone value should be an IANA time zone identifier (e.g., `America/New_York`, `America/Los_Angeles`, `America/Miami`)
- When `timezone` is specified, all Time values in the `availability` extension are interpreted in that time zone

Here is an example of a Schedule with multiple service types, each with its own time zone:

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="multiTimezoneSchedule" >}}

In this example:

- Cardiac surgery availability is defined in `America/Los_Angeles` time zone (Mon-Wed 11am-3pm America/Los Angeles)
- Call Center availability is defined in `America/New_York` time zone (Mon-Wed 9am-5pm Eastern)
- Each service type's availability times are interpreted independently based on their respective timezones

## Editing Availability in a React App

Rather than hand-authoring the [`availability` extension](#availability-extension), the [`@medplum/react-scheduling`](https://www.npmjs.com/package/@medplum/react-scheduling) library provides a `ScheduleAvailabilityEditor` component. It edits a Schedule's weekly `availability` override for a given visit service type, or, with the `schedule` prop omitted, the [service-level default](#service-level-availability) hours themselves. It implements the [override behavior](#override-behavior) described above through a single switch, and is used in the [Medplum Provider](https://github.com/medplum/medplum/tree/main/examples/medplum-provider) example app.

The helpers the component reads and writes the override through, `getEffectiveAvailability` and `setScheduleAvailability`, are exported from the same library. They are plain functions over FHIR resources, so a custom editor can use them without the component. `@medplum/core` holds the generic scheduling parameter helpers underneath them, one set per resource the extension sits on: `getScheduleSchedulingParameters`, `setScheduleSchedulingParameter`, and `clearScheduleSchedulingParameter` read and write a calendar's per-service overrides, `availability` included, while `getHealthcareServiceSchedulingParameters` and its `set`/`clear` counterparts do the same for a service's own parameters.

See the [`ScheduleAvailabilityEditor` docs in Storybook](https://storybook.medplum.com/?path=/docs/medplum-scheduleavailabilityeditor--docs) for interactive examples, the behavior in detail, and the full component and utility API.

## Examples

### Example 1: Simple Primary Care Office with Appointment Type Defaults

This example shows how to define availability for a simple primary care office where Practitioner's Schedules inherit default scheduling parameters from an HealthcareService.

<details>
<summary>HealthcareService: Office Visit Defaults</summary>

This HealthcareService defines default scheduling parameters for a 30-minute office visit with 5-minute buffers and 15-minute alignment intervals.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="officeVisitService" >}}

</details>

<details>
<summary>Schedule: Practitioner's Schedule without Overrides</summary>

This Schedule shows Dr. Johnson's availability (Mon-Fri 9am-5pm) that inherits all default parameters from the HealthcareService without any service-specific overrides.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="drJohnsonSchedule" >}}

</details>

**Result**: Dr. Johnson's schedule inherits all the default parameters from the HealthcareService for an office visit:

- $find called with `service-type=office-visit`: For office visits, available to start every 15 minutes (:00, :15, :30, :45) with 5-minute buffers **[from HealthcareService]**

```mermaid
%%{init: {'flowchart': {'useMaxWidth': false}}}%%
graph TD
    A[HealthcareService<br/><i>Office Visit Defaults</i>] -.-> B[Schedule<br/><i>Dr. Johnson's Schedule</i>]
    C[Practitioner<br/><i>Dr. Sarah Johnson</i>] --> B

    B --> D[Slot<br/><i>status: busy</i>]

    subgraph "Booking"
        D --> E[Appointment<br/><i>status: booked</i>]
    end

    style A fill:#e1f5fe
    style B fill:#f3e5f5
    style C fill:#fce4ec
    style D fill:#fff3e0
    style E fill:#e8f5e8
```

### Example 2: Multi-Service Provider with Multiple Appointment Types and Overrides

A provider who offers different appointment types with varying availability and constraints. Overrides the default scheduling parameters for new patient visits.

<details>
<summary>HealthcareService: New Patient Visit</summary>

This HealthcareService defines a 60-minute new patient visit with 15-minute buffers and 30-minute alignment intervals.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="newPatientService" >}}

</details>

<details>
<summary>HealthcareService: Follow-up Visit</summary>

This HealthcareService defines a 20-minute follow-up visit with 5-minute buffers and 10-minute alignment intervals for more frequent scheduling.

It defines default availability of Monday-Friday, 9am-5pm.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="followUpService" >}}

</details>

<details>
<summary>Schedule: Multi-Service with Overrides</summary>

This schedule declares in its `serviceType` array that it can be booked for New Patient visits and Follow-Up visits.

This Schedule uses the shared availability from the "Follow-Up" service (Mon-Fri 9am-5pm). It overrides "New Patient Visit" appointment type to only be available on Tuesday and Thursday mornings (9am-1pm).

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="multiServiceSchedule" >}}

</details>

**Result**:

- **New patient visits (ie. `$find` with the "New patient visit" HealthcareService)**: Tue/Thu 9am-1pm only, 60 minutes, can start every 30 minutes, 15-min buffers
- **Follow-ups (ie. `$find` called with the "Follow-up visit" HealthcareService)**: Mon-Fri 9am-5pm, 20 minutes, can start every 10 minutes, 5-min buffers

```mermaid
%%{init: {'flowchart': {'useMaxWidth': false}}}%%
graph TD
    A1[HealthcareService<br/><i>New Patient Visit</i>] -. overridden on<br/>Schedule .-> B[Schedule<br/><i>Dr. Chen's Schedule</i>]
    A2[HealthcareService<br/><i>Follow-up Visit</i>] -.-> B
    C[Practitioner<br/><i>Dr. Chen</i>] --> B

    B --> D1[Slot<br/><i>status: busy</i><br/>new patient]

    subgraph "Booking"
        D1 --> E1[Appointment<br/><i>status: booked</i>]
    end

    style A1 fill:#e1f5fe
    style A2 fill:#e1f5fe
    style B fill:#f3e5f5
    style C fill:#fce4ec
    style D1 fill:#fff3e0
    style E1 fill:#e8f5e8
```

### Example 3: Location-Specific Complex Surgical Scheduling

A bariatric surgery requiring surgeon, OR room, and anesthesiologist coordination.

<details>
<summary>HealthcareService: Bariatric Surgery</summary>

This HealthcareService defines scheduling for a 120-minute surgical procedure with 45/30-minute buffers.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="bariatricService" >}}

</details>

<details>
<summary>Schedule: Surgeon Availability</summary>

This Schedule shows Dr. Martinez's availability for bariatric surgeries, limited to Tuesday and Thursday mornings (8am-4pm).

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="surgeonSchedule" >}}

</details>

<details>
<summary>Schedule: Operating Room Availability</summary>

This Schedule shows Operating Room 3's availability for surgical procedures, available weekdays 7am-7pm with extended 12-hour blocks.

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="operatingRoomSchedule" >}}

</details>

<details>
<summary>Schedule: Anesthesiologist Availability</summary>

This Schedule shows Dr. Kim's availability for surgical procedures, covering weekdays 7am-5pm (10-hour blocks).

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="anesthesiologistSchedule" >}}

</details>

**Result**: Query all three schedules for a common time, then call [`$book`](/docs/scheduling/appointment-book) with the proposed Appointment returned by [`$find`](/docs/scheduling/appointment-find), including its contained Slots. The operation rechecks availability and commits the Appointment and its Slots together using its own database transaction. This does not require the `transaction-bundles` feature. A batch of direct Appointment/Slot writes would not provide the same conflict checks or atomicity.

```mermaid
%%{init: {'flowchart': {'useMaxWidth': false}}}%%
graph TD
    A[HealthcareService<br/><i>Defaults for<br/>Bariatric Surgery</i>] -.-> B1[Schedule<br/><i>Operating Room 3's<br/>Schedule</i>]
    A -.-> B2[Schedule<br/><i>Surgeon Martinez's<br/>Schedule</i>]
    A -.-> B3[Schedule<br/><i>Anesthesiologist Kim's<br/>Schedule</i>]

    C1[Location<br/><i>Operating Room 3</i>] --> B1
    C2[Practitioner<br/><i>Surgeon Martinez</i>] --> B2
    C3[Practitioner<br/><i>Anesthesiologist Kim</i>] --> B3

    B1 --> D1[Slot<br/><i>status: busy</i>]
    B2 --> D2[Slot<br/><i>status: busy</i>]
    B3 --> D3[Slot<br/><i>status: busy</i>]

    subgraph "Appointment $book operation"
        D1 --> E1[Appointment 1<br/><i>status: booked</i>]
        D2 --> E1
        D3 --> E1
    end

    style A fill:#e1f5fe
    style B1 fill:#f3e5f5
    style B2 fill:#f3e5f5
    style B3 fill:#f3e5f5
    style C1 fill:#fff3e0
    style C2 fill:#fce4ec
    style C3 fill:#fce4ec
    style D1 fill:#fff3e0
    style D2 fill:#fff3e0
    style D3 fill:#fff3e0
    style E1 fill:#e8f5e8
```

### Example 4: Canonical Seed Bundle — One Service, Multiple Practitioners and Rooms

This is a complete, uploadable seed bundle for the common case of a single service (here, a "Surgical Procedure") that is bookable across multiple practitioners and rooms. It is the recommended starting point for configuring a multi-schedule setup.

It demonstrates the patterns from [Common Pitfalls](#common-pitfalls):

- **`type: transaction`** for linked-resource submission. On hosted Medplum, successful entries are not rolled back when another fails; see [Bundle processing semantics](/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions).
- **`urn:uuid` `fullUrl`s** so resources can cross-reference each other before they have server-assigned IDs.
- **`comment`, not `name`,** on each `Schedule`.
- **`Practitioner`/`Location` actors each carrying a timezone extension.**
- **`ifNoneExist`** on the `Organization` and `HealthcareService` so re-running the seed is idempotent for those resources.

Inspect every response entry before using the seed data. Only some entries have `ifNoneExist`; see [Bundle recovery guidance](/docs/fhir-datastore/fhir-batch-requests#performing-upserts) before repeating POST creates.

Each `Schedule` sets only its own `availability` and inherits `duration`, buffers, and alignment from the `HealthcareService`. Add more practitioners or rooms by duplicating the Practitioner/Location + Schedule pair.

{{< note >}}

The service code below uses a placeholder `http://example.org/appointment-types` system. Replace it with a real SNOMED CT or CPT code before using this in production.

{{< /note >}}

{{< code-example file="packages/examples/src/scheduling/defining-availability.ts" language="ts" blocks="seedBundle" >}}

## Location Modeling

### Location Hierarchy Pattern

```
Organization (Surgery Center)
  └─ Location (Building) [mode=kind]
       ├─ Location (Operating Rooms) [mode=kind, type=OR]
       │    ├─ Location (OR-1) [mode=instance]
       │    ├─ Location (OR-2) [mode=instance]
       │    └─ Location (OR-3) [mode=instance]
       └─ Location (Recovery Rooms) [mode=kind, type=RR]
            ├─ Location (Recovery-A) [mode=instance]
            └─ Location (Recovery-B) [mode=instance]
```

### Specific vs. "Any Available" Room

**Specific room required:**

- Query `Schedule?actor=Location/or-3`

**Any OR room acceptable:**

- Query: `Schedule?actor:Location.partof:Location.type=OR`

```mermaid
%%{init: {'flowchart': {'useMaxWidth': false}}}%%
graph TD
    A[Location<br/><i>Operating Rooms</i><br/>mode=kind, type=OR] --> B1[Location<br/><i>OR-1</i><br/>mode=instance]
    A --> B2[Location<br/><i>OR-2</i><br/>mode=instance]
    A --> B3[Location<br/><i>OR-3</i><br/>mode=instance]

    B1 --> C1[Schedule<br/><i>OR-1 Schedule</i>]
    B2 --> C2[Schedule<br/><i>OR-2 Schedule</i>]
    B3 --> C3[Schedule<br/><i>OR-3 Schedule</i>]
```

## Best Practices

#### 1. Set Defaults on HealthcareService, Override Only What Differs on Schedule

Define `duration`, buffers, and alignment once on the HealthcareService. Only add a `SchedulingParameters` extension to a Schedule when that actor's availability or parameters differ from the service defaults. Omit any field that should be inherited.

#### 2. Minimize Pre-Generated Slots

Only create Slot resources for:

- Booked appointments (status: busy)
- Blocked time (status: busy-unavailable)

Let `$find` calculate available windows dynamically.

## Common Pitfalls

A few constraints trip people up most often when configuring availability:

- **`Schedule` has no `name` element** in FHIR R4. Use `comment` for a human-readable label — sending `name` fails validation with `Invalid additional property "name"`. See [The Schedule Resource](#the-schedule-resource).
- **A Schedule's parameters override, they don't merge.** Setting `availability` on a Schedule fully replaces the service's `availableTime` rather than narrowing it. See [Override Behavior](#override-behavior).
- **To book across multiple schedules at once**, `duration`, `alignmentInterval`, `alignmentOffset`, and `alignmentTimezone` must match across them. Prefer setting these only on the `HealthcareService`.
- **Offering all service types does not set hours.** A Schedule carrying the `all` code is bookable around the clock for any service that has no `availableTime` of its own. See [Offering All Service Types](#offering-all-service-types).

## Beta Status

The Scheduling API is under active development. This [beta](/docs/compliance/alpha-beta) release of the scheduling API is expected to gain additional capabilities.

- `bookingLimit` - An upcoming scheduling parameter that will allow you to express how often a given service type may be added to a schedule. This is not yet implemented.
- Editing availability on a calendar view, by dragging hours across days rather than picking times, is a possible future enhancement to the example app. The `ScheduleAvailabilityEditor` component covers this today with time pickers.

Major changes to these APIs during the beta period are tracked in the [beta changelog](/docs/scheduling/beta-changelog).

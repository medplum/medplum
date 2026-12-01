<h1 align="center">Medplum Sandata EVV Demo</h1>
<p align="center">Clock a caregiver in and out of a home care visit, submit it to a stand-in for Sandata's EVV aggregator, and see what was sent and what came back.</p>

## Overview

Home care agencies that bill Medicaid must record Electronic Visit Verification (EVV) data for every visit and send it to the state's aggregator, often [Sandata](https://www.sandata.com/). This app shows the whole loop with the [Sandata EVV example Bots](../medplum-demo-bots/src/sandata-evv/README.md), using their **playground**: a built-in stand-in for Sandata, so no Sandata credentials are needed.

- **Clock in / out**: a caregiver starts and finishes a visit. The app records it with the [home care visit model](https://www.medplum.com/docs/scheduling/home-care-visits): an `Encounter`, and a `Location` for each clock event with its position. Choose the device's GPS, a **sample location** (for laptops, which often can't get a GPS fix; never do this in a real EVV app), or no GPS. Clocking out runs the Send Bot.
- **Visits**: every finished visit with its Sandata status.
- **Visit page**:
  - The six EVV data elements.
  - The submission's status per record (caregiver, patient, visit), with **Submit**, **Check**, and **Resend**.
  - A **supervisor correction** form.
  - The exact JSON sent to Sandata and what Sandata said.

The demo uses the Bots' **Missouri** configuration: 8-digit DCN and FCSR identifiers, a required date of birth, and Missouri's error codes.

### Code

| File                                                                       | What it does                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [src/evv.ts](./src/evv.ts)                                                 | Demo data, clocking in and out, corrections, and running the Bots              |
| [src/pages/ClockPage.tsx](./src/pages/ClockPage.tsx)                       | Load demo data, clock in, clock out                                            |
| [src/pages/VisitsPage.tsx](./src/pages/VisitsPage.tsx)                     | Finished visits and their Sandata status                                       |
| [src/pages/VisitPage.tsx](./src/pages/VisitPage.tsx)                       | EVV elements, submission status and actions, corrections, and request/response |
| [src/components/SubmissionBadge.tsx](./src/components/SubmissionBadge.tsx) | Status badge                                                                   |

## Getting Started

You need a Medplum project with the `bots` feature enabled, and to be a project admin (to create Bots and secrets). In this repository, install dependencies and build the Medplum packages once, from the repository root:

```bash
npm ci
npm run build
```

### 1. Deploy the two Bots

Build them, then create each one in your project with the Medplum CLI (`bot create` uploads and deploys it):

```bash
cd examples/medplum-demo-bots
npm run build
npx medplum login
npx medplum bot create submit-visit-to-sandata <project-id> src/sandata-evv/submit-visit-to-sandata.ts dist/sandata-evv/submit-visit-to-sandata.js --no-write-config
npx medplum bot create check-sandata-submissions <project-id> src/sandata-evv/check-sandata-submissions.ts dist/sandata-evv/check-sandata-submissions.js --no-write-config
```

For a local Medplum server, add `--base-url http://localhost:8103/` to the CLI commands. The app finds the Bots by these exact names; to use others, change `MEDPLUM_SANDATA_SEND_BOT_NAME` and `MEDPLUM_SANDATA_CHECK_BOT_NAME` in `.env`.

### 2. Add project secrets

In the Medplum app, open **Project Admin** → **Secrets** and add:

| Secret                             | Value        | Why                                                                               |
| ---------------------------------- | ------------ | --------------------------------------------------------------------------------- |
| `SANDATA_BASE_URL`                 | `playground` | Use the built-in stand-in for Sandata                                             |
| `SANDATA_CONFIG`                   | `missouri`   | Missouri's identifiers, required fields, and codes                                |
| `SANDATA_PLAYGROUND_DELAY_SECONDS` | `20`         | Optional: Sandata "processes" for 20 seconds, so you can see **Check** do its job |

### 3. Run the app

```bash
cd examples/medplum-sandata-evv-demo
cp .env.defaults .env
npm run dev
```

The app runs on `http://localhost:3000` and connects to `https://api.medplum.com/` by default. For a local Medplum server, set `MEDPLUM_BASE_URL=http://localhost:8103/` in `.env`. Sign in, then click **Load demo data**. Wait at least a few seconds between clocking in and out: Sandata rejects a visit that ends in the same second it starts.

## Things to Try

| Do this                                                                   | What happens                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clock **Ruth Alvarez** in and out with **Alice Moreno** (sample location) | **Accepted**. On the visit page, see the DCN padded to `01234567` and Missouri's `ClientBirthDate` in what was sent                                                                                                           |
| Same, with `SANDATA_PLAYGROUND_DELAY_SECONDS` set                         | **Waiting for Sandata**. After the delay, **Check**: the patient and caregiver are accepted and the visit is sent. After another delay, **Check** again: the visit is accepted                                                |
| Clock **June Park** in and out                                            | **Missing data**: Missouri requires a date of birth, so nothing is sent. Add one to the Patient, then **Resend**                                                                                                              |
| Clock **Walter Okafor** in and out                                        | **Rejected**: `-1021 Client_ID Not Found` on the patient record, so the visit isn't sent. In Missouri this can mean the state's member file hasn't loaded the client yet; a production integration would retry after 24 hours |
| Use caregiver **Ben Lee**                                                 | **Rejected**: `-1031 Worker_ID Not Found` on the visit                                                                                                                                                                        |
| Choose **No GPS**, clock in and out                                       | **Missing data**: manual calls need a reason. Enter one in **Supervisor correction** and **Save and send**                                                                                                                    |
| On an accepted visit, change the end time with a reason                   | Resent as an update: adjusted times and VisitChanges with your reason. The patient and caregiver are resent too (a production integration would send only what changed), so with a delay set it takes two **Check**s          |
| **Resend** a rejected visit without fixing anything                       | It's rejected again: Resend sends the visit as it is now                                                                                                                                                                      |

Every visit's submission is tracked on a `Task` (code `sandata-evv-submission`). Open it in the Medplum app to see everything the Bots record.

## How This Differs from Production

- **Sandata.** Set `SANDATA_BASE_URL` to Sandata's UAT URL and add the credentials Sandata issues (`SANDATA_USERNAME`, `SANDATA_PASSWORD`, `SANDATA_ACCOUNT`).
- **Triggering.** The app runs the Send Bot when a caregiver clocks out. In production, a Subscription on finished visits runs it.
- **Checking.** The **Check** button stands in for the Check Bot running on a schedule. Sandata never calls back, so production runs it every 5 to 15 minutes.

See [Running in Production](../medplum-demo-bots/src/sandata-evv/README.md#running-in-production).

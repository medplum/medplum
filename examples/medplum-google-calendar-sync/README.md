# Medplum Google Calendar Sync

This example syncs a practitioner's Medplum schedule with their primary Google Calendar.

## Overview

The Google Calendar sync allows you to:

- Show each booked Appointment and each blocked time on a practitioner's Schedule as an event in their Google Calendar, and update or remove it when it changes in Medplum
- Block time on a practitioner's Schedules for each Busy event in their Google Calendar
- Keep patient details out of Google by default, or let practitioners show patient initials or full details
- Repair missed changes in both directions every hour

The sync never creates or changes an Appointment from Google, never adds a patient as an attendee, and never copies a Google title, description or guest list into Medplum.

This example has no user interface. Your application runs Google's sign-in and calls the [FHIR operations](#fhir-operations) below. See [Limitations](#limitations) before you rely on it.

## Prerequisites

Before you begin, make sure you have:

- A Medplum project linked to the Google Calendar Bots project, with the `bots` and `cron` features enabled. On Medplum hosted, Medplum support links it for you. To host the Bots yourself, see [Deploying the Bots](#deploying-the-bots).
- Project admin access to your Medplum project
- A Google Cloud project used only for this integration
- The [Medplum CLI](https://www.medplum.com/docs/cli)

## Google Cloud: OAuth Client

In the [Google Cloud console](https://console.cloud.google.com/), in your Google Cloud project:

1. Enable the **Google Calendar API**.
2. Configure the OAuth consent screen. Choose **Internal** if every practitioner has an account in your Google Workspace. Otherwise choose **External**; while its publishing status is Testing, add each Google account that will connect as a test user, and Google expires each connection after seven days.
3. Add these scopes: `openid`, `email`, `https://www.googleapis.com/auth/calendar.events.owned` and `https://www.googleapis.com/auth/calendar.calendars.readonly`.
4. Create an OAuth client of type **Web application**. Add your application's callback URL, for example `https://app.example.com/oauth/google/callback`, as an authorized redirect URI.
5. Save the client ID and client secret.

Keep this Google Cloud project for this integration alone. Disconnecting a practitioner revokes the access their Google account granted to every OAuth client in the Google Cloud project.

## Setup Steps

### 1. Project Secrets

In the [Medplum App](https://app.medplum.com), open your project's admin page and the **Secrets** tab, and add these secrets:

| Secret Name                           | Description                                                   | Required |
| ------------------------------------- | ------------------------------------------------------------- | -------- |
| `GOOGLE_CALENDAR_CLIENT_ID`           | Google OAuth client ID                                        | Yes      |
| `GOOGLE_CALENDAR_CLIENT_SECRET`       | Google OAuth client secret                                    | Yes      |
| `GOOGLE_CALENDAR_ALLOW_EVENT_DETAILS` | `true` lets practitioners choose `initials` or `full`         | No       |
| `GOOGLE_CALENDAR_APPOINTMENT_URL`     | Link added to each Appointment's event; `{id}` becomes its ID | No       |

Patient initials or a name next to an appointment time are protected health information. Set `GOOGLE_CALENDAR_ALLOW_EVENT_DETAILS` to `true` only for Google Workspace accounts covered by a business associate agreement. Every practitioner stays on `busy-only` until they choose another level. Without `GOOGLE_CALENDAR_APPOINTMENT_URL`, events carry no link.

To turn details off, set `GOOGLE_CALENDAR_ALLOW_EVENT_DETAILS` to `false` rather than deleting it. Bot runs that pick up `false` write Busy events. Existing events are updated by the next successful repair; repairs are scheduled hourly. To turn details on for the first time, set it to `true` and run the installer.

The installer adds `GOOGLE_CALENDAR_WEBHOOK_URL` itself. Don't set it.

### 2. Bot Installation

Log in to your project as a project admin and run the installer:

```bash
npx medplum login
npx medplum post 'Project/$google-calendar-install' '{"resourceType":"Parameters"}'
```

The installer creates the Bot memberships, four AccessPolicies for the Bots, four Subscriptions and two Crons in your project. Run it again each time you change a secret.

### 3. Practitioner Access Policy

Practitioners call the operations themselves. Add these entries to the AccessPolicy your practitioners use. The installer's response lists the same entries.

```json
[
  {
    "resourceType": "Basic",
    "criteria": "Basic?code=https://www.medplum.com/integrations/google-calendar|calendar-public-status&subject=%profile",
    "interaction": ["read", "search"]
  },
  {
    "resourceType": "Basic",
    "criteria": "Basic?code=https://www.medplum.com/integrations/google-calendar|calendar-settings",
    "readonly": true
  },
  { "resourceType": "OperationDefinition", "readonly": true },
  {
    "resourceType": "Bot",
    "criteria": "Bot?identifier=https://www.medplum.com/bots|google-calendar-connect-bot,https://www.medplum.com/bots|google-calendar-status-bot,https://www.medplum.com/bots|google-calendar-settings-bot,https://www.medplum.com/bots|google-calendar-disconnect-bot",
    "readonly": true
  }
]
```

> **Important:** Each practitioner's Google refresh token is stored in a `Basic` resource, and AccessPolicy is its only protection. The default Practitioner policy allows every resource type, so a practitioner on it can read every stored token. Use a policy that lists resource types, without `*` or any other `Basic` entry. Project admins can always read the tokens.

### 4. Connecting a Practitioner

Each practitioner connects their own Google account; two practitioners cannot share one. The practitioner needs an active Schedule for Google Busy time to block.

Your application does the following as the logged-in practitioner:

1. Reads `clientId` from `$google-calendar-status`.
2. Sends the practitioner to `https://accounts.google.com/o/oauth2/v2/auth` with that client ID, your callback URL, the four scopes, PKCE, a random `state`, `access_type=offline` and `prompt=consent`. Google returns a refresh token only when it shows the consent screen.
3. On the callback, checks that `state` matches, then posts the authorization code to `$google-calendar-connect`. `redirectUri` must be the same callback URL:

```ts
await medplum.post(medplum.fhirUrl('Practitioner', '$google-calendar-connect'), {
  resourceType: 'Parameters',
  parameter: [
    { name: 'code', valueString: codeFromGoogle },
    { name: 'codeVerifier', valueString: pkceVerifier },
    { name: 'redirectUri', valueString: 'https://app.example.com/oauth/google/callback' },
  ],
});
```

The first sync starts as soon as the connection is saved.

## FHIR Operations

Every operation is a `POST` that takes a FHIR `Parameters` resource. The practitioner is always the logged-in user. `src/common/contracts.ts` defines every input and output.

| Operation                                        | Inputs                                                             | Result                                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /Project/$google-calendar-install`         | None                                                               | AccessPolicy entries for practitioners                                                                                                                                                                                                                                  |
| `POST /Practitioner/$google-calendar-connect`    | `code`, `codeVerifier`, `redirectUri`; optional `eventDetailLevel` | Connection summary. Starts the first sync.                                                                                                                                                                                                                              |
| `POST /Practitioner/$google-calendar-status`     | None                                                               | Connection status and Google client ID                                                                                                                                                                                                                                  |
| `POST /Practitioner/$google-calendar-settings`   | `eventDetailLevel`                                                 | Connection summary. Starts an update of all events. Fails while a sync is running; retry after a few minutes.                                                                                                                                                           |
| `POST /Practitioner/$google-calendar-disconnect` | Optional `forgetRevoked`                                           | Starts removal of events, Slots and the stored token, and revokes the access the Google account granted to every OAuth client in the Google Cloud project. If Google access was revoked, cleanup waits until `forgetRevoked` is `true`, and the Google events may stay. |

Pass `eventDetailLevel` as a `valueString`: `busy-only`, `initials` or `full`.

```json
{ "resourceType": "Parameters", "parameter": [{ "name": "eventDetailLevel", "valueString": "initials" }] }
```

`$google-calendar-status` returns these parameters, among others:

| Parameter                           | Meaning                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connected`                         | The practitioner has a connection                                                                                                                                                                     |
| `status`                            | `active`, `reauth-required` or `disconnecting`. On `reauth-required`, the practitioner must connect again.                                                                                            |
| `email`                             | The connected Google account                                                                                                                                                                          |
| `detailsAllowed`                    | The project lets practitioners choose `initials` or `full`                                                                                                                                            |
| `stale`, `staleReason`              | The last import, outbound repair or disconnect cleanup failed, or the import is overdue or has not run; `watch-unavailable` means Google notifications could not be registered and imports run hourly |
| `inboundPending`, `outboundPending` | Queued work is unfinished                                                                                                                                                                             |
| `privacyCleanupPending`             | A lowered detail level is not yet applied to every event                                                                                                                                              |

## Bots

| Bot identifier                   | Purpose                                             |
| -------------------------------- | --------------------------------------------------- |
| `install-google-calendar`        | Installs the integration in a project               |
| `google-calendar-connect-bot`    | Exchanges the OAuth code and stores the credential  |
| `google-calendar-status-bot`     | Returns connection status                           |
| `google-calendar-settings-bot`   | Changes a practitioner's detail level               |
| `google-calendar-disconnect-bot` | Starts disconnect cleanup                           |
| `google-calendar-sync-bot`       | Sends changes to Google; runs on the Crons          |
| `google-calendar-import-bot`     | Imports Google Busy events; cleans up on disconnect |
| `google-calendar-webhook-bot`    | Receives Google's change notifications              |

The first five implement the FHIR operations. The last three run in the background.

An Appointment is sent to Google while it is booked, arrived, checked in, fulfilled or a no-show. A blocked time is a `busy-unavailable` Slot with no service type. The sync skips all-day, Free, cancelled and declined Google events, and creates one Slot for each occurrence of a recurring event.

## Testing

Check a real calendar with a test practitioner and a test Google account:

1. Connect the practitioner, and wait for `$google-calendar-status` to report `lastSuccessfulInbound`.
2. Book an Appointment for the practitioner. An event titled "Appointment" appears in Google. Move it to another time; the event moves. Cancel it; the event disappears.
3. Create a timed Busy event in Google. A `busy-unavailable` Slot appears on the Schedule. Delete the event; the Slot disappears.
4. With event details allowed, book a future Appointment with a test patient and set the level to `full` with `$google-calendar-settings`. The patient's name appears in the event title. Set the level back to `busy-only` and wait for `privacyCleanupPending` to be false; the title is "Appointment" again.
5. Create another Busy event in Google and wait for its Slot. Call `$google-calendar-disconnect`, then poll `$google-calendar-status` until `connected` is false. The Appointment's event and the imported Slot are gone.
6. Check that the hourly Cron has run. The install response gives its minute; look for a successful AuditEvent at that minute whose entity is the Cron with identifier `reconcile-cron`. The Cron with identifier `work-cron` runs the same Bot every minute.

## Limitations

- Untested: Google Workspace Internal consent, Google quota limits, recurrence exceptions.
- The refresh token is stored unencrypted in a `Basic` resource. AccessPolicy is its only protection: a project admin, or a user whose policy grants `Basic`, can read it.
- An outbound repair stops taking on new events after about seven minutes, and the minute Cron starts an unfinished repair again from the beginning. A calendar too large for one repair never completes it.
- A practitioner taken off an Appointment keeps its Google event until the hourly repair.
- Discovery and import cover the next 90 days. A change to an Appointment or block outside that window is still sent to Google when it happens.
- Any user who can write Slots can change an imported Slot.
- The integration sends no notifications. Read `$google-calendar-status`, or subscribe to the status record, to know when a practitioner must reconnect.
- Disconnect deletes the imported Slots, so those times become bookable.

## Development

### Building and Testing

Run every command from the root of the Medplum repository.

```bash
npm ci
npx turbo run build test --filter=medplum-google-calendar-sync
```

The unit tests mock Google.

### Deploying the Bots

The Bots live in one project that other projects link to. To deploy them to your own Bots project:

1. Copy `.env.example` to `.env`, and set `PROJECT_ID` to the Bots project and `MEDPLUM_PROFILE` to a CLI profile that is a project admin there.
2. Deploy the Bots and OperationDefinitions. Deploy stops if the login's project is not `PROJECT_ID`.

   ```bash
   medplum --profile gcal-bots login
   npm run deploy --workspace=medplum-google-calendar-sync -- --cli
   ```

3. Ask a super admin to [link the projects](https://www.medplum.com/docs/access/projects#setting-up-a-shared-project): set `exportedResourceType` to `["Bot", "OperationDefinition"]` on the Bots project, and add the Bots project to the other project's `link`. Both projects need the `bots` feature.

To try the example in a single project, deploy to that project and skip step 3.

### Connecting Without an Application

To connect a practitioner from the command line, use a Desktop app OAuth client as the project's `GOOGLE_CALENDAR_CLIENT_ID` and `GOOGLE_CALENDAR_CLIENT_SECRET`. Log in as the practitioner and choose your project, set `PROJECT_ID` in `.env` to that project and `MEDPLUM_PROFILE` to that login's profile, then run:

```bash
medplum --profile gcal-practitioner login
npm run connect-local --workspace=medplum-google-calendar-sync
```

## Learn More

- [Bot Code Organization](https://www.medplum.com/docs/bots/bot-code-organization)
- [Custom FHIR Operations](https://www.medplum.com/docs/bots/custom-fhir-operations)
- [Bot Secrets](https://www.medplum.com/docs/bots/bot-secrets)
- [Access Policies](https://www.medplum.com/docs/access/access-policies)
- [Linked Projects](https://www.medplum.com/docs/access/projects#setting-up-a-shared-project)

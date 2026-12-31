---
id: index
title: Subscriptions
docs_tags:
  - subscription
---

{{< tip title="Choose a notification destination" >}}

Start with a Medplum Bot to handle FHIR event notifications. Use [Running Server Side Code: Bots and Subscriptions](/docs/decision-guides/running-server-side-code#decision-2-where-should-this-subscription-send-notifications) to choose the destination and matching resource changes for each Subscription, then follow [Implementing FHIR Event Notifications](/docs/subscriptions/fhir-event-notifications) for setup.

{{< /tip >}}

Subscriptions are event-driven notifications, like webhooks, and are commonly used for integrations and automations. Medplum supports subscribing to changes on FHIR resources. There is a description [FHIR Subscriptions](https://www.hl7.org/fhir/subscription.html) on HL7.org that describes the functionality in detail.

- [Subscriptions](https://app.medplum.com/Subscription) can be created and updated on the [Medplum App](/docs/app)
- Subscriptions are commonly used with [bots](/docs/bots/bot-for-questionnaire-response) and [questionnaires](/docs/questionnaires) to enable complex workflows.
- [AuditEvents](https://app.medplum.com/AuditEvent) can be used to see a history of Subscription triggers and are useful in troubleshooting.
- [Subscription features and fixes](https://github.com/medplum/medplum/pulls?q=is%3Apr+label%3Asubscriptions) can be seen in detail on Github.

{{< warning title="Limit of 1,000 persisted active Subscriptions per project" >}}

When a resource changes, the server loads at most 1,000 persisted active Subscriptions in the project. Cached WebSocket listeners are added separately; this is not a combined limit on all listeners.

{{< /warning >}}

## Planning Automations

Before using Subscriptions for intake, messaging, work queues, or migration side effects, decide:

- **Scale and triggers:** Keep persisted subscriptions within the project limit and scope their criteria to the required resources and events. Use [create/update and transition criteria](/docs/subscriptions/subscription-extensions) to avoid processing unrelated edits.
- **Tenant scope and execution identity:** A Subscription with `meta.accounts` only matches resources sharing at least one account, even when its search criteria match. Verify inherited account assignments as described in [Publish and Subscribe](/docs/subscriptions/publish-and-subscribe). A Bot normally uses its own membership; select [Run as User](/docs/bots/bot-run-as-user) deliberately. Do not assume the subscription author's policy defines the Bot's permissions.
- **Idempotency:** Use stable identifiers and conditional writes for generated resources. Track external deliveries separately so replaying an event does not duplicate a message, order, or payment.
- **Failure recovery:** Assign an owner for detecting and recovering failed work. Both external HTTP endpoints and Bot endpoints support a [configurable retry policy](/docs/subscriptions/subscription-extensions#retry-policy) via `subscription-max-attempts`. External HTTP endpoints retry 4 times by default; Bots run once by default unless `subscription-max-attempts` is set (errors thrown before the Bot is invoked may still retry). Test recovery for the endpoint type you use.

## Subscriptions and Access Policies

What a `rest-hook` Subscription delivers depends on the resource type, for both external HTTP endpoints and Bot endpoints:

- **[Project administration resources](/docs/access/admin#project-admin) and `ClientApplication`:** The notification contains only what the Subscription's author can read through the API. These types are `AccessPolicy`, `ClientApplication`, `Cron`, `Package`, `PackageInstallation`, `PackageRelease`, `Project`, `ProjectMembership`, `User`, and `UserSecurityRequest`. If the author cannot read the resource, nothing is sent. Fields hidden from the author are removed.
- **All other resources:** The `criteria` decide what is delivered. The author's [AccessPolicy](/docs/access/access-policies) is not applied, so give permission to create or update Subscriptions only to trusted users and clients.

The author is the last user or client to write the Subscription, or the user it was written [on behalf of](/docs/auth/on-behalf-of). Access is checked at each delivery, so a Subscription on these types stops delivering when its author loses access, for example when their `ProjectMembership` is deactivated or removed. To restore it, have an active project admin save the Subscription again. A Subscription last written by the server itself, such as by [`$set-accounts`](/docs/api/fhir/operations/set-accounts), delivers what a project admin can read.

WebSocket Subscriptions apply the subscriber's AccessPolicy to every resource type. See [WebSocket Subscriptions](/docs/access/access-policies#websocket-subscriptions-usesubscription-hook) for the policy they need. [Server-scoped Subscriptions](/docs/subscriptions/server-scoped-subscriptions) are not limited by an AccessPolicy.

**Additional Documentation**

- Use the [subscription](/docs/tags/subscription) tag to quickly find all documentation related to Subscriptions
- [Resending Webhooks](/docs/api/fhir/operations/resend) describes the `$resend` operation for manually triggering webhooks
- [Subscription Extensions](/docs/subscriptions/subscription-extensions) describes advanced subscription features that allow more fine-grained control and security
- [WebSocket Subscriptions](/docs/react/use-subscription) describes WebSocket subscriptions and usage of them via the React `useSubscription` hook
- [Server-Scoped Subscriptions](/docs/subscriptions/server-scoped-subscriptions) describes the self-hosted feature that lets a super admin create a single Subscription that fires across every project on the server

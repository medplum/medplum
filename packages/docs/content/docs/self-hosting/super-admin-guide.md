---
id: super-admin-guide
title: Super Admin Guide
weight: 710
---

When self-hosting a Medplum server, you will have access to a "Super Admin" project. When you sign in as a member of the "Super Admin" project, you will have access to very powerful super admin privileges.

{{< danger >}}

Super admin features can cause unrepairable damage. Proceed with caution. With great power comes great responsibility!

{{< /danger >}}

## Protected Resources

Medplum uses custom FHIR resource types to manage user accounts and project administration. While these are not official FHIR resources, Medplum uses the same FHIR semantics: the same RESTful operations, same search capabilities, `StructureDefinition` resources, `SearchParameter` resources, etc.

The most important custom resource types are:

- `User` - represents a user account capable of logging into the system
- `Project` - represents a project which contains other resources
- `ProjectMembership` - link between a `User` and a `Project` which also defines `AccessPolicy` and `UserConfiguration`
- `Login` - an authentication event and session state
- `IdentityProvider` - server-scoped external identity provider configuration

## Server Maintenance

From time to time, you may need to perform system level maintenance. The Medplum app has a special "Super Admin" page to make it easier to perform these tasks. You can find the "Super Admin" page at `/admin/super`.

{{< note >}}

In the future, we hope that most of this maintenance will be 100% automatic and behind the scenes. For now, it is important that you understand this maintenance for system health.

{{< /note >}}

### Rebuild Resources

After an upgrade, rebuild the definitions that changed. For example, to validate resources against the AI Transparency profiles, choose **Rebuild StructureDefinitions**. Choose **Rebuild ValueSets** if you also need the new codes for terminology operations such as `$lookup` or `$expand`.

Before rebuilding, check for `StructureDefinition` resources with the same canonical URL in your project or a linked project. Medplum sorts matching profiles by version and date. To select a particular version, append `|{version}` to the URL in `meta.profile`. If two profiles have the same URL and version but different definitions, resolve the conflict before rebuilding.

**Before rebuilding value sets**, make sure you can restore any codes you imported into base R4 code systems. The rebuild replaces all base R4 value sets and code systems and can remove those imports. Reimport the codes after the rebuild.

If sharding is disabled, use the buttons on the Super Admin page. If sharding is enabled, the buttons omit the required shard ID. Instead, send an authenticated super admin request for each affected shard with the headers `Prefer: respond-async` and `Content-Type: application/json` and the body `{ "shardId": "<id>" }`.

| Super Admin button           | API request                              |
| ---------------------------- | ---------------------------------------- |
| Rebuild StructureDefinitions | `POST /admin/super/structuredefinitions` |
| Rebuild SearchParameters     | `POST /admin/super/searchparameters`     |
| Rebuild ValueSets            | `POST /admin/super/valuesets`            |

The Medplum app requests `StructureDefinition` resources to generate search filters and the Details and Edit pages. Choose **Rebuild StructureDefinitions** if the app still shows the old fields after an upgrade.

Choose **Rebuild SearchParameters** to update the `SearchParameter` resources available to clients. To make a new search parameter match existing resources, [reindex the affected resource types](#reindex-resources).

### Reindex Resources

From time to time, Medplum makes changes to the underlying search indexing logic. This usually happens when adding support for new FHIR search capabilities. Resource indexes are updated automatically on every `create` or `update` operation. Use the "Reindex Resources" button to reindex existing resources.

### Rebuild Compartments

From time to time, Medplum makes changes to the underlying compartment logic. This can happen when adding enhancements to compartment features, or new compartment definitions. Compartments are updated automatically on every `create` or `update` operation. Use the "Rebuild Compartments" button to rebuild compartments for all existing resources.

### Purge Resources

Some system generated resources can accumulate and lead to degraded performance. Use the "Purge Resources" form to permanently delete resources from the database. Note that this operation is a true `DELETE`, and not the normal "soft delete", so this is permanent. Medplum recommends backing up all data, or synchronizing data to a data warehouse before using this feature.

### Force Set Password

User accounts are global, and can be members of multiple projects. Therefore, normal project administrators do not have access to "Set Password" functionality. Use the "Force Set Password" button to forcefully override a user's password.

### Inviting Users to Projects

When logged in as super admin you can invite users to any project. To do so navigate to the `admin/invite` page. The first field on the page will allow you to specify which project you want to invite a user to as well as whether you want them to be an admin. This functionality is also available via the [API](/docs/user-management#invite-via-api).

## Server-Scoped Subscriptions

Because only super admins can create project-less (system-scoped) resources, they can create **server-scoped Subscriptions** — a single `Subscription` that evaluates resource changes across every project on the server. This is useful for project-per-tenant deployments that need a central, server-wide data-processing flow. This feature is self-hosted only and must be enabled with the `serverScopedSubscriptionsEnabled` [server config flag](/docs/self-hosting/server-config#serverscopedsubscriptionsenabled). See [Server-Scoped Subscriptions](/docs/subscriptions/server-scoped-subscriptions) for details.

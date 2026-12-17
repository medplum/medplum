---
id: admin
title: Admin Users
---

Certain operations require Medplum [Users](/docs/api/fhir/medplum/user), [`Bots`](/docs/api/fhir/medplum/bot), or [`ClientApplications`](/docs/api/fhir/medplum/clientapplication) to have administrative privileges. Users can be granted admin rights on a per-project basis: a given user can be an admin for one project, but not another.

Medplum distinguishes between two different types of admin user: **project admin** and **super admin**.

## Project Admin

A user with administrative privileges in a Project. A project can contain several application tenants, so project-admin authority is broader than administration of one tenant. Use controlled administrative workflows when tenant staff need limited actions within a shared project. See [Tenancy Design](/docs/decision-guides/tenancy-design).

See our [User Management Guide](/docs/user-management#promote-existing-user-to-admin) for more information on how to grant project admin privileges.

Project Admins have the following privileges:

- **Invite / remove users** - See our [User Management Guide](/docs/user-management) for mor information
- **Create Bots** - See our guide on [Bots](/docs/bots/bot-basics) to learn how to create and write Bots
- **Manage tenant account assignments** - Use [`$set-accounts`](/docs/api/fhir/operations/set-accounts) to set `meta.accounts`. The server includes these references in `meta.compartment`; access policies determine who can access the assigned resources.
- **View Administrative Resources** - The following Medplum resource types are only accessible to project admin [Users](/docs/api/fhir/medplum/user), [`Bots`](/docs/api/fhir/medplum/bot), or [`ClientApplications`](/docs/api/fhir/medplum/clientapplication):
  - [`Project`](/docs/api/fhir/medplum/project) - used to adjust [Project settings](/docs/access/projects#settings)
  - [`ProjectMembership`](/docs/api/fhir/medplum/projectmembership) - used to manage user registration and privileges (see: [User Management Guide](/docs/user-management))
  - [`UserSecurityRequest`](/docs/api/fhir/medplum/usersecurityrequest) - used to [send custom emails](/docs/user-management/custom-emails#password-change-request-bot)
  - [`User`](/docs/api/fhir/medplum/user) - only for [project scoped users](/docs/user-management/project-vs-server-scoped-users#project-scoped-users)

  Project admins can create, read, update, and delete `ProjectMembership` resources, but only in their own Project. When a Project admin creates a `ProjectMembership`, or adds or changes references in one (such as `user`, `profile`, `accessPolicy`, and `access` policies), those references are checked regardless of the Project's [`checkReferencesOnWrite`](/docs/self-hosting/project-settings) setting, and must resolve to resources the admin can read. References the admin leaves unchanged are not checked again. The `invitedBy` field, absolute URL references, and references to contained resources (`#id`) are not checked. Project admins can read, update, and delete `User` resources, but cannot create them through the FHIR API. Use [invite](/docs/user-management#invite-via-api), or the endpoints for creating [Bots](/docs/bots/bot-basics) and [ClientApplications](/docs/auth/client-credentials), instead.

- **Impersonate users** - Project Admins are allowed to make API calls [on behalf of other users](/docs/auth/on-behalf-of)

{{< note title="Applying Access Policies to Admins" >}}

If you want to limit these privileges, you can apply Access Policies to your Admin users. See the [Access Policies docs](/docs/access/access-policies) for more details.

Wildcard (`'*'`) entries never cover the admin resource types (`AccessPolicy`, `Cron`, `Package`, `PackageRelease`, `PackageInstallation`, `Project`, `ProjectMembership`, `User`, and `UserSecurityRequest`). Entries in an admin's access policy that name one of these types explicitly **narrow** the admin grant: a resource must satisfy both the admin grant (for example, belonging to the admin's own project) and the entry's `criteria`, `interaction`, `readonly`, `readonlyFields`, `hiddenFields`, and `writeConstraint`. Admin types with no explicit entry keep the full admin grant. Explicit entries from any of the membership's access policies apply.

Each explicit entry narrows the admin grant on its own. For each request, the server uses the first entry, in policy order, that matches the resource and allows the interaction; later entries are not tried. On create, that entry's `readonlyFields`, `hiddenFields`, and `writeConstraint` apply. On update, `readonlyFields` and `hiddenFields` come from the first entry matching the stored version, and `writeConstraint` from the first entry matching the updated resource. If that entry's write constraint fails, the write is rejected even if a later entry would allow it. Give entries that allow the same interaction non-overlapping `criteria`.

For example, this policy limits an admin to managing non-admin Practitioner memberships. New memberships always get one fixed access policy, and the admin cannot grant admin rights or change existing memberships' access policies. `AccessPolicy` is read-only, so the admin cannot widen their own policy:

```json
{
  "resourceType": "AccessPolicy",
  "name": "Limited Admin",
  "resource": [
    { "resourceType": "*" },
    {
      "resourceType": "ProjectMembership",
      "criteria": "ProjectMembership?profile-type=Practitioner&admin:not=true",
      "interaction": ["create"],
      "writeConstraint": [
        {
          "language": "text/fhirpath",
          "expression": "accessPolicy.reference = 'AccessPolicy/<practitioner-policy-id>' and access.empty()"
        }
      ]
    },
    {
      "resourceType": "ProjectMembership",
      "criteria": "ProjectMembership?profile-type=Practitioner&admin:not=true",
      "interaction": ["read", "vread", "history", "search", "update", "delete"],
      "readonlyFields": ["admin", "accessPolicy", "access"]
    },
    { "resourceType": "AccessPolicy", "readonly": true }
  ]
}
```

Replace `<practitioner-policy-id>` with the ID of the policy that new members should get, such as the project's `Practitioner` default. The first `ProjectMembership` entry allows only creates that set exactly that policy. The second entry allows the other interactions and keeps `admin`, `accessPolicy`, and `access` unchanged on update.

An entry whose `compartment` has no single literal `reference` (such as `Patient/123`) grants nothing for that type.

Use `admin:not=true` rather than `admin=false`: memberships created without an `admin` value, such as those from [invites](/docs/app/invite) that do not set it, do not match `admin=false`.

An admin cannot create a resource that sets one of an explicit entry's `readonlyFields` or `hiddenFields` (other than `id` and `meta`). The fields are removed when the request body sets `meta.project` to the admin's project; otherwise, the create is rejected.

**Do not rely on `readonlyFields` to protect `accessPolicy` and `access` when a `ProjectMembership` entry allows `create`.** Removing them leaves the new membership without an access policy, and a membership without an access policy has unrestricted access to non-admin resource types. Pin them with a create-only entry and a `writeConstraint`, as in the example above.

**Known limitation:** some admin endpoints check only the `admin` flag and then bypass the access policy, so explicit entries do not restrict them:

- Not restricted at all: [inviting users](/docs/app/invite), `POST /admin/projects/setpassword`, `User/$update-email`, [on-behalf-of](/docs/auth/on-behalf-of) requests, creating Bots and ClientApplications, the [SCIM Users](/docs/api/scim/users) endpoints, [`$expunge`](/docs/api/fhir/operations/expunge) of a single resource, and `GET /admin/projects/:projectId`, which returns the Project's `setting`, `secret`, and `site` even when an entry hides those fields from FHIR reads.
- `PackageRelease/$install`: the `PackageRelease` and its Binary must be readable under the narrowed grant, but the `PackageInstallation` is written with system access, so `PackageInstallation` entries do not restrict it.
- Reads of the `ProjectMembership` only: removing a member with a project-scoped User, `members/:id/mfa/reset`, and `members/:id/resetpassword`. The `ProjectMembership` must be readable under the narrowed grant, and read access is enough to perform these actions. The `User` is read and changed with system access, so `User` entries do not restrict them.
- `User/$rescope`: the `User` must be updatable under the narrowed grant, so a read-only `User` entry blocks it. Its `readonlyFields` and `writeConstraint` are not applied, because the change is written with system access.
- [`$expunge`](/docs/api/fhir/operations/expunge) with `everything=true`, and of a Project: for each resource type, only `search` access and the entry's `criteria` are applied. A read-only entry does not prevent expunging the matching resources. Deleted resources in the project are expunged whatever the `criteria`.

{{< /note >}}

## Super Admin

A super admin user has an increased level privileges for performing server-level operations. **This level of privilege can cause irreparable data changes, and should be limited to system administrators.**

To grant a user super admin privilege, invite them to the Super Admin project (see [this guide](/docs/access/projects#superadmin) for more details).

Project Admins have the following privileges:

- **Overwrite all resource fields** - Super admin users bypass all data validation checks, and can edit protected fields like `id` and `meta` properties.
- **Rebuild shared data structures** - Certain shared resources, such as `StructureDefinitions` and `ValueSets`, sometimes need to be built after some server updates. See the [Super Admin Guide](/docs/self-hosting/super-admin-guide) for more details.
- **Create projects via API** - Because [`Projects`](/docs/api/fhir/medplum/project) are system-level resources, creating them via API requires the creation of a Super Admin [`ClientApplication`](/docs/api/fhir/medplum/clientapplication)

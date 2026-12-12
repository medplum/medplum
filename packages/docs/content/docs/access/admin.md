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

{{< /note >}}

## Super Admin

A super admin user has an increased level privileges for performing server-level operations. **This level of privilege can cause irreparable data changes, and should be limited to system administrators.**

To grant a user super admin privilege, invite them to the Super Admin project (see [this guide](/docs/access/projects#superadmin) for more details).

Project Admins have the following privileges:

- **Overwrite all resource fields** - Super admin users bypass all data validation checks, and can edit protected fields like `id` and `meta` properties.
- **Rebuild shared data structures** - Certain shared resources, such as `StructureDefinitions` and `ValueSets`, sometimes need to be built after some server updates. See the [Super Admin Guide](/docs/self-hosting/super-admin-guide) for more details.
- **Create projects via API** - Because [`Projects`](/docs/api/fhir/medplum/project) are system-level resources, creating them via API requires the creation of a Super Admin [`ClientApplication`](/docs/api/fhir/medplum/clientapplication)

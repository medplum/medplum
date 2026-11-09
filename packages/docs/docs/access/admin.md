# Admin Users

Certain operations require Medplum [Users](/docs/api/fhir/medplum/user), [`Bots`](/docs/api/fhir/medplum/bot), or [`ClientApplications`](/docs/api/fhir/medplum/clientapplication) to have administrative privileges. Users can be granted admin rights on a per-project basis: a given user can be an admin for one project, but not another.

Medplum distinguishes between two different types of admin user: **project admin** and **super admin**.

## Project Admin

A project (or tenant) level user. This is the most common type of admin user at an organization.

See our [User Management Guide](/docs/user-management#promote-existing-user-to-admin) for more information on how to grant project admin privileges.

Project Admins have the following privileges:

- **Invite / remove users** - See our [User Management Guide](/docs/user-management) for mor information
- **Create Bots** - See our guide on [Bots](/docs/bots/bot-basics) to learn how to create and write Bots
- **Write the `meta.account` element** - Every resource has a `meta.account` property that can be used for advanced access control scenarios. See our guide on [access policies](/docs/access/access-policies) for more information.
- **View Administrative Resources** - The following Medplum resource types are only accessible to project admin [Users](/docs/api/fhir/medplum/user), [`Bots`](/docs/api/fhir/medplum/bot), or [`ClientApplications`](/docs/api/fhir/medplum/clientapplication):
  - [`Project`](/docs/api/fhir/medplum/project) - used to adjust [Project settings](/docs/access/projects#settings)
  - [`ProjectMembership`](/docs/api/fhir/medplum/projectmembership) - used to manage user registration and privileges (see: [User Management Guide](/docs/user-management))
  - [`UserSecurityRequest`](/docs/api/fhir/medplum/usersecurityrequest) - used to [send custom emails](/docs/user-management/custom-emails#password-change-request-bot)
  - [`User`](/docs/api/fhir/medplum/user) - only for [project scoped users](/docs/user-management/project-vs-server-scoped-users#project-scoped-users)
- **Impersonate users** - Project Admins are allowed to make API calls [on behalf of other users](/docs/auth/on-behalf-of)

:::note[Applying Access Policies to Admins]

If you want to limit these privileges, you can apply Access Policies to your Admin users. See the [Access Policies docs](/docs/access/access-policies) for more details.

Wildcard (`'*'`) entries never cover the admin resource types (`AccessPolicy`, `Cron`, `Package`, `PackageRelease`, `PackageInstallation`, `Project`, `ProjectMembership`, `User`, and `UserSecurityRequest`). Entries in an admin's access policy that name one of these types explicitly **narrow** the admin grant: a resource must satisfy both the admin grant (for example, belonging to the admin's own project) and the entry's `criteria`, `interaction`, `readonly`, `readonlyFields`, `hiddenFields`, and `writeConstraint`. Admin types with no explicit entry keep the full admin grant. Explicit entries from any of the membership's access policies apply.

For example, this policy limits an admin to managing non-admin Practitioner memberships, without being able to grant admin rights or change their access policies, and makes `AccessPolicy` read-only so the admin cannot widen their own policy:

```json
{
  "resourceType": "AccessPolicy",
  "name": "Limited Admin",
  "resource": [
    { "resourceType": "*" },
    {
      "resourceType": "ProjectMembership",
      "criteria": "ProjectMembership?profile-type=Practitioner&admin=false",
      "readonlyFields": ["admin", "accessPolicy", "access"]
    },
    { "resourceType": "AccessPolicy", "readonly": true }
  ]
}
```

An entry whose `compartment` has no single literal `reference` (such as `Patient/123`) grants nothing for that type.

**Known limitation:** some admin endpoints check only the `admin` flag and write with system privileges, so explicit entries do not restrict them:

- Not restricted at all: [inviting users](/docs/app/invite), `POST /admin/projects/setpassword`, `User/$update-email`, [on-behalf-of](/docs/auth/on-behalf-of) requests, and creating Bots and ClientApplications.
- Restricted only for reading the target: removing a member with a project-scoped User, `members/:id/mfa/reset`, `members/:id/resetpassword`, and `User/$rescope`. The target must be readable under the narrowed grant, but read access is enough to perform these actions.

:::

## Super Admin

A super admin user has an increased level privileges for performing server-level operations. **This level of privilege can cause irreparable data changes, and should be limited to system administrators.**

To grant a user super admin privilege, invite them to the Super Admin project (see [this guide](/docs/access/projects#superadmin) for more details).

Project Admins have the following privileges:

- **Overwrite all resource fields** - Super admin users bypass all data validation checks, and can edit protected fields like `id` and `meta` properties.
- **Rebuild shared data structures** - Certain shared resources, such as `StructureDefinitions` and `ValueSets`, sometimes need to be built after some server updates. See the [Super Admin Guide](/docs/self-hosting/super-admin-guide) for more details.
- **Create projects via API** - Because [`Projects`](/docs/api/fhir/medplum/project) are system-level resources, creating them via API requires the creation of a Super Admin [`ClientApplication`](/docs/api/fhir/medplum/clientapplication)

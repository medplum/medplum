---
id: projects
title: Projects
weight: 10
docs_tags: [auth]
---

Medplum [`Projects`](/docs/api/fhir/medplum/project) are resource containers with separate administration, settings, and access boundaries. Every application uses a project, whether it serves one organization or many tenants. [Access policies](/docs/access/access-policies) define permissions within that boundary.

A common setup uses a staging project for development and integration testing and a production project for live workflows. Paid hosted plans include staging and production environments; see [pricing](/pricing). Use synthetic data for testing. For a repeatable workflow to deploy reviewed resource definitions to each project, see [Deploying Resource Definitions from Source Control](/docs/deploying-resources-from-source-control).

## Isolation Model

Medplum [`Projects`](/docs/api/fhir/medplum/project) isolate FHIR resources. Ordinary membership in one project does not grant access to another project's resources. Explicit [project linking](#project-linking) supports shared reference data under the rules below.

Additionally, [`Projects`](/docs/api/fhir/medplum/project) each have their own user administration. A user can be a member of one, or multiple [`Projects`](/docs/api/fhir/medplum/project), with different privileges in each. See our [User Administration Guide](/docs/user-management) for more information.

[`Projects`](/docs/api/fhir/medplum/project) can each be configured with own global settings and secrets (see [Project Settings](#settings) below).

## Project-per-customer tenancy

A self-hosted application can provision a project for each of its customer organizations. Here, the tenant is the application's customer; this pattern describes application tenancy design. See the [Tenancy Design Decision Guide](/docs/decision-guides/tenancy-design) for the customer requirements that justify it.

Each project contains its own Patient and clinical resources, memberships, settings, and secrets. Plan customer provisioning, configuration rollout, integration credentials, and offboarding across projects. Cross-project workflows need explicit coordination. Server operators retain super-admin privileges; project isolation does not imply a separate database or deployment for each customer.

Project-per-customer tenancy requires self-hosting. Applications using hosted Medplum can implement tenant separation within their project using [shared or tenant-specific Patients](/docs/tenancy-design/patient-records) and [tenant access policies](/docs/access/multi-tenant-access-policy). Development and staging projects serve a different purpose from customer-tenancy provisioning.

Within each project, access policies can further limit staff to assigned patients or care teams. A project per customer and finer [care-team access](/docs/access/multi-tenant-access-policy#layering-tenant-and-care-team-access) can be used together.

Choose authentication identity scope separately. [Project-scoped Users](/docs/user-management/project-vs-server-scoped-users) keep account provisioning within a project; self-hosted systems can also use server-scoped identities with memberships in multiple projects where shared credentials are intended.

## Project Linking

Sometimes it is useful to share a common set of resources with multiple projects.

Medplum super administrators can create shared projects and _link_ them into multiple target projects. Users of those target projects get a _read-only_ view of all resources in the shared projects.

When a project is linked, all resources from the linked project appear alongside the target project's resources in search results and queries.

### Common Use Cases

- Sharing large [`CodeSystems`](/docs/api/fhir/resources/codesystem) and [`ValueSets`](/docs/api/fhir/resources/valueset) for standard terminology. For example the [Medplum UMLS integration](/pricing): [ICD-10](/docs/charting/chart-data-model#diagnoses-and-problem-list), [RxNORM](/docs/medications/medication-codes#rxnorm), [LOINC](/docs/careplans/loinc), SNOMED
- Sharing [FHIR profiles](/docs/fhir-datastore/profiles) (`StructureDefinition` resources) for a specific clinical domain
- Sharing common data sets (e.g. Medplum Payor Directory, Medplum Lab Directory)
- Sharing [Bots](/docs/bots)

Certain Medplum features, including first-party integrations, require access to shared sets of resources, such as [`CodeSystem`](/docs/api/fhir/resources/codesystem), [`ValueSet`](/docs/api/fhir/resources/valueset), and [`Organization`](/docs/api/fhir/resources/organization).

### Setting Up a Shared Project

Configuring project linking is a two-step process that requires super-admin access:

**Step 1: Create the shared project**

Create a new [`Project`](/docs/api/fhir/medplum/project) that will hold the shared resources. This project will not be used directly by end users — it exists solely as a container for shared content.

**Always set `exportedResourceType`** on the shared project to list the resource types visible to linked projects. Until Medplum v6, omitting `exportedResourceType` makes **all resource types in the shared project accessible**. Starting in v6, omitting it exports **no** resource types; see [the v6 change](#exported-resource-types-v6).

```json
{
  "resourceType": "Project",
  "name": "Shared Terminology",
  "exportedResourceType": ["CodeSystem", "ValueSet"]
}
```

**Step 2: Link the shared project into target projects**

Add a `link` entry to each target [`Project`](/docs/api/fhir/medplum/project) that should have access to the shared resources. This must be done by a super admin.

```json
{
  "resourceType": "Project",
  "name": "My App - Production",
  "link": [
    {
      "project": {
        "reference": "Project/<shared-project-id>"
      }
    }
  ]
}
```

A project can link to multiple shared projects by adding multiple entries to the `link` array.

### Access Control for Linked Projects

- **Read-only**: Users in a target project can read and search resources from linked projects, but cannot create, update, or delete them.
- **Transparent**: Linked resources appear seamlessly in search results alongside local resources — no special handling is required in queries.
- **Scoped by `exportedResourceType`**: Only the resource types listed in the shared project's `exportedResourceType` are visible to linked projects. Until Medplum v6, a shared project that omits `exportedResourceType` exports all resource types; starting in v6, it exports none.
- **Project-admin resources are excluded**: Administrative resource types (e.g., `ProjectMembership`, `ClientApplication`) from a linked project are never visible to users in the target project, regardless of `exportedResourceType`.

### Omitted `exportedResourceType` Exports Nothing in Medplum v6 {#exported-resource-types-v6}

{{< warning title="Breaking change in Medplum v6" >}}

Starting in Medplum v6, a shared project that omits `exportedResourceType` exports **no** resource types to the projects that link to it. Until then, it exports every resource type.

{{< /warning >}}

Shared projects that already set `exportedResourceType` are unaffected, as is the built-in FHIR R4 base project.

There is no wildcard. To keep exporting a resource type, list it explicitly. A resource type you add to the shared project later is not exported until you add it to the list.

Projects that link to an affected shared project lose access to its resources:

- Searches stop returning the shared resources, such as terminology `CodeSystem` and `ValueSet` resources or `StructureDefinition` profiles, and reads of them return `404 Not Found`.
- Requests from memberships whose access policy lives in the shared project fail with `Invalid access policy configuration`, unless the list includes `AccessPolicy`.
- [Crons that run a Bot from the shared project](/docs/bots/bot-cron-job#running-a-bot-from-a-linked-project) stop running, unless the list includes `Bot`.

To find affected shared projects before upgrading, look for this server warning. It names the shared project in `linkedProjectId`, and is logged at most once an hour per server process whenever a request reads through a shared project that omits `exportedResourceType`:

```text
Linked project does not set exportedResourceType; Medplum v6 will export no resource types from it
```

You can also list every linked project without `exportedResourceType` as a super admin:

```typescript
import { resolveId } from '@medplum/core';

const linkedIds = new Set<string>();
for await (const page of medplum.searchResourcePages('Project', { _count: 1000 })) {
  for (const project of page) {
    for (const link of project.link ?? []) {
      const id = resolveId(link.project);
      if (id) {
        linkedIds.add(id);
      }
    }
  }
}

for (const id of linkedIds) {
  const project = await medplum.readResource('Project', id);
  if (!project.exportedResourceType?.length) {
    console.log(project.id, project.name);
  }
}
```

For each one, set `exportedResourceType` to the resource types its linked projects read before you upgrade to v6.

### Viewing Linked Projects

You can see linked Projects in the Medplum App by:

- Navigating to [app.medplum.com/Project](https://app.medplum.com/Project)
- Selecting your Project
- Selecting the "Details" tab

### Distinguishing Local vs. Linked Resources

Because linked resources are returned alongside local resources in search results, you may need to tell them apart. The `_compartment` search parameter filters results by the Project reference in each resource's `meta.compartment` field:

```typescript
// Search only within the current project (exclude linked projects)
const localOnly = await medplum.searchResources('ValueSet', {
  _compartment: 'Project/<current-project-id>',
});

// Search only within the shared project
const sharedOnly = await medplum.searchResources('ValueSet', {
  _compartment: 'Project/<shared-project-id>',
});
```

You can also inspect `resource.meta.project` on any returned resource to determine which project it belongs to.

### Best Practices

{{< warning title="Always set `exportedResourceType`" >}}

**Always specify `exportedResourceType` on shared projects.** Until Medplum v6, if this field is omitted, _every_ resource type in the shared project is visible to all linked projects — including any resource types added in the future. This is an easy source of unintended data exposure. Starting in v6, omitting it exports nothing, which breaks the linked projects instead; see [the v6 change](#exported-resource-types-v6).

Define the exact set of resource types that linked projects need and nothing more:

```json
{
  "resourceType": "Project",
  "name": "Shared Terminology",
  "exportedResourceType": ["CodeSystem", "ValueSet"]
}
```

If you later add a new resource type to the shared project (e.g. `Organization` for a payor directory), update `exportedResourceType` explicitly rather than removing the restriction.

{{< /warning >}}

- **Principle of least privilege**: treat `exportedResourceType` the same way you would treat access policy resource restrictions — grant access only to what is needed, and review the list whenever the shared project's contents change.
- **Separate shared projects by domain**: rather than one large shared project with a broad `exportedResourceType` list, consider splitting into focused projects (e.g. one for terminology, one for profiles). This makes it easier to link only the relevant project into each target and limits blast radius if a project is misconfigured.
- Populate shared projects with read-only reference data (terminology, profiles, directories) rather than patient or clinical data.
- Be aware that queries like `medplum.searchResources()` will return the first matching resource across all accessible projects (both local and linked). Use `_compartment` if you need deterministic project-scoped results.

## The SuperAdmin `Project` {#superadmin}

The main exception to this isolation model is the "Super Admin" project. This is a special project that provides a global view over all the resources on the Medplum server. See our [SuperAdmin Guide](/docs/self-hosting/super-admin-guide) for more information.

The SuperAdmin has the following privileges:

- Access to protected resources
- Ability to overwrite the `id` of a resource, which is normally server generated
- Ability to overwrite fields in the `meta` element of resources such as `author`, `lastUpdated`, etc.

{{< warning >}}

Logging into the Super Admin project allows for potentially dangerous operations and is only intended for server administrators

{{< /warning >}}

{{< note title="Checking If You Are In The SuperAdmin Project" >}}

To switch to the SuperAdmin project or check if you are already in it, you can use the [**profile selector**](/docs/app/app-introduction#profile-selector).

![project switcher](project-switcher.png)
{{< /note >}}

## Creating a Project

#### Medplum App

- Visit the https://app.medplum.com/register or visit https://app.medplum.com/signin and click the "Register" link
- Sign in with an existing user, or enter the details for a new user account
- Enter your project name

## Project Settings {#settings}

Project-level settings can be used to configure server behavior for different groups of users. A subset of the available
settings related to authentication and access control are shown below; see the full [Project Settings](/docs/self-hosting/project-settings)
documentation for more information.

| Setting                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Default |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `superAdmin`                 | Whether this project is the super administrator project ([see above](#superadmin)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `false` |
| `features`                   | A list of optional features that are enabled for the project. Values related to access control include: <ul><li>`bots`: This [`Project`](/docs/api/fhir/medplum/project) is allowed to create and run [Bots](/docs/bots/bot-basics).</li><li>`email`: Bots in this project can [send emails](/docs/sdk/core.medplumclient.sendemail). </li><li>`cron`: This [`Project`](/docs/api/fhir/medplum/project) can run Bots on [CRON timers](/docs/bots/bot-cron-job)</li><li>`google-auth-required`: [Google authentication](/docs/auth/google-auth) is the only method allowed for this [`Project`](/docs/api/fhir/medplum/project)</li></ul> |         |
| `defaultPatientAccessPolicy` | Deprecated. Prefer the `Patient` entry in [`defaultAccessPolicies`](/docs/access/access-policies#default-access-policies). Used only when that entry is absent, including for invites and [SCIM](/docs/api/scim/users). [Open patient registration](/docs/user-management/open-patient-registration) also requires `Project.setting` `openPatientRegistration` set to `true`.                                                                                                                                                                                                                                                                                             |         |

## Default Profiles {#default-profiles}

The `defaultProfile` setting automatically applies [FHIR profiles](http://hl7.org/fhir/R4/profiling.html#resources) to resources that do not specify a profile in `meta.profile`. This is useful for enforcing consistent validation and clinical data quality across a project without requiring every resource creation call to include profile references.

### How It Works

When a resource is created or updated **without** a `meta.profile` field, the server checks the project's `defaultProfile` configuration. If a matching entry exists for the resource type, the server automatically adds the configured profile(s) to the resource's `meta.profile` array before validation.

If the resource **already** has a `meta.profile` field, default profiles are **not** applied — the resource's explicit profile is preserved.

### Configuration

Set `defaultProfile` on a `Project` resource as an array of objects, each specifying a `resourceType` and the `profile` URLs to apply:

```json
{
  "resourceType": "Project",
  "name": "My Clinical App",
  "defaultProfile": [
    {
      "resourceType": "Observation",
      "profile": [
        "http://hl7.org/fhir/StructureDefinition/vitalsigns"
      ]
    },
    {
      "resourceType": "Patient",
      "profile": [
        "http://hl7.org/fhir/us/core/StructureDefinition/us-core-patient"
      ]
    }
  ]
}
```

### Example: Enforcing Vital Signs Validation

With the configuration above, any `Observation` created without an explicit profile will automatically receive the [Vital Signs profile](https://hl7.org/fhir/R4/observation-vitalsigns.html). This means the server will validate that the observation includes required elements like `subject`, `category`, and the correct value types:

```typescript
// This observation will automatically get the vital-signs profile applied
const observation = await medplum.createResource({
  resourceType: 'Observation',
  status: 'final',
  code: { text: 'Heart rate' },
  effectiveDateTime: '2024-01-01T00:00:00Z',
  valueInteger: 72,
  // No meta.profile specified — defaultProfile kicks in
});

// observation.meta.profile will be:
// ["http://hl7.org/fhir/StructureDefinition/vitalsigns"]
```

If the observation is missing required fields (e.g., `subject`), the server will reject it with a validation error — even though no profile was explicitly specified.

## Project Secrets

Each [`Project`](/docs/api/fhir/medplum/project) can store a set of key/value pairs to store configuration values, such as API keys, needed by Bots.

See [Bot Secrets](/docs/bots/bot-secrets) for more information.

## Cloning and Expunging `Projects`

Self-hosted users have two advanced project administration operations available to them:

- `$clone` - Make a copy of an existing [`Project`](/docs/api/fhir/medplum/project) and all its resources.
- `$expunge` - Perform a "hard delete" of [`Project`](/docs/api/fhir/medplum/project) and all its resources. This will remove all the related resource rows from the database.

For more information, refer to the Super Admin [Project Management guide](/docs/self-hosting/super-admin-cli#project-management)

## See Also

- [User management guide](/docs/user-management)
- [Super Admin Guide](/docs/self-hosting/super-admin-guide)
- [Super Admin CLI](/docs/self-hosting/super-admin-cli#project-management)
- [Project Resource Schema](/docs/api/fhir/medplum/project)

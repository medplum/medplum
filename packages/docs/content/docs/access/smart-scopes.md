---
id: smart-scopes
title: SMART Scopes
weight: 90
docs_tags: [auth]
---

SMART on FHIR’s authorization scheme uses [OAuth2 scopes](https://oauth.net/2/scope/) to communicate (and negotiate) access requirements.

For those using scopes, we recommend reading [background information on HL7.org](http://hl7.org/fhir/smart-app-launch/scopes-and-launch-context.html). For background this documentation on [OAuth scopes](https://auth0.com/docs/get-started/apis/scopes) is also useful.

Medplum supports the `SMART App Launch 2.0.0` [standard](https://hl7.org/fhir/smart-app-launch/).

## When and Why SMART Scopes are Useful

SMART Scopes are best understood as part of a FHIR-enabled app ecosystem. Imagine a patient portal containing FHIR data, with a patient logged in. Within that portal is a link to another application, and when that link is clicked the second application is launched - prompting the user to authorize and grant access to the data in the patient portal.

This handshake is common in and supported by EHRs, PHRs and other systems that store and use FHIR data. SMART Scopes provide a secure authorization protocol for a variety of app architectures, including apps that run on an end-user’s device (e.g. mobile devices) as well as apps that run on a secure server. The framework `SMART App Launch` supports four key use cases:

- Patients apps that launch standalone
- Patient apps that launch from a portal like a personal health record
- Provider apps that launch standalone
- Provider apps that launch from a portal like a traditional electronic health record

## Supported Scopes

Medplum supports the following scopes.

- `patient/*.rs`
- `user/*.cruds`
- `openid`
- `fhirUser`
- `launch`
- `launch/patient`
- `offline_access`
- `online_access`

## Understanding Scopes

Scopes grant read, write, search and update access to specific resources, here are some examples of scopes and what they grant access to.

- `scope=patient/Observation.r`: the user is allowed to read Observation resources for a specific patient
- `scope=patient/Observation.rs?category=laboratory`: the user is allowed to read and search only Observation resources in the `laboratory` category for a specific patient
- `scope=user/Encounter.cu`: the user is allowed to write (create and update) Encounter resources
- `scope=user/*.rs`: the user is allowed to read and search any type of resource
- `scope=user/*.cu`: the user is allowed to write (create and update) any type of resource
- `scope=[array of individual scopes]`
- `patient=123`: the user is allowed access to resources in the Patient/123 [compartment](http://hl7.org/fhir/R4B/compartmentdefinition.html).

Each permission letter grants exactly its FHIR interactions, within what the user's access policy already permits:

| Letter | Interactions         |
| ------ | -------------------- |
| `c`    | create               |
| `r`    | read, vread, history |
| `u`    | update               |
| `d`    | delete               |
| `s`    | search               |

`write` is equivalent to `cud`, and `read` to `rs`. Without `r`, write and delete responses omit fields copied from the stored version and internal `meta` fields, even with `X-Medplum: extended`. `PATCH` also requires `r`, because its response and failing JSON Patch `test` operations disclose the stored resource. Conditional create, update and delete search for the target, so they also require `s`.

To limit a scope to matching resources, add search parameters after `?`. Each one must be a [`token` search parameter](/docs/search/basic-search#token) defined for the scope's resource type, such as `category` or `code` for `Observation`. Other parameter types (such as `birthdate` or `subject`), [modifiers](/docs/search/basic-search#search-modifiers) (such as `code:text`), chained parameters, `_filter`, `_has`, `_deleted`, and any parameter on a wildcard scope such as `user/*.rs` are not supported.

Signing in or requesting a client credentials token with an unsupported parameter fails with `400 Bad Request` and `Unsupported search parameter in SMART scope`. API requests with an existing token that has such a scope also fail with `400 Bad Request`, and the `diagnostics` field of the response gives this reason. Refreshing the token keeps the same scope, so sign in again or request a new token with a supported scope.

Wildcard scopes such as `user/*.rs` do not include the [project admin resource types](/docs/access/admin), such as `Project`, `ProjectMembership`, `User` and `AccessPolicy`. A project admin's token reaches those types only through scopes that name them, such as `user/ProjectMembership.rs`. Super admin logins cannot use `patient/`, `user/` or `system/` scopes or a SMART App Launch.

## Authorization UI

During authorization, the user has an option to select/deselect scopes and will see a scope selection page like the below.

![Smart scopes example](/img/auth/smart-scopes.png)

By default, this page is shown whenever the authorization request asks for any scope other than `openid`.

You can override that per client application with `ClientApplication.signInForm.showScopeSelection`:

| Value   | Behavior                                                                                        |
| ------- | ----------------------------------------------------------------------------------------------- |
| `true`  | Always show the scope selection page.                                                           |
| `false` | Never show it. The client is granted the full scope that it requested.                          |
| _unset_ | Show it if the authorization request asks for any scope other than `openid` (default behavior). |

For example, to suppress the page for a provider-facing app whose users sign in many times a day:

```json
{
  "resourceType": "ClientApplication",
  "name": "Example EHR App",
  "signInForm": {
    "showScopeSelection": false
  }
}
```

{{< warning >}}

Setting `showScopeSelection` to `false` removes the user's ability to grant the client less access
than it requested. Granular scope selection is required for patient-facing apps under
[ONC 170.315(g)(10)](https://www.healthit.gov/test-method/standardized-api-patient-and-population-services),
so only disable it for provider-facing or trusted first-party clients.

{{< /warning >}}

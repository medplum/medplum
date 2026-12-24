---
id: external-ids
title: Using External IDs
weight: 90
docs_tags: [auth]
---

By default, Medplum uses email address as a unique identifier for a user. When using External Identity Providers, you may instead want to use the external ID rather than email. This document describes the additional changes to use external ID.

## Configure client

Navigate to "Project Admin" and then "Clients".

Find your Client Application.

Set `ClientApplication.identityProvider.useSubject` to `true`.

The external IDP callback and token exchange also support explicit `identitySource` and `identityMappingMode` settings, which take precedence over `useSubject`. If supplied, keep them set to `subject` and `project-membership-external-id` for subject matching.

### Microsoft Entra ID

Microsoft Entra ID issues a different `sub` for each app registration, so you cannot look it up in the directory before a user signs in. To provision users ahead of time, match on the `oid` (object ID) claim instead, which is the user's `objectId` in Entra:

```json
{
  "identityProvider": {
    "identitySource": "object-id",
    "identityMappingMode": "project-membership-external-id"
  }
}
```

Add these fields to the rest of your identity provider configuration, and set each user's `externalId` to their Entra `objectId`, using the invite endpoint below. For many users, export their object IDs from Entra and send one invite request per user.

- Request the `profile` scope. Entra only includes `oid` in the ID token when it is requested.
- Use your tenant-specific Entra URLs, and set `issuer` and `jwksUrl`, so that Medplum only accepts tokens from your tenant.
- Use the [authorization-code flow](/docs/auth/external-identity-providers#authorization-code-flow). [Token exchange](/docs/auth/token-exchange) reads claims from the UserInfo endpoint, and the Entra UserInfo endpoint does not return `oid`.

Matching by external ID does not block password sign-in. To make your IDP the only way to sign in, see [Requiring External Identity Provider Login](/docs/auth/require-external-login).

## Invite user

Prepare JSON payload:

```json
{
  "resourceType": "Patient",
  "firstName": "Homer",
  "lastName": "Simpson",
  "externalId": "google-oauth2|110925489055200000000"
}
```

{{< tip >}}

Use the complete `sub` value returned by your provider, including any prefix. For example, provision an Auth0 subject of `google-oauth2|110925489055200000000` with that exact external ID. With the subject-matching configuration above, both the external IDP callback and token exchange use the complete subject.

{{< /tip >}}

Then POST to the `/invite` endpoint:

```bash
curl 'https://api.medplum.com/admin/projects/MY_PROJECT_ID/invite' \
  -H 'Authorization: Bearer MY_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  --data-raw '{"resourceType":"Patient","firstName":"Homer","lastName":"Simpson","externalId":"google-oauth2|110925489055200000000"}'
```

## Updating existing external IDs

Earlier documentation advised stripping the Auth0 provider prefix. If you followed that guidance, verify the complete `sub` returned by your provider and have a project administrator update the existing `ProjectMembership.externalId` to match it. Preserve the membership's user and profile links, then test sign-in.

The project-admin endpoint supports reading and updating a membership at `/admin/projects/{projectId}/members/{membershipId}`. Use `GET` to read the current membership, change its `externalId`, and `POST` the complete updated resource to the same URL.

## Login example

You can then use the external auth provider as described in [External Identity Providers](/docs/auth/external-identity-providers)

This will also work with the example repo:

> [https://github.com/medplum/medplum-client-external-idp-demo](https://github.com/medplum/medplum-client-external-idp-demo)

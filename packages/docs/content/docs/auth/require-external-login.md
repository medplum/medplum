---
id: require-external-login
title: Requiring External Identity Provider Login
weight: 95
docs_tags: [auth]
---

This guide shows how to make an external identity provider (IDP), such as Microsoft Entra ID, the only way users can sign in to your application. It covers matching users by `sub` or `oid` instead of email, and blocking password sign-in.

**Adding an identity provider to a `ClientApplication` does not block passwords.** It gives your application another way to sign users in. A user with an email address and password can still use them, even if your application never shows a password form. To close that gap:

1. [Match users by external ID](#match-by-external-id) on the `ClientApplication`.
2. [Invite users without an email address](#invite-users), so that they have no password sign-in.
3. [Send users straight to the IDP](#redirect-to-idp) from your sign-in page.
4. [Add a `DomainConfiguration`](#block-passwords) if any users have an email address on their Medplum account.
5. [Test that other sign-in methods fail](#test).

## How the two settings differ

| Behavior                                      | `ClientApplication.identityProvider`     | `DomainConfiguration.identityProvider`      |
| --------------------------------------------- | ---------------------------------------- | ------------------------------------------- |
| Applies to                                    | Sign-ins your app starts for that client | Every project and app, by email domain      |
| Matches users by                              | Email, `sub`, or `oid`                   | Email only                                  |
| Entering an email in the Medplum `SignInForm` | Continues to the password step           | Redirects to the IDP                        |
| Password sign-in, reset, and registration     | Allowed                                  | Blocked by the server                       |
| Google sign-in                                | Allowed                                  | Redirects to the IDP                        |
| Who can configure it                          | Project admin                            | Super admin, or Medplum on hosted instances |

You can use both. The `ClientApplication` signs users in, and the `DomainConfiguration` blocks the other methods.

## 1. Match users by external ID {#match-by-external-id}

Choose a claim that identifies each user and does not change:

| Claim   | `identitySource` | `identityMappingMode`            | Use when                                                                                                              |
| ------- | ---------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `email` | `email`          | `user-email`                     | Each user has one email address that does not change. This is the default.                                            |
| `sub`   | `subject`        | `project-membership-external-id` | You can get each user's `sub` from your IDP before they first sign in, as with Auth0.                                 |
| `oid`   | `object-id`      | `project-membership-external-id` | You use Microsoft Entra ID. Its `sub` is different for each app registration, so you cannot look it up ahead of time. |

Set the claim on your `ClientApplication`, along with the rest of the IDP settings. This example matches Entra users by `oid`:

```json
{
  "resourceType": "ClientApplication",
  "redirectUris": ["https://app.example.com/signin"],
  "identityProvider": {
    "authorizeUrl": "https://login.microsoftonline.com/MY_TENANT_ID/oauth2/v2.0/authorize",
    "tokenUrl": "https://login.microsoftonline.com/MY_TENANT_ID/oauth2/v2.0/token",
    "userInfoUrl": "https://graph.microsoft.com/oidc/userinfo",
    "issuer": "https://login.microsoftonline.com/MY_TENANT_ID/v2.0",
    "jwksUrl": "https://login.microsoftonline.com/MY_TENANT_ID/discovery/v2.0/keys",
    "clientId": "MY_EXTERNAL_CLIENT_ID",
    "clientSecret": "MY_EXTERNAL_CLIENT_SECRET",
    "identitySource": "object-id",
    "identityMappingMode": "project-membership-external-id"
  }
}
```

{{< info title="Version" >}}

Matching by `oid` requires a Medplum server version later than 5.3.1.

{{< /info >}}

To match by `sub`, use your provider's URLs and set `identitySource` to `subject`.

In your IDP, register `https://api.medplum.com/auth/external/<client-id>` as the redirect URI, where `<client-id>` is the ID of your Medplum `ClientApplication`. See [External Identity Providers](/docs/auth/external-identity-providers#setup) for the full setup, and [Using External IDs](/docs/user-management/external-ids#microsoft-entra-id) for Entra requirements.

## 2. Invite users without an email address {#invite-users}

Set `externalId` to the user's `sub` or `oid`, and leave out `email`:

```bash
curl 'https://api.medplum.com/admin/projects/MY_PROJECT_ID/invite' \
  -H 'Authorization: Bearer MY_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  --data-raw '{"resourceType":"Practitioner","firstName":"Alice","lastName":"Smith","externalId":"MY_USER_OBJECT_ID"}'
```

Password sign-in, password reset, and Google sign-in all look users up by email address. A user without one can only sign in through the IDP.

To keep a contact email address, add it to the `telecom` of the user's profile, such as their `Practitioner`. This does not give them another way to sign in.

### Existing users

Setting `externalId` on an existing user's `ProjectMembership` lets them sign in through the IDP, but **their email address and password still work**. Block the password with a [`DomainConfiguration`](#block-passwords), or replace the membership with one for a user who has no email address. To set the external ID, see [Updating existing external IDs](/docs/user-management/external-ids#updating-existing-external-ids).

## 3. Send users straight to the IDP {#redirect-to-idp}

On your sign-in page, start the external sign-in instead of rendering a Medplum sign-in form:

{{< code-example file="packages/examples/src/auth/require-external-login.ts" language="ts" blocks="requireExternalLogin" >}}

You can also call `signInWithExternalAuth` from a button, such as "Sign in with Microsoft". Use a button on the page users see after signing out. With an automatic redirect, a user who is still signed in to the IDP may be signed straight back in.

Do not use the Medplum `SignInForm` with `sub` or `oid` matching. When the user's domain has a `DomainConfiguration`, the form starts a domain-based sign-in, which requires email matching and fails. Otherwise, it asks for a password.

{{< warning title="A redirect is not enforcement" >}}

The redirect only controls what your application shows. Users can still call the Medplum API directly, so you also need step 2, step 4, or both.

{{< /warning >}}

## 4. Block passwords for an email domain {#block-passwords}

If any users have an email address on their Medplum account, create a `DomainConfiguration` for each of their email domains:

```json
{
  "resourceType": "DomainConfiguration",
  "domain": "example.com",
  "identityProvider": {
    "authorizeUrl": "https://login.microsoftonline.com/MY_TENANT_ID/oauth2/v2.0/authorize",
    "tokenUrl": "https://login.microsoftonline.com/MY_TENANT_ID/oauth2/v2.0/token",
    "userInfoUrl": "https://graph.microsoft.com/oidc/userinfo",
    "issuer": "https://login.microsoftonline.com/MY_TENANT_ID/v2.0",
    "jwksUrl": "https://login.microsoftonline.com/MY_TENANT_ID/discovery/v2.0/keys",
    "clientId": "MY_EXTERNAL_CLIENT_ID",
    "clientSecret": "MY_EXTERNAL_CLIENT_SECRET"
  }
}
```

For email addresses on that domain, the server then:

- Rejects password sign-in, even for users who already have a password
- Rejects password reset, setting a password, and registering with a password
- Sends Google sign-ins to the IDP

Before you create one, note that:

- **It affects every project.** It applies to everyone with an email address on that domain, not only users of your application. Only configure domains that your organization controls.
- **Domains match exactly.** `example.com` does not cover `clinic.example.com`. Users on a domain you have not configured can still use a password.
- **Both `authorizeUrl` and `clientId` are required.** Without them, the server does not block passwords.
- **It does not end existing sessions.** Users who are already signed in stay signed in.

Leave `identitySource` and `useSubject` unset here. Domain-based sign-in checks that the matched email address belongs to the domain, so it cannot use `sub` or `oid`. Your application is not affected, because it signs users in through the `ClientApplication`.

Domain-based sign-in, including to the Medplum App, uses a different redirect URI: `https://api.medplum.com/auth/external`. Register it in your IDP too if you want to support that. These sign-ins match by email, so they do not work for users without an email address.

{{< info title="Access required" >}}

On the Medplum hosted service, a `DomainConfiguration` requires an Enterprise account and must be created by the Medplum team. Contact [hello@medplum.com](mailto:hello@medplum.com). On a self-hosted server, it requires super admin privileges. See [Domain-level Identity Providers](/docs/auth/domain-level-identity-providers).

{{< /info >}}

## 5. Test that other sign-in methods fail {#test}

Before go-live, sign in through the IDP as a test user. Then confirm that a password does not work for a user on each email domain:

```bash
curl 'https://api.medplum.com/auth/login' \
  -H 'Content-Type: application/json' \
  --data-raw '{"email":"alice@example.com","password":"any-password","scope":"openid"}'
```

With a `DomainConfiguration`, the response is `Cannot sign in with password for external auth. Use your identity provider.` The server returns this for any address on the domain, whether or not the user exists or the password is correct.

Without a `DomainConfiguration`, a wrong password and an unknown user return the same error, so this request does not prove that passwords are blocked. Check instead that the `User` resource has no `email`.

## Troubleshooting

| Error                                                       | Likely cause                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `Email address does not match domain`                       | The sign-in included a `domain`, but the IDP matches by `sub` or `oid`. Call `signInWithExternalAuth` without a `domain`. |
| `User not found`                                            | No membership in the client's project has an `externalId` equal to the `sub` or `oid` in the ID token.                    |
| `External token does not contain object ID`                 | The ID token has no `oid`. If you set a custom `scope`, include `profile`.                                                |
| `Client identity provider must use the per-client callback` | The IDP redirected to the shared callback. Register `https://api.medplum.com/auth/external/<client-id>` in the IDP.       |

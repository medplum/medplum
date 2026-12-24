---
id: external-identity-providers
title: External Identity Providers
weight: 80
docs_tags: [auth]
---

Configure an OpenID Connect (OIDC) identity provider (IDP), such as Auth0 or AWS Cognito, and use the authorization-code flow to sign users in. This page covers both [provider routing](#idp-routing-strategies) and the [authorization-code flow](#authorization-code-flow), including Medplum handling the external IDP callback. For Medplum's Google-specific setup, see [Google Authentication](/docs/auth/google-auth).

If your application obtains an external access token through its own login flow, use [Token Exchange](/docs/auth/token-exchange) to obtain a Medplum token. Both approaches can use the same external IDP.

## IDP Routing Strategies

When using external identity providers, you need to decide how to route users to the correct IDP. Medplum supports two primary strategies:

<span id="1-app-based-routing-client-id"></span>

### Application-based Routing {#application-based-routing}

In this model, the Identity Provider is determined by the application the user is logging into. This is configured on the `ClientApplication` resource.

- **How it works:** You configure specific IDP details (Authorize URL, Client ID, etc.) on your Medplum `ClientApplication`.
- **Use Case:** You have a "Patient App" that uses Auth0 for all users, and a separate "Provider App" that uses Okta.
- **Setup:** Follow the [Setup](#setup) instructions below to configure the IDP on your `ClientApplication`.

<span id="2-domain-based-routing-email-domain"></span>

### Domain-based Routing {#domain-based-routing}

In this model, the Identity Provider is determined by the user's email address. This is configured using [Domain Configuration](/docs/auth/domain-level-identity-providers).

- **How it works:** You map an email domain (e.g., `hospital.com`) to an IDP. When a user enters their email, Medplum routes them to that IDP.
- **Use Case:** You have enterprise customers who want their employees to log in with their corporate credentials (SSO), regardless of which app they are using.
- **Setup:** See the [Domain-level Identity Providers](/docs/auth/domain-level-identity-providers) guide, which applies to any OIDC provider.

Account matching is separate from provider routing. Medplum can match users by email or by an external subject identifier; see [Using External IDs](/docs/user-management/external-ids) for provisioning and configuration.

<span id="auth-flow"></span>

## Authorization-code Flow

This flow is also called **three-legged OAuth**. The user authenticates with the external IDP, which redirects to Medplum's external authentication callback. Medplum then redirects to your application with a Medplum authorization code. Your application redeems that code for Medplum tokens.

The callback and code exchange are shown below:

![External identity providers flow](external-identity-providers.webp)

[Click to enlarge](/docs/auth/external-identity-providers/external-identity-providers.webp)

## Example repo

Medplum provides a minimal example application which demonstrates using Auth0 as an external identity provider. The example is approximately 100 lines of TypeScript code, and can be used as a starting point for an OIDC identity provider.

> [https://github.com/medplum/medplum-client-external-idp-demo](https://github.com/medplum/medplum-client-external-idp-demo)

## Setup

Setup your external authentication provider (Auth0, AWS Cognito, Okta, etc). Use `https://api.medplum.com/auth/external/<client-id>` as the "redirect URI" (also known as the "callback URL" in some systems), where `<client-id>` is the ID of your Medplum `ClientApplication`.

If your identity provider is registered with the shared callback `https://api.medplum.com/auth/external`, your Project has the `legacyExternalAuth` system setting, which keeps `signInWithExternalAuth` on the shared callback. To move to the per-client callback:

1. Add the per-client URL above to your identity provider's redirect URIs, next to the shared one.
2. Contact Medplum support to remove `legacyExternalAuth` from your Project. Sign-ins then use the per-client URL.
3. Remove the shared URL from your identity provider.

Without `legacyExternalAuth`, the shared callback returns `400 Client identity provider must use the per-client callback` for `ClientApplication` identity providers. Domain-level identity providers (`DomainConfiguration`) keep using the shared callback.

The provider must support OIDC and return an `id_token` from its token endpoint. Request the `openid` scope; the SDK helper defaults to `openid profile email`. Configure the provider to return `email` for email matching, `sub` for subject matching, or `oid` for [Microsoft Entra object ID matching](/docs/user-management/external-ids#microsoft-entra-id).

Configure `jwksUrl` and `issuer` on the identity provider to enable ID-token signature and issuer verification. Medplum accepts the ID token if its audience matches any value in `audiences` (or the deprecated `audience`) when configured, otherwise the provider's `clientId`.

A configured audience replaces the `clientId` check. If you set `audiences` on a client that signs users in, include its `clientId` in the list.

Note the following details:

- Authorize URL
- Token URL
- UserInfo URL
- Client ID
- Client secret

Setup your Medplum account:

- [Register for a Medplum account](/docs/tutorials/register)
- Create a `ClientApplication`
- Set the "Redirect URI" to "http://localhost:8000/"
- Add an external identity provider with the details from above

{{< info title="Self-hosted server-scoped identity providers" >}}

The `IdentityProvider` resource is server-scoped. On self-hosted deployments, creating or editing server-scoped identity provider configuration requires super admin context. Project administrators can configure identity provider settings on project `ClientApplication` resources, but they cannot create server-scoped `IdentityProvider` resources unless they are operating as super admin.

{{< /info >}}

## Start the flow

The [MedplumClient](/docs/sdk/core.medplumclient) TypeScript class provides a [`signInWithExternalAuth`](/docs/sdk/core.medplumclient.signinwithexternalauth) convenience method:

{{< code-example file="packages/examples/src/auth/external-identity-providers.ts" language="ts" blocks="signInWithExternalAuth" lineNumbers="true" >}}

## Handle the code

When the external identity provider flow redirects back to your web application, it will include a `code` query parameter. This code can be exchanged for a Medplum access token.

The [MedplumClient](/docs/sdk/core.medplumclient) TypeScript class provides a [`processCode`](/docs/sdk/core.medplumclient.processcode) convenience method:

{{< code-example file="packages/examples/src/auth/external-identity-providers.ts" language="ts" blocks="processCode" lineNumbers="true" >}}

After the code is processed, the Medplum access token will be stored in the browser's local storage. The `MedplumClient` will automatically use the access token for all subsequent API calls.

## FAQ

### AWS Cognito

- (If using the Cognito's hosted UI) Set the "redirect uri" by navigating to: Amazon Cognito > User Pools > [Your pool] > [Your App Client] > Edit Hosted UI > Allowed callback URLs
- By default, Cognito does not include the `profile` scope. You can add this navigating to: Amazon Cognito > User Pools > [Your pool] > [Your App Client] > Edit Hosted UI > OpenID Connect Scopes
- Medplum sends a PKCE challenge to the identity provider only when `usePkce` is set on the `ClientApplication`'s identity provider. Leave it unset if your Cognito app client does not use PKCE.

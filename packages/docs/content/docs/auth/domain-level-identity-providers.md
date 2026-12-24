---
id: domain-level-identity-providers
title: Domain-level Identity Providers (Any OIDC Provider)
weight: 90
docs_tags: [auth]
---

A Domain-level Identity Provider (DL-IDP) is a server-level configuration that sets up an external identity provider for all users from a given domain. This identity provider will be used for _all_ Medplum applications the user logs into, **including the Medplum App**. Domain-level providers are primarily used to ensure that all practitioners access Medplum data via your corporate identity solution.

Once a DL-IDP is enabled for mydomain.com, any user that attempts to sign in with an email on that domain (name@mydomain.com) will be prompted to authenticate using the configured provider. Enabling DL-IDPs will apply to _all_ emails at that domain, including dev accounts and name+text@mydomain.com type emails.

This is **domain-based routing**: it selects the provider from the user's email domain. For an IDP selected by a particular application, see [application-based routing](/docs/auth/external-identity-providers#application-based-routing). The [authorization-code flow](/docs/auth/external-identity-providers#authorization-code-flow) describes how Medplum handles the external provider's callback.

These steps work for any OpenID Connect (OIDC) provider, including Okta, Microsoft Entra ID, Auth0, and AWS Cognito. The walkthrough uses Okta as an example. For any other provider, the Medplum setup is the same; see [Using another OIDC provider](#other-oidc-providers) for what to substitute.

{{< warning title="Note" >}}

Setting up DL-IDPs on the Medplum Hosted instance requires an Enterprise account. If [self-hosting](/docs/self-hosting), setting it up requires super admin privileges.

{{< /warning >}}

## Using another OIDC provider {#other-oidc-providers}

Follow the Okta example below with these substitutions:

1. In your provider's admin console, register a web application that uses the authorization code flow. Set its redirect URI to the same callback URL shown in the Okta example.
2. Create a client ID and client secret for that application.
3. Get the provider's URLs from its OIDC discovery document, usually at `{issuer}/.well-known/openid-configuration`:

| Medplum setting | Discovery document field | Microsoft Entra ID example                                           |
| --------------- | ------------------------ | -------------------------------------------------------------------- |
| Authorize URL   | `authorization_endpoint` | `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/authorize` |
| Token URL       | `token_endpoint`         | `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token`     |
| UserInfo URL    | `userinfo_endpoint`      | `https://graph.microsoft.com/oidc/userinfo`                          |

The provider must return an `email` claim in its ID token, and the address must be on the configured domain. Then continue with [Medplum Setup](#medplum-setup), using your provider's values.

## Example: Setting up Okta as a Domain-level Identity Provider

### Okta Setup

Enabling Okta requires configuration on the Okta side and the Medplum side. You will need to be an Okta admin to set up a App Integration on Okta.

Click on "Create App Integration"

![Okta Applications Page](/img/auth/okta-applications.png)

When prompted, choose "**OIDC - OpenID Connect**" and "**Web Application**". Click "**Next**".

![Okta App Integration Page](/img/auth/okta-app-integration.png)

Use the following settings:

- App integration name: Choose your preferred name, or "Medplum"
- Grant Type
  - 🔲 Client Credentials - unchecked
  - ☑️ Authorization Code - checked
  - 🔲 Refresh Token - unchecked
  - 🔲 Implicit (hybrid) - unchecked
- Sign-in redirect URIs
  - 🔲 Allow wildcard - unchecked
  - Callback URL - "\{medplumApiServerBaseUrl\}/auth/external"
    - For example:
      - Medplum hosted apiServerBaseUrl is "https://api.medplum.com"
      - So the callback URL is "https://api.medplum.com/auth/external"
- Sign-out redirect URIs: Leave blank
- Trusted Origins: Leave blank

![Okta Integration Config Page](/img/auth/okta-integration-config.png)

Scroll down to the Assignments section:

- Assignments
  - Controlled access
    - Choose the level appropriate for your organization
    - We recommend "Allow everyone in your organization to access" as a an account on Medplum is still required to be able to access
  - ☑️ Enable immediate access - checked

Then click "Save".

![Okta Assignments Page](/img/auth/okta-assignments.png)

On the next page, note the "Client ID" and "Client Secret", take note of those - they will be needed for the Medplum set up.

### Medplum Setup

To configure Okta, or any other OIDC provider, as an external authentication provider, you will need 5 pieces of data:

- Authorize URL
- Token URL
- UserInfo URL
- Client ID
- Client Secret

Okta uses separate domains per organization. You will need your organization's Okta server. This is called the Okta "baseUrl". You can find it in the top-left menu of the Okta admin panel by clicking on your name when logged in.

![Okta Find URL](/img/auth/okta-find-url.png)

The "baseUrl" could look something like this `https://dev-12345678.okta.com` or could be a named subdomain like `https://mydomain.okta.com`. Once you have obtained it, construct the Authorize, Token and UserInfo URLs as follows:

- Authorize URL = $\{baseUrl\}/oauth2/v1/authorize (e.g., "https://dev-12345678.okta.com/oauth2/v1/authorize")
- Token URL = $\{baseUrl\}/oauth2/v1/token (e.g., "https://dev-12345678.okta.com/oauth2/v1/token")
- UserInfo URL = $\{baseUrl\}/oauth2/v1/userinfo (e.g., "https://dev-12345678.okta.com/oauth2/v1/userinfo")

Client ID and Client secret will be the same as those obtained at the end of the previous section.

Create a [`DomainConfiguration`](/docs/api/fhir/medplum/domainconfiguration) resource:

- Add the values for the five elements above
- Leave "useSubject" **unchecked**
- Set the `domain` field to the users' email domain (e.g. "mydomain.com") **in all lower-case**. Once the resource has been saved, all new authentication requests from that domain will use the configured provider.

{{< warning title="Note" >}}

Configuring a DL-IDP on the Medplum Hosted service requires a Medplum team member, contact us at hello@medplum.com to enable. For those self-hosting, setup below requires super admin privileges.

{{< /warning >}}

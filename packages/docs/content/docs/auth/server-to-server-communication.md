---
id: server-to-server-communication
title: Server-to-Server Communication
weight: 320
docs_tags: [auth]
---

Most apps don't need their own server between users and Medplum. Which pattern you need depends on the token your user has.

## Call Medplum directly

If your user has a Medplum token, call Medplum directly from the browser or mobile app. For server-side logic, use [Medplum Bots](/docs/bots), which can [run as the calling user](/docs/bots/bot-run-as-user).

```mermaid
flowchart LR
    B["Browser"] -->|"Medplum token"| M["Medplum<br/>(FHIR API + Bots)"]
```

Avoid adding your own server here. It adds latency, duplicates auth, and makes privilege escalation easy.

## Delegate with On-Behalf-Of

If your user has a non-Medplum token, your server verifies your app's token, then calls Medplum as a `ClientApplication` with [On-Behalf-Of](/docs/auth/on-behalf-of) set to the user's `ProjectMembership`.

```mermaid
flowchart LR
    B["Browser"] -->|"Your app's token"| S["Your server"]
    S -->|"ClientApplication +<br/>X-Medplum-On-Behalf-Of"| M["Medplum<br/>(user's AccessPolicy applied)"]
```

If your identity provider supports OIDC, consider [token exchange](/docs/auth/token-exchange) instead, so users get a Medplum token. If your backend holds the exchanged token, follow [Token Exchange: on the server](/docs/auth/token-exchange#server-held-medplum-tokens).

## Securing your server

The rest of this guide covers securing a `ClientApplication` used for On-Behalf-Of. Your server is now part of your security boundary.

### Map each user to their own membership

- Verify your app's token on every request.
- **Map each user ONLY to their own `ProjectMembership`, using a mapping stored on your server. Otherwise users can act as each other.**
- Never forward a caller-supplied `X-Medplum-On-Behalf-Of` header.
- **Fail closed:** if user context is missing, reject the request. Never call Medplum without the header.

### Lock down the ClientApplication

On-Behalf-Of requires a Project Admin `ClientApplication`. Give its `ProjectMembership` an [AccessPolicy](/docs/access/access-policies) with no clinical data access and an [IP allowlist](/docs/access/ip-access-rules) (checked when tokens are issued).

{{< warning title="Still a Project Admin credential" >}}
`"resource": []` does not remove Project Admin permissions. The credential can still manage admin resources like `AccessPolicy` and `ProjectMembership`, so treat its secret as a project admin credential.
{{< /warning >}}

```json
{
  "resourceType": "AccessPolicy",
  "name": "Server-to-server client",
  "resource": [],
  "ipAccessRule": [
    { "name": "Server egress", "value": "203.0.113.10", "action": "allow" },
    { "name": "Block everything else", "value": "*", "action": "block" }
  ]
}
```

Keep its secret in a secrets manager, and use a separate `ClientApplication` per environment.

### Configure the client

Use a [project-scoped URL](/docs/access/project-scoped-urls) so Medplum checks that each authenticated request belongs to the intended project. Set `cacheTime: 0` to prevent cached SDK responses from being reused across users. See the [On-Behalf-Of request example](/docs/auth/on-behalf-of#example) for setting the header.

```ts
const medplum = new MedplumClient({
  baseUrl: 'https://api.medplum.com/projects/YOUR_PROJECT_ID/', // project-scoped URL
  cacheTime: 0, // never share cached responses across users
});
```

### Forward only what you need

- Allowlist routes, methods, and resource types. Reject everything else.
- Block admin resources (`ProjectMembership`, `AccessPolicy`, `ClientApplication`, etc.) and `/auth/`, `/oauth2/`.
- Check batches, `$operations`, and `_history`, not just path prefixes.

### Test it

Verify that a user can't reach another user's or project's data, that requests without auth or delegation are rejected, and that unlisted routes are blocked.

## Related

- [Authentication Decision Guide](/docs/decision-guides/authentication)
- [On-Behalf-Of Delegation](/docs/auth/on-behalf-of)
- [Token Exchange](/docs/auth/token-exchange)

---
id: security-checklist
title: Security Hardening Checklist
weight: 35
---

Use this checklist after installing a self-hosted Medplum cluster, and again before each production launch or security review. It covers the **application-layer** configuration of the Medplum server and its projects. For network, secrets, and patching guidance, see [Self-Hosting Best Practices](/docs/self-hosting/best-practices#security-hygiene).

Each item names the setting, how to check its current value, and the recommended value. Server settings are read from your [server config](/docs/self-hosting/server-config) (AWS Parameter Store, a JSON file, or `MEDPLUM_*` environment variables). Project settings live on the `Project` resource and can only be changed by a [Super Admin](/docs/self-hosting/super-admin-guide).

{{< tip title="Running the checks" >}}

The commands below use the [Medplum CLI](/docs/self-hosting/super-admin-cli), signed in as a Super Admin and pointed at your server. Replace `<projectId>` with the ID of each project you check. Changes to server config take effect after the server restarts.

{{< /tip >}}

## Summary

| Area                | Setting                                                | Recommended                                   | Default                 |
| ------------------- | ------------------------------------------------------ | --------------------------------------------- | ----------------------- |
| Registration        | `registerEnabled`                                      | `false`, unless you need self-service sign-up | `true`                  |
| Registration        | `newProjectRegistrationEnabled`                        | `false`                                       | `true`                  |
| Registration        | `Project.setting` `openPatientRegistration`            | Unset, unless patients self-register          | Unset (off)             |
| Default credentials | `defaultSuperAdminEmail` / `defaultSuperAdminPassword` | Changed before first start, then removed      | `admin@example.com`     |
| Super Admin         | `Project.superAdmin`                                   | One project, a small named list of members    | Seed project only       |
| Access policies     | `ProjectMembership.accessPolicy` / `access`            | Set on every non-admin membership             | Profile default         |
| Storage             | Bucket public access                                   | Blocked                                       | Blocked (AWS CDK)       |
| Storage             | `signingKey`, `signingKeyId`                           | Set                                           | See [Storage](#storage) |
| Storage             | `Binary.securityContext`                               | Set on every PHI-bearing `Binary`             | Unset                   |
| CORS                | `allowedOrigins`                                       | Explicit list of your app origins; never `*`  | `appBaseUrl` only       |
| Authentication      | `Project.setting` `mfaRequired`                        | `true` for staff projects                     | `false`                 |
| Authentication      | `ClientApplication.accessTokenLifetime`                | `1h` or shorter                               | `1h`                    |
| Authentication      | `ClientApplication.refreshTokenLifetime`               | As short as your workflows allow              | `2w`                    |
| Bots                | `Project.features` `bots`                              | Only on projects that run Bots                | Off                     |
| Bots                | `vmContextBotsEnabled`                                 | `false`                                       | `false`                 |
| Outbound requests   | `allowUnsafeOutbound`                                  | `false`                                       | `false`                 |
| Audit logging       | `saveAuditEvents` and/or `logAuditEvents`              | At least one `true`                           | `false`                 |

## Registration

### Server-wide registration

By default, anyone who can reach your server can create a user account and a new project. Most self-hosted deployments should turn this off.

| Setting                                                                                           | Effect when `false`                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`registerEnabled`](/docs/self-hosting/server-config#registerenabled)                             | Rejects all password registration (`/auth/newuser`), including open patient registration, and all new project creation (`/auth/newproject`, and Google sign-up without a project). |
| [`newProjectRegistrationEnabled`](/docs/self-hosting/server-config#newprojectregistrationenabled) | Rejects new project creation, but still lets users register into an existing project that allows it, such as open patient registration.                                            |

Set `registerEnabled` to `false` unless patients or other users need to sign themselves up. If they do, keep `registerEnabled` on and set `newProjectRegistrationEnabled` to `false` so that sign-up cannot create new projects.

Related settings:

- [`requireVerifiedEmailForProjectCreation`](/docs/self-hosting/server-config#requireverifiedemailforprojectcreation): if you allow project creation, require a verified email first.
- `Project.setting` `allowedPractitionerEmailDomain`: limit Practitioner invites in a project to your organization's email domains.
- [`blockedEmailDomains`](/docs/self-hosting/server-config#blockedemaildomains): reject Practitioner invites to listed email domains in every project, such as disposable email providers.

The two email domain settings only apply to invites. They do not apply to self-registration; use `registerEnabled` and `newProjectRegistrationEnabled` for that.

**Verify:** Try to register with an email address that is not in any project. With `registerEnabled` set to `false`, the server responds with `Registration is disabled`.

```bash
curl -s -X POST "https://api.example.com/auth/newuser" \
  -H "Content-Type: application/json" \
  -d '{"firstName":"Test","lastName":"User","email":"security-check@example.com","password":"correct-horse-battery-staple"}'
```

### Open patient registration

[Open patient registration](/docs/user-management/open-patient-registration) is off by default. When it is on, anyone who knows the project ID can register as a Patient and receive the project's default Patient access policy. Turn it on only in projects that need it, and review that policy before you do.

**Verify:** For each project, `openPatientRegistration` should be absent or `false`, unless the project is meant to accept patient sign-ups.

```bash
medplum get 'Project/<projectId>' | jq '.setting[]? | select(.name == "openPatientRegistration")'
```

## Default Super Admin credentials

On first start, the server creates a Super Admin user from [`defaultSuperAdminEmail`](/docs/self-hosting/server-config#defaultsuperadminemail) and [`defaultSuperAdminPassword`](/docs/self-hosting/server-config#defaultsuperadminpassword). If these are not set, the user is `admin@example.com` with the password `medplum_admin`.

- [ ] Sign in as the seeded Super Admin and change the password immediately, or set both values before the first start.
- [ ] Remove `defaultSuperAdminPassword` and `defaultSuperAdminClientSecret` from your config after the first start. They are only read the first time the server seeds an empty database.
- [ ] If `defaultSuperAdminClientId` and `defaultSuperAdminClientSecret` were both set at first start, the server created a Super Admin `ClientApplication` that stays active. Rotate its secret with [`$rotate-secret`](/docs/api/fhir/operations/rotate-client-secret), or delete the client if you do not use it.
- [ ] Enable MFA on the Super Admin account (see [Authentication](#authentication)).

**Verify:** Signing in as `admin@example.com` with `medplum_admin` fails.

## Super Admin

Members of any project with `Project.superAdmin` set to `true` can read and change every resource on the server, including other projects and users, and can run server-wide admin operations. See the [Super Admin Guide](/docs/self-hosting/super-admin-guide).

- [ ] Only one project has `superAdmin` set to `true`, normally the seeded "Super Admin" project.
- [ ] Its members are a short, named list of operators. Review it on a regular schedule.
- [ ] No application traffic, Bots, or integrations run in the Super Admin project. Create a separate project for each application, and use Super Admin only for server administration.
- [ ] `ClientApplication`s in the Super Admin project are reviewed and their secrets are rotated with [`$rotate-secret`](/docs/api/fhir/operations/rotate-client-secret).

**Verify:** List every project with Super Admin, then list the members of each.

```bash
medplum get 'Project?_count=1000&_elements=name,superAdmin' \
  | jq '.entry[]?.resource | select(.superAdmin == true) | {id, name}'

medplum get 'ProjectMembership?project=Project/<projectId>&_count=1000&_elements=profile,admin,active' \
  | jq '.entry[]?.resource | {profile: .profile.display, admin, active}'
```

If you have more than 1,000 projects, follow the `next` links in the response.

## Access policies

A [`ProjectMembership`](/docs/api/fhir/medplum/projectmembership) with no access policy has read and write access to every resource in its project. Restrict users, Bots, and `ClientApplication`s with [access policies](/docs/access/access-policies).

- [ ] Each project has `defaultAccessPolicies` for every profile type it uses. New projects get these automatically; projects created before this feature may not. See [Default Access Policies](/docs/access/access-policies#default-access-policies).
- [ ] Every non-admin membership has an `accessPolicy` or `access` entry, and admin memberships use the project's `Admin` default where one exists.
- [ ] Policies for patients, caregivers, and tenants use parameterized criteria (`%patient`, or a tenant parameter such as `%organization`) rather than one policy per user. See [Parameterized Policies](/docs/access/access-policies#parameterized-policies) and [Multi-Tenant Access Control](/docs/access/multi-tenant-access-policy).
- [ ] Access rules are enforced by access policies on the server, not by filtering in application code.
- [ ] If users must only connect from known networks, policies include [IP access rules](/docs/access/ip-access-rules) that end with a `*` block rule. The server trusts one proxy hop for the client IP, so check the IP the server records (`AuditEvent.agent.network.address`) if you add proxies in front of the load balancer.

**Verify:** Check the project's defaults, then list memberships that have no access policy.

```bash
medplum get 'Project/<projectId>' | jq '.defaultAccessPolicies'

medplum get 'ProjectMembership?project=Project/<projectId>&_count=1000&_elements=profile,admin,accessPolicy,access' \
  | jq '.entry[]?.resource | select(.accessPolicy == null and .access == null) | {id, profile: .profile.reference, admin}'
```

Each membership this returns has unrestricted access to the project.

## Storage

Binary content (files, PDFs, images) is stored outside the database, in S3, Azure Blob Storage, Google Cloud Storage, or a local directory. Clients download it through short-lived presigned URLs.

- [ ] **The bucket is not public.** The AWS CDK stack creates the storage bucket with all public access blocked, S3-managed encryption, TLS required, and versioning. If you created the bucket yourself or use another cloud, confirm the equivalent settings.
- [ ] **A persistent signing key is configured.** Set [`signingKey`](/docs/self-hosting/server-config#signingkey-required), [`signingKeyId`](/docs/self-hosting/server-config#signingkeyid-required), and [`signingKeyPassphrase`](/docs/self-hosting/server-config#signingkeypassphrase-required). See [Presigned URLs](/docs/self-hosting/presigned-urls). Download URLs are signed either way, but without these settings: on AWS, the server returns S3 presigned URLs that go straight to the bucket instead of through CloudFront; with built-in storage, the server generates a temporary key for each process, so URLs fail across a cluster and after a restart. Presigned URLs expire after one hour; this is not configurable.
- [ ] **`Binary` resources that hold PHI have a `securityContext`.** Without one, any user who can read `Binary` can download the file if they know its ID. See [Binary Security Context](/docs/access/binary-security-context).
- [ ] **PHI is not stored inline in `Attachment.data`.** Upload files as `Binary` resources and reference them with `Attachment.url`.
- [ ] **Malware scanning is on**, if users upload files. On AWS, set the CDK `guardDutyMalwareProtectionEnabled` setting and follow [Update Bucket Policies](/docs/self-hosting/install-on-aws#update-bucket-policies). See also [`Binary/$scan`](/docs/api/fhir/operations/binary-scan).
- [ ] **Stored Bot inputs are expired.** [`storeBotInput`](/docs/self-hosting/server-config#storebotinput) writes every Bot input to the storage bucket and is on by default. Set it to `false`, or set the CDK [`storageBotInputExpirationDays`](/docs/self-hosting/aws-cdk-settings#storagebotinputexpirationdays) setting.

**Verify:** Request an object from the bucket without a signature. It should be denied.

```bash
aws s3api get-public-access-block --bucket <storageBucketName>
curl -s -o /dev/null -w '%{http_code}\n' "https://storage.example.com/binary/<binaryId>/<versionId>"
```

The first command should report all four settings as `true`. The second should return `403` (or `401`).

The server does not allow searching `Binary`, so `securityContext` cannot be audited with a single query. Review the code paths in your application that upload files: every `createAttachment` or `createBinary` call should pass `securityContext`. To spot-check an existing file, read the `Binary` as FHIR JSON:

```bash
medplum get 'Binary/<binaryId>' | jq '{id, contentType, securityContext}'
```

A `null` `securityContext` means the file is only protected by the reader's access to `Binary`.

## CORS

[`allowedOrigins`](/docs/self-hosting/server-config#allowedorigins) controls which browser origins can call the API. [`appBaseUrl`](/docs/self-hosting/server-config#appbaseurl-required) is always allowed.

- [ ] `allowedOrigins` lists only the exact origins of your own applications, for example `https://app.example.com,https://portal.example.com`.
- [ ] `allowedOrigins` is not `*`. With `*`, the server allows **any** origin and sends `Access-Control-Allow-Credentials: true`.
- [ ] Development origins such as `http://localhost:3000` are not in production config.

**Verify:** A request from an unknown origin should not get an `Access-Control-Allow-Origin` header.

```bash
curl -s -o /dev/null -D - "https://api.example.com/fhir/R4/metadata" -H "Origin: https://evil.example" \
  | grep -i access-control-allow-origin
```

No output means the origin was rejected. Repeat with your app's origin to confirm it is allowed. Use a `/fhir/` path as above: paths outside the API never get CORS headers, so an empty result there proves nothing. See [Setting Up CORS](/docs/self-hosting/setting-up-cors).

## Authentication

- [ ] **MFA is required** for staff projects. Set `mfaRequired` to `true` in `Project.setting`. See [Requiring MFA for all Project users](/docs/auth/mfa#requiring-mfa-for-all-project-users).
- [ ] **External identity providers** are used where your organization has one. See [External Identity Providers](/docs/auth/external-identity-providers) and [Domain-level Identity Providers](/docs/auth/domain-level-identity-providers). If you set [`externalAuthProviders`](/docs/self-hosting/server-config#externalauthproviders), list only issuers you control.
- [ ] **Token lifetimes are short.** Access tokens default to one hour and refresh tokens to two weeks. Set `accessTokenLifetime` and `refreshTokenLifetime` on each `ClientApplication` to match your security requirements. See [Session Management](/docs/auth/session-management).
- [ ] **Each `ClientApplication` has its own access policy.** A [client credentials](/docs/auth/client-credentials) client should only reach the resources its integration needs. Do not reuse one client across integrations.
- [ ] **Client secrets are rotated** on a schedule and after any suspected exposure, with [`$rotate-secret`](/docs/api/fhir/operations/rotate-client-secret).
- [ ] **Client secrets and access tokens are never sent to a browser.** Browser apps should use the authorization code flow with PKCE, not client credentials.
- [ ] **Rate limits are on.** [`rateLimitsEnabled`](/docs/self-hosting/server-config#ratelimitsenabled) is not `false`; when it is `false`, no rate limit or FHIR quota is enforced. Leave [`defaultRateLimit`](/docs/self-hosting/server-config#defaultratelimit), [`defaultAuthRateLimit`](/docs/self-hosting/server-config#defaultauthratelimit), and [`defaultMfaRateLimit`](/docs/self-hosting/server-config#defaultmfaratelimit) at their defaults or lower. See [Rate Limits](/docs/rate-limits).

**Verify:**

```bash
medplum get 'Project/<projectId>' | jq '.setting[]? | select(.name == "mfaRequired")'

medplum get 'ClientApplication?_count=1000&_elements=name,accessTokenLifetime,refreshTokenLifetime' \
  | jq '.entry[]?.resource | {id, name, accessTokenLifetime, refreshTokenLifetime}'
```

A missing lifetime means the default (`1h` access, `2w` refresh).

## Bots and secrets

[Bots](/docs/bots) run custom code with the permissions of their own `ProjectMembership`.

- [ ] **The `bots` feature is only on projects that need it.** Only a Super Admin can change `Project.features`. Review [`defaultProjectFeatures`](/docs/self-hosting/server-config#defaultprojectfeatures) so new projects do not get it automatically.
- [ ] **Bots have their own access policy.** The `Bot` default policy is read and write on most resources. Narrow it to what each Bot needs. See [Default Access Policies](/docs/access/access-policies#default-access-policies).
- [ ] **Only trusted users can create and deploy Bots.** The `Practitioner`, `Bot`, and `ClientApplication` default policies make `Bot` read-only. Grant write access to `Bot` only to the people and CI clients who deploy them.
- [ ] **Secrets live in `Project.secret`, not in Bot code.** See [Bot Secrets](/docs/bots/bot-secrets). Only project admins can read `Project.secret`.
- [ ] **`vmContextBotsEnabled` is `false`** unless you trust all Bot code on the server. VM Context Bots run inside the Medplum server process rather than an isolated runtime such as AWS Lambda.
- [ ] **`allowUnsafeOutbound` is `false`.** It lets server-side requests reach private and local network addresses. Turn it on only for on-premises deployments that must reach trusted internal services.

**Verify:** List the projects that can run Bots.

```bash
medplum get 'Project?features=bots&_count=1000&_elements=name' | jq '.entry[]?.resource | {id, name}'
```

## Audit logging

Medplum creates an `AuditEvent` for each authentication event and RESTful operation. Configure where they go.

| Setting                                                                   | Effect                                                                                                                                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`saveAuditEvents`](/docs/self-hosting/server-config#saveauditevents)     | Saves `AuditEvent` resources in the database. Project admins can search them in their project.                                                                        |
| [`logAuditEvents`](/docs/self-hosting/server-config#logauditevents)       | Writes each `AuditEvent` as JSON to the server log, for shipping to your log platform or SIEM.                                                                        |
| [`redactAuditEvents`](/docs/self-hosting/server-config#redactauditevents) | Removes human-readable details, such as patient names, from saved and logged events. Can also be turned on per project with `redactAuditEvents` in `Project.setting`. |

- [ ] At least one of `saveAuditEvents` or `logAuditEvents` is `true`.
- [ ] If you use `logAuditEvents`, server logs are retained for as long as your compliance requirements state and access to them is restricted.
- [ ] If you use `saveAuditEvents`, plan for database growth: most API requests add a row.
- [ ] `redactAuditEvents` is `true` if audit logs are sent to a system that should not hold PHI.

**Verify:** Make a request, then confirm a matching `AuditEvent` exists.

```bash
medplum get 'AuditEvent?_sort=-_lastUpdated&_count=5&_elements=type,subtype,recorded,agent'
```

With only `logAuditEvents` on, search your server logs for `"resourceType":"AuditEvent"` instead.

## See also

- [Self-Hosting Best Practices](/docs/self-hosting/best-practices)
- [Server Config](/docs/self-hosting/server-config)
- [Project Settings](/docs/self-hosting/project-settings)
- [Access Policies](/docs/access/access-policies)
- [Super Admin Guide](/docs/self-hosting/super-admin-guide)

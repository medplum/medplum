---
id: project-security-health-check
title: Project $security-health-check
weight: 100
---

The `$security-health-check` operation reviews a project's memberships, client applications and access policies against Medplum's recommended security practices. It returns a list of findings ranked by severity, plus every admin membership and every client application membership with its security posture.

The operation is in alpha. Checks and output fields may change, and new checks will be added over time.

{{< note title="Admin required" >}}
Requires [project admin](/docs/access/admin) or super admin access. Project admins can only check their own project. Tokens limited by SMART resource scopes (such as `user/Observation.rs`) are rejected.
{{< /note >}}

## Medplum App

In the Medplum App, open **Project Admin** → **Security Health Check** ([`/admin/security`](https://app.medplum.com/admin/security)). The page shows the last saved report, or runs a check if the project has none. Click **Run again** to check the project again after making changes.

## Run a check

```
POST [base]/Project/{projectId}/$security-health-check
```

The operation takes no input parameters. Each call runs a new check, saves the result as the project's latest report, and returns it.

{{< tabs >}}
{{< tab value="ts" label="TypeScript" >}}

```typescript
const params = await medplum.post(medplum.fhirUrl('Project', projectId, '$security-health-check'), {
  resourceType: 'Parameters',
});
```

{{< /tab >}}
{{< tab value="curl" label="cURL" >}}

```bash
curl -X POST 'https://api.medplum.com/fhir/R4/Project/{projectId}/$security-health-check' \
  -H 'Authorization: Bearer MY_ACCESS_TOKEN' \
  -H 'Content-Type: application/fhir+json' \
  -d '{"resourceType":"Parameters"}'
```

{{< /tab >}}
{{< /tabs >}}

## Get the last saved report

```
GET [base]/Project/{projectId}/$security-health-check-report
```

Returns the most recent report saved by `$security-health-check`, with the same output parameters. Returns `404 Not Found` if the project has no saved report. It has the same access requirements as running a check.

{{< tabs >}}
{{< tab value="ts" label="TypeScript" >}}

```typescript
const params = await medplum.get(medplum.fhirUrl('Project', projectId, '$security-health-check-report'), {
  cache: 'no-cache',
});
```

{{< /tab >}}
{{< tab value="curl" label="cURL" >}}

```bash
curl 'https://api.medplum.com/fhir/R4/Project/{projectId}/$security-health-check-report' \
  -H 'Authorization: Bearer MY_ACCESS_TOKEN'
```

{{< /tab >}}
{{< /tabs >}}

## Output parameters

| Parameter   | Cardinality | Description                                                                  |
| ----------- | ----------- | ---------------------------------------------------------------------------- |
| `checkedAt` | 1..1        | When the check ran.                                                          |
| `finding`   | 0..\*       | One finding, most severe first. See [Findings](#findings).                   |
| `admin`     | 0..\*       | One membership with project admin privileges, owner first.                   |
| `client`    | 0..\*       | One client application membership, riskiest first (no policy, no IP limits). |

Each `finding` has these parts:

| Part          | Type      | Description                                                         |
| ------------- | --------- | ------------------------------------------------------------------- |
| `code`        | code      | The check that produced the finding, for example `client-no-policy` |
| `severity`    | code      | `critical`, `high`, `medium` or `low`                               |
| `title`       | string    | One-line summary                                                    |
| `description` | string    | The risk and how to address it                                      |
| `membership`  | Reference | The `ProjectMembership` the finding is about, when there is one     |
| `target`      | Reference | The membership's profile, when there is one                         |

Each `admin` has `membership`, `profile`, `name`, `active`, `owner` and zero or more `accessPolicy` parts.

Each `client` has `membership`, `profile`, `name`, `active`, `admin`, `hasPolicy`, `policiesResolved`, zero or more `accessPolicy`, `ipRestricted`, `canWriteBots`, `secretAgeDays` and `secretAgeIsLowerBound` parts. When `policiesResolved` is `false`, at least one assigned access policy could not be read, so `ipRestricted` is not known. `secretAgeDays` is omitted for clients without a secret. When `secretAgeIsLowerBound` is `true`, the secret is at least that old.

### Example response

```json
{
  "resourceType": "Parameters",
  "parameter": [
    { "name": "checkedAt", "valueDateTime": "2026-12-01T17:00:00.000Z" },
    {
      "name": "finding",
      "part": [
        { "name": "code", "valueCode": "client-no-policy" },
        { "name": "severity", "valueCode": "critical" },
        { "name": "title", "valueString": "Client \"Integration\" has no access policy or IP restriction" },
        {
          "name": "description",
          "valueString": "This client can read and write every resource in the project from any IP address. ..."
        },
        { "name": "membership", "valueReference": { "reference": "ProjectMembership/f47ac10b-58cc-4372-a567-0e02b2c3d479" } },
        { "name": "target", "valueReference": { "reference": "ClientApplication/6ba7b810-9dad-11d1-80b4-00c04fd430c8" } }
      ]
    },
    {
      "name": "admin",
      "part": [
        { "name": "membership", "valueReference": { "reference": "ProjectMembership/a1b2c3d4-e5f6-7890-abcd-ef1234567890" } },
        { "name": "profile", "valueReference": { "reference": "Practitioner/abc123" } },
        { "name": "name", "valueString": "Alice Smith" },
        { "name": "active", "valueBoolean": true },
        { "name": "owner", "valueBoolean": true },
        { "name": "accessPolicy", "valueReference": { "reference": "AccessPolicy/def456" } }
      ]
    },
    {
      "name": "client",
      "part": [
        { "name": "membership", "valueReference": { "reference": "ProjectMembership/f47ac10b-58cc-4372-a567-0e02b2c3d479" } },
        { "name": "profile", "valueReference": { "reference": "ClientApplication/6ba7b810-9dad-11d1-80b4-00c04fd430c8" } },
        { "name": "name", "valueString": "Integration" },
        { "name": "active", "valueBoolean": true },
        { "name": "admin", "valueBoolean": false },
        { "name": "hasPolicy", "valueBoolean": false },
        { "name": "policiesResolved", "valueBoolean": true },
        { "name": "ipRestricted", "valueBoolean": false },
        { "name": "canWriteBots", "valueBoolean": true },
        { "name": "secretAgeDays", "valueInteger": 42 },
        { "name": "secretAgeIsLowerBound", "valueBoolean": false }
      ]
    }
  ]
}
```

## Saved reports

Each check is saved as a `DocumentReference` with the identifier system `https://medplum.com/fhir/security-health-check-report`. The report itself is a JSON `Binary` attachment that uses the Project as its security context, so only members who can read the Project can read it. The `DocumentReference` holds no findings. Its `author` is the Practitioner who ran the check, when there is one.

`$security-health-check-report` only returns reports saved by the server whose attachment is unchanged. A `DocumentReference` created through the API, or a report whose `Binary` was changed afterwards, is ignored. Use `$security-health-check-report` rather than reading these resources directly.

## Findings

| Code                      | Severity        | Meaning                                                                        |
| ------------------------- | --------------- | ------------------------------------------------------------------------------ |
| `client-no-policy`        | critical        | A client has no access policy, so it can read and write everything from any IP |
| `client-admin`            | critical to low | A client is a project admin; severity depends on what its access policy allows |
| `client-writes-bots`      | high or medium  | A client can create or modify Bots; high without IP restrictions               |
| `client-no-ip`            | medium          | A client's access policy has no IP restriction                                 |
| `client-secret-age`       | medium          | A client secret has not been rotated in more than 180 days                     |
| `no-policy`               | high            | A staff member or Bot has no access policy                                     |
| `patient-no-policy`       | high            | An active patient membership has no access policy                              |
| `patient-wildcard-policy` | high            | An active patient membership has a policy granting all resource types          |
| `policy-unresolved`       | medium          | An assigned access policy could not be read, so it was not checked             |
| `staff-admins`            | medium          | More than 3 staff admins, or more than 25% of staff when there are 8 or more   |
| `staff-public-email`      | medium          | Staff users have public email addresses such as gmail.com                      |
| `email-domain-lock`       | medium          | Staff share one or two email domains, but no domain lock is set                |
| `findings-truncated`      | varies          | More than 1,000 findings; only the first 1,000 are listed                      |

Each check lists at most 100 findings. Beyond that, one summary finding with the same `code` and no `membership` says more were found. Patient checks do not count the extra patients; other checks give the full count.

IP restrictions are evaluated as at login: rules from the membership's access policies are applied in order, and the first matching rule wins. A client counts as IP restricted when the first rule matching `*` is a `block` rule.

## Related

- [Access Policies](/docs/access/access-policies) — Resource and IP access rules
- [IP Address Rules](/docs/access/ip-access-rules)
- [Project Admin](/docs/access/admin)

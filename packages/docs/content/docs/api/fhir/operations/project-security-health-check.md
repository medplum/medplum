---
id: project-security-health-check
title: Project $security-health-check
weight: 100
---

The `$security-health-check` operation reviews a project's memberships, client applications and access policies against Medplum's recommended security practices. The operation is in alpha.

{{< note title="Admin required" >}}
Requires [project admin](/docs/access/admin) or super admin access. Project admins can only check their own project. Tokens limited by SMART resource scopes are rejected.
{{< /note >}}

```
POST [base]/Project/{projectId}/$security-health-check
GET  [base]/Project/{projectId}/$security-health-check-report
```

`POST` runs a check, saves it as the project's latest report and returns it. `GET` returns the latest saved report, or `404 Not Found` if there is none.

## Input parameters

None.

## Output parameters

| Parameter   | Cardinality | Description                                                                                                                                                                                          |
| ----------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkedAt` | 1..1        | When the check ran.                                                                                                                                                                                  |
| `finding`   | 0..\*       | Parts: `code`, `severity` (`critical`, `high`, `medium` or `low`), `title`, `description`, and optional `membership` and `target` references. Most severe first.                                     |
| `admin`     | 0..\*       | Parts: `membership`, `profile`, `name`, `active`, `owner`, `accessPolicy` (0..\*). Owner first.                                                                                                      |
| `client`    | 0..\*       | Parts: `membership`, `profile`, `name`, `active`, `admin`, `hasPolicy`, `policiesResolved`, `accessPolicy` (0..\*), `ipRestricted`, `canWriteBots`, `secretAgeDays` (0..1), `secretAgeIsLowerBound`. |

Finding codes: `client-no-policy`, `client-admin`, `client-writes-bots`, `client-no-ip`, `client-secret-age`, `no-policy`, `patient-no-policy`, `patient-wildcard-policy`, `policy-unresolved`, `staff-admins`, `staff-public-email`, `email-domain-lock` and `findings-truncated`. Each check lists at most 100 findings, followed by one summary finding when there are more.

## Example

```typescript
const report = await medplum.post(medplum.fhirUrl('Project', projectId, '$security-health-check'), {
  resourceType: 'Parameters',
});
```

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
        { "name": "description", "valueString": "This client can read and write every resource in the project from any IP address. ..." },
        { "name": "membership", "valueReference": { "reference": "ProjectMembership/f47ac10b-58cc-4372-a567-0e02b2c3d479" } },
        { "name": "target", "valueReference": { "reference": "ClientApplication/6ba7b810-9dad-11d1-80b4-00c04fd430c8" } }
      ]
    }
  ]
}
```

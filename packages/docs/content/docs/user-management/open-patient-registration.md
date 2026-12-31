---
id: open-patient-registration
title: Open Patient Registration
---

## Introduction

Most patient facing healthcare apps ask patients to self-enroll through a registration flow.

Medplum projects can be easily configured to allow open patient registration so that patients can sign up for Medplum accounts without being invited by a project administrator.

## Enabling Open Patient Registration

Open registration stays off until the project opts in and has a Patient access policy:

1. **Turn on `openPatientRegistration`** - Add an entry to [`Project.setting`](/docs/self-hosting/project-settings) with `name` `openPatientRegistration` and `valueBoolean` `true`.
2. **Set the Patient access policy** - Self-registered patients receive the `Patient` entry in [`Project.defaultAccessPolicies`](/docs/access/access-policies#default-access-policies). New projects already have that entry, scoped to the patient's own data. Replace it to use a different [`AccessPolicy`](/docs/api/fhir/medplum/accesspolicy).

Anyone who knows the project ID can then register as a Patient and receives that policy. To turn open registration off, set `openPatientRegistration` to `false` or remove it. Removing the Patient policy also turns it off. Changes affect future registrations only, not existing patients.

```json
{
  "resourceType": "Project",
  "setting": [
    {
      "name": "openPatientRegistration",
      "valueBoolean": true
    }
  ],
  "defaultAccessPolicies": [
    {
      "profileType": "Patient",
      "accessPolicy": { "reference": "AccessPolicy/example-patient-policy" }
    }
  ]
}
```

{{< note >}}

Medplum 6.0.0 removes `Project.defaultPatientAccessPolicy`. Medplum 5.3.0 moved existing values into the `Patient` entry of `defaultAccessPolicies`, and 6.0.0 moves any values written after that. Open registration, [patient invites](/docs/app/invite) that omit an access policy, and [SCIM](/docs/api/scim/users) patient provisioning use only the `Patient` entry. Restoring an archive or a soft-deleted Project from before 5.3.0 can bring back `defaultPatientAccessPolicy`. The server ignores it. A PUT that includes it fails schema validation. Set the `Patient` entry in `defaultAccessPolicies` instead.

{{< /note >}}

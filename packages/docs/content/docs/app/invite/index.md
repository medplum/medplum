---
id: invite
title: Invite a user
weight: 40
---

This guide explains how to invite another user to your Medplum project.

<img alt="Admin Users Page" src="/docs/app/invite/admin-users-page.png" style="max-width: 75%"/>

1. Open the Medplum app in your browser: https://app.medplum.com/. If you don't have an account yet, see the [Register](../tutorials/register) page.
2. Navigate to the [Project Admin](https://app.medplum.com/admin/project) page at [https://app.medplum.com/admin/project](https://app.medplum.com/admin/project).
3. Click on the "Users" tab.
4. Click on the "Invite new user" link at the bottom of the screen.

<img alt="Invite New User" src="/docs/app/invite/invite-new-user.png" style="max-width: 75%"/>

5. Select the new user's Role. A user's role defines which FHIR resource type represents the user in this project, and can take one of the following values:
   1. **Practitioner:** This is the most common profile type. Applies to any user who is involved in administering care, including physicians, technicians, engineers, IT staff, and customer service representatives.
   2. **Patient:** This is the profile for any users who are the beneficiary of care.
   3. **RelatedPerson:** This profile represents users who are related to a patient and need access to some of their clinical data, but who don't benefit directly from care. This is typically used for parents/guardians for pediatric patients, or spouses of patients who aren't being treated themselves.
6. Fill in the user details such as first name, last name, and email address. For a RelatedPerson, also select the **Patient** this person is related to.
7. For advanced security features, you can configure an [AccessPolicy](/docs/access/access-policies). An AccessPolicy allows you to specify which resource types users can read and write. For **Patient** users, if no access policy is selected here, the project's `Patient` entry in `defaultAccessPolicies` is applied. Other users get the project's default for their profile type. Every membership needs an access policy, so if the project has no matching default, you must select one. See [Default Access Policies](/docs/access/access-policies#default-access-policies).
8. By default, Medplum will send a welcome email to the new user. You can toggle the "Send email" checkbox if you do not want to send an email. (You may also be interested in [Custom Emails](/docs/user-management/custom-emails)).
9. You can optionally add the new user as a Project Administrator by checking the "Admin" checkbox. See the [User Admin Guide](/docs/user-management#user-administration-via-medplum-app) for more details and how to do this using the API.
10. By default, Practitioners are created as **server-scoped users**, meaning their `User` resource exists at the server level and can be added to multiple Medplum projects (useful for developers and administrators). Checking **"Project Scoped"** creates a **project-scoped user** whose `User` resource is tied exclusively to this project. Project-scoped users are recommended for real practicing clinicians and patients who will only interact with a single production project. Note that project-scoped Practitioners must be invited separately into each project they need access to. For more details and implications (such as custom email flows and password resets), see [Project vs Server Scoped Users](/docs/user-management/project-vs-server-scoped-users).
11. To require the new user to enroll in Multi-Factor Authentication (MFA), check the **"MFA Required"** checkbox. When enabled, on their first login they will be prompted to configure an authenticator app (e.g. Google Authenticator, Microsoft Authenticator, or Authy) before gaining access. See [Multi-Factor Authentication](/docs/auth/mfa) for more details.
12. Click "Invite" when the user details are ready.

When you click "Invite", the system will send an email to the user with instructions how to activate their new account.

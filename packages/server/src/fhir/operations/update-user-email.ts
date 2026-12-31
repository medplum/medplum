// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import {
  allOk,
  append,
  badRequest,
  concatUrls,
  forbidden,
  getReferenceString,
  normalizeErrorString,
  notFound,
  OperationOutcomeError,
  Operator,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Project, ProjectMembership, ResourceType, User } from '@medplum/fhirtypes';
import { retireAllSecurityRequests } from '../../auth/securityrequest';
import { revokeUserLogins } from '../../auth/setpassword';
import { verifyEmail } from '../../auth/verifyemail';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import { sendEmail } from '../../email/email';
import { getLogger } from '../../logger';
import { readIfPresent } from '../../util/not-found';
import { membershipProfileTypes, readMembershipReference } from '../projectmembership';
import type { Repository } from '../repo';
import { getGlobalSystemRepo, getProjectSystemRepo } from '../repo';
import { makeOperationDefinition } from './definitions';
import { parseInputParameters } from './utils/parameters';

const op = makeOperationDefinition(
  { scope: 'instance', resource: 'User' },
  {
    name: 'update-user-email',
    code: 'update-email',
    parameter: [
      {
        use: 'in',
        name: 'email',
        type: 'string',
        min: 1,
        max: '1',
        documentation: 'The new email to be set on the User',
      },
      {
        use: 'in',
        name: 'updateProfileTelecom',
        type: 'boolean',
        min: 0,
        max: '1',
        documentation: 'If true, add the new email to the associated profile resource',
      },
      {
        use: 'in',
        name: 'skipEmailVerification',
        type: 'boolean',
        min: 0,
        max: '1',
        documentation: 'If true, do not send the verification email and mark the email as non-verified',
      },
      {
        use: 'in',
        name: 'sendEmail',
        type: 'boolean',
        min: 0,
        max: '1',
        documentation:
          'If false, create the email verification request but do not send the built-in verification email. Default true.',
      },
      {
        use: 'out',
        name: 'return',
        type: 'User',
        min: 1,
        max: '1',
        documentation: 'The updated User resource',
      },
    ],
  }
);

type InputParams = {
  email: string;
  updateProfileTelecom?: boolean;
  skipEmailVerification?: boolean;
  sendEmail?: boolean;
};

const profileTypesWithTelecom: ResourceType[] = ['Patient', 'Practitioner', 'RelatedPerson'];

export async function updateUserEmailOperation(req: FhirRequest): Promise<FhirResponse> {
  const { project, membership, repo } = getAuthenticatedContext();
  if (!project.superAdmin && !membership.admin) {
    return [forbidden];
  }

  const params = parseInputParameters<InputParams>(op, req);
  const id = req.params.id;

  const user = await updateUser(id, params, project);
  // Older Users lack `meta.project`, which the caller's view filters on; ownership was established by `user.project`
  const owned = user.project?.reference === getReferenceString(project) && !user.meta?.project;
  return [allOk, await repo.toCallerView(owned ? { ...user, meta: { ...user.meta, project: project.id } } : user)];
}

async function updateUser(userId: string, params: InputParams, project: WithId<Project>): Promise<WithId<User>> {
  const systemRepo = await getProjectSystemRepo(project);
  const { user: updatedUser, verification } = await systemRepo.withTransaction(
    async (txRepo) => {
      // Ownership of a User is its `project` element; `meta.project` is missing on older Users, so the
      // repository's project filter cannot authorize them. A User the caller does not own answers like a
      // missing one, except a server-scoped member of the caller's project, which the caller already knows
      // through that membership.
      let user = await readIfPresent(() => txRepo.readResource<User>('User', userId));
      if (!user) {
        throw new OperationOutcomeError(notFound);
      }
      if (!project.superAdmin && user.project?.reference !== getReferenceString(project)) {
        const member =
          !user.project &&
          (await txRepo.searchOne<ProjectMembership>({
            resourceType: 'ProjectMembership',
            filters: [
              { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) },
              { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
            ],
          }));
        throw new OperationOutcomeError(member ? forbidden : notFound);
      }
      if (params.updateProfileTelecom && !user.project) {
        throw new OperationOutcomeError(badRequest('Cannot update profile of server-scoped User'));
      }

      const oldEmail = user.email;
      const newEmail = params.email.toLowerCase();
      user.email = newEmail;
      user.emailVerified = false;
      user = await txRepo.updateResource(user);

      await retireAllSecurityRequests(txRepo, user); // existing requests were issued for previous address
      await revokeUserLogins(txRepo, user);

      const verification = params.skipEmailVerification ? undefined : await verifyEmail(txRepo, user);

      if (params.updateProfileTelecom && user.project?.reference) {
        // Get membership for Project-scoped User
        const membership = await txRepo.searchOne<ProjectMembership>({
          resourceType: 'ProjectMembership',
          filters: [
            { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
            { code: 'project', operator: Operator.EQUALS, value: user.project.reference },
          ],
        });

        if (membership) {
          const profile = await readMembershipReference(
            txRepo,
            membership.project,
            membership.profile,
            membershipProfileTypes
          );
          if (profileTypesWithTelecom.includes(profile.resourceType)) {
            await updateProfileTelecom(txRepo, profile as WithId<ProfileResource>, oldEmail, newEmail);
          }
        }
      }

      return { user, verification };
    },
    {
      resourceTypes: ['Login', 'ProjectMembership', 'User', 'UserSecurityRequest', ...profileTypesWithTelecom],
      source: 'updateUserEmail.updateUser',
    }
  );

  // After commit, because the transaction may be retried or rolled back.
  if (verification && params.sendEmail !== false) {
    try {
      await sendVerificationEmail(verification.id, verification.secret, updatedUser, project, systemRepo);
    } catch (err) {
      // The change is already committed, so say so rather than surface a bare send error
      getLogger().warn('Verification email failed', { userId: updatedUser.id, err: normalizeErrorString(err) });
      throw new OperationOutcomeError({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'exception',
            details: { text: 'Email updated, but the verification email could not be sent' },
          },
        ],
      });
    }
  }
  return updatedUser;
}

async function updateProfileTelecom(
  repo: Repository,
  profile: WithId<ProfileResource>,
  oldEmail: string | undefined,
  newEmail: string
): Promise<WithId<ProfileResource>> {
  let telecom = profile.telecom;
  // Add new email if not already present
  if (!telecom?.some((contact) => contact.system === 'email' && contact.value === newEmail)) {
    telecom = append(telecom, { use: 'work', system: 'email', value: newEmail });
  }

  // Mark instances of the previous email as old
  if (oldEmail && oldEmail !== newEmail) {
    for (const contact of telecom) {
      if (contact.system === 'email' && contact.value === oldEmail) {
        contact.use = 'old';
      }
    }
  }
  profile.telecom = telecom;

  return repo.updateResource(profile);
}

async function sendVerificationEmail(
  id: string,
  secret: string,
  user: WithId<User>,
  project: WithId<Project>,
  repo: Repository
): Promise<void> {
  const url = concatUrls(getConfig().appBaseUrl, `verifyemail/${id}/${secret}`);

  // Use the target user's own project for project-level SMTP configuration.
  // A super admin may be operating across projects, so the caller's project is not authoritative.
  let emailProject: WithId<Project> | undefined;
  if (user.project) {
    emailProject =
      user.project.reference === getReferenceString(project)
        ? project
        : await getGlobalSystemRepo().readReference<Project>(user.project);
  }

  await sendEmail(
    repo,
    {
      to: user.email,
      subject: 'Medplum Email Address Updated',
      text: [
        'We received a request to update the email address associated with your Medplum account.',
        '',
        'Please click on the following link to verify your ability to receive emails:',
        '',
        url,
        '',
        'If you received this in error, you can safely ignore it.',
        '',
        'Thank you,',
        'Medplum',
        '',
      ].join('\n'),
    },
    emailProject
  );
}

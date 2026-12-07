// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  concatUrls,
  createReference,
  escapeSearchValue,
  getReferenceString,
  Operator,
  resolveId,
} from '@medplum/core';
import type { Project, ProjectMembership, User, UserSecurityRequest } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { body } from 'express-validator';
import { getConfig } from '../config/loader';
import { sendSystemEmail } from '../email/systemEmail';
import { sendOutcome } from '../fhir/outcomes';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { generateSecret } from '../oauth/keys';
import { makeValidationMiddleware } from '../util/validator';
import { isExternalAuth } from './method';
import { getSecurityRequestExpiration, supersedePriorSecurityRequests } from './securityrequest';

export const resetPasswordValidator = makeValidationMiddleware([
  body('email')
    .isEmail()
    .withMessage('Valid email address between 3 and 72 characters is required')
    .isLength({ min: 3, max: 72 })
    .withMessage('Valid email address between 3 and 72 characters is required'),
]);

export async function resetPasswordHandler(req: Request, res: Response): Promise<void> {
  const email = req.body.email.toLowerCase();
  if (await isExternalAuth(email)) {
    sendOutcome(res, badRequest('Cannot reset password for external auth. Contact your system administrator.'));
    return;
  }

  // Define filters for searching users
  const filters: Filter[] = [
    {
      code: 'email',
      operator: Operator.EXACT,
      value: escapeSearchValue(email), // Set the email value for exact matching
    },
  ];

  // If a specific project is associated with the request, add a project filter
  if (req.body.projectId) {
    filters.push({
      code: 'project',
      operator: Operator.EQUALS,
      value: 'Project/' + req.body.projectId, // Set the project value for equality matching
    });
  } else {
    // If project id not found in the request body then project should not present in the user
    filters.push({
      code: 'project',
      operator: Operator.MISSING,
      value: 'true',
    });
  }

  // Search for a user based on the defined filters
  const systemRepo = getGlobalSystemRepo();
  const user = await systemRepo.searchOne<User>({
    resourceType: 'User',
    filters,
  });

  if (!user) {
    // Per OWASP guidelines, send "ok" to prevent account enumeration attack
    // See: https://owasp.org/www-project-web-security-testing-guide/latest/4-Web_Application_Security_Testing/03-Identity_Management_Testing/04-Testing_for_Account_Enumeration_and_Guessable_User_Account
    sendOutcome(res, allOk);
    return;
  }

  const url = await resetPassword(systemRepo, user, 'reset', req.body.redirectUri);

  if (req.body.sendEmail !== false) {
    const project = await projectForReset(systemRepo, user);
    await sendSystemEmail(
      systemRepo,
      {
        to: user.email,
        subject: 'Sayvo Password Reset',
        text: [
          'Someone requested to reset your Sayvo password.',
          '',
          'Please click on the following link:',
          '',
          url,
          '',
          'If you received this in error, you can safely ignore it.',
          '',
          'Thank you,',
          'Sayvo',
          '',
        ].join('\n'),
      },
      project
    );
  }

  sendOutcome(res, allOk);
}

/**
 * Finds the clinic whose email settings a password reset should use.
 * A project-scoped user belongs to one project. A server-scoped user is used only when they belong to exactly one project,
 * which is how each Sayvo clinic's staff are set up. Anyone in several projects gets the server's shared sender.
 * @param systemRepo - The system repository to use.
 * @param user - The user resetting their password.
 * @returns The project, or undefined if there is not exactly one.
 */
async function projectForReset(systemRepo: SystemRepository, user: WithId<User>): Promise<WithId<Project> | undefined> {
  if (user.project) {
    return systemRepo.readReference<Project>(user.project);
  }
  const memberships = await systemRepo.searchResources<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [{ code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) }],
    count: 5,
  });
  const ids = [...new Set(memberships.map((m) => resolveId(m.project)).filter((id): id is string => !!id))];
  return ids.length === 1 ? systemRepo.readResource<Project>('Project', ids[0]) : undefined;
}

/**
 * Creates a "password change request" for the user.
 * Returns the URL to the password change request.
 * @param systemRepo - The system repository to use.
 * @param user - The user to create the password change request for.
 * @param type - The type of password change request.
 * @param redirectUri - Optional URI for redirection to the client application.
 * @returns The URL to reset the password.
 */
export async function resetPassword(
  systemRepo: SystemRepository,
  user: WithId<User>,
  type: UserSecurityRequest['type'],
  redirectUri?: string
): Promise<string> {
  // Invalidate any prior requests of this type, so that only the newest link works
  await supersedePriorSecurityRequests(systemRepo, user, type);

  // Create the password change request
  const { id, secret } = await systemRepo.createResource<UserSecurityRequest>({
    resourceType: 'UserSecurityRequest',
    meta: { project: resolveId(user.project) },
    type,
    user: createReference(user),
    secret: generateSecret(16),
    expiresAt: getSecurityRequestExpiration(type),
    redirectUri,
  });

  // Build the reset URL
  return concatUrls(getConfig().appBaseUrl, `setpassword/${id}/${secret}`);
}

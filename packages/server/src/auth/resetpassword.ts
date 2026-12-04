// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  concatUrls,
  escapeSearchValue,
  isConflict,
  OperationOutcomeError,
  Operator,
} from '@medplum/core';
import type { Project, User, UserSecurityRequest } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { getConfig } from '../config/loader';
import { sendEmail } from '../email/email';
import { sendOutcome } from '../fhir/outcomes';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { emailField, makeValidationMiddleware, optionalStringFields } from '../util/validator';
import { isExternalAuth } from './method';
import { createSecurityRequest } from './securityrequest';

export const resetPasswordValidator = makeValidationMiddleware([
  emailField('Valid email address between 3 and 72 characters is required').isLength({ min: 3, max: 72 }),
  ...optionalStringFields(['projectId', 'redirectUri']),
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

  let url: string;
  try {
    url = await resetPassword(systemRepo, user, 'reset', req.body.redirectUri);
  } catch (err) {
    if (err instanceof OperationOutcomeError && isConflict(err.outcome)) {
      // The User's owner or address changed after the lookup above, so it no longer matches the request.
      // Answer as for an unknown address (see above), without a link or an email.
      sendOutcome(res, allOk);
      return;
    }
    throw err;
  }

  if (req.body.sendEmail !== false) {
    const project = user.project ? await systemRepo.readReference<Project>(user.project) : undefined;
    await sendEmail(
      systemRepo,
      {
        to: user.email,
        subject: 'Medplum Password Reset',
        text: [
          'Someone requested to reset your Medplum password.',
          '',
          'Please click on the following link:',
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
      project
    );
  }

  sendOutcome(res, allOk);
}

/**
 * Creates a "password change request" for the user.
 * Returns the URL to the password change request.
 *
 * The request is refused with a conflict if the User's owner or address changed since the caller read
 * it. See createSecurityRequest.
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
  const { id, secret } = await createSecurityRequest(systemRepo, user, type, redirectUri);
  return concatUrls(getConfig().appBaseUrl, `setpassword/${id}/${secret}`);
}

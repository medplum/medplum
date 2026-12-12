// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest, OperationOutcomeError } from '@medplum/core';
import type { Login, ProjectMembership } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { getGlobalSystemRepo } from '../fhir/repo';
import { setLoginMembership } from '../oauth/utils';
import { readIfPresent } from '../util/not-found';
import { makeValidationMiddleware, stringField } from '../util/validator';
import { sendLoginResult } from './utils';

/*
 * The profile handler is used during login when a user has multiple profiles.
 * The client will submit the profile id and the server will update the login.
 */

export const profileValidator = makeValidationMiddleware([
  stringField('login', 'Missing login'),
  stringField('profile', 'Missing profile'),
]);

export async function profileHandler(req: Request, res: Response): Promise<void> {
  const globalSystemRepo = getGlobalSystemRepo();
  const login = await globalSystemRepo.readResource<Login>('Login', req.body.login);

  // Find the membership for the user
  const membership = await readIfPresent(() =>
    globalSystemRepo.readResource<ProjectMembership>('ProjectMembership', req.body.profile)
  );
  if (!membership) {
    throw new OperationOutcomeError(badRequest('Profile not found'));
  }

  // Update the login
  const updated = await setLoginMembership(login, membership);

  // Send login result
  await sendLoginResult(res, updated);
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Operator, badRequest, getReferenceString } from '@medplum/core';
import type { Login, Project, Reference, User } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { getConfig } from '../config/loader';
import { extractEmailFromAddress } from '../email/utils';
import { createProject } from '../fhir/operations/projectinit';
import { sendOutcome } from '../fhir/outcomes';
import { getGlobalSystemRepo } from '../fhir/repo';
import { revokeLogin, setLoginMembership } from '../oauth/utils';
import { makeValidationMiddleware, stringField } from '../util/validator';
import { sendVerificationEmail } from './newuser';
import { sendLoginResult } from './utils';
import { sendWelcomeEmail } from './welcomeemail';

export interface NewProjectRequest {
  readonly loginId: string;
  readonly projectName: string;
}

export const newProjectValidator = makeValidationMiddleware([
  stringField('login', 'Login ID is required.').isUUID(),
  stringField('projectName', 'Project name must be between 4 and 72 characters').isLength({ min: 4, max: 72 }),
]);

/**
 * Handles a HTTP request to /auth/newproject.
 * Requires a partial login.
 * Creates a Project, Profile, ProjectMembership, and default ClientApplication.
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
export async function newProjectHandler(req: Request, res: Response): Promise<void> {
  const config = getConfig();
  if (config.registerEnabled === false) {
    // Explicitly check for "false" because the config value may be undefined
    sendOutcome(res, badRequest('Registration is disabled'));
    return;
  }

  if (config.newProjectRegistrationEnabled === false) {
    sendOutcome(res, badRequest('New project registration is disabled'));
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  const login = await systemRepo.readResource<Login>('Login', req.body.login);

  if (login.revoked) {
    sendOutcome(res, badRequest('Login revoked'));
    return;
  }

  if (login.membership) {
    sendOutcome(res, badRequest('Login already has a membership'));
    return;
  }

  if (login.project?.reference && login.project.reference !== 'Project/new') {
    // The login was started for an existing project, so it cannot be used outside of that project
    sendOutcome(res, badRequest('Invalid project'));
    return;
  }

  const user = await systemRepo.readReference<User>(login.user as Reference<User>);

  if (config.requireVerifiedEmailForProjectCreation && !user.emailVerified) {
    // This is the only gate on `emailVerified`, and users reach it by paths that never
    // offer a verification link: an existing member creating a second project arrives
    // via the login status endpoint, not registration. Send the link here so the
    // requirement is actionable rather than a dead end.
    await sendVerificationEmail(user, login);
    sendOutcome(
      res,
      badRequest('Email verification is required to create a project. Check your email for a verification link.')
    );
    return;
  }

  const projectName = req.body.projectName;

  if (config.newProjectsActiveByDefault === false) {
    await createProject(projectName, user, { active: false });
    // An inactive project cannot be logged into, so end the login here. Revoking it also prevents
    // the same login from creating more projects.
    await revokeLogin(systemRepo, login);
    res.json({
      login: login.id,
      projectActivationRequired: true,
      supportEmail: extractEmailFromAddress(config.supportEmail) ?? config.supportEmail,
    });
    return;
  }

  // Determine whether this is the user's first project (before creating the new
  // one) so we only welcome first-time project owners.
  const existingProject = await systemRepo.searchOne<Project>({
    resourceType: 'Project',
    filters: [{ code: 'owner', operator: Operator.EQUALS, value: getReferenceString(user) }],
  });
  const isFirstProject = !existingProject;

  const { project, membership } = await createProject(projectName, user);
  const updatedLogin = await setLoginMembership(login, membership);

  // Send a welcome email, but only for the user's first project. This is
  // best-effort: any failure is logged inside sendWelcomeEmail and never blocks
  // registration.
  if (isFirstProject) {
    await sendWelcomeEmail(systemRepo, project, user);
  }

  await sendLoginResult(res, updatedLogin);
}

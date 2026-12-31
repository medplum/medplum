// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { allOk, badRequest, forbidden, getReferenceString, isResource, Operator } from '@medplum/core';
import type { ProjectMembership, Reference, User } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { authenticator } from 'otplib';
import { resetPassword } from '../auth/resetpassword';
import { setPassword } from '../auth/setpassword';
import type { MfaMethod } from '../auth/utils';
import { getEnrolledMfaMethods } from '../auth/utils';
import type { AuthenticatedRequestContext } from '../context';
import { getAuthenticatedContext } from '../context';
import { sendEmail } from '../email/email';
import { sendOutcome } from '../fhir/outcomes';
import { authenticateRequest } from '../oauth/middleware';
import { getUserByEmailInProject } from '../oauth/utils';
import { emailField, passwordField, sendValidationErrors, stringField } from '../util/validator';
import { createBotHandler, createBotValidator } from './bot';
import { createClientHandler, createClientValidator } from './client';
import { inviteHandler, inviteValidator } from './invite';
import { verifyProjectAdmin } from './utils';

export const projectAdminRouter = Router();
projectAdminRouter.use(authenticateRequest);
projectAdminRouter.use(verifyProjectAdmin);

// POST to /admin/projects/setpassword
// to force set a User password associated to the project by the project admin.
projectAdminRouter.post('/setpassword', [emailField(), passwordField()], async (req: Request, res: Response) => {
  if (sendValidationErrors(req, res)) {
    return;
  }

  const ctx = getAuthenticatedContext();
  const projectId = ctx.project.id;
  if (!projectId) {
    sendOutcome(res, badRequest('Project not found'));
    return;
  }

  const user = await getUserByEmailInProject(req.body.email, projectId);
  if (!user) {
    sendOutcome(res, badRequest('User not found'));
    return;
  }

  await setPassword(ctx.systemRepo, user, req.body.password as string);
  sendOutcome(res, allOk);
});

projectAdminRouter.post('/:projectId/bot', createBotValidator, createBotHandler);
projectAdminRouter.post('/:projectId/client', createClientValidator, createClientHandler);
projectAdminRouter.post('/:projectId/invite', inviteValidator, inviteHandler);

/**
 * Handles requests to "/admin/projects/{projectId}"
 * Returns project metadata and a list of members.
 */
projectAdminRouter.get('/:projectId', async (req: Request, res: Response) => {
  const project = getAuthenticatedContext().project;
  return res.status(200).json({
    project: {
      id: project.id,
      name: project.name,
      setting: project.setting,
      secret: project.secret,
      site: project.site,
    },
  });
});

projectAdminRouter.post('/:projectId/settings', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const result = await ctx.repo.updateResource({
    ...ctx.project,
    setting: req.body,
  });

  res.json(result);
});

projectAdminRouter.post('/:projectId/secrets', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const result = await ctx.repo.updateResource({
    ...ctx.project,
    secret: req.body,
  });

  res.json(result);
});

projectAdminRouter.post('/:projectId/sites', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const result = await ctx.repo.updateResource({
    ...ctx.project,
    site: req.body,
  });
  res.json(result);
});

projectAdminRouter.get('/:projectId/members/:membershipId', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const membershipId = req.params.membershipId as string;
  const membership = await ctx.repo.readResource<ProjectMembership>('ProjectMembership', membershipId);
  if (membership.project?.reference !== getReferenceString(ctx.project)) {
    sendOutcome(res, forbidden);
    return;
  }
  res.json(membership);
});

projectAdminRouter.post('/:projectId/members/:membershipId', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const membershipId = req.params.membershipId as string;
  const membership = await ctx.repo.readResource<ProjectMembership>('ProjectMembership', membershipId);
  if (membership.project?.reference !== getReferenceString(ctx.project)) {
    sendOutcome(res, forbidden);
    return;
  }
  const resource = req.body;
  if (resource?.resourceType !== 'ProjectMembership' || resource.id !== membershipId) {
    sendOutcome(res, forbidden);
    return;
  }
  const result = await ctx.repo.updateResource<ProjectMembership>(resource);
  res.json(result);
});

projectAdminRouter.delete('/:projectId/members/:membershipId', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const membershipId = req.params.membershipId as string;
  const membership = await ctx.repo.readResource<ProjectMembership>('ProjectMembership', membershipId);
  if (membership.project?.reference !== getReferenceString(ctx.project)) {
    sendOutcome(res, forbidden);
    return;
  }

  if (ctx.project.owner?.reference === membership.user?.reference) {
    sendOutcome(res, badRequest('Cannot delete the owner of the project'));
    return;
  }

  const systemRepo = ctx.systemRepo;
  const user = await readProjectScopedUser(ctx, membership);
  if (user) {
    // Wrap search and delete operations in a transaction
    await systemRepo.withTransaction(
      async (txRepo) => {
        // Check if there are other ProjectMemberships for this user
        // (search before deleting to get accurate count)
        const otherMemberships = await txRepo.searchResources<ProjectMembership>({
          resourceType: 'ProjectMembership',
          filters: [
            { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
            { code: 'project', operator: Operator.EQUALS, value: getReferenceString(ctx.project) },
          ],
          count: 2,
        });

        // Delete the ProjectMembership
        await txRepo.deleteResource('ProjectMembership', membershipId);

        // Delete the User resource if it's project-scoped and this was their only membership
        // (project-scoped users should only have memberships in one project)
        if (otherMemberships.length === 1 && otherMemberships[0].id === membershipId) {
          await txRepo.deleteResource('User', user.id);
        }
      },
      { resourceTypes: ['ProjectMembership', 'User'], source: 'projectAdmin.deleteMember' }
    );
  } else {
    // User is not project-scoped, just delete the ProjectMembership
    await ctx.repo.deleteResource('ProjectMembership', membershipId);
  }

  sendOutcome(res, allOk);
});

/**
 * Handles requests to "/admin/projects/{projectId}/members/{membershipId}/mfa/reset"
 * Allows a project admin to reset MFA for a member who has lost access to a factor.
 *
 * The optional `method` field ('totp' | 'email') selects which factor to reset and
 * defaults to 'totp' for backwards compatibility: TOTP was historically the only MFA
 * method, so an empty body continues to reset TOTP, fully un-enrolling legacy users who
 * have no `mfaMethod` recorded. Any other enrolled factors are left in place.
 *
 * Unlike the self-service `/auth/mfa/disable` endpoint, this does not require the user to
 * prove control of a factor (the caller is a verified project admin) and does not enforce
 * the "cannot remove the last factor when MFA is required" guard — the whole point of an
 * admin reset is to recover a user who has lost their factor. Such a user will be forced
 * to re-enroll on next login when MFA is required.
 */
projectAdminRouter.post(
  '/:projectId/members/:membershipId/mfa/reset',
  [stringField('method', 'Method must be "totp" or "email"').optional().isIn(['totp', 'email'])],
  async (req: Request, res: Response) => {
    if (sendValidationErrors(req, res)) {
      return;
    }

    const ctx = getAuthenticatedContext();
    const membershipId = req.params.membershipId as string;
    const membership = await ctx.repo.readResource<ProjectMembership>('ProjectMembership', membershipId);

    if (membership.project?.reference !== getReferenceString(ctx.project)) {
      sendOutcome(res, forbidden);
      return;
    }

    const method: MfaMethod = (req.body.method as MfaMethod | undefined) ?? 'totp';

    const systemRepo = ctx.systemRepo;
    const user = await readProjectScopedUser(ctx, membership);
    if (!user) {
      sendOutcome(res, forbidden);
      return;
    }

    const enrolled = getEnrolledMfaMethods(user);
    if (!enrolled.includes(method)) {
      sendOutcome(res, badRequest(`User is not enrolled in MFA method: ${method}`));
      return;
    }

    const remaining = enrolled.filter((m) => m !== method);
    await systemRepo.updateResource<User>({
      ...user,
      mfaEnrolled: remaining.length > 0,
      mfaMethod: remaining,
      // Rotate the authenticator secret when TOTP is reset so a lost/stolen device's
      // authenticator entry cannot be re-used. Email-only resets leave the secret intact.
      ...(method === 'totp' ? { mfaSecret: authenticator.generateSecret() } : {}),
    });

    if (user.email) {
      const methodLabel = method === 'totp' ? 'authenticator app (TOTP)' : 'email-based';
      await sendEmail(
        systemRepo,
        {
          to: user.email,
          subject: 'Your multi-factor authentication has been reset',
          text: [
            `Hello ${user.firstName ?? user.email},`,
            '',
            `A project administrator has reset your ${methodLabel} multi-factor authentication (MFA).`,
            remaining.length > 0
              ? 'Your other MFA methods remain active.'
              : 'You will need to re-enroll the next time you sign in.',
            '',
            'If you did not expect this change, please contact your administrator immediately.',
          ].join('\n'),
        },
        ctx.project
      );
    }

    sendOutcome(res, allOk);
  }
);

/**
 * Handles requests to "/admin/projects/{projectId}/members/{membershipId}/resetpassword"
 * Allows a project admin to send a password reset email to a member. This creates a
 * single-use UserSecurityRequest and emails the member a link to set a new password,
 * mirroring the self-service `/auth/resetpassword` flow but scoped to a known member.
 */
projectAdminRouter.post('/:projectId/members/:membershipId/resetpassword', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const membershipId = req.params.membershipId as string;
  const membership = await ctx.repo.readResource<ProjectMembership>('ProjectMembership', membershipId);

  if (membership.project?.reference !== getReferenceString(ctx.project)) {
    sendOutcome(res, forbidden);
    return;
  }

  const systemRepo = ctx.systemRepo;
  const user = await readProjectScopedUser(ctx, membership);
  if (!user) {
    sendOutcome(res, forbidden);
    return;
  }

  if (!user.email) {
    sendOutcome(res, badRequest('User does not have an email address'));
    return;
  }

  const url = await resetPassword(systemRepo, user, 'reset');
  await sendEmail(
    systemRepo,
    {
      to: user.email,
      subject: 'Medplum Password Reset',
      text: [
        `Hello ${user.firstName ?? user.email},`,
        '',
        'A project administrator has requested a password reset for your account.',
        '',
        'Please click on the following link to set a new password:',
        '',
        url,
        '',
        'If you did not expect this, please contact your administrator.',
        '',
        'Thank you,',
        'Medplum',
      ].join('\n'),
    },
    ctx.project
  );

  sendOutcome(res, allOk);
});

/**
 * Reads the User of a membership in the current Project, if that User is owned by the current Project.
 * Read errors are not returned, so the response does not reveal whether a resource exists in another Project.
 * @param ctx - The authenticated request context.
 * @param membership - The membership in the current Project.
 * @returns The project-scoped User, or undefined.
 */
async function readProjectScopedUser(
  ctx: AuthenticatedRequestContext,
  membership: ProjectMembership
): Promise<WithId<User> | undefined> {
  const [user] = await ctx.systemRepo.readReferences([membership.user as Reference<User>]);
  return isResource<WithId<User>>(user, 'User') && user.project?.reference === getReferenceString(ctx.project)
    ? user
    : undefined;
}

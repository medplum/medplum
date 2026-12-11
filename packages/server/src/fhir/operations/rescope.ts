// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  allOk,
  badRequest,
  createReference,
  deleteElement,
  escapeSearchValue,
  forbidden,
  getReferenceString,
  OperationOutcomeError,
  Operator,
  parseReference,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Project, ProjectMembership, Reference, User } from '@medplum/fhirtypes';
import assert from 'node:assert';
import { retireAllSecurityRequests } from '../../auth/securityrequest';
import type { AuthenticatedRequestContext } from '../../context';
import { getAuthenticatedContext } from '../../context';
import { makeOperationDefinition } from './definitions';
import { makeOperationDefinitionParameter as param, parseInputParameters } from './utils/parameters';

export const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'User' },
  {
    name: 'user-rescope',
    code: 'rescope',
    parameter: [
      param('in', 'scope', 'code', 1, '1'),
      param('in', 'project', 'Reference', 0, '1'),
      param('out', 'return', 'User', 1, '1'),
    ],
  }
);

type RescopeParams = {
  scope: 'project' | 'server';
  project?: Reference<Project>;
};

export async function userRescopeOperation(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  const params = parseInputParameters<RescopeParams>(operation, req);
  const userId = req.params.id;

  if (!userId) {
    return [badRequest('Operation must be called on a specific User')];
  }

  if (!['project', 'server'].includes(params.scope)) {
    return [badRequest('Invalid scope: must be "project" or "server"')];
  }

  let projectId: string | undefined = undefined;

  if (params.scope === 'project') {
    if (!params.project) {
      return [badRequest('Missing required "project" reference for scope "project"')];
    }
    const [resourceType, parsedProjectId] = parseReference(params.project);
    if (!parsedProjectId || resourceType !== 'Project') {
      return [badRequest('Invalid project reference')];
    }
    projectId = parsedProjectId;
  }

  // Test if this caller can actually read the user resource
  // The read will throw NOT FOUND if user does not have permissions
  await ctx.repo.readResource<User>('User', userId);
  // The caller's copy may lack hidden fields such as `project`, which the checks below need
  const user = await ctx.systemRepo.readResource<User>('User', userId);

  if (!(await isCallerAllowedToRescopeUser(ctx, user, params))) {
    return [forbidden];
  }

  // Basic sanity check validation completed at this point, attempt to rescope the user.
  // The two paths below are intentionally kept separate: promoting a User into a Project
  // and demoting one to server scope have different invariants, different authorization,
  // and different failure modes.
  let updated: WithId<User>;
  if (params.scope === 'project') {
    // We know this is defined because we would return bad request earlier if not
    assert(projectId);
    updated = await rescopeUserToProject(ctx, user, projectId);
  } else {
    updated = await rescopeUserToServer(ctx, user);
  }

  return [allOk, await ctx.repo.toCallerView(updated)];
}

async function isCallerAllowedToRescopeUser(
  ctx: AuthenticatedRequestContext,
  user: WithId<User>,
  params: RescopeParams
): Promise<boolean> {
  const sufficientRoleForProjectRescope = ctx.project.superAdmin;
  const sufficientRoleForServerRescope = ctx.project.superAdmin || ctx.membership.admin;

  if (
    (params.scope === 'project' && !sufficientRoleForProjectRescope) ||
    (params.scope === 'server' && !sufficientRoleForServerRescope)
  ) {
    return false;
  }

  // Caller needs UPDATE perms for the user
  if (!(await ctx.repo.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'User', user.id))) {
    return false;
  }

  // Project -> server when caller is project admin requires a check to make sure the project admin's project matches the user's project
  if (
    params.scope === 'server' &&
    !ctx.project.superAdmin &&
    user.project?.reference !== getReferenceString(ctx.project)
  ) {
    return false;
  }

  return true;
}

/**
 * Promote a User into a Project (or move between Projects). Super-admin only.
 * Validates the target Project, rejects no-op moves, and forbids the move if the
 * User holds ProjectMemberships in any other Project.
 * @param ctx - The authenticated request context for the caller.
 * @param user - The User being rescoped.
 * @param projectId - The target project ID to scope the user to.
 * @returns The updated User scoped to the target project.
 */
async function rescopeUserToProject(
  ctx: AuthenticatedRequestContext,
  user: WithId<User>,
  projectId: string
): Promise<WithId<User>> {
  const systemRepo = ctx.systemRepo;

  if (user.project?.reference === `Project/${projectId}`) {
    throw new OperationOutcomeError(badRequest('User is already scoped to this project'));
  }

  // Verify the target project exists.
  const targetProject = await systemRepo.readResource<Project>('Project', projectId);
  const targetRef = createReference(targetProject);

  return systemRepo.withTransaction(
    async (txRepo) => {
      // We re-read the User to make sure we have the most up-to-date version
      const rereadUser = await txRepo.readResource<User>('User', user.id);

      // Ensure the User has no ProjectMembership outside the target project.
      // Owning a User in one project while they hold memberships in others would
      // leave those other projects with references they cannot administer.
      const memberships = await txRepo.searchResources<ProjectMembership>({
        resourceType: 'ProjectMembership',
        count: 2,
        filters: [
          { code: 'user', operator: Operator.EQUALS, value: getReferenceString(user) },
          { code: 'project', operator: Operator.NOT_EQUALS, value: targetRef.reference },
        ],
      });
      if (memberships.length > 0) {
        throw new OperationOutcomeError(
          badRequest('User has ProjectMembership in another project; remove those memberships before rescoping')
        );
      }

      // Open links were issued under the previous owner, and remain readable there
      await retireAllSecurityRequests(txRepo, rereadUser);

      return txRepo.updateResource({
        ...rereadUser,
        meta: { ...rereadUser.meta, project: targetProject.id },
        project: targetRef,
      });
    },
    {
      resourceTypes: ['Project', 'ProjectMembership', 'User', 'UserSecurityRequest'],
      source: 'rescopeUserToProject',
      serializable: true, // if a new project membership is added for this user, we want this tx to fail
    }
  );
}

/**
 * Demote a User to server scope. Allowed for super admins, or for project admins
 * who administer the project the User currently belongs to. Rejects if the User
 * is already server-scoped, or if a server-scoped User with the same email exists.
 * @param ctx - The authenticated request context for the caller.
 * @param user - The User being rescoped.
 * @returns The updated User with project scope removed.
 */
async function rescopeUserToServer(ctx: AuthenticatedRequestContext, user: WithId<User>): Promise<WithId<User>> {
  const systemRepo = ctx.systemRepo;

  return systemRepo.withTransaction(
    async (txRepo) => {
      const rereadUser = await txRepo.readResource<User>('User', user.id);
      if (!rereadUser.project) {
        throw new OperationOutcomeError(badRequest('User is already server-scoped'));
      }

      // Server-scoped Users are looked up by email alone, so the email must not already be in use
      if (rereadUser.email) {
        const existing = await txRepo.searchResources<User>({
          resourceType: 'User',
          count: 1,
          filters: [
            { code: 'email', operator: Operator.EXACT, value: escapeSearchValue(rereadUser.email.toLowerCase()) },
            { code: 'project', operator: Operator.MISSING, value: 'true' },
          ],
        });
        if (existing.length > 0) {
          throw new OperationOutcomeError(badRequest('A server-scoped User with this email already exists'));
        }
      }

      // Open links were issued while the User belonged to the Project, and remain readable there
      await retireAllSecurityRequests(txRepo, rereadUser);

      delete rereadUser.project;
      if (rereadUser.meta) {
        deleteElement(rereadUser.meta, 'project');
      }

      return txRepo.updateResource(rereadUser);
    },
    {
      resourceTypes: ['User', 'UserSecurityRequest'],
      source: 'rescopeUserToServer',
      serializable: true, // if a server-scoped User with this email is created concurrently, we want this tx to fail
    }
  );
}

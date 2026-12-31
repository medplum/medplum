// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { AccessPolicyInteraction, createReference, Operator, projectAdminResourceTypes } from '@medplum/core';
import type { AccessPolicy, Project, ProjectMembership, Reference, Resource, Subscription } from '@medplum/fhirtypes';
import type { PopulatedAccessPolicy } from '../fhir/accesspolicy';
import { applyProjectAdminAccessPolicy, getAccessPolicyForLogin } from '../fhir/accesspolicy';
import { findProjectMembership, getInactiveReason } from '../fhir/projectmembership';
import { getGlobalSystemRepo, Repository } from '../fhir/repo';
import { PLACEHOLDER_SHARD_ID } from '../fhir/sharding';

const authorCheckedResourceTypes = new Set<string>([...projectAdminResourceTypes, 'ClientApplication']);

/**
 * Returns the resource as the author of a Subscription can read it through the API.
 *
 * Only applies to project administration resources and `ClientApplication`. Other types are returned unchanged.
 * @param subscription - The Subscription to deliver to.
 * @param project - The project of the resource.
 * @param resource - The complete resource. Fields hidden from the author are removed from it in place.
 * @returns The resource to deliver, or undefined if the author cannot read it.
 */
export async function getSubscriptionAuthorView<T extends Resource>(
  subscription: Subscription,
  project: WithId<Project> | undefined,
  resource: WithId<T>
): Promise<WithId<T> | undefined> {
  // Only a super admin can create a Subscription without a project
  if (!subscription.meta?.project || !authorCheckedResourceTypes.has(resource.resourceType)) {
    return resource;
  }

  using repo = project && (await getAuthorRepo(subscription, project));
  if (!repo?.canPerformInteraction(AccessPolicyInteraction.READ, resource)) {
    return undefined;
  }
  return repo.removeHiddenFields(resource);
}

async function getAuthorRepo(subscription: Subscription, project: WithId<Project>): Promise<Repository | undefined> {
  // An on-behalf-of write has the access of that user, not of the client in `meta.author`
  const author = subscription.meta?.onBehalfOf ?? subscription.meta?.author;
  if (!author?.reference) {
    return undefined;
  }

  if (author.reference === 'system') {
    // Not full access, because a project admin can cause a server write, for example with `$set-accounts`
    const membership: ProjectMembership = {
      resourceType: 'ProjectMembership',
      project: createReference(project),
      user: author as ProjectMembership['user'],
      profile: author as ProjectMembership['profile'],
      admin: true,
    };
    const everything: PopulatedAccessPolicy = { resourceType: 'AccessPolicy', resource: [{ resourceType: '*' }] };
    return buildRepo(project, author, applyProjectAdminAccessPolicy(project, membership, everything));
  }

  const membership = await findProjectMembership(project.id, author);
  if (membership) {
    return getMembershipRepo(project, membership);
  }

  // Super admins can write to any project, but are only members of a super admin project
  const systemRepo = getGlobalSystemRepo();
  const otherMemberships = await systemRepo.searchResources<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [{ code: 'profile', operator: Operator.EQUALS, value: author.reference }],
    sortRules: [{ code: '_lastUpdated' }],
  });
  const projectReferences: Reference<Project>[] = [];
  for (const other of otherMemberships) {
    projectReferences.push(other.project);
  }
  const otherProjects = await systemRepo.readReferences<Project>(projectReferences);
  for (const [i, otherProject] of otherProjects.entries()) {
    if (otherProject instanceof Error || !otherProject.superAdmin) {
      continue;
    }
    const repo = await getMembershipRepo(otherProject, otherMemberships[i]);
    if (repo) {
      return repo;
    }
  }
  return undefined;
}

async function getMembershipRepo(
  project: WithId<Project>,
  membership: WithId<ProjectMembership>
): Promise<Repository | undefined> {
  if (getInactiveReason(project, membership)) {
    return undefined;
  }
  const accessPolicy = await getAccessPolicyForLogin({
    login: { resourceType: 'Login', user: membership.user, authMethod: 'client', authTime: new Date().toISOString() },
    project,
    membership,
    userConfig: { resourceType: 'UserConfiguration' },
  });
  return buildRepo(project, membership.profile, accessPolicy);
}

function buildRepo(project: WithId<Project>, author: Reference, accessPolicy: AccessPolicy | undefined): Repository {
  return new Repository({
    routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
    projects: [project],
    author,
    superAdmin: project.superAdmin,
    accessPolicy,
    extendedMode: true,
  });
}

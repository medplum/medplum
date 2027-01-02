// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  badRequest,
  isGone,
  isNotFound,
  normalizeOperationOutcome,
  notFound,
  OperationOutcomeError,
  Operator,
  parseReference,
  resolveId,
} from '@medplum/core';
import type { Project, ProjectMembership, Reference, Resource, ResourceType } from '@medplum/fhirtypes';
import { getAllowedProjects, getRepoForProjects, readReferenceInProjects } from './accesspolicy';
import type { SystemRepository } from './repo';
import { getGlobalSystemRepo } from './repo';

export const membershipProfileTypes: readonly ResourceType[] = [
  'Bot',
  'ClientApplication',
  'Patient',
  'Practitioner',
  'RelatedPerson',
];

/**
 * Returns why a membership cannot be used, or undefined if it can.
 * As with Patient.active, a missing `active` means active.
 * @param project - The project.
 * @param membership - The membership, if there is one. Without it, only the project is checked.
 * @returns The reason the membership or project is inactive, or undefined if both are active.
 */
export function getInactiveReason(
  project: Project,
  membership?: ProjectMembership
): 'Profile not active' | 'Project not active' | undefined {
  if (membership?.active === false) {
    return 'Profile not active';
  }
  if (project.active === false) {
    return 'Project not active';
  }
  return undefined;
}

/**
 * @param projectId - The ID of the project to search in.
 * @param profile - The profile to find a project membership for.
 * @throws An error whenever there are multiple project memberships for the given user.
 * @returns A promise that resolves to a `ProjectMembership` or `undefined` if no `ProjectMembership` found.
 */
export function findProjectMembership(
  projectId: string,
  profile: Reference
): Promise<WithId<ProjectMembership> | undefined> {
  const systemRepo = getGlobalSystemRepo();
  return systemRepo.searchOne<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [
      {
        code: 'project',
        operator: Operator.EQUALS,
        value: `Project/${projectId}`,
      },
      {
        code: 'profile',
        operator: Operator.EQUALS,
        value: profile.reference as string,
      },
    ],
  });
}

/**
 * Reads a resource referenced by a ProjectMembership, such as the profile, access policy, or user configuration.
 *
 * Reads the target with `systemRepo`, so the read joins the caller's transaction and shard, then checks it against
 * the project rules of a repository scoped to the membership's project (and its linked projects, if allowed).
 * Always use this function instead of reading membership references directly.
 * @param systemRepo - The system repository used for the reads.
 * @param project - The project of the membership that holds the reference.
 * @param reference - The reference to read.
 * @param allowedTypes - The resource types the reference may point to.
 * @param options - Optional read options.
 * @param options.allowLinkedProjects - Whether the target may belong to a project linked from the membership's project.
 *   Do not set this when the result is written back with a system repository, which would write into the linked project.
 * @returns The referenced resource.
 * @throws Gone if the resource was deleted within the membership's projects; not found if it is missing,
 *   outside them, or of a disallowed type.
 */
export async function readMembershipReference<T extends Resource>(
  systemRepo: SystemRepository,
  project: Reference<Project>,
  reference: Reference<T>,
  allowedTypes: readonly ResourceType[],
  options?: { allowLinkedProjects?: boolean }
): Promise<WithId<T>> {
  const [result] = await readMembershipReferences(systemRepo, project, [reference], allowedTypes, options);
  if (result instanceof Error) {
    throw result;
  }
  return result;
}

/**
 * Reads resources referenced by a ProjectMembership in one batch, with the checks of `readMembershipReference`.
 * @param systemRepo - The system repository used for the reads.
 * @param project - The project of the membership that holds the references.
 * @param references - The references to read.
 * @param allowedTypes - The resource types the references may point to.
 * @param options - Optional read options.
 * @param options.allowLinkedProjects - Whether a target may belong to a project linked from the membership's project.
 *   Do not set this when a result is written back with a system repository, which would write into the linked project.
 * @returns For each reference, in order, the resource, or the error for an invalid reference or for one that is not
 *   found, gone, or forbidden.
 * @throws Any other error, such as a database error, which fails the whole batch.
 */
export async function readMembershipReferences<T extends Resource>(
  systemRepo: SystemRepository,
  project: Reference<Project>,
  references: readonly Reference<T>[],
  allowedTypes: readonly ResourceType[],
  options?: { allowLinkedProjects?: boolean }
): Promise<(WithId<T> | Error)[]> {
  const results: (WithId<T> | Error)[] = new Array(references.length);
  const toRead: number[] = [];
  const referencesToRead: Reference<T>[] = [];
  for (let i = 0; i < references.length; i++) {
    let resourceType: string;
    try {
      [resourceType] = parseReference(references[i]);
    } catch {
      results[i] = new OperationOutcomeError(badRequest('Invalid reference'));
      continue;
    }
    if (allowedTypes.includes(resourceType as ResourceType)) {
      toRead.push(i);
      referencesToRead.push(references[i]);
    } else {
      results[i] = new OperationOutcomeError(notFound);
    }
  }

  const read = await systemRepo.readReferences<T>(referencesToRead);
  let projects: WithId<Project>[] | undefined;
  for (let j = 0; j < toRead.length; j++) {
    const i = toRead[j];
    const resource = read[j];
    if (resource instanceof Error) {
      if (isGone(normalizeOperationOutcome(resource))) {
        // The system repository reports a deleted row of any Project as gone: answer as a scoped repo would.
        // Never collapse this to not found: `getRepoForLogin` tolerates a profile that is not found and keeps
        // authenticating, so a profile deleted inside the membership's projects must stay gone.
        projects ??= await getMembershipProjects(systemRepo, project, options);
        try {
          await readReferenceInProjects(projects, references[i]);
          // Restored between the reads
        } catch (err) {
          results[i] = asReadError(err);
          continue;
        }
      }
      results[i] = resource;
      continue;
    }

    // Runs on every authenticated request, so skip loading projects in the common case
    if (resource.meta?.project && resource.meta.project === resolveId(project)) {
      results[i] = resource;
      continue;
    }

    projects ??= await getMembershipProjects(systemRepo, project, options);
    results[i] = getRepoForProjects(projects).canPerformInteraction(AccessPolicyInteraction.READ, resource)
      ? resource
      : new OperationOutcomeError(notFound);
  }
  return results;
}

/**
 * Returns a not found or gone error from a read as a result, and rethrows any other error, as `readReferences` does.
 * @param err - The error thrown by the read.
 * @returns The not found or gone error.
 */
function asReadError(err: unknown): Error {
  if (err instanceof OperationOutcomeError && (isNotFound(err.outcome) || isGone(err.outcome))) {
    return err;
  }
  throw err;
}

async function getMembershipProjects(
  systemRepo: SystemRepository,
  project: Reference<Project>,
  options?: { allowLinkedProjects?: boolean }
): Promise<WithId<Project>[]> {
  const membershipProject = await systemRepo.readReference<Project>(project);
  return options?.allowLinkedProjects ? getAllowedProjects(membershipProject, systemRepo) : [membershipProject];
}

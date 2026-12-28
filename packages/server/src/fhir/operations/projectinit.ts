// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import { badRequest, createReference, created } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type {
  AccessPolicy,
  ClientApplication,
  Project,
  ProjectDefaultAccessPolicies,
  ProjectMembership,
  Reference,
  User,
} from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { createClient } from '../../admin/client';
import { logUnverifiedEmailMatch } from '../../admin/invite';
import { createUser } from '../../auth/newuser';
import { createProfile, createProjectMembership } from '../../auth/utils';
import { getConfig } from '../../config/loader';
import { requireSuperAdmin } from '../../context';
import { getLogger } from '../../logger';
import { getUserByEmailWithoutProject } from '../../oauth/utils';
import type { DefaultAccessPolicyProfileType } from '../default-access-policies';
import { DEFAULT_ACCESS_POLICIES, getDefaultAccessPolicy } from '../default-access-policies';
import type { SystemRepository } from '../repo';
import { getShardSystemRepo } from '../repo';
import { PLACEHOLDER_SHARD_ID } from '../sharding';
import { makeOperationDefinition } from './definitions';
import {
  buildOutputParameters,
  makeOperationDefinitionParameter as param,
  parseInputParameters,
} from './utils/parameters';

const projectInitOperation = makeOperationDefinition(
  { scope: 'type', resource: 'Project' },
  {
    name: 'project-init',
    code: 'init',
    parameter: [
      param('in', 'name', 'string', 1, '1'),
      param('in', 'owner', 'Reference', 0, '1'),
      param('in', 'ownerEmail', 'string', 0, '1'),
      param('out', 'return', 'Project', 1, '1'),
    ],
  }
);

interface ProjectInitParameters {
  name: string;
  owner?: Reference;
  ownerEmail?: string;
}

/**
 * Handles a request to create a new Project.
 *
 * Endpoint - Project resource type
 *   [fhir base]/Project/$init
 *
 * @param req - The FHIR request.
 * @returns The FHIR response.
 */
export async function projectInitHandler(req: FhirRequest): Promise<FhirResponse> {
  const { systemRepo } = requireSuperAdmin();

  const params = parseInputParameters<ProjectInitParameters>(projectInitOperation, req);

  let ownerRef: Reference | undefined;
  let existingOwnerByEmail: WithId<User> | undefined;
  if (params.owner) {
    ownerRef = params.owner;
  } else if (params.ownerEmail) {
    let user = await getUserByEmailWithoutProject(params.ownerEmail);
    existingOwnerByEmail = user;
    user ??= await createUser({
      email: params.ownerEmail,
      password: randomUUID(),
      firstName: params.name,
      lastName: 'Admin',
    });
    ownerRef = createReference(user);
  }

  const owner = ownerRef ? await systemRepo.readReference(ownerRef) : undefined;
  if (owner) {
    if (owner.resourceType !== 'User') {
      return [badRequest('Only Users are permitted to be the owner of a new Project')];
    } else if (owner.project) {
      return [badRequest('Project owner must not belong to another Project')];
    }
  }
  const { project, membership } = await createProject(params.name, owner);
  if (existingOwnerByEmail && membership) {
    logUnverifiedEmailMatch(existingOwnerByEmail, membership, 'project-init');
  }
  return [created, buildOutputParameters(projectInitOperation, project)];
}

export interface CreateProjectOptions {
  /** Set to `false` to create the project as inactive. By default, `Project.active` is not set, which means active. */
  readonly active?: boolean;
}

/**
 * Creates a new project.
 * @param projectName - The new project name.
 * @param admin - The Project admin user.
 * @param options - Optional project creation options.
 * @returns The new project, and associated data.  Profile and membership are returned if and only if an admin user is specified.
 */
export async function createProject(
  projectName: string,
  admin: User,
  options?: CreateProjectOptions
): Promise<{
  project: WithId<Project>;
  client: WithId<ClientApplication>;
  profile: WithId<ProfileResource>;
  membership: WithId<ProjectMembership>;
}>;
export async function createProject(
  projectName: string,
  admin?: User,
  options?: CreateProjectOptions
): Promise<{
  project: WithId<Project>;
  client: WithId<ClientApplication>;
  profile?: WithId<ProfileResource>;
  membership?: WithId<ProjectMembership>;
}>;
export async function createProject(
  projectName: string,
  admin?: User,
  options?: CreateProjectOptions
): Promise<{
  project: WithId<Project>;
  client: WithId<ClientApplication>;
  profile?: WithId<ProfileResource>;
  membership?: WithId<ProjectMembership>;
}> {
  const log = getLogger();
  const systemRepo = getShardSystemRepo(PLACEHOLDER_SHARD_ID); // shardId will be a parameter of this function
  const config = getConfig();

  log.info('Project creation request received', { name: projectName });

  return systemRepo.withTransaction(
    async (txRepo) => {
      // Pre-generate the project ID so the default access policies (which reference the project via
      // meta.project) can be created first, then the Project can be created in a single write with its
      // default policies already set.
      const projectId = txRepo.generateId('Project');

      const defaultAccessPolicies = await createDefaultAccessPolicies(txRepo, projectId);

      const project = await txRepo.createResource<Project>(
        {
          resourceType: 'Project',
          id: projectId,
          name: projectName,
          active: options?.active,
          owner: admin ? createReference(admin) : undefined,
          strictMode: true,
          features: config.defaultProjectFeatures,
          systemSetting: config.defaultProjectSystemSetting,
          defaultAccessPolicies,
        },
        { assignedId: true }
      );

      log.info('Project created', {
        id: project.id,
        name: projectName,
      });

      const client = await createClient(txRepo, {
        project,
        name: project.name + ' Default Client',
        description: 'Default client for ' + project.name,
      });

      if (admin) {
        const profile = await createProfile(
          txRepo,
          project,
          'Practitioner',
          admin.firstName,
          admin.lastName,
          admin.email
        );
        // Same default as an invited admin, so the owner's access is explicit rather than the absence of a policy
        const membership = await createProjectMembership(txRepo, admin, project, profile, {
          admin: true,
          accessPolicy: getDefaultAccessPolicy(project, 'Admin'),
        });
        return { project, profile, membership, client };
      }
      return { project, client };
    },
    { resourceTypes: ['Project', 'AccessPolicy', 'ClientApplication', 'Practitioner', 'ProjectMembership'] }
  );
}

async function createDefaultAccessPolicies(
  systemRepo: SystemRepository,
  projectId: string
): Promise<ProjectDefaultAccessPolicies[]> {
  const result: ProjectDefaultAccessPolicies[] = [];
  for (const [profileType, buildAccessPolicy] of Object.entries(DEFAULT_ACCESS_POLICIES)) {
    const accessPolicy = await systemRepo.createResource<AccessPolicy>({
      ...buildAccessPolicy(),
      resourceType: 'AccessPolicy',
      meta: { project: projectId },
    });
    result.push({
      profileType: profileType as DefaultAccessPolicyProfileType,
      accessPolicy: createReference(accessPolicy),
    });
  }
  return result;
}

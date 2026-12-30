// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  badRequest,
  createReference,
  EMPTY,
  getExtensionValue,
  getReferenceString,
  isNotFound,
  isResource,
  isString,
  OperationOutcomeError,
  parseReference,
  projectAdminResourceTypes,
  readInteractions,
  resolveId,
  shallowMatchesResourcePolicy,
} from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyIpAccessRule,
  AccessPolicyResource,
  Bot,
  ClientApplication,
  Expression,
  Login,
  Project,
  ProjectMembership,
  ProjectMembershipAccess,
  Reference,
  Resource,
} from '@medplum/fhirtypes';
import { LoginPackageCodeUrl } from '../constants';
import { getLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import { LogThrottle } from '../util/logthrottle';
import { hasAccessPolicy, isLegacyAllowNoAccessPolicy } from './default-access-policies';
import { membershipProfileTypes, readMembershipReference } from './projectmembership';
import type { SystemRepository } from './repo';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from './repo';
import { PLACEHOLDER_SHARD_ID } from './sharding';
import { applySmartScopes, parseSmartScopes } from './smart';

export type PopulatedAccessPolicy = AccessPolicy & { resource: AccessPolicyResource[] };

const membershipWithoutAccessPolicyLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

/**
 * Creates a repository object for the user auth state.
 * Individual instances of the Repository class manage access rights to resources.
 * Login instances contain details about user compartments.
 * This method ensures that the repository is setup correctly.
 * @param authState - The authentication state.
 * @param extendedMode - Optional flag to enable extended mode for custom Medplum properties.
 * @param remoteAddress - Optional current request IP, used for AuditEvents instead of `login.remoteAddress`
 *   (which is only as fresh as the last token issuance/refresh).
 * @returns A repository configured for the login details.
 */
export async function getRepoForLogin(
  authState: AuthState,
  extendedMode?: boolean,
  remoteAddress?: string
): Promise<Repository> {
  const { login, membership: realMembership, onBehalfOfMembership, project: realProject } = authState;
  const membership = onBehalfOfMembership ?? realMembership;
  const accessPolicy = await getAccessPolicyForLogin(authState);

  let profile: WithId<ProfileResource | Bot | ClientApplication> | undefined = authState.profile;
  if (!profile) {
    try {
      // project system repo since not all ProfileResource types are global
      const realProjectSystemRepo = await getProjectSystemRepo(realProject);
      profile = await readMembershipReference<ProfileResource | Bot | ClientApplication>(
        realProjectSystemRepo,
        realMembership.project,
        realMembership.profile,
        membershipProfileTypes,
        { allowLinkedProjects: true }
      );
    } catch (err: unknown) {
      if (!(err instanceof OperationOutcomeError && isNotFound(err.outcome))) {
        throw err;
      }
    }
  }

  let project = realProject;
  let globalSystemRepo: SystemRepository | undefined;
  if (membership.project.reference !== realMembership.project.reference) {
    globalSystemRepo = getGlobalSystemRepo();
    project = await globalSystemRepo.readReference<Project>(membership.project);
  }

  const allowedProjects = await getAllowedProjects(project, globalSystemRepo);

  return new Repository({
    routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
    projects: allowedProjects,
    author: profile ? createReference(profile) : realMembership.profile,
    remoteAddress: remoteAddress ?? login.remoteAddress,
    superAdmin: project.superAdmin,
    projectAdmin: membership.admin,
    accessPolicy,
    strictMode: project.strictMode,
    extendedMode,
    checkReferencesOnWrite: project.checkReferencesOnWrite,
    validateTerminology: project.features?.includes('validate-terminology'),
    onBehalfOf: authState.onBehalfOf ? createReference(authState.onBehalfOf) : undefined,
    client: login.client,
  });
}

/**
 * Creates a repository that is limited to what a project may read: the project itself and the projects it links to.
 *
 * Use this instead of a `SystemRepository` to resolve references found in project content when there is
 * no user to act as, such as in unauthenticated endpoints and background jobs.
 * A `SystemRepository` can read every resource in every project, so it authorizes nothing.
 * @param projectId - The ID of the project.
 * @returns A repository scoped to the project.
 */
export async function getRepoForProject(projectId: string): Promise<Repository> {
  const globalSystemRepo = getGlobalSystemRepo();
  const project = await globalSystemRepo.readResource<Project>('Project', projectId);
  return getRepoForProjects(await getAllowedProjects(project, globalSystemRepo));
}

/**
 * Creates a repository that is limited to reading from the given projects, as in `getRepoForProject`.
 * @param projects - The current project, followed by any linked projects it may read from.
 * @returns A repository scoped to the projects.
 */
export function getRepoForProjects(projects: WithId<Project>[]): Repository {
  return new Repository({
    routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
    projects,
    author: { reference: 'system' },
    extendedMode: true,
  });
}

/**
 * Reads the complete stored resource through a repository scoped to the projects, as `getRepoForProjects` builds.
 *
 * A resource outside the projects is not found, whether it is live, deleted, or unknown; one deleted inside them is
 * gone. The result keeps hidden fields: use it for checks and system writes, and never return it to the user.
 * @param projects - The current project, followed by any linked projects it may read from.
 * @param resourceType - The resource type.
 * @param id - The resource ID.
 * @returns The complete resource.
 */
export async function readResourceInProjects<T extends Resource>(
  projects: WithId<Project>[],
  resourceType: T['resourceType'],
  id: string
): Promise<WithId<T>> {
  using repo = getRepoForProjects(projects);
  return await repo.readCompleteResource<T>(resourceType, id);
}

/**
 * Reads the complete stored resource a reference names, as in `readResourceInProjects`.
 * @param projects - The current project, followed by any linked projects it may read from.
 * @param reference - The reference to read.
 * @returns The complete resource.
 */
export async function readReferenceInProjects<T extends Resource>(
  projects: WithId<Project>[],
  reference: Reference<T>
): Promise<WithId<T>> {
  return readResourceInProjects<T>(projects, ...parseReference(reference));
}

/**
 * Resolves a project and the projects it links to, which its members may read from.
 * @param project - The project whose links to resolve.
 * @param systemRepo - Optional system repository used to read projects
 * @returns The project followed by each linked project that could be read.
 */
export async function getAllowedProjects(
  project: WithId<Project>,
  systemRepo?: SystemRepository
): Promise<WithId<Project>[]> {
  const allowedProjects: WithId<Project>[] = [project];
  if (project.link) {
    const linkedProjectRefs: Reference<Project>[] = [];
    for (const link of project.link) {
      if (link.project) {
        linkedProjectRefs.push(link.project);
      }
    }

    const linkedProjectsOrError = await (systemRepo ?? getGlobalSystemRepo()).readReferences<Project>(
      linkedProjectRefs
    );
    for (let i = 0; i < linkedProjectsOrError.length; i++) {
      const linkedProjectOrError = linkedProjectsOrError[i];
      if (isResource(linkedProjectOrError)) {
        allowedProjects.push(linkedProjectOrError);
      } else {
        // Ignore missing; if a super admin creates a project link to a non-existent project,
        // searching it would be a no-op.
        getLogger().debug('Linked project not found', { project: linkedProjectRefs[i] });
      }
    }
  }
  return allowedProjects;
}

/**
 * Returns the access policy for the user auth state.
 * @param authState - The authentication state.
 * @returns The finalized access policy.
 */
export async function getAccessPolicyForLogin(authState: AuthState): Promise<AccessPolicy | undefined> {
  const { project, login } = authState;
  if (project.superAdmin && (login.launch || parseSmartScopes(login.scope).length > 0)) {
    // Super admin privileges are not limited by the access policy, so SMART scopes cannot narrow them
    throw new OperationOutcomeError(badRequest('SMART scopes are not supported for super admin logins'));
  }

  const membership = authState.onBehalfOfMembership ?? authState.membership;
  if (!hasAccessPolicy(membership) && !isLegacyAllowNoAccessPolicy(project)) {
    // PENDING{v6}: reject with 403
    membershipWithoutAccessPolicyLogThrottle.maybeLog(project.id, (suppressed) =>
      getLogger().warn('ProjectMembership has no access policy', {
        project: project.id,
        membership: membership.id,
        suppressed,
      })
    );
  }

  let accessPolicy = await buildAccessPolicy(membership);

  // Apply project admin access policies
  // This includes ensuring no admin rights for non-admins
  // and restricted access for admins
  accessPolicy = applyProjectAdminAccessPolicy(project, membership, accessPolicy);

  if (login.scope) {
    // If the login specifies SMART scopes,
    // then set the access policy to use those scopes.
    // Applied last so that the scopes also limit the project admin rules.
    accessPolicy = applySmartScopes(accessPolicy, authState);
  }

  if (!project.superAdmin) {
    // Only super admins can set Bot.system
    accessPolicy = applyBotSystemReadonly(accessPolicy);
  }

  if (isPackageCodeLogin(login)) {
    accessPolicy = applyPackageCodeRestrictions(accessPolicy);
  }

  return accessPolicy;
}

/**
 * Returns whether a login runs marketplace package code, or code that package code executed.
 * @param login - The login.
 * @returns True if the login carries the package code marker.
 */
export function isPackageCodeLogin(login: Login): boolean {
  return getExtensionValue(login, LoginPackageCodeUrl) === true;
}

/**
 * Returns the membership a login acts with: the stored one, without admin rights if the login runs package code.
 * Every auth state built from a stored membership needs this, including one a background job refreshes.
 * @param login - The login.
 * @param membership - The membership as stored.
 * @returns The membership to authorize with.
 */
export function getMembershipForLogin(login: Login, membership: WithId<ProjectMembership>): WithId<ProjectMembership> {
  return membership.admin && isPackageCodeLogin(login) ? { ...membership, admin: false } : membership;
}

/**
 * Builds a parameterized compound access policy.
 * @param membership - The user project membership.
 * @returns The parameterized compound access policy.
 */
export async function buildAccessPolicy(membership: ProjectMembership): Promise<PopulatedAccessPolicy> {
  const access: ProjectMembershipAccess[] = [];
  if (membership.accessPolicy) {
    access.push({ policy: membership.accessPolicy });
  }
  if (membership.access) {
    access.push(...membership.access);
  }

  const systemRepo = await getProjectSystemRepo(membership.project);
  let compartment: Reference | undefined = undefined;
  const resourcePolicies: AccessPolicyResource[] = [];
  const ipAccessRules: AccessPolicyIpAccessRule[] = [];
  const accessPolicyMap = new Map<string, AccessPolicy>();
  for (const entry of access) {
    const replaced = await buildAccessPolicyResources(
      systemRepo,
      membership,
      entry,
      membership.profile as Reference<ProfileResource>,
      accessPolicyMap
    );
    if (replaced.compartment) {
      compartment = replaced.compartment;
    }
    for (const resourcePolicy of replaced.resource ?? EMPTY) {
      if (!resourcePolicy.interaction && resourcePolicy.readonly) {
        resourcePolicy.interaction = ['search', 'read', 'history', 'vread'];
      }
      resourcePolicies.push(resourcePolicy);
    }
    if (replaced.ipAccessRule) {
      ipAccessRules.push(...replaced.ipAccessRule);
    }
  }

  if (!membership?.access?.length && !membership.accessPolicy) {
    // Preserve legacy behavior of null access policy
    // TODO: This should be removed in future release when access policies are required
    resourcePolicies.push({ resourceType: '*' });
  }

  addDefaultResourceTypes(resourcePolicies);

  return {
    resourceType: 'AccessPolicy',
    basedOn: access.map((a) => a.policy),
    compartment,
    resource: resourcePolicies,
    ipAccessRule: ipAccessRules.length ? ipAccessRules : undefined,
  };
}

/**
 * Reads an access policy and replaces all variables.
 * @param systemRepo - The system repository.
 * @param membership - The project membership that references the access policy.
 * @param access - The access policy and parameters.
 * @param profile - The user profile.
 * @param accessPolicyMap - Map of already-fetched access policies to avoid redundant lookups.
 * @returns The AccessPolicy with variables resolved.
 */
async function buildAccessPolicyResources(
  systemRepo: SystemRepository,
  membership: ProjectMembership,
  access: ProjectMembershipAccess,
  profile: Reference<ProfileResource>,
  accessPolicyMap: Map<string, AccessPolicy>
): Promise<AccessPolicy> {
  const accessPolicyReference = access.policy;
  const policyReferenceString = getReferenceString(accessPolicyReference);
  if (!isString(policyReferenceString)) {
    throw new Error('Access policy reference is required');
  }

  let original = accessPolicyMap.get(policyReferenceString);
  if (!original) {
    try {
      original = await readMembershipReference(
        systemRepo,
        membership.project,
        accessPolicyReference,
        ['AccessPolicy'],
        {
          allowLinkedProjects: true,
        }
      );
      accessPolicyMap.set(policyReferenceString, original);
    } catch {
      // Intentionally catch and rethrow with a generic error message for security
      // (don't expose access policy details during login)
      throw new OperationOutcomeError(
        badRequest(
          'Cannot authenticate: Invalid access policy configuration. Please contact your administrator to update your project membership.'
        )
      );
    }
  }

  const params = access.parameter || [];
  params.push({ name: 'profile', valueReference: profile });
  if (!params.some((p) => p.name === 'patient')) {
    params.push({ name: 'patient', valueReference: profile });
  }
  let json = JSON.stringify(original);
  for (const param of params) {
    if (param.valueString) {
      json = json.replaceAll(`%${param.name}`, param.valueString);
    } else if (param.valueReference) {
      json = json.replaceAll(`%${param.name}.id`, resolveId(param.valueReference) as string);
      json = json.replaceAll(`%${param.name}`, param.valueReference.reference as string);
    }
  }
  return JSON.parse(json) as AccessPolicy;
}

/**
 * Adds default resource types to the access policy.
 * Once upon a time, all users automatically had access to "system" resource types such as StructureDefinition.
 * But now, users must have explicit access to these resource types.
 * Unfortunately, there are many clients that depend on this behavior.
 * So, we add these resource types to the access policy if they are not already present.
 * @param resourcePolicies - The existing set of resource policies.
 */
function addDefaultResourceTypes(resourcePolicies: AccessPolicyResource[]): void {
  const defaultResourceTypes = ['SearchParameter', 'StructureDefinition'];
  for (const resourceType of defaultResourceTypes) {
    if (!resourcePolicies.some((r) => r.resourceType === resourceType)) {
      resourcePolicies.push({
        resourceType,
        readonly: true,
      });
    }
  }
}

/**
 * Returns a write constraint that requires a resource's `project` reference to be exactly the admin's own Project.
 * @param membership - The project admin's membership.
 * @returns The write constraint expression.
 */
function ownProjectWriteConstraint(membership: ProjectMembership): Expression {
  return {
    language: 'text/fhirpath',
    expression: `project.reference = 'Project/${resolveId(membership.project)}'`,
  };
}

/**
 * Write constraint for ProjectMembership writes by project admins: Bot and ClientApplication memberships must have
 * `user` equal to `profile`, as created by the bot and client endpoints. Otherwise the membership could grant a Bot
 * or ClientApplication identity to a different User.
 *
 * Membership `project` needs no constraint here: on create, `ownProjectWriteConstraint` pins it to the admin's own
 * Project, and on update/restore `project` is a readonly field carried over from the previous version.
 */
const botMembershipWriteConstraint: Expression = {
  language: 'text/fhirpath',
  expression: `profile.where(reference.startsWith('Bot/') or reference.startsWith('ClientApplication/')).all(reference = %after.user.reference)`,
};

// Project admins can read, update, and delete Users and memberships, but cannot create Users through the FHIR API
const adminNoCreateInteractions: AccessPolicyResource['interaction'] = [
  'read',
  'vread',
  'update',
  'delete',
  'history',
  'search',
];

/**
 * Updates the access policy to include project admin rules.
 * This includes ensuring no admin rights for non-admins and restricted access for admins.
 * @param project - The project.
 * @param membership - The active project membership.
 * @param accessPolicy - The existing access policy.
 * @returns Updated access policy with all project admin rules applied.
 */
function applyProjectAdminAccessPolicy(
  project: Project,
  membership: ProjectMembership,
  accessPolicy: PopulatedAccessPolicy
): PopulatedAccessPolicy {
  if (project.superAdmin) {
    for (const adminResourceType of projectAdminResourceTypes) {
      if (!accessPolicy.resource.some((r) => r.resourceType === adminResourceType)) {
        accessPolicy.resource.push({ resourceType: adminResourceType });
      }
    }
  } else if (membership.admin) {
    // If the user is a project admin,
    // then grant limited access to the project admin resource types
    accessPolicy.resource = accessPolicy.resource?.filter((r) => !projectAdminResourceTypes.includes(r.resourceType));

    // Project admins can edit their own project
    accessPolicy.resource.push(
      {
        resourceType: 'AccessPolicy',
        criteria: `AccessPolicy?_project=${resolveId(membership.project)}`,
      },
      {
        // Project admins have full access to their own project, except for a few sensitive fields
        resourceType: 'Project',
        criteria: `Project?_id=${resolveId(membership.project)}`,
        readonlyFields: ['active', 'features', 'link', 'systemSetting'],
        hiddenFields: ['superAdmin', 'systemSecret', 'strictMode'],
        interaction: ['read', 'vread', 'update', 'history', 'create', 'search'], // Everything except delete
      },
      {
        // Project admins have read-only access to linked projects, and cannot see sensitive fields
        resourceType: 'Project',
        hiddenFields: ['superAdmin', 'setting', 'systemSetting', 'secret', 'systemSecret', 'strictMode'],
        interaction: ['read', 'vread', 'history', 'search'], // Read-only access to linked projects
      },
      {
        // Memberships can be created directly in the admin's own project. Repository enforces reference checks on
        // these writes regardless of the project's `checkReferencesOnWrite` setting. A separate create entry
        // without readonlyFields keeps `project` and `user` on create, whether or not the body sets `meta.project`.
        resourceType: 'ProjectMembership',
        criteria: `ProjectMembership?_project=${resolveId(membership.project)}`,
        interaction: ['create'],
        writeConstraint: [ownProjectWriteConstraint(membership), botMembershipWriteConstraint],
      },
      {
        resourceType: 'ProjectMembership',
        criteria: `ProjectMembership?_project=${resolveId(membership.project)}`,
        readonlyFields: ['project', 'user'],
        interaction: adminNoCreateInteractions,
        writeConstraint: [botMembershipWriteConstraint],
      },
      {
        resourceType: 'UserSecurityRequest',
        criteria: `UserSecurityRequest?_project=${resolveId(membership.project)}`,
        readonly: true,
      },
      {
        resourceType: 'User',
        criteria: `User?_project=${resolveId(membership.project)}`,
        hiddenFields: ['passwordHash', 'mfaSecret'],
        readonlyFields: ['email', 'emailVerified', 'mfaEnrolled', 'project'],
        interaction: adminNoCreateInteractions,
      },
      {
        resourceType: 'Cron',
        criteria: `Cron?_project=${resolveId(membership.project)}`,
      },
      {
        resourceType: 'Package',
        readonly: true,
      },
      {
        resourceType: 'PackageRelease',
        readonly: true,
      },
      {
        resourceType: 'PackageInstallation',
        readonly: true,
      }
    );
  } else {
    // Preserve policy reads, including wildcard grants, but never grant non-admins policy writes.
    const policyReadRules = accessPolicy.resource
      .filter((r) => r.resourceType === 'AccessPolicy' || r.resourceType === '*')
      .map((r) => ({
        ...r,
        resourceType: 'AccessPolicy',
        criteria: r.criteria?.replace(/^\*\?/, 'AccessPolicy?'),
        interaction: r.interaction?.filter((i) => readInteractions.includes(i)) ?? [...readInteractions],
      }));

    accessPolicy.resource = accessPolicy.resource.filter((r) => !projectAdminResourceTypes.includes(r.resourceType));
    accessPolicy.resource.push(...policyReadRules);
  }

  return accessPolicy;
}

/**
 * Makes `Bot.system` readonly for every entry that can write a Bot.
 * Applied after SMART scopes, which can turn wildcard entries into Bot entries.
 * @param accessPolicy - The access policy.
 * @returns The access policy with `Bot.system` readonly.
 */
function applyBotSystemReadonly(accessPolicy: PopulatedAccessPolicy): PopulatedAccessPolicy {
  accessPolicy.resource = accessPolicy.resource.flatMap((r) => {
    if (r.resourceType === 'Bot') {
      return [withReadonlyField(r, 'system')];
    }
    if (r.resourceType === '*') {
      // The first matching entry applies, so a wildcard grant gets a Bot entry ahead of it
      const botEntry: AccessPolicyResource = { ...r, resourceType: 'Bot' };
      if (r.criteria) {
        botEntry.criteria = r.criteria.replace(/^\*\?/, 'Bot?');
      }
      return [withReadonlyField(botEntry, 'system'), r];
    }
    return [r];
  });
  return accessPolicy;
}

type PackageCodeRestriction = Pick<AccessPolicyResource, 'hiddenFields' | 'readonlyFields' | 'writeConstraint'>;

/**
 * Fields package code may not read or change, whatever its caller may do. A client's secrets and the fields that
 * decide who can sign in as it would let package code take the client's identity, and a bot's code fields would let
 * it run its own code as that bot. Either can be an admin's, which package code is not trusted with.
 */
const packageCodeRestrictions: Record<string, PackageCodeRestriction> = {
  ClientApplication: {
    hiddenFields: ['secret', 'retiringSecret'],
    readonlyFields: [
      'status',
      'jwksUri',
      'redirectUri',
      'redirectUris',
      'launchUri',
      'pkceOptional',
      'identityProvider',
      'allowedOrigin',
      'grantType',
      'responseType',
      'certificateTrustStore',
    ],
  },
  Bot: {
    readonlyFields: ['runtimeVersion', 'runAsUser', 'sourceCode', 'executableCode', 'code'],
  },
  // A subscription is another way to receive a resource, so it is limited to types package code may read in full
  Subscription: {
    writeConstraint: [
      {
        language: 'text/fhirpath',
        expression: `criteria.matches('^(?!(${[...projectAdminResourceTypes, 'ClientApplication'].join('|')})([?]|$))[A-Za-z]+([?]|$)')`,
      },
    ],
  },
};

/**
 * Refuses every update of a Binary, as the default access policies do. A Binary holds content that other resources
 * reference, such as a bot's code, so replacing one in place would get round the limits on those resources.
 */
const packageCodeBinaryUpdate: AccessPolicyResource = {
  resourceType: 'Binary',
  interaction: ['update'],
  writeConstraint: [{ language: 'text/fhirpath', expression: 'false' }],
};

/**
 * Applies `packageCodeRestrictions` to every entry that can match a restricted type. As in `applyBotSystemReadonly`,
 * the first matching entry applies, so a wildcard grant gets a restricted entry for each type ahead of it. Read-only
 * fields are also dropped on create, so package code cannot replace a resource with one carrying its own values.
 * @param accessPolicy - The access policy.
 * @returns The access policy with the restrictions applied.
 */
function applyPackageCodeRestrictions(accessPolicy: PopulatedAccessPolicy): PopulatedAccessPolicy {
  accessPolicy.resource = accessPolicy.resource.flatMap((r) => {
    const restriction = packageCodeRestrictions[r.resourceType];
    if (restriction) {
      return [withRestriction(r, restriction)];
    }
    if (r.resourceType === '*') {
      const typed = Object.entries(packageCodeRestrictions).map(([resourceType, typeRestriction]) => {
        const entry: AccessPolicyResource = { ...r, resourceType };
        if (r.criteria) {
          entry.criteria = r.criteria.replace(/^\*\?/, `${resourceType}?`);
        }
        return withRestriction(entry, typeRestriction);
      });
      return [...typed, r];
    }
    return [r];
  });
  // Ahead of the entries that allow the update, and only if one does: the entry itself would otherwise grant reads.
  if (accessPolicy.resource.some((r) => shallowMatchesResourcePolicy(r, 'Binary', AccessPolicyInteraction.UPDATE))) {
    accessPolicy.resource.unshift(packageCodeBinaryUpdate);
  }
  return accessPolicy;
}

function withRestriction(entry: AccessPolicyResource, restriction: PackageCodeRestriction): AccessPolicyResource {
  const hiddenFields = [...new Set([...(entry.hiddenFields ?? []), ...(restriction.hiddenFields ?? [])])];
  const readonlyFields = [...new Set([...(entry.readonlyFields ?? []), ...(restriction.readonlyFields ?? [])])];
  const writeConstraint = [...(entry.writeConstraint ?? []), ...(restriction.writeConstraint ?? [])];
  return {
    ...entry,
    hiddenFields: hiddenFields.length ? hiddenFields : undefined,
    readonlyFields: readonlyFields.length ? readonlyFields : undefined,
    writeConstraint: writeConstraint.length ? writeConstraint : undefined,
  };
}

function withReadonlyField(entry: AccessPolicyResource, field: string): AccessPolicyResource {
  if (entry.readonlyFields?.includes(field) || entry.hiddenFields?.includes(field)) {
    return entry;
  }
  return { ...entry, readonlyFields: [...(entry.readonlyFields ?? []), field] };
}

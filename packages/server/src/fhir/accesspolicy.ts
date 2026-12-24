// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import {
  badRequest,
  createReference,
  EMPTY,
  getReferenceString,
  isNotFound,
  isReference,
  isResource,
  isString,
  OperationOutcomeError,
  parseReference,
  projectAdminResourceTypes,
  readInteractions,
  resolveId,
} from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyIpAccessRule,
  AccessPolicyResource,
  Bot,
  ClientApplication,
  Expression,
  Project,
  ProjectMembership,
  ProjectMembershipAccess,
  ProjectMembershipAccessParameter,
  Reference,
  Resource,
} from '@medplum/fhirtypes';
import { getLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import { LogThrottle } from '../util/logthrottle';
import { hasAccessPolicy, isLegacyAllowNoAccessPolicy } from './default-access-policies';
import { membershipProfileTypes, readMembershipReference } from './projectmembership';
import type { SystemRepository } from './repo';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from './repo';
import { PLACEHOLDER_SHARD_ID } from './sharding';
import { applySmartScopes, parseSmartScopes } from './smart';
import { escapeRegexString } from './token-column';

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

  return accessPolicy;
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

  const params = [...(access.parameter ?? EMPTY)];
  params.push({ name: 'profile', valueReference: profile });
  if (!params.some((p) => p.name === 'patient')) {
    params.push({ name: 'patient', valueReference: profile });
  }
  return substituteParameters(original, params);
}

/**
 * Replaces each `%name` and `%name.id` variable in the strings of an access policy with its parameter's value.
 *
 * A variable matches a whole parameter name only, so `%pat` never matches inside `%patient`. Values are inserted in
 * one pass, into strings only, so a value is kept as literal text and never substituted into again.
 * When a name repeats, the first parameter with a value is used.
 * @param value - The access policy, or part of one.
 * @param params - The parameters.
 * @returns A copy of the value with the variables replaced.
 */
function substituteParameters<T>(value: T, params: ProjectMembershipAccessParameter[]): T {
  const values = new Map<string, ParameterValue>();
  const names: string[] = [];
  for (const param of params) {
    if (values.has(param.name) || param.name.length > MAX_PARAMETER_NAME_LENGTH) {
      continue;
    }
    let value: ParameterValue;
    if (param.valueString) {
      value = { plain: param.valueString, id: param.valueString + '.id' };
    } else if (isReference(param.valueReference) && param.valueReference.reference) {
      value = { plain: param.valueReference.reference, id: resolveId(param.valueReference) };
    } else {
      continue;
    }
    values.set(param.name, value);
    names.push(param.name);
  }
  if (names.length === 0 || !value || typeof value !== 'object') {
    return structuredClone(value);
  }

  let templates = policyTemplates.get(value);
  if (!templates) {
    templates = new Map();
    policyTemplates.set(value, templates);
  }
  const key = JSON.stringify(names);
  let template = templates.get(key);
  if (!template) {
    const escaped: string[] = [];
    for (const name of names) {
      escaped.push(escapeRegexString(name));
    }
    // Longest first, so that a name is preferred over a name it starts with
    escaped.sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
    const variable = new RegExp(`%(${escaped.join('|')})(\\.id)?(?![A-Za-z0-9_])`);
    // The policy, its rule list and each rule are always fresh. Deeper values without variables are shared with the
    // fetched policy, so they must never be mutated.
    const compiled = compileTemplate(value, variable, 3) as Template;
    templates.set(key, compiled);
    template = compiled;
  }
  return template(values) as T;
}

interface ParameterValue {
  plain: string;
  /** Undefined for a reference without an id, which leaves `%name.id` unreplaced */
  id: string | undefined;
}

type Template = (values: Map<string, ParameterValue>) => unknown;

/** Longer names are ignored, leaving their variables unreplaced: V8 limits a regular expression literal to 32767 characters. */
const MAX_PARAMETER_NAME_LENGTH = 1024;

/** Templates of each policy for each list of parameter names; every access entry with the policy reuses them. */
const policyTemplates = new WeakMap<object, Map<string, Template>>();

/**
 * Compiles a JSON value into a function that copies it with variables filled in. Each string is split at its
 * variables once, so filling it in only joins the pieces with the values.
 * @param value - The JSON value.
 * @param variable - Matches a variable, capturing its name and an optional `.id` suffix.
 * @param copyDepth - How many levels to copy even without a variable.
 * @returns The template, or undefined if the value is shared as is.
 */
function compileTemplate(value: unknown, variable: RegExp, copyDepth: number): Template | undefined {
  if (typeof value === 'string') {
    // [text, name, suffix, text, name, suffix, ..., text]
    const pieces = value.includes('%') ? value.split(variable) : [value];
    if (pieces.length === 1) {
      return undefined;
    }
    return (values) => {
      let result = pieces[0];
      for (let i = 1; i < pieces.length; i += 3) {
        const parameter = values.get(pieces[i]) as ParameterValue;
        const replacement = pieces[i + 1] ? parameter.id : parameter.plain;
        result += (replacement ?? '%' + pieces[i] + pieces[i + 1]) + pieces[i + 2];
      }
      return result;
    };
  }
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    const items: Template[] = new Array(value.length);
    let hasVariable = false;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const template = compileTemplate(item, variable, copyDepth - 1);
      hasVariable ||= template !== undefined;
      items[i] = template ?? (() => item);
    }
    if (!hasVariable && copyDepth <= 0) {
      return undefined;
    }
    return (values) => {
      const result = new Array(items.length);
      for (let i = 0; i < items.length; i++) {
        result[i] = items[i](values);
      }
      return result;
    };
  }
  const keys = Object.keys(value);
  const items: Template[] = new Array(keys.length);
  let hasVariable = false;
  for (let i = 0; i < keys.length; i++) {
    const item = (value as Record<string, unknown>)[keys[i]];
    const template = compileTemplate(item, variable, copyDepth - 1);
    hasVariable ||= template !== undefined;
    items[i] = template ?? (() => item);
  }
  if (!hasVariable && copyDepth <= 0) {
    return undefined;
  }
  return (values) => {
    const result: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) {
      result[keys[i]] = items[i](values);
    }
    return result;
  };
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

function withReadonlyField(entry: AccessPolicyResource, field: string): AccessPolicyResource {
  if (entry.readonlyFields?.includes(field) || entry.hiddenFields?.includes(field)) {
    return entry;
  }
  return { ...entry, readonlyFields: [...(entry.readonlyFields ?? []), field] };
}

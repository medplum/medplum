// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import {
  badRequest,
  createReference,
  EMPTY,
  getReferenceString,
  isNotFound,
  isResource,
  isString,
  OperationOutcomeError,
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
  Patient,
  Project,
  ProjectMembership,
  ProjectMembershipAccess,
  Reference,
  SmartAppLaunch,
} from '@medplum/fhirtypes';
import { getLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import { membershipProfileTypes, readMembershipReference } from './projectmembership';
import type { SystemRepository } from './repo';
import { getGlobalSystemRepo, getProjectSystemRepo, Repository } from './repo';
import { PLACEHOLDER_SHARD_ID } from './sharding';
import { applySmartScopes, parseSmartScopes } from './smart';

export type PopulatedAccessPolicy = AccessPolicy & { resource: AccessPolicyResource[] };

/**
 * Access policy variable for the patient of the login's SMART App Launch.
 *
 * Unlike `%patient`, which is the user's own profile unless the membership sets it, this is resolved
 * per login, from the launch the login was started with. A practitioner policy that uses it, e.g.
 * `Observation?_compartment=%launch.patient`, holds an EHR-launched token (with `user/` scopes too) to
 * the launch patient, and two launches by the same user don't affect each other.
 *
 * Without a usable launch patient, every resource rule (and the compartment) that uses the variable
 * is dropped, so the policy grants nothing through it. The launch is used only when it is the login's
 * own launch, belongs to the membership's project, was made for the signed-in user, and names a
 * Patient by literal reference, so a launch id learned by someone else doesn't open the patient for
 * them. The user a launch is for is, in order:
 * - the one named by its {@link LAUNCH_USER_EXTENSION} extension, for an EHR whose client creates
 *   the launch as itself (exactly one, by reference);
 * - otherwise its `meta.onBehalfOf`, or its `meta.author` when it has none (an EHR that creates the
 *   launch as the user, or on the user's behalf). Both are set by the server.
 * Whoever can create a SmartAppLaunch in the project chooses the patient (and the user), so a project
 * using this variable should allow SmartAppLaunch writes only to the EHR that launches apps.
 */
export const LAUNCH_PATIENT_VARIABLE = '%launch.patient';

/**
 * Extension on a SmartAppLaunch naming the user (a profile reference) the launch is for. See
 * {@link LAUNCH_PATIENT_VARIABLE}.
 */
export const LAUNCH_USER_EXTENSION = 'https://medplum.com/fhir/StructureDefinition/smart-app-launch-user';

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

  let accessPolicy = await buildAccessPolicy(membership, getLaunchPatient(authState, membership));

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
 * Returns the patient of the login's SMART App Launch, for `%launch.patient`, if it may be used.
 * @param authState - The authentication state.
 * @param membership - The effective project membership.
 * @returns The launch patient reference, or undefined when there is no usable launch patient.
 */
const launchPatientReference = /^Patient\/[A-Za-z0-9\-.]{1,64}$/;

function getLaunchPatient(authState: AuthState, membership: ProjectMembership): Reference<Patient> | undefined {
  const launch = authState.smartAppLaunch;
  if (!launch || getReferenceString(launch) !== authState.login.launch?.reference) {
    return undefined;
  }
  if (!launch.meta?.project || launch.meta.project !== resolveId(membership.project)) {
    return undefined;
  }
  // Only the user the launch was made for may use it
  const launchUser = getLaunchUser(launch);
  if (!launchUser || launchUser !== membership.profile?.reference) {
    return undefined;
  }
  // The reference is written into the policy's JSON, so it must be exactly `Patient/<FHIR id>`
  const reference = launch.patient?.reference;
  if (!reference || !launchPatientReference.test(reference)) {
    return undefined;
  }
  return { reference };
}

/**
 * Returns the reference of the user a SmartAppLaunch is for (see {@link LAUNCH_PATIENT_VARIABLE}).
 * @param launch - The SMART App Launch.
 * @returns The user's profile reference, or undefined when the launch names none or is ambiguous.
 */
function getLaunchUser(launch: SmartAppLaunch): string | undefined {
  const named = launch.extension?.filter((e) => e.url === LAUNCH_USER_EXTENSION) ?? [];
  if (named.length > 0) {
    return named.length === 1 ? named[0].valueReference?.reference || undefined : undefined;
  }
  return (launch.meta?.onBehalfOf ?? launch.meta?.author)?.reference;
}

/**
 * Builds a parameterized compound access policy.
 * @param membership - The user project membership.
 * @param launchPatient - Optional patient of the login's SMART App Launch, for `%launch.patient`.
 * @returns The parameterized compound access policy.
 */
export async function buildAccessPolicy(
  membership: ProjectMembership,
  launchPatient?: Reference<Patient>
): Promise<PopulatedAccessPolicy> {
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
      accessPolicyMap,
      launchPatient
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
 * @param launchPatient - Optional patient of the login's SMART App Launch, for `%launch.patient`.
 * @returns The AccessPolicy with variables resolved.
 */
async function buildAccessPolicyResources(
  systemRepo: SystemRepository,
  membership: ProjectMembership,
  access: ProjectMembershipAccess,
  profile: Reference<ProfileResource>,
  accessPolicyMap: Map<string, AccessPolicy>,
  launchPatient?: Reference<Patient>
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
  // Resolved before the membership parameters, so that a parameter named `launch` can't rewrite it
  let json = JSON.stringify(resolveLaunchPatient(original, launchPatient));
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
 * Resolves `%launch.patient` in an access policy, or drops the rules that use it when there is no
 * launch patient.
 * @param policy - The access policy as stored.
 * @param launchPatient - Optional patient of the login's SMART App Launch.
 * @returns The access policy with `%launch.patient` resolved or its rules removed.
 */
function resolveLaunchPatient(policy: AccessPolicy, launchPatient?: Reference<Patient>): AccessPolicy {
  const uses = (value: unknown): boolean => JSON.stringify(value ?? null).includes(LAUNCH_PATIENT_VARIABLE);
  if (!uses(policy)) {
    return policy;
  }
  if (launchPatient?.reference) {
    const json = JSON.stringify(policy)
      .replaceAll(`${LAUNCH_PATIENT_VARIABLE}.id`, resolveId(launchPatient) as string)
      .replaceAll(LAUNCH_PATIENT_VARIABLE, launchPatient.reference);
    return JSON.parse(json) as AccessPolicy;
  }
  return {
    ...policy,
    compartment: uses(policy.compartment) ? undefined : policy.compartment,
    resource: policy.resource?.filter((resourcePolicy) => !uses(resourcePolicy)),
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
 * Returns a write constraint that requires a new resource's `project` element, if present, to be the admin's own Project.
 * Updates are covered by `readonlyFields`, which restores `project` from the previous version.
 * @param membership - The project admin's membership.
 * @returns The write constraint expression.
 */
function ownProjectWriteConstraint(membership: ProjectMembership): Expression {
  return {
    language: 'text/fhirpath',
    expression: `%before.exists() or project.empty() or project.reference = 'Project/${resolveId(membership.project)}'`,
  };
}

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
        resourceType: 'ProjectMembership',
        criteria: `ProjectMembership?_project=${resolveId(membership.project)}`,
        readonlyFields: ['project', 'user'],
        writeConstraint: [ownProjectWriteConstraint(membership)],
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
        writeConstraint: [ownProjectWriteConstraint(membership)],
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

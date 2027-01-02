// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy, AccessPolicyResource, Resource, ResourceType } from '@medplum/fhirtypes';
import { matchesSearchRequest } from './search/match';
import { parseSearchRequest } from './search/search';

const universalAccessPolicy: AccessPolicyResource = {
  resourceType: '*',
};

/**
 * Protected resource types are in the "medplum" project.
 * Reading and writing is limited to the system account.
 */
export const protectedResourceTypes = ['DomainConfiguration', 'Enterprise', 'JsonWebKey', 'Login'];

/**
 * Project admin resource types are special resources that are only
 * accessible to project administrators.
 */
export const projectAdminResourceTypes = [
  'AccessPolicy',
  'Cron',
  'Package',
  'PackageRelease',
  'PackageInstallation',
  'Project',
  'ProjectMembership',
  'User',
  'UserSecurityRequest',
];

/**
 * Resource types that a `"resourceType": "*"` access policy entry never matches; they must be named explicitly.
 */
export const wildcardExcludedResourceTypes = [...projectAdminResourceTypes, 'EncryptedSecret'];

/**
 * Returns true if a `"resourceType": "*"` access policy entry covers the given resource type.
 * @param resourceType - The resource type.
 * @returns True if the wildcard matches the resource type.
 */
export function wildcardMatchesResourceType(resourceType: string): boolean {
  return !wildcardExcludedResourceTypes.includes(resourceType);
}

/**
 * Interactions with a resource that can be controlled via an access policy.
 *
 * Codes taken from http://hl7.org/fhir/codesystem-restful-interaction.html
 */
export const AccessPolicyInteraction = {
  READ: 'read',
  VREAD: 'vread',
  UPDATE: 'update',
  DELETE: 'delete',
  HISTORY: 'history',
  CREATE: 'create',
  SEARCH: 'search',
} as const;
export type AccessPolicyInteraction = (typeof AccessPolicyInteraction)[keyof typeof AccessPolicyInteraction];

export const readInteractions: AccessPolicyInteraction[] = [
  AccessPolicyInteraction.READ,
  AccessPolicyInteraction.VREAD,
  AccessPolicyInteraction.HISTORY,
  AccessPolicyInteraction.SEARCH,
];

/**
 * Determines if the current user can read the specified resource type.
 * @param accessPolicy - The access policy.
 * @param resourceType - The resource type.
 * @returns True if the current user can read the specified resource type.
 * @deprecated Use accessPolicySupportsInteraction() instead.
 */
export function canReadResourceType(accessPolicy: AccessPolicy, resourceType: ResourceType): boolean {
  return accessPolicySupportsInteraction(accessPolicy, AccessPolicyInteraction.SEARCH, resourceType);
}

/**
 * Determines if the current user can write the specified resource type.
 * This is a preliminary check before evaluating a write operation in depth.
 * If a user cannot write a resource type at all, then don't bother looking up previous versions.
 * @param accessPolicy - The access policy.
 * @param resourceType - The resource type.
 * @returns True if the current user can write the specified resource type.
 * @deprecated Use accessPolicySupportsInteraction() instead.
 */
export function canWriteResourceType(accessPolicy: AccessPolicy, resourceType: ResourceType): boolean {
  if (protectedResourceTypes.includes(resourceType)) {
    return false;
  }
  return accessPolicySupportsInteraction(accessPolicy, AccessPolicyInteraction.UPDATE, resourceType);
}

/**
 * Shallow check that an interaction is permitted by the AccessPolicy on a given resource type,
 * at least for some resources.  A more in-depth check for the specific resource(s) being accessed
 * is required in addition to this one.
 * @param accessPolicy - The AccessPolicy to check against.
 * @param interaction - The FHIR interaction being performed.
 * @param resourceType - The type of resource being interacted with.
 * @returns True when the interaction is provisionally permitted by the AccessPolicy.
 */
export function accessPolicySupportsInteraction(
  accessPolicy: AccessPolicy,
  interaction: AccessPolicyInteraction,
  resourceType: ResourceType
): boolean {
  return Boolean(
    accessPolicy.resource?.some((policy) => shallowMatchesResourcePolicy(policy, resourceType, interaction))
  );
}

/**
 * Determines if the current user can write the specified resource.
 * This is a more in-depth check after building the candidate result of a write operation.
 * @param accessPolicy - The access policy.
 * @param resource - The resource.
 * @returns True if the current user can write the specified resource type.
 * @deprecated Use satisfiedAccessPolicy() instead.
 */
export function canWriteResource(accessPolicy: AccessPolicy, resource: Resource): boolean {
  return Boolean(satisfiedAccessPolicy(resource, AccessPolicyInteraction.UPDATE, accessPolicy));
}

/**
 * Checks that there is an access policy permitting the given resource interaction, returning the matching policy object.
 * @param resource - The resource being acted upon.
 * @param interaction - The interaction being performed on the resource.
 * @param accessPolicy - The relevant access policy for the current user.
 * @returns The satisfied access policy, or undefined if the access policy does not permit the given interaction.
 */
export function satisfiedAccessPolicy(
  resource: Resource,
  interaction: AccessPolicyInteraction,
  accessPolicy: AccessPolicy | undefined
): AccessPolicyResource | undefined {
  if (!accessPolicy) {
    return universalAccessPolicy;
  }
  return satisfiedAccessPolicies(resource, [interaction], accessPolicy)[0];
}

/**
 * Finds the access policy entry that permits each interaction on a resource.
 * Equivalent to calling `satisfiedAccessPolicy` for each interaction, but evaluates each entry's criteria at most once.
 * @param resource - The resource being acted upon.
 * @param interactions - The interactions being performed on the resource.
 * @param accessPolicy - The relevant access policy for the current user.
 * @returns The satisfied access policy for each interaction, in the same order, or undefined where none permits it.
 */
export function satisfiedAccessPolicies(
  resource: Resource,
  interactions: readonly AccessPolicyInteraction[],
  accessPolicy: AccessPolicy
): (AccessPolicyResource | undefined)[] {
  const policies = accessPolicy.resource ?? [];
  // Memoized per-policy filter results, so each policy's criteria are evaluated at most once across all interactions
  const filterResults: (boolean | undefined)[] = new Array(policies.length);
  return interactions.map((interaction) =>
    policies.find(
      (policy, i) =>
        shallowMatchesResourcePolicy(policy, resource.resourceType, interaction) &&
        (filterResults[i] ??= matchesResourcePolicyFilters(resource, policy))
    )
  );
}

/**
 * Checks that there is an access policy entry granting the given operation on the resource, returning that entry.
 *
 * Only entries that list the operation in `operation` are considered; interactions never imply an operation.
 * @param resource - The resource the operation is invoked on.
 * @param operation - The operation name, without the leading `$`, such as `get-value`.
 * @param accessPolicy - The relevant access policy for the current user; undefined means a system or unrestricted context, which is granted every operation.
 * @returns The satisfied access policy entry, or undefined if the access policy does not grant the operation.
 */
export function satisfiedAccessPolicyOperation(
  resource: Resource,
  operation: string,
  accessPolicy: AccessPolicy | undefined
): AccessPolicyResource | undefined {
  if (!accessPolicy) {
    return universalAccessPolicy;
  }
  return accessPolicy.resource?.find(
    (policy) =>
      policy.operation?.includes(operation) &&
      matchesResourceType(policy, resource.resourceType) &&
      matchesResourcePolicyFilters(resource, policy)
  );
}

/**
 * Returns true if the resource satisfies the compartment and criteria of an access policy resource policy.
 * @param resource - The resource.
 * @param resourcePolicy - One per-resource policy section from the access policy.
 * @returns True if the resource matches the resource policy's compartment and criteria.
 */
function matchesResourcePolicyFilters(resource: Resource, resourcePolicy: AccessPolicyResource): boolean {
  // Binary has no search parameters, so it cannot be restricted by compartment or criteria
  if (resource.resourceType === 'Binary') {
    return true;
  }
  if (
    resourcePolicy.compartment &&
    !resource.meta?.compartment?.some((c) => c.reference === resourcePolicy.compartment?.reference)
  ) {
    // Deprecated - to be removed in v5
    return false;
  }
  if (resourcePolicy.criteria) {
    let criteria = resourcePolicy.criteria;
    if (resourcePolicy.resourceType === '*' && criteria.startsWith('*?')) {
      // As in search, a wildcard entry's parameters apply to the resource's own type.
      // Parameters that type does not define never match.
      criteria = resource.resourceType + criteria.slice(1);
    }
    if (!matchesSearchRequest(resource, parseSearchRequest(criteria))) {
      return false;
    }
  }
  return true;
}

/**
 * Returns true if an access policy entry applies to the resource type, either by name or by wildcard.
 * @param policy - The AccessPolicy resource policy.
 * @param resourceType - The candidate resource type.
 * @returns True when the entry applies to the resource type.
 */
function matchesResourceType(policy: AccessPolicyResource, resourceType: string): boolean {
  return (
    policy.resourceType === resourceType || (policy.resourceType === '*' && wildcardMatchesResourceType(resourceType))
  );
}

/**
 * Shallow check if the given interaction on a resource type matches the resource access policy.
 * Does not evaluate the policy's compartment or criteria.
 * @param policy - The AccessPolicy resource policy.
 * @param resourceType - The candidate resource type.
 * @param interaction - Interaction type to check against the policy.
 * @returns True when the resource type matches the resource policy.
 */
export function shallowMatchesResourcePolicy(
  policy: AccessPolicyResource,
  resourceType: ResourceType,
  interaction: AccessPolicyInteraction
): boolean {
  if (!matchesResourceType(policy, resourceType)) {
    return false;
  }

  // Only use `readonly` if `interaction` is not specified
  if (!policy.interaction) {
    return !policy.readonly || readInteractions.includes(interaction);
  }
  return policy.interaction.includes(interaction);
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { getStatus, isOperationOutcome, OperationOutcomeError } from '@medplum/core';
import type {
  OperationOutcome,
  OperationOutcomeIssue,
  Resource,
  ResourceType,
  StructureDefinition,
} from '@medplum/fhirtypes';

/** Issue codes that describe a conformance violation. Anything else is an operational failure. */
const VALIDATION_CODES = new Set<OperationOutcomeIssue['code']>(['structure', 'required', 'value', 'invariant']);

/**
 * Resolves an advisory profile, requiring exactly one visible StructureDefinition of the expected
 * type with a snapshot. The server skips profiles it cannot find, so validating without this check
 * would report a missing profile as a pass.
 * @param medplum - The Medplum client.
 * @param resourceType - The resource type the profile must constrain.
 * @param profileUrl - The unversioned profile canonical URL.
 * @returns The resolved profile.
 */
export async function resolveProfile(
  medplum: MedplumClient,
  resourceType: ResourceType,
  profileUrl: string
): Promise<StructureDefinition> {
  // Reject version-qualified URLs and ambiguous matches rather than validating against an
  // unexpected release.
  if (!profileUrl || profileUrl.includes('|')) {
    throw new Error(`Use an unversioned canonical URL with one installed profile version: ${profileUrl}`);
  }
  const profiles = await medplum.searchResources(
    'StructureDefinition',
    { url: profileUrl, _count: '2' },
    { cache: 'no-cache' }
  );
  if (profiles.length !== 1) {
    throw new Error(`Expected one visible StructureDefinition for ${profileUrl}; found ${profiles.length}.`);
  }
  const profile = profiles[0];
  if (profile.url !== profileUrl || profile.type !== resourceType || !profile.snapshot?.element.length) {
    throw new Error(`Profile ${profileUrl} must have type ${resourceType} and a populated snapshot.`);
  }
  return profile;
}

/**
 * Validates a temporary copy of the resource against one profile with `$validate`.
 * The stored resource already passed base validation on write, so errors belong to the profile.
 * @param medplum - The Medplum client.
 * @param resource - The saved resource.
 * @param profileUrl - The profile canonical URL.
 * @returns The non-informational issues; empty when the resource conforms.
 */
export async function validateAgainstProfile(
  medplum: MedplumClient,
  resource: Resource,
  profileUrl: string
): Promise<OperationOutcomeIssue[]> {
  // Only the temporary object's meta.profile changes. $validate never saves this object.
  const candidate: Resource = { ...resource, meta: { ...resource.meta, profile: [profileUrl] } };
  let outcome: OperationOutcome;
  try {
    outcome = await medplum.validateResource(candidate);
  } catch (err) {
    // Do not normalize arbitrary exceptions: that would turn network errors into
    // apparently valid OperationOutcomes. Reject operational responses as Bot failures.
    // Read the outcome by shape, not `instanceof OperationOutcomeError`: in a vmcontext Bot the
    // client comes from the server's ESM build of @medplum/core, a different class from the
    // CommonJS build this Bot requires.
    const errOutcome = (err as { outcome?: unknown } | undefined)?.outcome;
    if (!isOperationOutcome(errOutcome) || ![400, 422].includes(getStatus(errOutcome))) {
      throw err;
    }
    outcome = errOutcome;
    if (!outcome.issue.some((issue) => issue.severity === 'error' || issue.severity === 'fatal')) {
      throw err;
    }
  }

  if (!isOperationOutcome(outcome) || !Array.isArray(outcome.issue) || outcome.issue.length === 0) {
    throw new Error(`Unexpected $validate response for ${profileUrl}`);
  }
  const issues = outcome.issue.filter((issue) => issue.severity !== 'information');
  if (issues.some((issue) => !VALIDATION_CODES.has(issue.code))) {
    // Includes auth, throttling, malformed requests, server errors, and FHIRPath
    // processing failures. These do not establish a resource conformance violation.
    throw new OperationOutcomeError(outcome);
  }
  return issues;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TypedValueWithPath, ValidatorOptions } from '@medplum/core';
import {
  AccessPolicyInteraction,
  badRequest,
  escapeSearchValue,
  evalFhirPath,
  forbidden,
  getDataType,
  getProfileDiscriminatorReferencePath,
  getReferenceString,
  isGone,
  isNotFound,
  isReference,
  isResource,
  isResourceType,
  isValidCronString,
  OperationOutcomeError,
  Operator,
  validateResource,
  validationRegexes,
} from '@medplum/core';
import type {
  CodeableConcept,
  Coding,
  Cron,
  DicomInstance,
  ElementDefinition,
  OperationOutcomeIssue,
  ProjectMembership,
  Reference,
  Resource,
  ResourceType,
  StructureDefinition,
  ValueSet,
} from '@medplum/fhirtypes';
import { getConfig } from '../../config/loader';
import { getLogger } from '../../logger';
import { recordHistogramValue } from '../../otel/otel';
import { validateResourceWithJsonSchema } from '../jsonschema';
import { findTerminologyResource } from '../operations/utils/terminology';
import { validateCodingInValueSet } from '../operations/valuesetvalidatecode';
import type { Repository } from '../repo';

/**
 * Validates a resource against the current project configuration.
 * If strict mode is enabled (default), validates against base StructureDefinition and all profiles.
 * If strict mode is disabled, validates against the legacy JSONSchema validator.
 * Throws on validation errors.
 * Returns silently on success.
 * @param repo - The repository to use for validation.
 * @param resource - The candidate resource to validate.
 * @param existing - On update, the stored version of the resource.
 */
export async function validateRepositoryResource(
  repo: Repository,
  resource: Resource,
  existing?: Resource
): Promise<void> {
  if (resource.resourceType === 'Cron') {
    validateCronString(resource);
    await validateCronReferences(repo, resource);
  }

  if (resource.resourceType === 'ProjectMembership') {
    await validateProjectMembershipUser(repo, resource, existing as ProjectMembership | undefined);
  }

  if (resource.resourceType === 'DicomInstance') {
    await validateDicomInstanceRaw(repo, resource, existing as DicomInstance | undefined);
  }

  if (repo.getConfig().strictMode) {
    await validateRepositoryResourceStrictly(repo, resource);
  } else {
    // Perform loose validation first to detect any severe issues
    validateResourceWithJsonSchema(resource);

    // Attempt strict validation and log warnings on failure
    try {
      await validateRepositoryResourceStrictly(repo, resource);
    } catch (err: any) {
      getLogger().warn('Strict validation would fail', {
        resource: getReferenceString(resource),
        err,
      });
    }
  }
}

/**
 * Rejects a `Cron` whose schedule cannot be parsed.
 *
 * The `cron-4` constraint states the same rule, but constraints only warn outside strict mode.
 * Checking here means a schedule the worker cannot use fails the write instead of silently never firing.
 * @param cron - The Cron resource being written.
 */
function validateCronString(cron: Cron): void {
  if (cron.cronString && !isValidCronString(cron.cronString)) {
    throw new OperationOutcomeError(badRequest(`Invalid cron expression: '${cron.cronString}'`, 'Cron.cronString'));
  }
}

/**
 * Rejects a `Cron` whose target or identity the author cannot read.
 *
 * Resolving each reference through the author's own repository is the whole check, which is why no
 * project comparison appears here: `Bot` may come from a linked project that exports it, while
 * `ProjectMembership` is a project admin type and so never crosses a link -- keeping the access
 * policy a run assumes inside the Cron's own project. Rejecting on write means a job that could
 * only ever fail never reaches the scheduler.
 * @param repo - The repository writing the Cron, carrying the author's access.
 * @param cron - The Cron resource being written.
 */
async function validateCronReferences(repo: Repository, cron: Cron): Promise<void> {
  // Cardinality and the cron-1/cron-2 constraints already cover a missing or logical reference.
  const checks: { reference: Reference; path: string }[] = [
    { reference: cron.targetReference, path: 'Cron.targetReference' },
    { reference: cron.onBehalfOf, path: 'Cron.onBehalfOf' },
  ].filter((check) => check.reference?.reference);

  // readReferences resolves both in one pass, and reports only a reference the author cannot reach
  // as an Error: any other read failure propagates, rather than being blamed on the Cron.
  const results = await repo.readReferences(checks.map((check) => check.reference));
  for (let i = 0; i < results.length; i++) {
    if (!isResource(results[i])) {
      const { reference, path } = checks[i];
      throw new OperationOutcomeError(badRequest(`Cannot resolve '${reference.reference}'`, path));
    }
  }
}

/**
 * Rejects a `DicomInstance` whose `raw` file the author cannot read.
 *
 * The DICOM worker reads `raw` with the access of the instance's project rather than the author's, and
 * stores the extracted frames for readers of the instance.
 * @param repo - The repository writing the DicomInstance, carrying the author's access.
 * @param instance - The DicomInstance being written.
 * @param existing - On update, the stored version of the DicomInstance.
 */
async function validateDicomInstanceRaw(
  repo: Repository,
  instance: DicomInstance,
  existing: DicomInstance | undefined
): Promise<void> {
  const reference = instance.raw;
  if (repo.isSuperAdmin() || !reference?.reference || reference.reference === existing?.raw?.reference) {
    return;
  }

  const binaryId = reference.reference.startsWith('Binary/') ? reference.reference.slice('Binary/'.length) : undefined;
  if (binaryId && (await repo.canPerformInteractionById(AccessPolicyInteraction.READ, 'Binary', binaryId))) {
    return;
  }

  // STOW-RS stores the file with a security context naming the instance before the instance exists, so the
  // check above fails on create. A file of the same project bound to this instance is as readable as the
  // instance itself once written.
  const [binary] = await repo.getSystemRepo().readReferences([reference]);
  if (
    !isResource(binary, 'Binary') ||
    binary.meta?.project !== instance.meta?.project ||
    binary.securityContext?.reference !== getReferenceString(instance)
  ) {
    throw new OperationOutcomeError(badRequest(`Cannot resolve '${reference.reference}'`, 'DicomInstance.raw'));
  }
}

/**
 * Rejects a `ProjectMembership` whose `user` the author cannot read.
 *
 * The server follows `ProjectMembership.user` with system access (`/auth/me`, SCIM, MFA, client credentials),
 * so a membership must not name an account outside its author's reach. Users of other projects and
 * server-scoped Users join a project by invite, which writes with the system repository.
 * @param repo - The repository writing the ProjectMembership, carrying the author's access.
 * @param membership - The ProjectMembership being written.
 * @param existing - On update, the stored version of the ProjectMembership.
 */
async function validateProjectMembershipUser(
  repo: Repository,
  membership: ProjectMembership,
  existing: ProjectMembership | undefined
): Promise<void> {
  const reference = membership.user;
  if (repo.isSuperAdmin() || !reference?.reference || reference.reference === existing?.user?.reference) {
    return;
  }

  const [user] = await repo.readReferences([reference]);
  if (!isResource(user)) {
    throw new OperationOutcomeError(badRequest(`Cannot resolve '${reference.reference}'`, 'ProjectMembership.user'));
  }
}

export async function validateRepositoryResourceStrictly(repo: Repository, resource: Resource): Promise<void> {
  const logger = getLogger();
  const start = process.hrtime.bigint();
  const context = repo.getConfig();

  // Prepare validator options
  let options: ValidatorOptions | undefined;
  if (context.validateTerminology) {
    const tokens = Object.create(null);
    options = { ...options, collect: { tokens } };
  }

  // Validate resource against base FHIR spec
  const issues = validateResource(resource, { ...options, base64BinaryMaxBytes: getConfig().base64BinaryMaxBytes });

  for (const issue of issues) {
    logger.warn(`Validator warning: ${issue.details?.text}`, { project: context.projects?.[0]?.id, issue });
  }

  // Validate profiles after verifying compliance with base spec
  const profileUrls = resource.meta?.profile;
  if (profileUrls) {
    await validateProfiles(repo, resource, profileUrls, options);
  }

  // (Optionally) check any required terminology bindings found
  if (context.validateTerminology && options?.collect?.tokens) {
    await validateTerminology(repo, options.collect.tokens, issues);
    if (issues.some((iss) => iss.severity === 'error')) {
      throw new OperationOutcomeError({ resourceType: 'OperationOutcome', issue: issues });
    }
  }

  // Track latency for successful validation
  const durationMs = Number(process.hrtime.bigint() - start) / 1e6; // Convert nanoseconds to milliseconds
  recordHistogramValue('medplum.server.validationDurationMs', durationMs, { options: { unit: 'ms' } });
  if (durationMs > 10) {
    logger.debug('High validator latency', {
      resourceType: resource.resourceType,
      id: resource.id,
      durationMs,
    });
  }
}

async function validateProfiles(
  repo: Repository,
  resource: Resource,
  profileUrls: string[],
  options?: ValidatorOptions
): Promise<void> {
  const logger = getLogger();
  // Validate in declaration order. Profiles share the transaction and terminology collector.
  await Array.fromAsync(new Set(profileUrls), async (url) => {
    const loadStart = process.hrtime.bigint();
    const profile = await loadProfile(repo, url);
    const loadTime = Number(process.hrtime.bigint() - loadStart);
    if (!profile) {
      logger.warn('Unknown profile referenced', {
        resource: `${resource.resourceType}/${resource.id}`,
        url,
      });
      return;
    }

    const referenceProfiles = await getReferenceProfiles(repo, resource, profile);
    const validateStart = process.hrtime.bigint();
    validateResource(resource, { ...options, profile, referenceProfiles });
    const validateTime = Number(process.hrtime.bigint() - validateStart);
    logger.debug('Profile loaded', {
      url,
      loadTime,
      validateTime,
    });
  });
}

/**
 * Finds the profiles that resources referenced through profile-discriminated slices conform to,
 * so the validator can match those slices.
 * @param repo - The repository to read referenced resources and profiles from.
 * @param resource - The resource being validated.
 * @param profile - The profile the resource is validated against.
 * @returns The conforming profile URLs keyed by reference string, or undefined if the profile has no supported profile discriminators.
 */
async function getReferenceProfiles(
  repo: Repository,
  resource: Resource,
  profile: StructureDefinition
): Promise<Record<string, string[]> | undefined> {
  const elements = profile.snapshot?.element ?? [];
  const paths = getReferencePaths(elements);
  if (!paths.size) {
    return undefined;
  }
  const references = collectReferences(resource, paths);
  const targets = await resolveTargets(repo, resource, references);
  const result: Record<string, string[]> = Object.create(null);
  if (!targets.size) {
    return result;
  }

  const urls = getTargetProfileUrls(elements, paths);
  const checks = await Array.fromAsync(urls, async (url) => ({ url, matches: await loadTargetCheck(repo, url) }));
  for (const [reference, target] of targets) {
    result[reference] = checks.filter((check) => check.matches(target)).map((check) => check.url);
  }
  return result;
}

function getReferencePaths(elements: ElementDefinition[]): Set<string> {
  const paths = new Set<string>();
  for (const element of elements) {
    if (!element.path || element.id?.includes(':')) {
      continue;
    }
    for (const discriminator of element.slicing?.discriminator ?? []) {
      const path = discriminator.type === 'profile' && getProfileDiscriminatorReferencePath(discriminator);
      if (path) {
        paths.add(element.path + '.' + path);
      }
    }
  }
  return paths;
}

function getTargetProfileUrls(elements: ElementDefinition[], paths: Set<string>): Set<string> {
  const urls = new Set<string>();
  for (const element of elements) {
    if (element.path && element.id?.includes(':') && paths.has(element.path.replace(/\[x\]$/, ''))) {
      element.type?.forEach((t) => t.targetProfile?.forEach((url) => urls.add(url)));
    }
  }
  return urls;
}

function collectReferences(resource: Resource, paths: Set<string>): Map<string, Reference> {
  const references = new Map<string, Reference>();
  for (const path of paths) {
    // Element paths start with the resource type, which the FHIRPath expression omits
    for (const value of evalFhirPath(path.slice(path.indexOf('.') + 1), resource)) {
      if (isReference(value)) {
        references.set(value.reference, value);
      }
    }
  }

  return references;
}

interface HistoricalTarget {
  reference: string;
  resourceType: ResourceType;
  id: string;
  versionId: string;
}

async function resolveTargets(
  repo: Repository,
  resource: Resource,
  references: Map<string, Reference>
): Promise<Map<string, Resource>> {
  const targets = new Map<string, Resource>();
  const external: Reference[] = [];
  const historical: HistoricalTarget[] = [];
  for (const [reference, value] of references) {
    if (reference.startsWith('#')) {
      const contained = 'contained' in resource && resource.contained?.find((c) => c.id === reference.slice(1));
      if (contained) {
        targets.set(reference, contained);
      }
      continue;
    }
    const [resourceType, id, history, versionId, ...rest] = reference.split('/');
    if (!isResourceType(resourceType) || !validationRegexes.id.test(id ?? '')) {
      continue;
    }
    if (history === undefined) {
      external.push(value);
    } else if (history === '_history' && validationRegexes.id.test(versionId ?? '') && rest.length === 0) {
      historical.push({ reference, resourceType, id, versionId });
    }
  }

  // readReferences returns the latest version. Use caller-scoped vread for each distinct pin.
  await Array.fromAsync(historical, async (pin) => {
    const target = await readHistoricalTarget(repo, pin);
    if (target) {
      targets.set(pin.reference, target);
    }
  });
  if (external.length > 0) {
    const read = await repo.readReferences(external);
    external.forEach((value, i) => {
      const target = read[i];
      if (!(target instanceof Error)) {
        targets.set(value.reference as string, target);
      }
    });
  }

  return targets;
}

async function readHistoricalTarget(repo: Repository, pin: HistoricalTarget): Promise<Resource | undefined> {
  try {
    return await repo.readVersion(pin.resourceType, pin.id, pin.versionId);
  } catch (err) {
    if (
      err instanceof OperationOutcomeError &&
      (isNotFound(err.outcome) || isGone(err.outcome) || err.outcome.id === forbidden.id)
    ) {
      return undefined;
    }
    throw err;
  }
}

type TargetCheck = (resource: Resource) => boolean;

async function loadTargetCheck(repo: Repository, url: string): Promise<TargetCheck> {
  const [canonical, version, extra] = url.split('|');
  if (version === '' || extra !== undefined) {
    return () => false;
  }
  const baseType = canonical.startsWith(BASE_PROFILE_PREFIX) ? canonical.slice(BASE_PROFILE_PREFIX.length) : undefined;
  if (baseType === 'Resource' || (baseType && isResourceType(baseType))) {
    return (resource) =>
      (version === undefined || version === getDataType(resource.resourceType).version) &&
      (baseType === 'Resource' || resource.resourceType === baseType);
  }

  const profile = await loadProfile(repo, url);
  if (!profile?.snapshot?.element?.length) {
    getLogger().warn('Unknown target profile referenced by slice', { url });
    return () => false;
  }
  // Core cannot verify another hop without resolving the target's own references.
  if (profile.snapshot.element.some((element) => element.slicing?.discriminator?.some((d) => d.type === 'profile'))) {
    getLogger().warn('Nested target profile resolution is unsupported', { url });
    return () => false;
  }
  return (resource) => resource.resourceType === profile.type && conformsToProfile(resource, profile);
}

function conformsToProfile(resource: Resource, profile: StructureDefinition): boolean {
  try {
    validateResource(resource, { profile, base64BinaryMaxBytes: getConfig().base64BinaryMaxBytes });
    return true;
  } catch (err) {
    if (err instanceof OperationOutcomeError) {
      return false;
    }
    throw err;
  }
}

const BASE_PROFILE_PREFIX = 'http://hl7.org/fhir/StructureDefinition/';

async function validateTerminology(
  repo: Repository,
  tokens: Record<string, TypedValueWithPath[]>,
  issues: OperationOutcomeIssue[]
): Promise<void> {
  for (const [url, values] of Object.entries(tokens)) {
    const valueSet = await findTerminologyResource<ValueSet>(repo, 'ValueSet', url);

    const resultCache: Record<string, boolean | undefined> = Object.create(null);
    for (const value of values) {
      let codings: Coding[] | undefined;
      switch (value.type) {
        case 'CodeableConcept':
          codings = (value.value as CodeableConcept).coding;
          break;
        case 'Coding':
          codings = [value.value as Coding];
          break;
        default: {
          const cachedResult = resultCache[`${value.type}|${value.value}`];
          if (cachedResult === false) {
            issues.push({
              severity: 'error',
              code: 'value',
              details: { text: `Value ${JSON.stringify(value.value)} did not satisfy terminology binding ${url}` },
              expression: [value.path],
            });
          }
          if (cachedResult !== undefined) {
            continue;
          }
          codings = [{ code: value.value as string }];
          break;
        }
      }
      if (!codings?.length) {
        continue;
      }

      const matchedCoding = await validateCodingInValueSet(repo, valueSet, codings);
      resultCache[`${value.type}|${value.value}`] = Boolean(matchedCoding);
      if (!matchedCoding) {
        issues.push({
          severity: 'error',
          code: 'value',
          details: { text: `Value ${JSON.stringify(value.value)} did not satisfy terminology binding ${url}` },
          expression: [value.path],
        });
      }
    }
  }
}

async function loadProfile(repo: Repository, canonical: string): Promise<StructureDefinition | undefined> {
  const [url, version] = canonical.split('|');
  const filters = [{ code: 'url', operator: Operator.EQUALS, value: escapeSearchValue(url) }];
  if (version !== undefined) {
    filters.push({ code: 'version', operator: Operator.EQUALS, value: escapeSearchValue(version) });
  }
  // Descending version sort approximates version resolution for unversioned canonicals.
  const profile = await repo.searchOne<StructureDefinition>({
    resourceType: 'StructureDefinition',
    filters,
    sortRules: [
      {
        code: 'version',
        descending: true,
      },
      {
        code: 'date',
        descending: true,
      },
    ],
  });
  return version === undefined || profile?.version === version ? profile : undefined;
}

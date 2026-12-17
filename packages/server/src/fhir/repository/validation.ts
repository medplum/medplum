// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, TypedValueWithPath, ValidatorOptions, WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  badRequest,
  deepEquals,
  getReferenceString,
  isResource,
  isValidCronString,
  OperationOutcomeError,
  Operator,
  resolveId,
  validateResource,
} from '@medplum/core';
import type {
  Bot,
  CodeableConcept,
  Coding,
  Cron,
  DicomInstance,
  OperationOutcomeIssue,
  Project,
  ProjectMembership,
  Reference,
  Resource,
  StructureDefinition,
  ValueSet,
} from '@medplum/fhirtypes';
import { getConfig } from '../../config/loader';
import { syntheticR4Project } from '../../constants';
import { getLogger } from '../../logger';
import { recordHistogramValue } from '../../otel/otel';
import { LogThrottle } from '../../util/logthrottle';
import { readIfPresent } from '../../util/not-found';
import { getAllowedProjects } from '../accesspolicy';
import { hasAccessPolicy, isLegacyAllowNoAccessPolicy } from '../default-access-policies';
import { validateResourceWithJsonSchema } from '../jsonschema';
import { findTerminologyResource } from '../operations/utils/terminology';
import { validateCodingInValueSet } from '../operations/valuesetvalidatecode';
import type { Repository } from '../repo';
import { getGlobalSystemRepo, getPermittedProjectIds } from '../repo';

const membershipAccessPolicyLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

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
  if (resource.resourceType === 'Bot') {
    validateBotCronTiming(resource, existing as Bot | undefined);
  }

  if (resource.resourceType === 'Cron') {
    validateCronString(resource);
    await validateCronReferences(repo, resource);
  }

  if (resource.resourceType === 'ProjectMembership') {
    await validateProjectMembershipUser(repo, resource, existing as ProjectMembership | undefined);
    await validateProjectMembershipAccessPolicy(repo, resource, existing as ProjectMembership | undefined);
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
 * Rejects setting the deprecated `Bot.cronTiming`, which v6 removes.
 *
 * An unchanged `cronTiming` still saves, so a Bot that post-deploy migration v58 has not yet moved
 * onto `cronString` stays editable, and removing it is always allowed.
 * PENDING{v6}: delete along with `Bot.cronTiming`.
 * @param bot - The Bot being written.
 * @param existing - On update, the stored version of the Bot.
 */
function validateBotCronTiming(bot: Bot, existing: Bot | undefined): void {
  if (bot.cronTiming && !deepEquals(bot.cronTiming, existing?.cronTiming)) {
    throw new OperationOutcomeError(
      badRequest('Bot.cronTiming is deprecated and will be removed in v6; use cronString instead', 'Bot.cronTiming')
    );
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

/**
 * Warns about a `ProjectMembership` written without an access policy, which then has unrestricted access.
 *
 * v6 rejects these writes, except in projects with the `legacyAllowNoAccessPolicy` system setting. Removing the
 * access policy from a membership that had one is rejected even there: it silently grants unrestricted access.
 * PENDING{v6}: throw `badRequest` in place of each warning.
 * @param repo - The repository writing the ProjectMembership.
 * @param membership - The ProjectMembership being written.
 * @param existing - On update, the stored version of the ProjectMembership.
 */
async function validateProjectMembershipAccessPolicy(
  repo: Repository,
  membership: ProjectMembership,
  existing: ProjectMembership | undefined
): Promise<void> {
  if (hasAccessPolicy(membership)) {
    return;
  }

  const projectId = resolveId(membership.project) as string;
  if (existing && hasAccessPolicy(existing)) {
    membershipAccessPolicyLogThrottle.maybeLog(`removed:${projectId}`, (suppressed) =>
      getLogger().warn('ProjectMembership access policy removed', {
        project: projectId,
        membership: membership.id,
        suppressed,
      })
    );
    return;
  }

  const project = await readIfPresent(() => repo.getSystemRepo().readResource<Project>('Project', projectId));
  if (project && !isLegacyAllowNoAccessPolicy(project)) {
    membershipAccessPolicyLogThrottle.maybeLog(`missing:${projectId}`, (suppressed) =>
      getLogger().warn('ProjectMembership written without an access policy', {
        project: projectId,
        membership: membership.id,
        suppressed,
      })
    );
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

  // Super admins are not restricted by the repository, so scope profile lookup to the resource's project
  let projectIds: string[] | undefined;
  if (repo.isSuperAdmin()) {
    const projects: WithId<Project>[] = [];
    const projectId = resource.meta?.project ?? repo.currentProject()?.id;
    if (projectId) {
      // Project lives on the global shard, which may differ from the shard of any transaction open on `repo`
      using globalRepo = getGlobalSystemRepo();
      const [project] = await globalRepo.readReferences<Project>([{ reference: `Project/${projectId}` }]);
      if (isResource(project)) {
        projects.push(...(await getAllowedProjects(project, globalRepo)));
      }
    }
    projects.push(syntheticR4Project);
    projectIds = getPermittedProjectIds(projects, 'StructureDefinition');
  }

  for (const url of profileUrls) {
    const loadStart = process.hrtime.bigint();
    const profile = await loadProfile(repo, url, projectIds);
    const loadTime = Number(process.hrtime.bigint() - loadStart);
    if (!profile) {
      logger.warn('Unknown profile referenced', {
        resource: `${resource.resourceType}/${resource.id}`,
        url,
      });
      continue;
    }

    const validateStart = process.hrtime.bigint();
    validateResource(resource, { ...options, profile });
    const validateTime = Number(process.hrtime.bigint() - validateStart);
    logger.debug('Profile loaded', {
      url,
      loadTime,
      validateTime,
    });
  }
}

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

async function loadProfile(
  repo: Repository,
  url: string,
  projectIds: string[] | undefined
): Promise<StructureDefinition | undefined> {
  const filters: Filter[] = [{ code: 'url', operator: Operator.EQUALS, value: url }];
  if (projectIds) {
    filters.push({ code: '_project', operator: Operator.EQUALS, value: projectIds.join(',') });
  }

  // Descending version sort approximates version resolution for some cases
  return repo.searchOne<StructureDefinition>({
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
}

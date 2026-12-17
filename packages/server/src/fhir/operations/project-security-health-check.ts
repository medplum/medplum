// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, SearchRequest, WithId } from '@medplum/core';
import {
  accepted,
  AccessPolicyInteraction,
  concatUrls,
  ContentType,
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  forbidden,
  formatHumanName,
  getReferenceString,
  isReference,
  Operator,
  parseSearchRequest,
  resolveId,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type {
  AccessPolicy,
  Binary,
  Bot,
  Bundle,
  BundleEntry,
  ClientApplication,
  CodeableConcept,
  DocumentReference,
  Parameters,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Reference,
  RelatedPerson,
  Resource,
  ResourceType,
  User,
} from '@medplum/fhirtypes';
import { Readable } from 'node:stream';
import { hasSmartResourceScopes } from '../../auth/utils';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import { getBinaryStorage } from '../../storage/loader';
import { getAllowedProjects, getRepoForProjects } from '../accesspolicy';
import type { SystemRepository } from '../repo';
import { getProjectSystemRepo } from '../repo';
import { makeOperationDefinition } from './definitions';
import { AsyncJobExecutor } from './utils/asyncjobexecutor';
import { buildOutputParameters } from './utils/parameters';
import type {
  PatientSearchResult,
  SecretRotation,
  SecurityCheckInput,
  SecurityReport,
} from './utils/security-health-check';
import {
  analyzeProjectSecurity,
  getPolicyReferences,
  getWildcardPolicyIds,
  listAdmins,
  listClients,
  MAX_FINDINGS_PER_CHECK,
  SECRET_MAX_AGE_DAYS,
} from './utils/security-health-check';

const HISTORY_PAGE_SIZE = 100;
const MAX_CONCURRENT_READS = 5;
export const MAX_FILTERED_SEARCH_PAGES = 10;
const PERSON_PROFILE_TYPES: readonly ResourceType[] = ['Patient', 'Practitioner', 'RelatedPerson'];

/** The `DocumentReference.type` of a saved security report. */
export const SECURITY_REPORT_TYPE: CodeableConcept = {
  coding: [
    {
      system: 'https://medplum.com/fhir/CodeSystem/document-type',
      code: 'security-health-check-report',
      display: 'Security health check report',
    },
  ],
  text: 'Security health check report',
};

type PersonProfile = Patient | Practitioner | RelatedPerson;

const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'Project' },
  {
    name: 'project-security-health-check',
    code: 'security-health-check',
    affectsState: true,
    parameter: [
      {
        use: 'out',
        name: 'report',
        type: 'Reference',
        targetProfile: ['http://hl7.org/fhir/StructureDefinition/DocumentReference'],
        min: 1,
        max: '1',
      },
    ],
  }
);

/**
 * Handles `POST /Project/:id/$security-health-check`.
 * Starts an AsyncJob that reviews the project's memberships, clients and access policies against recommended
 * security practices and saves the result as a report.
 * The job output holds only a reference to the saved DocumentReference, because AsyncJob readers are not limited
 * to project admins.
 * @param req - The FHIR request.
 * @returns Accepted, with the AsyncJob status URL.
 */
export async function projectSecurityHealthCheckHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  if (!canCheckProject(req.params.id)) {
    return [forbidden];
  }

  await ctx.fhirRateLimiter?.recordSearch();

  const projectId = req.params.id;
  const author = isReference<Practitioner>(ctx.profile, 'Practitioner')
    ? { reference: ctx.profile.reference }
    : undefined;
  const caller = ctx.membership;
  const { baseUrl } = getConfig();
  const exec = new AsyncJobExecutor(ctx.repo);
  await exec.init(concatUrls(baseUrl, 'fhir/R4' + req.pathname));
  exec.start(async (): Promise<Parameters> => {
    const doc = await runSecurityHealthCheck(projectId, caller, author);
    return buildOutputParameters(operation, { report: createReference(doc) });
  });
  return [accepted(exec.getContentLocation(baseUrl))];
}

/**
 * Runs the security health check for a project and saves the report.
 * @param projectId - The project to check.
 * @param caller - The membership of the user who started the check.
 * @param author - The Practitioner who started the check, if any.
 * @returns The saved report's DocumentReference.
 */
async function runSecurityHealthCheck(
  projectId: string,
  caller: WithId<ProjectMembership>,
  author: Reference<Practitioner> | undefined
): Promise<WithId<DocumentReference>> {
  const systemRepo = await getProjectSystemRepo(projectId);
  const project = await systemRepo.readResource<Project>('Project', projectId);
  const input = await loadSecurityCheckInput(systemRepo, project);
  const report: SecurityReport = {
    checkedAt: input.now.toISOString(),
    secretMaxAgeDays: SECRET_MAX_AGE_DAYS,
    findings: analyzeProjectSecurity(input),
    admins: listAdmins(input),
    clients: listClients(input),
  };
  const securityContext = getReportSecurityContext(project, caller, input.memberships);
  return saveReport(systemRepo, project, report, securityContext, author);
}

/**
 * Picks the membership the report's Binary uses as its security context, so the project's admins can read it.
 * It is the caller's membership when the caller belongs to the project, otherwise one of the project's active
 * admin memberships, otherwise the caller's membership.
 * @param project - The checked project.
 * @param caller - The membership of the user who started the check.
 * @param memberships - The project's memberships.
 * @returns The security context reference.
 */
function getReportSecurityContext(
  project: WithId<Project>,
  caller: WithId<ProjectMembership>,
  memberships: ProjectMembership[]
): Reference<ProjectMembership> {
  if (resolveId(caller.project) === project.id) {
    return createReference(caller);
  }
  const admin = memberships.find((m) => m.admin && m.active !== false);
  return createReference(admin ?? caller);
}

/**
 * Returns true if the caller may check the project: a super admin, or an admin of that project who can read the
 * saved report's DocumentReference and Binary.
 * Logins limited by SMART resource scopes are refused, because the report reads beyond those scopes.
 * @param projectId - The project to check.
 * @returns True if the caller may check the project.
 */
function canCheckProject(projectId: string): boolean {
  const ctx = getAuthenticatedContext();
  if (hasSmartResourceScopes(ctx.login)) {
    return false;
  }
  if (ctx.repo.isSuperAdmin()) {
    return true;
  }
  return (
    ctx.repo.isProjectAdmin() &&
    projectId === ctx.project.id &&
    ctx.repo.supportsInteraction(AccessPolicyInteraction.READ, 'DocumentReference') &&
    ctx.repo.supportsInteraction(AccessPolicyInteraction.READ, 'Binary')
  );
}

/**
 * Saves a report as a DocumentReference with a JSON attachment.
 * The attachment Binary is readable only by those who can read `securityContext`. The DocumentReference holds no
 * findings.
 * @param systemRepo - The system repository.
 * @param project - The checked project.
 * @param report - The report.
 * @param securityContext - The membership that controls who can read the attachment.
 * @param author - The Practitioner who ran the check, if any.
 * @returns The saved DocumentReference.
 */
async function saveReport(
  systemRepo: SystemRepository,
  project: WithId<Project>,
  report: SecurityReport,
  securityContext: Reference<ProjectMembership>,
  author: Reference<Practitioner> | undefined
): Promise<WithId<DocumentReference>> {
  const meta = { project: project.id };
  const { checkedAt } = report;
  const filename = `security-health-check-${checkedAt.slice(0, 10)}.json`;
  const content = JSON.stringify(report);
  const binary = await systemRepo.createResource<Binary>({
    resourceType: 'Binary',
    meta,
    contentType: ContentType.JSON,
    securityContext,
  });
  await getBinaryStorage().writeBinary(binary, filename, ContentType.JSON, Readable.from(content));
  return systemRepo.createResource<DocumentReference>({
    resourceType: 'DocumentReference',
    meta,
    status: 'current',
    type: SECURITY_REPORT_TYPE,
    date: checkedAt,
    author: author ? [author] : undefined,
    content: [
      {
        attachment: {
          contentType: ContentType.JSON,
          url: getReferenceString(binary),
          size: Buffer.byteLength(content),
          title: filename,
          creation: checkedAt,
        },
      },
    ],
  });
}

async function loadSecurityCheckInput(
  systemRepo: SystemRepository,
  project: WithId<Project>
): Promise<SecurityCheckInput> {
  const projectIds = [project.id, ...(project.link?.map((l) => resolveId(l.project)) ?? [])].filter(
    (id): id is string => !!id
  );
  const projectFilter: Filter = { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) };

  const [memberships, patientAdmins, accessPolicies, clients, bots] = await Promise.all([
    searchAll<ProjectMembership>(systemRepo, 'ProjectMembership', [
      projectFilter,
      { code: 'profile-type', operator: Operator.NOT, value: 'Patient' },
    ]),
    searchAll<ProjectMembership>(systemRepo, 'ProjectMembership', [
      projectFilter,
      { code: 'profile-type', operator: Operator.EQUALS, value: 'Patient' },
      { code: 'admin', operator: Operator.EQUALS, value: 'true' },
    ]),
    searchAll<AccessPolicy>(systemRepo, 'AccessPolicy', [
      { code: '_project', operator: Operator.EQUALS, value: projectIds.join(',') },
    ]),
    searchAll<ClientApplication>(systemRepo, 'ClientApplication', [
      { code: '_project', operator: Operator.EQUALS, value: project.id },
    ]),
    searchAll<Bot>(systemRepo, 'Bot', [{ code: '_project', operator: Operator.EQUALS, value: project.id }]),
  ]);

  const wildcardPolicies = getWildcardPolicyIds(accessPolicies).map((id) => `AccessPolicy/${id}`);
  const loadedPolicies = new Set(accessPolicies.map((p) => getReferenceString(p)));
  const [users, secretRotations, patientsWithoutPolicy, patientsWithWildcardPolicy, patientsWithUnresolvedPolicy] =
    await Promise.all([
      readStaffUsers(systemRepo, memberships),
      getSecretRotationTimes(systemRepo, clients),
      searchActivePatientMemberships(systemRepo, projectFilter, [
        { code: 'access-policy', operator: Operator.MISSING, value: 'true' },
      ]),
      wildcardPolicies.length > 0
        ? searchActivePatientMemberships(systemRepo, projectFilter, [
            { code: 'access-policy', operator: Operator.EQUALS, value: wildcardPolicies.join(',') },
          ])
        : { memberships: [], hasMore: false },
      searchActivePatientMemberships(
        systemRepo,
        projectFilter,
        [{ code: 'access-policy', operator: Operator.MISSING, value: 'false' }],
        (m) => getPolicyReferences(m).some((r) => !loadedPolicies.has(r.reference as string))
      ),
    ]);

  const profiles = await readPersonProfiles(systemRepo, project, [
    ...memberships,
    ...patientAdmins,
    ...patientsWithoutPolicy.memberships,
    ...patientsWithWildcardPolicy.memberships,
    ...patientsWithUnresolvedPolicy.memberships,
  ]);

  return {
    project,
    memberships,
    accessPolicies,
    users,
    secretRotations,
    names: getProfileNames(memberships, clients, bots, users, profiles),
    patientAdmins,
    patientsWithoutPolicy,
    patientsWithWildcardPolicy,
    patientsWithUnresolvedPolicy,
    now: new Date(),
  };
}

/**
 * Loads every matching resource, following cursor pagination.
 * @param systemRepo - The system repository.
 * @param resourceType - The resource type to search.
 * @param filters - The search filters.
 * @returns All matching resources.
 */
async function searchAll<T extends Resource>(
  systemRepo: SystemRepository,
  resourceType: T['resourceType'],
  filters: Filter[]
): Promise<WithId<T>[]> {
  const results: WithId<T>[] = [];
  await systemRepo.processAllResources<T>(
    { resourceType, filters, sortRules: [{ code: '_lastUpdated' }], count: DEFAULT_MAX_SEARCH_COUNT },
    async (resource) => {
      results.push(resource);
    }
  );
  return results;
}

/**
 * Finds active Patient memberships matching the filters, returning the first page and whether there are more.
 * It asks for one extra row to learn whether more exist, so no count query runs.
 * `active:not=false` also matches memberships where `active` is unset, which count as active.
 * @param systemRepo - The system repository.
 * @param projectFilter - The filter for the project's memberships.
 * @param filters - The access policy filters.
 * @param keep - Keeps only the memberships it accepts, paging on in full-size pages until enough are found or
 * `MAX_FILTERED_SEARCH_PAGES` pages have been read.
 * @returns Up to `MAX_FINDINGS_PER_CHECK` memberships, whether the search found more, and whether it stopped before
 * reading every membership.
 */
async function searchActivePatientMemberships(
  systemRepo: SystemRepository,
  projectFilter: Filter,
  filters: Filter[],
  keep?: (membership: ProjectMembership) => boolean
): Promise<PatientSearchResult> {
  const memberships: ProjectMembership[] = [];
  let searchRequest: SearchRequest<ProjectMembership> | undefined = {
    resourceType: 'ProjectMembership',
    filters: [
      projectFilter,
      { code: 'profile-type', operator: Operator.EQUALS, value: 'Patient' },
      { code: 'active', operator: Operator.NOT, value: 'false' },
      ...filters,
    ],
    sortRules: [{ code: '_lastUpdated' }],
    count: keep ? DEFAULT_MAX_SEARCH_COUNT : MAX_FINDINGS_PER_CHECK + 1,
  };
  for (let pages = 0; searchRequest && memberships.length <= MAX_FINDINGS_PER_CHECK; pages++) {
    if (keep && pages === MAX_FILTERED_SEARCH_PAGES) {
      return { memberships, hasMore: false, incomplete: true };
    }
    const bundle: Bundle<ProjectMembership> = await systemRepo.search(searchRequest);
    const page = bundle.entry?.map((e) => e.resource as ProjectMembership) ?? [];
    memberships.push(...(keep ? page.filter(keep) : page));
    const next = bundle.link?.find((l) => l.relation === 'next')?.url;
    searchRequest = next ? parseSearchRequest<ProjectMembership>(next) : undefined;
  }
  return {
    memberships: memberships.slice(0, MAX_FINDINGS_PER_CHECK),
    hasMore: memberships.length > MAX_FINDINGS_PER_CHECK,
  };
}

/**
 * Reads the User for each staff membership, including server-scoped users that project admins cannot search.
 * Users are read through the system repository, because a server-scoped User belongs to no project.
 * @param systemRepo - The system repository.
 * @param memberships - The project's memberships.
 * @returns The staff users that could be read.
 */
async function readStaffUsers(systemRepo: SystemRepository, memberships: ProjectMembership[]): Promise<User[]> {
  const references = memberships
    .filter((m) => isReference(m.profile, 'Practitioner') && isReference(m.user, 'User'))
    .map((m) => m.user as Reference<User>);
  if (references.length === 0) {
    return [];
  }
  const results = await systemRepo.readReferences<User>(references);
  return results.filter((r): r is WithId<User> => !(r instanceof Error));
}

/**
 * Reads the current Patient, Practitioner and RelatedPerson profile of each membership.
 * Profiles are read in one batch through a repository limited to the project and its linked projects, so a profile
 * from any other project is left out.
 * @param systemRepo - The system repository, used to read the linked projects.
 * @param project - The checked project.
 * @param memberships - The memberships to read profiles for.
 * @returns The profiles that could be read.
 */
async function readPersonProfiles(
  systemRepo: SystemRepository,
  project: WithId<Project>,
  memberships: ProjectMembership[]
): Promise<WithId<PersonProfile>[]> {
  const references = [
    ...new Set(
      memberships
        .map((m) => m.profile.reference)
        .filter((ref): ref is string => !!ref && PERSON_PROFILE_TYPES.includes(ref.split('/')[0] as ResourceType))
    ),
  ].map((reference): Reference<PersonProfile> => ({ reference }));
  if (references.length === 0) {
    return [];
  }
  using repo = getRepoForProjects(await getAllowedProjects(project, systemRepo));
  const results = await repo.readReferences<PersonProfile>(references);
  return results.filter((r): r is WithId<PersonProfile> => !(r instanceof Error));
}

/**
 * Maps membership profile references to the profile's current name: the client or Bot name, the person profile's
 * name, or the staff User's name.
 * @param memberships - The project's memberships.
 * @param clients - The project's client applications.
 * @param bots - The project's Bots.
 * @param users - The project's staff users.
 * @param profiles - The memberships' current person profiles.
 * @returns Current names keyed by profile reference string.
 */
function getProfileNames(
  memberships: ProjectMembership[],
  clients: WithId<ClientApplication>[],
  bots: WithId<Bot>[],
  users: User[],
  profiles: WithId<PersonProfile>[]
): Map<string, string> {
  const names = new Map<string, string>();
  for (const resource of [...clients, ...bots]) {
    if (resource.name) {
      names.set(getReferenceString(resource), resource.name);
    }
  }
  const usersById = new Map(users.map((u) => [u.id, u]));
  for (const membership of memberships) {
    const user = usersById.get(resolveId(membership.user));
    const name = user && ([user.firstName, user.lastName].filter(Boolean).join(' ') || user.email);
    if (name && membership.profile.reference) {
      names.set(membership.profile.reference, name);
    }
  }
  for (const profile of profiles) {
    const name = formatHumanName(profile.name?.[0]);
    if (name) {
      names.set(getReferenceString(profile), name);
    }
  }
  return names;
}

/**
 * Finds when each client's current secret was set.
 * @param systemRepo - The system repository.
 * @param clients - The project's client applications.
 * @returns Map of ClientApplication reference string to when the current secret was set.
 */
async function getSecretRotationTimes(
  systemRepo: SystemRepository,
  clients: WithId<ClientApplication>[]
): Promise<Map<string, SecretRotation>> {
  const result = new Map<string, SecretRotation>();
  const queue = clients.filter((client) => getSecretValue(client));
  const worker = async (): Promise<void> => {
    for (let client = queue.shift(); client; client = queue.shift()) {
      const rotation = await findSecretRotation(systemRepo, client);
      if (rotation) {
        result.set(getReferenceString(client), rotation);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READS, queue.length) }, worker));
  return result;
}

/**
 * Pages back through a client's history to the first version holding its current secret.
 * If the server refuses a deeper page, the oldest version seen is used and marked `atLeast`.
 * @param systemRepo - The system repository.
 * @param client - The client application.
 * @returns When the current secret was set.
 */
async function findSecretRotation(
  systemRepo: SystemRepository,
  client: WithId<ClientApplication>
): Promise<SecretRotation | undefined> {
  let setAt = client.meta?.lastUpdated;
  for (let offset = 0; ; offset += HISTORY_PAGE_SIZE) {
    const entries = await readHistoryPage(systemRepo, client, offset);
    if (!entries) {
      return toSecretRotation(setAt, true);
    }
    const versions = entries.map((e) => e.resource).filter((v): v is ClientApplication => !!v);
    const changed = versions.findIndex((v) => getSecretValue(v) !== getSecretValue(client));
    const holding = changed === -1 ? versions : versions.slice(0, changed);
    setAt = holding.at(-1)?.meta?.lastUpdated ?? setAt;
    if (changed !== -1 || entries.length < HISTORY_PAGE_SIZE) {
      return toSecretRotation(setAt, false);
    }
  }
}

/**
 * Reads one page of a client's history, newest first.
 * @param systemRepo - The system repository.
 * @param client - The client application.
 * @param offset - The number of versions to skip.
 * @returns The page's entries, or undefined when the server refuses a page after the first.
 */
async function readHistoryPage(
  systemRepo: SystemRepository,
  client: WithId<ClientApplication>,
  offset: number
): Promise<BundleEntry<ClientApplication>[] | undefined> {
  try {
    const history = await systemRepo.readHistory<ClientApplication>('ClientApplication', client.id, {
      limit: HISTORY_PAGE_SIZE,
      offset,
    });
    return history.entry ?? [];
  } catch (err) {
    if (offset === 0) {
      throw err;
    }
    return undefined;
  }
}

/**
 * Returns the stored value that changes whenever the client's secret is rotated.
 * @param client - The client application, or one of its versions.
 * @returns The stored secret value, or undefined if the client has none.
 */
function getSecretValue(client: ClientApplication): string | undefined {
  return client.secret;
}

function toSecretRotation(setAt: string | undefined, atLeast: boolean): SecretRotation | undefined {
  return setAt ? { setAt: new Date(setAt), atLeast } : undefined;
}

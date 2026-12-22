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
  OperationOutcome,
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
import type { Repository, SystemRepository } from '../repo';
import { getProjectSystemRepo } from '../repo';
import { makeOperationDefinition } from './definitions';
import { AsyncJobExecutor } from './utils/asyncjobexecutor';
import { buildOutputParameters } from './utils/parameters';
import type {
  PatientSearchResult,
  SecretRotation,
  SecurityCheckInput,
  SecurityReport,
  UncheckedArea,
} from './utils/security-health-check';
import {
  analyzeProjectSecurity,
  getPolicyReferences,
  getTypesHidingRequiredFields,
  getWildcardPolicyIds,
  listAdmins,
  listClients,
  MAX_FINDINGS_PER_CHECK,
  SECRET_MAX_AGE_DAYS,
} from './utils/security-health-check';

const HISTORY_PAGE_SIZE = 100;
const USER_SEARCH_CHUNK_SIZE = 100;
const MAX_CONCURRENT_READS = 5;
export const MAX_FILTERED_SEARCH_PAGES = 10;
const PERSON_PROFILE_TYPES: ResourceType[] = ['Patient', 'Practitioner', 'RelatedPerson'];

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
 * Everything in the report is read with the caller's own access, so it never shows data the caller cannot read. When
 * that access does not cover the whole project, the report says which areas were not fully checked.
 * The saved report can be opened by the caller, and by anyone who can read the caller's membership.
 * The job output holds only a reference to the saved DocumentReference, because AsyncJob readers are not limited
 * to project admins.
 * Admins whose access policy hides fields the checks need are refused, because the report would have false findings.
 * @param req - The FHIR request.
 * @returns Accepted, with the AsyncJob status URL.
 */
export async function projectSecurityHealthCheckHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  if (!canCheckProject(req.params.id)) {
    return [forbidden];
  }

  const hiddenTypes = ctx.repo.isSuperAdmin() ? [] : getTypesHidingRequiredFields(ctx.repo.effectiveAccessPolicy());
  if (hiddenTypes.length > 0) {
    return [hiddenFieldsOutcome(hiddenTypes)];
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
    const doc = await runSecurityHealthCheck(exec.repo, projectId, caller, author);
    return buildOutputParameters(operation, { report: createReference(doc) });
  });
  return [accepted(exec.getContentLocation(baseUrl))];
}

function hiddenFieldsOutcome(resourceTypes: string[]): OperationOutcome {
  const text = `Your access policy hides fields that this check needs on ${resourceTypes.join(' and ')}. Ask a project admin with full access to run it.`;
  return { ...forbidden, issue: [{ severity: 'error', code: 'forbidden', details: { text } }] };
}

/**
 * Runs the security health check for a project and saves the report.
 * The report is written by the system repository, because the app only trusts reports whose author is the server.
 * @param repo - The caller's repository.
 * @param projectId - The project to check.
 * @param caller - The membership of the user who started the check.
 * @param author - The Practitioner who started the check, if any.
 * @returns The saved report's DocumentReference.
 */
async function runSecurityHealthCheck(
  repo: Repository,
  projectId: string,
  caller: WithId<ProjectMembership>,
  author: Reference<Practitioner> | undefined
): Promise<WithId<DocumentReference>> {
  const systemRepo = await getProjectSystemRepo(projectId);
  const project = await repo.readResource<Project>('Project', projectId);
  const input = await loadSecurityCheckInput(repo, systemRepo, project);
  const report: SecurityReport = {
    checkedAt: input.now.toISOString(),
    secretMaxAgeDays: SECRET_MAX_AGE_DAYS,
    findings: analyzeProjectSecurity(input),
    admins: listAdmins(input),
    clients: listClients(input),
  };
  return saveReport(systemRepo, project, report, createReference(caller), author);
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
 * The attachment Binary is readable only by the caller and those who can read `securityContext`. The DocumentReference
 * holds no findings.
 * @param systemRepo - The system repository.
 * @param project - The checked project.
 * @param report - The report.
 * @param securityContext - The caller's membership.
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

/**
 * Loads the project resources to analyze, with the caller's access.
 * @param repo - The caller's repository.
 * @param systemRepo - The system repository, used only to learn whether the caller's access hides anything.
 * @param project - The checked project.
 * @returns The input to the security analysis.
 */
async function loadSecurityCheckInput(
  repo: Repository,
  systemRepo: SystemRepository,
  project: WithId<Project>
): Promise<SecurityCheckInput> {
  const projectIds = [project.id, ...(project.link?.map((l) => resolveId(l.project)) ?? [])].filter(
    (id): id is string => !!id
  );
  const projectFilter: Filter = { code: 'project', operator: Operator.EQUALS, value: getReferenceString(project) };

  const [memberships, patientAdmins, accessPolicies, clients, bots] = await Promise.all([
    searchAll<ProjectMembership>(repo, 'ProjectMembership', [
      projectFilter,
      { code: 'profile-type', operator: Operator.NOT, value: 'Patient' },
    ]),
    searchAll<ProjectMembership>(repo, 'ProjectMembership', [
      projectFilter,
      { code: 'profile-type', operator: Operator.EQUALS, value: 'Patient' },
      { code: 'admin', operator: Operator.EQUALS, value: 'true' },
    ]),
    searchAll<AccessPolicy>(repo, 'AccessPolicy', [
      { code: '_project', operator: Operator.EQUALS, value: projectIds.join(',') },
    ]),
    searchAll<ClientApplication>(repo, 'ClientApplication', [
      { code: '_project', operator: Operator.EQUALS, value: project.id },
    ]),
    searchAll<Bot>(repo, 'Bot', [{ code: '_project', operator: Operator.EQUALS, value: project.id }]),
  ]);

  const wildcardPolicies = getWildcardPolicyIds(accessPolicies).map((id) => `AccessPolicy/${id}`);
  const loadedPolicies = new Set(accessPolicies.map((p) => getReferenceString(p)));
  const [users, secretRotations, patientsWithoutPolicy, patientsWithWildcardPolicy, patientsWithUnresolvedPolicy] =
    await Promise.all([
      readStaffUsers(repo, memberships),
      getSecretRotationTimes(repo, clients),
      searchActivePatientMemberships(repo, projectFilter, [
        { code: 'access-policy', operator: Operator.MISSING, value: 'true' },
      ]),
      wildcardPolicies.length > 0
        ? searchActivePatientMemberships(repo, projectFilter, [
            { code: 'access-policy', operator: Operator.EQUALS, value: wildcardPolicies.join(',') },
          ])
        : { memberships: [], hasMore: false },
      searchActivePatientMemberships(
        repo,
        projectFilter,
        [{ code: 'access-policy', operator: Operator.MISSING, value: 'false' }],
        (m) => getPolicyReferences(m).some((r) => !loadedPolicies.has(r.reference as string))
      ),
    ]);

  const profiles = await readPersonProfiles(repo, [
    ...memberships,
    ...patientAdmins,
    ...patientsWithoutPolicy.memberships,
    ...patientsWithWildcardPolicy.memberships,
    ...patientsWithUnresolvedPolicy.memberships,
  ]);

  const uncheckedAreas = await findUncheckedAreas(repo, systemRepo, project, {
    memberships,
    clients,
    users,
    secretRotations,
  });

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
    uncheckedAreas,
    now: new Date(),
  };
}

/**
 * Finds the areas the check could not fully cover because of the caller's access.
 * System access is used only to compare totals and to test whether a hidden secret exists. The result names areas, and
 * never what is hidden or how much.
 * Hidden Bots and person profiles are left out on purpose: they only change the names shown, not the findings.
 * @param repo - The caller's repository.
 * @param systemRepo - The system repository.
 * @param project - The checked project.
 * @param loaded - What the caller could read.
 * @param loaded.memberships - The project's non-Patient memberships.
 * @param loaded.clients - The project's client applications.
 * @param loaded.users - The project's staff users.
 * @param loaded.secretRotations - When each client's current secret was set.
 * @returns The areas that were not fully checked.
 */
async function findUncheckedAreas(
  repo: Repository,
  systemRepo: SystemRepository,
  project: WithId<Project>,
  loaded: Pick<SecurityCheckInput, 'memberships' | 'users' | 'secretRotations'> & {
    clients: WithId<ClientApplication>[];
  }
): Promise<UncheckedArea[]> {
  if (repo.isSuperAdmin()) {
    return [];
  }
  const hidesAny = async (resourceType: ResourceType, filter: Filter): Promise<boolean> => {
    const [visible, total] = await Promise.all([
      countResources(repo, resourceType, filter),
      countResources(systemRepo, resourceType, filter),
    ]);
    return visible < total;
  };
  const projectFilter: Filter = { code: '_project', operator: Operator.EQUALS, value: project.id };
  const [members, accessPolicies, clients, secrets] = await Promise.all([
    hidesAny('ProjectMembership', {
      code: 'project',
      operator: Operator.EQUALS,
      value: getReferenceString(project),
    }),
    hidesAny('AccessPolicy', projectFilter),
    hidesAny('ClientApplication', projectFilter),
    hidesAnySecret(systemRepo, loaded.clients),
  ]);
  const historyDenied = [...loaded.secretRotations.values()].some((rotation) => rotation.historyDenied);
  const areas: [UncheckedArea, boolean][] = [
    ['members', members],
    ['access-policies', accessPolicies],
    ['clients', clients],
    ['client-secrets', secrets || historyDenied],
    ['staff-emails', loaded.users.filter((u) => u.email).length < getStaffUserIds(loaded.memberships).length],
  ];
  return areas.filter(([, unchecked]) => unchecked).map(([area]) => area);
}

async function countResources(repo: Repository, resourceType: ResourceType, filter: Filter): Promise<number> {
  if (!repo.supportsInteraction(AccessPolicyInteraction.SEARCH, resourceType)) {
    return 0;
  }
  const bundle = await repo.search({ resourceType, filters: [filter], count: 0, total: 'accurate' });
  return bundle.total ?? 0;
}

async function hidesAnySecret(systemRepo: SystemRepository, clients: WithId<ClientApplication>[]): Promise<boolean> {
  const references = clients.filter((client) => !getSecretValue(client)).map((client) => createReference(client));
  if (references.length === 0) {
    return false;
  }
  const stored = await systemRepo.readReferences<ClientApplication>(references);
  return stored.some((client) => !(client instanceof Error) && !!getSecretValue(client));
}

/**
 * Loads every matching resource the caller can read, following cursor pagination.
 * @param repo - The caller's repository.
 * @param resourceType - The resource type to search.
 * @param filters - The search filters.
 * @returns All matching resources, or none when the caller cannot search the resource type.
 */
async function searchAll<T extends Resource>(
  repo: Repository,
  resourceType: T['resourceType'],
  filters: Filter[]
): Promise<WithId<T>[]> {
  if (!repo.supportsInteraction(AccessPolicyInteraction.SEARCH, resourceType)) {
    return [];
  }
  const results: WithId<T>[] = [];
  await repo.processAllResources<T>(
    { resourceType, filters, sortRules: [{ code: '_lastUpdated' }], count: DEFAULT_MAX_SEARCH_COUNT },
    (resource) => {
      results.push(resource);
      return Promise.resolve();
    }
  );
  return results;
}

/**
 * Finds active Patient memberships matching the filters, returning the first page and whether there are more.
 * It asks for one extra row to learn whether more exist, so no count query runs.
 * `active:not=false` also matches memberships where `active` is unset, which count as active.
 * @param repo - The caller's repository.
 * @param projectFilter - The filter for the project's memberships.
 * @param filters - The access policy filters.
 * @param keep - Keeps only the memberships it accepts, paging on in full-size pages until enough are found or
 * `MAX_FILTERED_SEARCH_PAGES` pages have been read.
 * @returns Up to `MAX_FINDINGS_PER_CHECK` memberships, whether the search found more, and whether it stopped before
 * reading every membership.
 */
async function searchActivePatientMemberships(
  repo: Repository,
  projectFilter: Filter,
  filters: Filter[],
  keep?: (membership: ProjectMembership) => boolean
): Promise<PatientSearchResult> {
  if (!repo.supportsInteraction(AccessPolicyInteraction.SEARCH, 'ProjectMembership')) {
    return { memberships: [], hasMore: false };
  }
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
  let pages = 0;
  while (searchRequest && memberships.length <= MAX_FINDINGS_PER_CHECK) {
    if (keep && pages === MAX_FILTERED_SEARCH_PAGES) {
      return { memberships, hasMore: false, incomplete: true };
    }
    pages++;
    const bundle: Bundle<ProjectMembership> = await repo.search(searchRequest);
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
 * Finds the User of each staff membership. Server-scoped users belong to no project, so project admins cannot find them.
 * @param repo - The caller's repository.
 * @param memberships - The project's memberships.
 * @returns The staff users the caller can read.
 */
async function readStaffUsers(repo: Repository, memberships: ProjectMembership[]): Promise<User[]> {
  const ids = getStaffUserIds(memberships);
  const users: User[] = [];
  for (let i = 0; i < ids.length; i += USER_SEARCH_CHUNK_SIZE) {
    const value = ids.slice(i, i + USER_SEARCH_CHUNK_SIZE).join(',');
    users.push(...(await searchAll<User>(repo, 'User', [{ code: '_id', operator: Operator.EQUALS, value }])));
  }
  return users;
}

function getStaffUserIds(memberships: ProjectMembership[]): string[] {
  const ids = memberships
    .filter((m) => isReference(m.profile, 'Practitioner') && isReference(m.user, 'User'))
    .map((m) => resolveId(m.user))
    .filter((id): id is string => !!id);
  return [...new Set(ids)];
}

/**
 * Reads the current Patient, Practitioner and RelatedPerson profile of each membership.
 * @param repo - The caller's repository.
 * @param memberships - The memberships to read profiles for.
 * @returns The profiles the caller can read.
 */
async function readPersonProfiles(
  repo: Repository,
  memberships: ProjectMembership[]
): Promise<WithId<PersonProfile>[]> {
  const readableTypes = new Set<string>(
    PERSON_PROFILE_TYPES.filter((t) => repo.supportsInteraction(AccessPolicyInteraction.READ, t))
  );
  const references = [
    ...new Set(
      memberships
        .map((m) => m.profile.reference)
        .filter((ref): ref is string => !!ref && readableTypes.has(ref.split('/')[0]))
    ),
  ].map((reference): Reference<PersonProfile> => ({ reference }));
  if (references.length === 0) {
    return [];
  }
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
 * @param repo - The caller's repository.
 * @param clients - The project's client applications.
 * @returns Map of ClientApplication reference string to when the current secret was set.
 */
async function getSecretRotationTimes(
  repo: Repository,
  clients: WithId<ClientApplication>[]
): Promise<Map<string, SecretRotation>> {
  const result = new Map<string, SecretRotation>();
  const queue = clients.filter((client) => getSecretValue(client));
  const worker = async (): Promise<void> => {
    for (let client = queue.shift(); client; client = queue.shift()) {
      const rotation = await findSecretRotation(repo, client);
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
 * If the caller cannot read the history, or the server refuses a deeper page, the oldest version seen is used and
 * marked `atLeast`.
 * @param repo - The caller's repository.
 * @param client - The client application.
 * @returns When the current secret was set.
 */
async function findSecretRotation(
  repo: Repository,
  client: WithId<ClientApplication>
): Promise<SecretRotation | undefined> {
  let setAt = client.meta?.lastUpdated;
  if (!(await repo.canPerformInteractionById(AccessPolicyInteraction.HISTORY, 'ClientApplication', client.id))) {
    const rotation = toSecretRotation(setAt, true);
    return rotation && { ...rotation, historyDenied: true };
  }
  for (let offset = 0; ; offset += HISTORY_PAGE_SIZE) {
    const entries = await readHistoryPage(repo, client, offset);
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
 * @param repo - The caller's repository.
 * @param client - The client application.
 * @param offset - The number of versions to skip.
 * @returns The page's entries, or undefined when the server refuses a page after the first.
 */
async function readHistoryPage(
  repo: Repository,
  client: WithId<ClientApplication>,
  offset: number
): Promise<BundleEntry<ClientApplication>[] | undefined> {
  try {
    const history = await repo.readHistory<ClientApplication>('ClientApplication', client.id, {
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
 * TODO: Return `client.secretHash ?? client.secret` once https://github.com/medplum/medplum/pull/11786 adds the field.
 * @param client - The client application, or one of its versions.
 * @returns The stored secret value, or undefined if the client has none.
 */
function getSecretValue(client: ClientApplication): string | undefined {
  return client.secret;
}

function toSecretRotation(setAt: string | undefined, atLeast: boolean): SecretRotation | undefined {
  return setAt ? { setAt: new Date(setAt), atLeast } : undefined;
}

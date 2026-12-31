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
  ClientApplication,
  CodeableConcept,
  DocumentReference,
  Parameters,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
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
import { getAllowedProjects } from '../accesspolicy';
import type { Repository, SystemRepository } from '../repo';
import { getPermittedProjectIds, getProjectSystemRepo } from '../repo';
import { makeOperationDefinition } from './definitions';
import { AsyncJobExecutor } from './utils/asyncjobexecutor';
import { buildOutputParameters } from './utils/parameters';
import type {
  PatientSearchResult,
  SecretRotation,
  SecurityCheckInput,
  SecurityReport,
  StaffUser,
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
 * Everything in the report is read with the caller's own access. When that does not cover the whole project, the
 * report says which areas were not fully checked.
 * The saved report can be opened by those who can read the caller's membership.
 * The job output holds only a reference to it, because AsyncJob readers are not limited to project admins.
 * @param req - The FHIR request.
 * @returns Accepted, with the AsyncJob status URL.
 */
export async function projectSecurityHealthCheckHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  const projectId = req.params.id;
  if (!canCheckProject(projectId)) {
    return [forbidden];
  }

  await ctx.fhirRateLimiter?.recordSearch();

  const caller = ctx.membership;
  const { baseUrl } = getConfig();
  const exec = new AsyncJobExecutor(ctx.repo);
  await exec.init(concatUrls(baseUrl, 'fhir/R4' + req.pathname));
  exec.start(async (): Promise<Parameters> => {
    const systemRepo = await getProjectSystemRepo(projectId);
    const project = await exec.repo.readResource<Project>('Project', projectId);
    const input = await loadSecurityCheckInput(exec.repo, systemRepo, project);
    const doc = await saveReport(systemRepo, input, caller);
    return buildOutputParameters(operation, { report: createReference(doc) });
  });
  return [accepted(exec.getContentLocation(baseUrl))];
}

/**
 * Returns true if the caller may check the project: a super admin, or an admin of that project who can read the
 * saved report's DocumentReference and Binary.
 * Logins limited by SMART resource scopes are refused, because the report reads beyond those scopes.
 * @param projectId - The project to check.
 * @returns True if the caller may check the project.
 */
function canCheckProject(projectId: string): boolean {
  const { login, project, repo } = getAuthenticatedContext();
  if (hasSmartResourceScopes(login)) {
    return false;
  }
  return (
    repo.isSuperAdmin() ||
    (repo.isProjectAdmin() &&
      projectId === project.id &&
      repo.supportsInteraction(AccessPolicyInteraction.READ, 'DocumentReference') &&
      repo.supportsInteraction(AccessPolicyInteraction.READ, 'Binary'))
  );
}

/**
 * Analyzes the project and saves the report as a DocumentReference with a JSON attachment.
 * It is written with system access, because the app only trusts reports whose author is the server.
 * The findings are only in the attachment, which is limited to those who can read the caller's membership.
 * @param systemRepo - The system repository.
 * @param input - The project resources to analyze.
 * @param caller - The membership of the user who started the check.
 * @returns The saved DocumentReference.
 */
async function saveReport(
  systemRepo: SystemRepository,
  input: SecurityCheckInput,
  caller: WithId<ProjectMembership>
): Promise<WithId<DocumentReference>> {
  const meta = { project: input.project.id };
  const checkedAt = input.now.toISOString();
  const filename = `security-health-check-${checkedAt.slice(0, 10)}.json`;
  const content = JSON.stringify({
    checkedAt,
    secretMaxAgeDays: SECRET_MAX_AGE_DAYS,
    findings: analyzeProjectSecurity(input),
    admins: listAdmins(input),
    clients: listClients(input),
  } satisfies SecurityReport);
  const binary = await systemRepo.createResource<Binary>({
    resourceType: 'Binary',
    meta,
    contentType: ContentType.JSON,
    securityContext: createReference(caller),
  });
  await getBinaryStorage().writeBinary(binary, filename, ContentType.JSON, Readable.from(content));
  return systemRepo.createResource<DocumentReference>({
    resourceType: 'DocumentReference',
    meta,
    status: 'current',
    type: SECURITY_REPORT_TYPE,
    date: checkedAt,
    author: isReference<Practitioner>(caller.profile, 'Practitioner')
      ? [{ reference: caller.profile.reference }]
      : undefined,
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

function equals(code: string, value: string): Filter {
  return { code, operator: Operator.EQUALS, value };
}

async function loadSecurityCheckInput(
  repo: Repository,
  systemRepo: SystemRepository,
  project: WithId<Project>
): Promise<SecurityCheckInput> {
  const memberFilter = equals('project', getReferenceString(project));
  const projectFilter = equals('_project', project.id);
  const policyProjects = getPermittedProjectIds(await getAllowedProjects(project, systemRepo), 'AccessPolicy') ?? [];
  const policyFilter = equals('_project', policyProjects.join(','));

  const [memberships, patientAdmins, accessPolicies, storedPolicies, clients, bots] = await Promise.all([
    searchAll<ProjectMembership>(repo, 'ProjectMembership', [
      memberFilter,
      { code: 'profile-type', operator: Operator.NOT, value: 'Patient' },
    ]),
    searchAll<ProjectMembership>(repo, 'ProjectMembership', [
      memberFilter,
      equals('profile-type', 'Patient'),
      equals('admin', 'true'),
    ]),
    searchAll<AccessPolicy>(repo, 'AccessPolicy', [policyFilter]),
    policyProjects.length > 1 ? searchAll<AccessPolicy>(systemRepo, 'AccessPolicy', [policyFilter], ['id']) : [],
    searchAll<ClientApplication>(repo, 'ClientApplication', [projectFilter]),
    searchAll<Bot>(repo, 'Bot', [projectFilter]),
  ]);

  const wildcardPolicies = getWildcardPolicyIds(accessPolicies).map((id) => `AccessPolicy/${id}`);
  const loadedPolicies = new Set(accessPolicies.map((p) => getReferenceString(p)));
  const unreadablePolicies = new Set(
    storedPolicies.map((p) => getReferenceString(p)).filter((reference) => !loadedPolicies.has(reference))
  );
  const [users, secretRotations, patientsWithoutPolicy, patientsWithWildcardPolicy, patientsWithUnresolvedPolicy] =
    await Promise.all([
      readStaffUsers(repo, memberships),
      getSecretRotationTimes(repo, clients),
      searchActivePatientMemberships(repo, [
        memberFilter,
        { code: 'access-policy', operator: Operator.MISSING, value: 'true' },
      ]),
      wildcardPolicies.length > 0
        ? searchActivePatientMemberships(repo, [memberFilter, equals('access-policy', wildcardPolicies.join(','))])
        : { memberships: [], hasMore: false },
      searchActivePatientMemberships(
        repo,
        [memberFilter, { code: 'access-policy', operator: Operator.MISSING, value: 'false' }],
        (m) =>
          getPolicyReferences(m).some(
            ({ reference }) => !loadedPolicies.has(reference as string) && !unreadablePolicies.has(reference as string)
          )
      ),
    ]);

  const profiles = await readPersonProfiles(repo, [
    ...memberships,
    ...patientAdmins,
    ...patientsWithoutPolicy.memberships,
    ...patientsWithWildcardPolicy.memberships,
    ...patientsWithUnresolvedPolicy.memberships,
  ]);

  const input = {
    project,
    memberships,
    accessPolicies,
    unreadablePolicies,
    users: addEmailsFromMemberships(memberships, users),
    secretRotations,
    names: getProfileNames(memberships, [...clients, ...bots], users, profiles),
    patientAdmins,
    patientsWithoutPolicy,
    patientsWithWildcardPolicy,
    patientsWithUnresolvedPolicy,
    now: new Date(),
  };
  return { ...input, uncheckedAreas: await findUncheckedAreas(repo, systemRepo, input, clients) };
}

/**
 * Finds the areas the check could not fully cover because of the caller's access.
 * System access is used only to compare totals and to test whether a hidden secret exists.
 * The result names areas, and never what is hidden or how much.
 * Hidden Bots and person profiles are left out on purpose: they only change the names shown, not the findings.
 * @param repo - The caller's repository.
 * @param systemRepo - The system repository.
 * @param input - What the caller could read.
 * @param clients - The client applications the caller could read.
 * @returns The names of the areas that were not fully checked.
 */
async function findUncheckedAreas(
  repo: Repository,
  systemRepo: SystemRepository,
  input: Omit<SecurityCheckInput, 'uncheckedAreas'>,
  clients: WithId<ClientApplication>[]
): Promise<string[]> {
  if (repo.isSuperAdmin()) {
    return [];
  }
  const hidesAny = async (resourceType: ResourceType, filter: Filter): Promise<boolean> => {
    const request: SearchRequest = { resourceType, filters: [filter], count: 0, total: 'accurate' };
    const canSearch = repo.supportsInteraction(AccessPolicyInteraction.SEARCH, resourceType);
    const [visible, stored] = await Promise.all([
      canSearch ? repo.search(request) : undefined,
      systemRepo.search(request),
    ]);
    return (visible?.total ?? 0) < (stored.total ?? 0);
  };
  const hidesAnySecret = async (): Promise<boolean> => {
    const references = clients.filter((c) => !getSecretValue(c)).map((c) => createReference(c));
    const stored = references.length > 0 ? await systemRepo.readReferences(references) : [];
    return stored.some((c) => !(c instanceof Error) && !!getSecretValue(c));
  };
  const memberFilter = equals('project', getReferenceString(input.project as WithId<Project>));
  const usesUnreadablePolicy = async (): Promise<boolean> => {
    const { memberships, unreadablePolicies } = input;
    if (unreadablePolicies.size === 0) {
      return false;
    }
    if (memberships.flatMap(getPolicyReferences).some((r) => unreadablePolicies.has(r.reference as string))) {
      return true;
    }
    const patients = await searchActivePatientMemberships(repo, [
      memberFilter,
      equals('access-policy', [...unreadablePolicies].join(',')),
    ]);
    return patients.memberships.length > 0;
  };
  const projectFilter = equals('_project', input.project.id as string);
  const [members, accessPolicies, linkedPolicies, clientApplications, secrets] = await Promise.all([
    hidesAny('ProjectMembership', memberFilter),
    hidesAny('AccessPolicy', projectFilter),
    usesUnreadablePolicy(),
    hidesAny('ClientApplication', projectFilter),
    hidesAnySecret(),
  ]);
  const areas: [string, boolean][] = [
    ['project members', members],
    ['access policies', accessPolicies || linkedPolicies],
    ['client applications', clientApplications],
    ['client secret ages', secrets || [...input.secretRotations.values()].some((r) => r.historyDenied)],
    ['staff email addresses', input.users.length < getStaffUserIds(input.memberships).length],
  ];
  return areas.filter(([, unchecked]) => unchecked).map(([area]) => area);
}

async function searchAll<T extends Resource>(
  repo: Repository,
  resourceType: T['resourceType'],
  filters: Filter[],
  fields?: string[]
): Promise<WithId<T>[]> {
  const results: WithId<T>[] = [];
  if (repo.supportsInteraction(AccessPolicyInteraction.SEARCH, resourceType)) {
    await repo.processAllResources<T>(
      { resourceType, filters, fields, sortRules: [{ code: '_lastUpdated' }], count: DEFAULT_MAX_SEARCH_COUNT },
      (resource) => {
        results.push(resource);
        return Promise.resolve();
      }
    );
  }
  return results;
}

/**
 * Finds active Patient memberships matching the filters, returning the first page and whether there are more.
 * It asks for one extra row to learn whether more exist, so no count query runs.
 * `active:not=false` also matches memberships where `active` is unset, which count as active.
 * @param repo - The caller's repository.
 * @param filters - The project and access policy filters.
 * @param keep - Keeps only the memberships it accepts, paging on in full-size pages until enough are found or
 * `MAX_FILTERED_SEARCH_PAGES` pages have been read.
 * @returns Up to `MAX_FINDINGS_PER_CHECK` memberships, whether the search found more, and whether it stopped before
 * reading every membership.
 */
async function searchActivePatientMemberships(
  repo: Repository,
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
      ...filters,
      equals('profile-type', 'Patient'),
      { code: 'active', operator: Operator.NOT, value: 'false' },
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

async function readStaffUsers(repo: Repository, memberships: ProjectMembership[]): Promise<User[]> {
  const ids = getStaffUserIds(memberships);
  const users: User[] = [];
  for (let i = 0; i < ids.length; i += USER_SEARCH_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + USER_SEARCH_CHUNK_SIZE);
    users.push(...(await searchAll<User>(repo, 'User', [equals('_id', chunk.join(','))])));
  }
  return users;
}

/**
 * Adds the staff users the caller could not read, with the email address shown on their membership.
 * Invited staff usually have server-level Users, which project admins cannot read, but an invite stores the email
 * address as the display of the membership's `user` reference.
 * @param memberships - The project's memberships.
 * @param users - The staff users the caller could read.
 * @returns The staff users, without those whose email address is unknown because they could not be read.
 */
function addEmailsFromMemberships(memberships: ProjectMembership[], users: User[]): StaffUser[] {
  const result = new Map<string | undefined, StaffUser>(users.map((u) => [u.id, u]));
  const staffIds = new Set(getStaffUserIds(memberships));
  for (const { user } of memberships) {
    const id = resolveId(user);
    if (id && staffIds.has(id) && !result.has(id) && user?.display?.includes('@')) {
      result.set(id, { id, email: user.display });
    }
  }
  return [...result.values()];
}

function getStaffUserIds(memberships: ProjectMembership[]): string[] {
  const ids = memberships
    .filter((m) => isReference(m.profile, 'Practitioner') && isReference(m.user, 'User'))
    .map((m) => resolveId(m.user))
    .filter((id): id is string => !!id);
  return [...new Set(ids)];
}

async function readPersonProfiles(
  repo: Repository,
  memberships: ProjectMembership[]
): Promise<WithId<PersonProfile>[]> {
  const readableTypes = PERSON_PROFILE_TYPES.filter((t) => repo.supportsInteraction(AccessPolicyInteraction.READ, t));
  const references = new Set(
    memberships.map((m) => m.profile.reference).filter((ref) => readableTypes.some((t) => ref?.startsWith(`${t}/`)))
  );
  if (references.size === 0) {
    return [];
  }
  const results = await repo.readReferences<PersonProfile>([...references].map((reference) => ({ reference })));
  return results.filter((r): r is WithId<PersonProfile> => !(r instanceof Error));
}

/**
 * Maps membership profile references to the profile's current name: the client or Bot name, the person profile's
 * name, or the staff User's name.
 * @param memberships - The project's memberships.
 * @param apps - The project's client applications and Bots.
 * @param users - The project's staff users.
 * @param profiles - The memberships' current person profiles.
 * @returns Current names keyed by profile reference string.
 */
function getProfileNames(
  memberships: ProjectMembership[],
  apps: WithId<ClientApplication | Bot>[],
  users: User[],
  profiles: WithId<PersonProfile>[]
): Map<string, string> {
  const usersById = new Map(users.map((u) => [u.id, u]));
  const names: [string | undefined, string | undefined][] = [
    ...apps.map((app): [string, string | undefined] => [getReferenceString(app), app.name]),
    ...memberships.map((m): [string | undefined, string | undefined] => {
      const user = usersById.get(resolveId(m.user));
      return [m.profile.reference, [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email];
    }),
    ...profiles.map((p): [string, string] => [getReferenceString(p), formatHumanName(p.name?.[0])]),
  ];
  return new Map(names.filter((entry): entry is [string, string] => !!entry[0] && !!entry[1]));
}

async function getSecretRotationTimes(
  repo: Repository,
  clients: WithId<ClientApplication>[]
): Promise<Map<string, SecretRotation>> {
  const result = new Map<string, SecretRotation>();
  const queue = clients.filter((client) => getSecretValue(client) && client.meta?.lastUpdated);
  const worker = async (): Promise<void> => {
    for (let client = queue.shift(); client; client = queue.shift()) {
      result.set(getReferenceString(client), await findSecretRotation(repo, client));
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READS, queue.length) }, worker));
  return result;
}

/**
 * Pages back through a client's history to the first version holding its current secret.
 * If the caller cannot read the history, or the server refuses a page after the first, the oldest version seen is used
 * and marked `atLeast`.
 * @param repo - The caller's repository.
 * @param client - The client application.
 * @returns When the current secret was set.
 */
async function findSecretRotation(repo: Repository, client: WithId<ClientApplication>): Promise<SecretRotation> {
  let setAt = new Date(client.meta?.lastUpdated as string);
  if (!(await repo.canPerformInteractionById(AccessPolicyInteraction.HISTORY, 'ClientApplication', client.id))) {
    return { setAt, atLeast: true, historyDenied: true };
  }
  for (let offset = 0; ; offset += HISTORY_PAGE_SIZE) {
    let history: Bundle<ClientApplication>;
    try {
      history = await repo.readHistory('ClientApplication', client.id, { limit: HISTORY_PAGE_SIZE, offset });
    } catch (err) {
      if (offset === 0) {
        throw err;
      }
      return { setAt, atLeast: true };
    }
    const entries = history.entry ?? [];
    for (const { resource } of entries) {
      if (resource && getSecretValue(resource) !== getSecretValue(client)) {
        return { setAt, atLeast: false };
      }
      if (resource?.meta?.lastUpdated) {
        setAt = new Date(resource.meta.lastUpdated);
      }
    }
    if (entries.length < HISTORY_PAGE_SIZE) {
      return { setAt, atLeast: false };
    }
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

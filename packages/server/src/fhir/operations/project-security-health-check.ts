// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, SearchRequest, WithId } from '@medplum/core';
import {
  accepted,
  allOk,
  concatUrls,
  ContentType,
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  forbidden,
  formatHumanName,
  getReferenceString,
  isReference,
  notFound,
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
  DocumentReference,
  OperationDefinitionParameter,
  Parameters,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Reference,
  RelatedPerson,
  Resource,
  User,
} from '@medplum/fhirtypes';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { hasSmartResourceScopes } from '../../auth/utils';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import { getBinaryStorage } from '../../storage/loader';
import { readStreamToString } from '../../util/streams';
import type { SystemRepository } from '../repo';
import { getProjectSystemRepo } from '../repo';
import { makeOperationDefinition } from './definitions';
import { AsyncJobExecutor } from './utils/asyncjobexecutor';
import { buildOutputParameters } from './utils/parameters';
import type { PatientSearchResult, SecretRotation, SecurityCheckInput } from './utils/security-health-check';
import {
  analyzeProjectSecurity,
  getPolicyReferences,
  getWildcardPolicyIds,
  listAdmins,
  listClients,
  MAX_FINDINGS_PER_CHECK,
} from './utils/security-health-check';

const HISTORY_PAGE_SIZE = 100;
const MAX_CONCURRENT_READS = 5;
const PERSON_PROFILE_TYPES = new Set(['Patient', 'Practitioner', 'RelatedPerson']);
const MAX_REPORTS_SCANNED = 100;

export const SECURITY_REPORT_IDENTIFIER_SYSTEM = 'https://medplum.com/fhir/project-security-health-check-report';
export const SECURITY_REPORT_TYPE_TEXT = 'Security health check report';

type PersonProfile = Patient | Practitioner | RelatedPerson;

function out(
  name: string,
  type: string | undefined,
  min: number,
  max: string,
  part?: OperationDefinitionParameter[]
): OperationDefinitionParameter {
  return { use: 'out', name, type, min, max, part };
}

const membershipParts = [
  out('membership', 'Reference', 1, '1'),
  out('profile', 'Reference', 1, '1'),
  out('name', 'string', 1, '1'),
  out('active', 'boolean', 1, '1'),
];

const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'Project' },
  {
    name: 'project-security-health-check',
    code: 'security-health-check',
    affectsState: true,
    parameter: [
      out('checkedAt', 'dateTime', 1, '1'),
      out('finding', undefined, 0, '*', [
        out('code', 'code', 1, '1'),
        out('severity', 'code', 1, '1'),
        out('title', 'string', 1, '1'),
        out('description', 'string', 1, '1'),
        out('membership', 'Reference', 0, '1'),
        out('target', 'Reference', 0, '1'),
      ]),
      out('admin', undefined, 0, '*', [
        ...membershipParts,
        out('owner', 'boolean', 1, '1'),
        out('accessPolicy', 'Reference', 0, '*'),
      ]),
      out('client', undefined, 0, '*', [
        ...membershipParts,
        out('admin', 'boolean', 1, '1'),
        out('hasPolicy', 'boolean', 1, '1'),
        out('policiesResolved', 'boolean', 1, '1'),
        out('accessPolicy', 'Reference', 0, '*'),
        out('ipRestricted', 'boolean', 1, '1'),
        out('canWriteBots', 'boolean', 1, '1'),
        out('secretAgeDays', 'integer', 0, '1'),
        out('secretAgeIsLowerBound', 'boolean', 1, '1'),
      ]),
    ],
  }
);

/**
 * Handles `POST /Project/:id/$security-health-check`.
 * Starts an AsyncJob that reviews the project's memberships, clients and access policies against recommended
 * security practices and saves the result as a report, read with `$security-health-check-report`.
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
  const { baseUrl } = getConfig();
  const exec = new AsyncJobExecutor(ctx.repo);
  await exec.init(concatUrls(baseUrl, 'fhir/R4' + req.pathname));
  exec.start(async (): Promise<Parameters> => {
    const doc = await runSecurityHealthCheck(projectId, author);
    return { resourceType: 'Parameters', parameter: [{ name: 'report', valueReference: createReference(doc) }] };
  });
  return [accepted(exec.getContentLocation(baseUrl))];
}

/**
 * Runs the security health check for a project and saves the report.
 * @param projectId - The project to check.
 * @param author - The Practitioner who started the check, if any.
 * @returns The saved report's DocumentReference.
 */
async function runSecurityHealthCheck(
  projectId: string,
  author: Reference<Practitioner> | undefined
): Promise<WithId<DocumentReference>> {
  const systemRepo = await getProjectSystemRepo(projectId);
  const project = await systemRepo.readResource<Project>('Project', projectId);
  const input = await loadSecurityCheckInput(systemRepo, project);
  const checkedAt = input.now.toISOString();
  const report = buildOutputParameters(operation, {
    checkedAt,
    finding: analyzeProjectSecurity(input),
    admin: listAdmins(input),
    client: listClients(input),
  });
  return saveReport(systemRepo, project, report, checkedAt, author);
}

/**
 * Handles `GET /Project/:id/$security-health-check-report`.
 * Returns the last report saved by `$security-health-check`.
 * @param req - The FHIR request.
 * @returns The saved report, or not found when the project has none.
 */
export async function projectSecurityHealthCheckReportHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  if (!canCheckProject(req.params.id)) {
    return [forbidden];
  }

  await ctx.fhirRateLimiter?.recordSearch();

  const systemRepo = await getProjectSystemRepo(req.params.id);
  const project = await systemRepo.readResource<Project>('Project', req.params.id);
  const saved = await readLatestReport(systemRepo, project);
  return saved ? [allOk, saved] : [notFound];
}

/**
 * Returns true if the caller may check the project: a super admin, or an admin of that project.
 * Logins limited by SMART resource scopes are refused, because the report reads beyond those scopes.
 * @param projectId - The project to check.
 * @returns True if the caller may check the project.
 */
function canCheckProject(projectId: string): boolean {
  const ctx = getAuthenticatedContext();
  if (hasSmartResourceScopes(ctx.login)) {
    return false;
  }
  return ctx.repo.isSuperAdmin() || (ctx.repo.isProjectAdmin() && projectId === ctx.project.id);
}

/**
 * Saves a report as a DocumentReference with a JSON attachment, both written by the server.
 * The attachment Binary uses the Project as its security context, so only members who can read the Project can read it.
 * The DocumentReference holds no findings, because its readers are not limited the same way.
 * `readLatestReport` trusts a report only when the DocumentReference and the Binary were both written by the server,
 * the Binary uses the Project as its security context, and the attachment still matches its `hash`.
 * @param systemRepo - The system repository.
 * @param project - The checked project.
 * @param report - The operation output.
 * @param checkedAt - When the check ran.
 * @param author - The Practitioner who ran the check, if any.
 * @returns The saved DocumentReference.
 */
async function saveReport(
  systemRepo: SystemRepository,
  project: WithId<Project>,
  report: Parameters,
  checkedAt: string,
  author: Reference<Practitioner> | undefined
): Promise<WithId<DocumentReference>> {
  const meta = { project: project.id };
  const filename = `security-health-check-${checkedAt.slice(0, 10)}.json`;
  const content = JSON.stringify(report);
  const binary = await systemRepo.createResource<Binary>({
    resourceType: 'Binary',
    meta,
    contentType: ContentType.JSON,
    securityContext: createReference(project),
  });
  await getBinaryStorage().writeBinary(binary, filename, ContentType.JSON, Readable.from(content));
  return systemRepo.createResource<DocumentReference>({
    resourceType: 'DocumentReference',
    meta,
    status: 'current',
    identifier: [{ system: SECURITY_REPORT_IDENTIFIER_SYSTEM, value: randomUUID() }],
    type: { text: SECURITY_REPORT_TYPE_TEXT },
    date: checkedAt,
    author: author ? [author] : undefined,
    content: [
      {
        attachment: {
          contentType: ContentType.JSON,
          url: getReferenceString(binary),
          size: Buffer.byteLength(content),
          hash: createHash('sha256').update(content).digest('base64'),
          title: filename,
          creation: checkedAt,
        },
      },
    ],
  });
}

/**
 * Loads the newest report the server saved for the project.
 * Reports not saved by `saveReport`, or whose attachment no longer matches its hash, are skipped.
 * @param systemRepo - The system repository.
 * @param project - The project.
 * @returns The saved operation output, or undefined when none is found.
 */
async function readLatestReport(
  systemRepo: SystemRepository,
  project: WithId<Project>
): Promise<Parameters | undefined> {
  const bundle = await systemRepo.search<DocumentReference>({
    resourceType: 'DocumentReference',
    filters: [
      { code: '_project', operator: Operator.EQUALS, value: project.id },
      { code: 'identifier', operator: Operator.EQUALS, value: `${SECURITY_REPORT_IDENTIFIER_SYSTEM}|` },
    ],
    sortRules: [{ code: '_lastUpdated', descending: true }],
    count: MAX_REPORTS_SCANNED,
  });
  for (const entry of bundle.entry ?? []) {
    const doc = entry.resource;
    const attachment = doc?.content[0]?.attachment;
    if (doc?.meta?.author?.reference !== 'system' || !attachment?.url?.startsWith('Binary/') || !attachment.hash) {
      continue;
    }
    const binary = await systemRepo.readReference<Binary>({ reference: attachment.url }).catch(() => undefined);
    if (
      binary?.meta?.author?.reference !== 'system' ||
      binary.securityContext?.reference !== getReferenceString(project)
    ) {
      continue;
    }
    const content = await readStreamToString(await getBinaryStorage().readBinary(binary));
    if (createHash('sha256').update(content).digest('base64') === attachment.hash) {
      return JSON.parse(content) as Parameters;
    }
  }
  return undefined;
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

  const profiles = await readPersonProfiles(systemRepo, [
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
 * @param keep - Keeps only the memberships it accepts, paging on until enough are found.
 * @returns Up to `MAX_FINDINGS_PER_CHECK` memberships, and whether the search found more.
 */
async function searchActivePatientMemberships(
  systemRepo: SystemRepository,
  projectFilter: Filter,
  filters: Filter[],
  keep: (membership: ProjectMembership) => boolean = () => true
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
    count: MAX_FINDINGS_PER_CHECK + 1,
  };
  while (searchRequest && memberships.length <= MAX_FINDINGS_PER_CHECK) {
    const bundle: Bundle<ProjectMembership> = await systemRepo.search(searchRequest);
    memberships.push(...(bundle.entry?.map((e) => e.resource as ProjectMembership).filter(keep) ?? []));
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
 * @param systemRepo - The system repository.
 * @param memberships - The memberships to read profiles for.
 * @returns The profiles that could be read.
 */
async function readPersonProfiles(
  systemRepo: SystemRepository,
  memberships: ProjectMembership[]
): Promise<WithId<PersonProfile>[]> {
  const references = [
    ...new Set(
      memberships
        .map((m) => m.profile.reference)
        .filter((ref): ref is string => !!ref && PERSON_PROFILE_TYPES.has(ref.split('/')[0]))
    ),
  ].map((reference) => ({ reference }));
  if (references.length === 0) {
    return [];
  }
  const results = await systemRepo.readReferences<PersonProfile>(references);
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
  const queue = clients.filter((client) => client.secret);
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
    const changed = versions.findIndex((v) => v.secret !== client.secret);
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

function toSecretRotation(setAt: string | undefined, atLeast: boolean): SecretRotation | undefined {
  return setAt ? { setAt: new Date(setAt), atLeast } : undefined;
}

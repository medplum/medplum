// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, MedplumRequestOptions, WithId } from '@medplum/core';
import { DEFAULT_MAX_SEARCH_COUNT, isReference, normalizeErrorString, resolveId } from '@medplum/core';
import type {
  AccessPolicy,
  Bot,
  ClientApplication,
  ExtractResource,
  Project,
  ProjectMembership,
  ResourceType,
  User,
} from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react';
import { useCallback, useEffect, useState } from 'react';
import { getProjectId } from '../../utils';
import type { AdminEntry, ClientEntry, SecretRotation, SecurityCheckInput, SecurityFinding } from './checks';
import { analyzeProjectSecurity, listAdmins, listClients } from './checks';
import { loadLatestSecurityReport, saveSecurityReport } from './saveReport';

const NO_CACHE: MedplumRequestOptions = { cache: 'no-cache' };
const ID_CHUNK_SIZE = 100;
const HISTORY_PAGE_SIZE = 100;
const MAX_CONCURRENT_REQUESTS = 5;

export interface SecurityCheckResult {
  readonly checkedAt: Date;
  readonly findings: SecurityFinding[];
  readonly admins: AdminEntry[];
  readonly clients: ClientEntry[];
}

export interface SecurityCheckState {
  readonly loading: boolean;
  readonly result?: SecurityCheckResult;
  readonly error?: string;
  readonly reload: () => void;
}

/**
 * Loads the project's memberships, access policies, staff users and clients, runs the security checks,
 * and saves each result as a report.
 * @param projectId - The project to check.
 * @returns The loading state, findings, admin and client lists, and a reload callback.
 */
export function useSecurityCheckData(projectId: string): SecurityCheckState {
  const medplum = useMedplum();
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<SecurityCheckResult>();
  const [error, setError] = useState<string>();
  const [runCount, setRunCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    loadOrRunSecurityCheck(medplum, projectId, runCount === 0)
      .then(async ({ result: r, saved }) => {
        if (cancelled) {
          return;
        }
        setResult(r);
        setLoading(false);
        if (!saved) {
          await saveSecurityReport(medplum, projectId, r).catch(console.error);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(normalizeErrorString(err));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [medplum, projectId, runCount]);

  const reload = useCallback(() => {
    setLoading(true);
    setError(undefined);
    setRunCount((c) => c + 1);
  }, []);

  return { loading, result, error, reload };
}

/**
 * Returns the last saved report when `preferSaved` is set and one exists, otherwise runs a new check.
 * @param medplum - The Medplum client.
 * @param projectId - The project to check.
 * @param preferSaved - Whether to load the last saved report instead of running a new check.
 * @returns The result, and whether it came from a saved report.
 */
async function loadOrRunSecurityCheck(
  medplum: MedplumClient,
  projectId: string,
  preferSaved: boolean
): Promise<{ result: SecurityCheckResult; saved: boolean }> {
  if (preferSaved) {
    const saved = await loadLatestSecurityReport(medplum, projectId).catch((err) => {
      console.error(err);
      return undefined;
    });
    if (saved) {
      return { result: saved, saved: true };
    }
  }
  return { result: await runSecurityCheck(medplum, projectId), saved: false };
}

async function runSecurityCheck(medplum: MedplumClient, projectId: string): Promise<SecurityCheckResult> {
  const isCurrentProject = projectId === getProjectId(medplum);
  // The admin endpoint returns the current project whichever ID is requested
  const [projectResult, projectResource, otherMemberships, projectPolicies, clients, bots] = await Promise.all([
    isCurrentProject ? medplum.get<{ project: Project }>(`admin/projects/${projectId}`, NO_CACHE) : undefined,
    medplum.readResource('Project', projectId, NO_CACHE),
    searchAll(medplum, 'ProjectMembership', { project: `Project/${projectId}`, 'profile-type:not': 'Patient' }),
    searchAll(medplum, 'AccessPolicy', { _project: projectId }),
    searchAll(medplum, 'ClientApplication', { _project: projectId }),
    searchAll(medplum, 'Bot', { _project: projectId }),
  ]);

  const staffUserIds = otherMemberships
    .filter((m) => isReference(m.profile, 'Practitioner') && isReference(m.user, 'User'))
    .map((m) => resolveId(m.user))
    .filter((id): id is string => !!id);

  const [users, secretRotations] = await Promise.all([
    searchByIds(medplum, 'User', staffUserIds),
    getSecretRotationTimes(medplum, clients),
  ]);

  const patientMemberships = await searchAll(medplum, 'ProjectMembership', {
    project: `Project/${projectId}`,
    'profile-type': 'Patient',
  });
  const memberships = [...otherMemberships, ...patientMemberships];
  const linkedPolicies = await searchByIds(medplum, 'AccessPolicy', getMissingPolicyIds(memberships, projectPolicies));

  const input: SecurityCheckInput = {
    project: projectResult?.project ?? projectResource,
    memberships,
    accessPolicies: [...projectPolicies, ...linkedPolicies],
    users,
    secretRotations,
    names: getProfileNames(memberships, clients, bots, users),
    now: new Date(),
  };
  const result: SecurityCheckResult = {
    checkedAt: input.now,
    findings: analyzeProjectSecurity(input),
    admins: listAdmins(memberships, projectResource.owner, input.names),
    clients: listClients(input),
  };
  return isCurrentProject ? result : linkToResourcePages(result, projectId);
}

// The /admin pages only show the current project
function linkToResourcePages(result: SecurityCheckResult, projectId: string): SecurityCheckResult {
  const adminPages: Record<string, string> = {
    '/admin/users': `/ProjectMembership?project=Project/${projectId}`,
    '/admin/settings': `/Project/${projectId}/edit`,
  };
  const replaceLink = (link: string): string =>
    adminPages[link] ?? link.replace(/^\/admin\/(users|clients|bots)\//, '/ProjectMembership/');
  return {
    ...result,
    findings: result.findings.map((f) => ({ ...f, link: f.link && replaceLink(f.link) })),
    admins: result.admins.map((a) => ({ ...a, link: replaceLink(a.link) })),
    clients: result.clients.map((c) => ({ ...c, link: replaceLink(c.link) })),
  };
}

/**
 * Loads every matching resource. Sorting by `_lastUpdated` ascending makes the server return cursor links,
 * which are not subject to the search offset limit.
 * @param medplum - The Medplum client.
 * @param resourceType - The resource type to search.
 * @param query - Additional search parameters.
 * @returns All matching resources.
 */
async function searchAll<RT extends ResourceType>(
  medplum: MedplumClient,
  resourceType: RT,
  query?: Record<string, string>
): Promise<WithId<ExtractResource<RT>>[]> {
  const results: WithId<ExtractResource<RT>>[] = [];
  const pagedQuery = { ...query, _sort: '_lastUpdated', _count: String(DEFAULT_MAX_SEARCH_COUNT) };
  for await (const page of medplum.searchResourcePages(resourceType, pagedQuery, NO_CACHE)) {
    results.push(...page);
  }
  return results;
}

/**
 * Maps membership profile references to the profile's current name: the client or Bot name, or the staff User's name.
 * @param memberships - The project's memberships.
 * @param clients - The project's client applications.
 * @param bots - The project's Bots.
 * @param users - The project's staff users.
 * @returns Current names keyed by profile reference string.
 */
function getProfileNames(
  memberships: ProjectMembership[],
  clients: ClientApplication[],
  bots: Bot[],
  users: User[]
): Map<string, string> {
  const names = new Map<string, string>();
  for (const client of clients) {
    if (client.name) {
      names.set(`ClientApplication/${client.id}`, client.name);
    }
  }
  for (const bot of bots) {
    if (bot.name) {
      names.set(`Bot/${bot.id}`, bot.name);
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
  return names;
}

/**
 * Returns the ids of access policies referenced by memberships that were not loaded with the project,
 * such as policies from a linked project.
 * @param memberships - The project's memberships.
 * @param loaded - The access policies already loaded.
 * @returns The ids of the referenced policies that still need to be read.
 */
function getMissingPolicyIds(memberships: ProjectMembership[], loaded: AccessPolicy[]): string[] {
  const loadedIds = new Set(loaded.map((p) => p.id));
  const missing = new Set<string>();
  for (const membership of memberships) {
    for (const ref of [membership.accessPolicy, ...(membership.access?.map((a) => a.policy) ?? [])]) {
      const id = resolveId(ref);
      if (id && !loadedIds.has(id)) {
        missing.add(id);
      }
    }
  }
  return [...missing];
}

/**
 * Reads resources by ID in chunks, a few chunks at a time.
 * @param medplum - The Medplum client.
 * @param resourceType - The resource type to read.
 * @param ids - The resource IDs.
 * @returns The resources that could be read.
 */
async function searchByIds<RT extends ResourceType>(
  medplum: MedplumClient,
  resourceType: RT,
  ids: string[]
): Promise<WithId<ExtractResource<RT>>[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
  }
  const results = await mapWithConcurrency(chunks, (chunk) =>
    searchAll(medplum, resourceType, { _id: chunk.join(',') })
  );
  return results.flat();
}

/**
 * Maps items through an async function, running at most `MAX_CONCURRENT_REQUESTS` at a time.
 * @param items - The items to map.
 * @param fn - The async mapping function.
 * @returns The results, in item order.
 */
async function mapWithConcurrency<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_REQUESTS, items.length) }, worker));
  return results;
}

/**
 * Finds when each client's current secret was set by paging back through its history to the first version holding it.
 * If history runs out, or the server refuses a deeper page, the oldest version seen is used and marked `atLeast`.
 * Clients whose secret is hidden by the current user's access policy are skipped.
 * @param medplum - The Medplum client.
 * @param clients - The project's client applications.
 * @returns Map of ClientApplication reference string to when the current secret was set.
 */
async function getSecretRotationTimes(
  medplum: MedplumClient,
  clients: ClientApplication[]
): Promise<Map<string, SecretRotation>> {
  const result = new Map<string, SecretRotation>();
  await mapWithConcurrency(
    clients.filter((client) => client.secret),
    async (client) => {
      const rotation = await findSecretRotation(medplum, client);
      if (rotation) {
        result.set(`ClientApplication/${client.id}`, rotation);
      }
    }
  );
  return result;
}

async function findSecretRotation(
  medplum: MedplumClient,
  client: ClientApplication
): Promise<SecretRotation | undefined> {
  let setAt = client.meta?.lastUpdated;
  for (let offset = 0; ; offset += HISTORY_PAGE_SIZE) {
    let entries;
    try {
      const history = await medplum.readHistory(
        'ClientApplication',
        client.id as string,
        { count: HISTORY_PAGE_SIZE, offset },
        NO_CACHE
      );
      entries = history.entry ?? [];
    } catch (err) {
      if (offset === 0) {
        throw err;
      }
      return setAt ? { setAt: new Date(setAt), atLeast: true } : undefined;
    }
    for (const entry of entries) {
      const version = entry.resource;
      if (!version) {
        continue;
      }
      if (version.secret !== client.secret) {
        return setAt ? { setAt: new Date(setAt), atLeast: false } : undefined;
      }
      setAt = version.meta?.lastUpdated ?? setAt;
    }
    if (entries.length < HISTORY_PAGE_SIZE) {
      return setAt ? { setAt: new Date(setAt), atLeast: false } : undefined;
    }
  }
}

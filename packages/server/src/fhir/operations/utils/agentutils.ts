// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  AgentError,
  AgentRequestMessage,
  AgentResponseMessage,
  Filter,
  SearchRequest,
  WithId,
} from '@medplum/core';
import {
  AccessPolicyInteraction,
  ContentType,
  OperationOutcomeError,
  Operator,
  allOk,
  badRequest,
  forbidden,
  getReferenceString,
  isOk,
  isValidHostname,
  parseSearchRequest,
  serverError,
  singularize,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type {
  Agent,
  Bundle,
  BundleEntry,
  Device,
  OperationOutcome,
  Parameters,
  ResourceType,
} from '@medplum/fhirtypes';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { getAuthenticatedContext } from '../../../context';
import { publish } from '../../../pubsub';
import type { Repository } from '../../repo';
import { searchUnique } from '../../searchunique';
import type { AgentPushParameters } from '../agentpush';
import {
  buildAgentCallbackId,
  ensureCallbackSubscriber,
  registerAgentCallback,
  subscribeLegacyCallbackChannel,
} from './agentcallback';

export const MAX_AGENTS_PER_PAGE = 100;

/**
 * Reads an Agent that the caller may operate.
 * Linked Projects are read-only, so only Agents in the caller's own Project are returned,
 * unless the caller is a super admin.
 * @param repo - The caller's repository.
 * @param id - The agent ID.
 * @returns The agent.
 */
export async function readAgentInOwnProject(repo: Repository, id: string): Promise<WithId<Agent>> {
  // Extended mode for meta.project
  const agent = await repo.withOverrideConfig({ extendedMode: true }).readResource<Agent>('Agent', id);
  if (!repo.isSuperAdmin() && agent.meta?.project !== repo.currentProject()?.id) {
    throw new OperationOutcomeError(forbidden);
  }
  return repo.removeHiddenFields(agent);
}

/**
 * Returns the search filters that limit an Agent search to Agents the caller may operate,
 * the counterpart of `readAgentInOwnProject` for searches.
 * @param repo - The caller's repository.
 * @returns The filters to add to the search.
 */
function ownProjectAgentFilters(repo: Repository): Filter[] {
  if (repo.isSuperAdmin()) {
    return [];
  }
  const projectId = repo.currentProject()?.id;
  if (!projectId) {
    throw new OperationOutcomeError(forbidden);
  }
  return [{ code: '_project', operator: Operator.EQUALS, value: projectId }];
}

/**
 * Returns the Agent for a request.
 *
 * All Agent operations support lookup by ID or identifier, and only find Agents in the caller's own Project.
 *
 * For example:
 *
 * If using "/Agent/:id/$push", then the agent ID is read from the path parameter.
 * If using "/Agent/$push?identifier=...", then the agent is searched by identifier.
 * Otherwise, returns undefined.
 *
 * @param req - The HTTP request.
 * @param repo - The repository.
 * @returns The agent, or undefined if the request names neither an ID nor an identifier.
 */
export async function getAgentForRequest(
  req: Request | FhirRequest,
  repo: Repository
): Promise<WithId<Agent> | undefined> {
  // Prefer to search by ID from path parameter
  const id = singularize(req.params.id);
  if (id) {
    return readAgentInOwnProject(repo, id);
  }

  // Otherwise, search by identifier
  const { identifier } = req.query;
  if (identifier && typeof identifier === 'string') {
    const agent = await searchUnique<Agent>(repo, {
      resourceType: 'Agent',
      filters: [{ code: 'identifier', operator: Operator.EXACT, value: identifier }, ...ownProjectAgentFilters(repo)],
    });
    if (!agent) {
      throw new OperationOutcomeError(badRequest('Identifier search found no agent with that identifier'));
    }
    return agent;
  }

  // If no agent ID or identifier, return undefined
  return undefined;
}

/**
 * Returns the Agents for a request: the one in the path, or the results of an Agent search.
 * Searches only return Agents in the caller's own Project.
 *
 * @param req - The HTTP request.
 * @param repo - The repository.
 * @returns The agent, or undefined if not found.
 */
export async function getAgentsForRequest(req: FhirRequest, repo: Repository): Promise<WithId<Agent>[] | undefined> {
  if (req.params.id) {
    const agent = await getAgentForRequest(req, repo);
    return agent ? [agent] : undefined;
  }
  const searchRequest = parseSearchRequest<Agent>('Agent', req.query);
  assertSingleTypeSearch(searchRequest, 'Agent');
  searchRequest.filters = [...(searchRequest.filters ?? []), ...ownProjectAgentFilters(repo)];
  return repo.searchResources(searchRequest);
}

export async function getDevice(repo: Repository, params: AgentPushParameters): Promise<Device | undefined> {
  const { destination, contentType } = params;
  if (destination.startsWith('Device/')) {
    try {
      return await repo.readReference<Device>({ reference: destination });
    } catch {
      return undefined;
    }
  }
  if (destination.startsWith('Device?')) {
    const searchRequest = parseSearchRequest<Device>(destination);
    assertSingleTypeSearch(searchRequest, 'Device');
    return searchUnique(repo, searchRequest);
  }
  if (contentType === ContentType.PING && (isIPv4(destination) || isValidHostname(destination))) {
    return { resourceType: 'Device', url: destination };
  }
  return undefined;
}

/**
 * Rejects a user-supplied search whose results could include resources other than `resourceType`:
 * a search of another type, `_type` replacing the searched type, or `_include`/`_revinclude` adding other types.
 *
 * @param searchRequest - The parsed search request.
 * @param resourceType - The only resource type the search may return.
 */
function assertSingleTypeSearch(searchRequest: SearchRequest, resourceType: ResourceType): void {
  if (searchRequest.resourceType !== resourceType) {
    throw new OperationOutcomeError(badRequest(`Search must be for ${resourceType}`));
  }
  if (searchRequest.types || searchRequest.include || searchRequest.revInclude) {
    throw new OperationOutcomeError(
      badRequest(`_type, _include, and _revinclude are not supported when searching for ${resourceType}`)
    );
  }
}

/**
 * Runs an operation on each Agent selected by the request: the one in the path, or the results of an Agent search.
 *
 * Finding the Agents only proves read access. When `interaction` is stronger than read, each Agent is checked for it
 * before `handler` runs; an Agent that fails the check gets a forbidden outcome and is never sent a message.
 *
 * @param req - The FHIR request.
 * @param interaction - The interaction the caller needs on each Agent, e.g. update for operations that change the agent host.
 * @param handler - The operation to run on each Agent.
 * @returns The handler's response for an instance request, or a Bundle with one result entry per Agent.
 */
export async function handleBulkAgentOperation(
  req: FhirRequest,
  interaction: AccessPolicyInteraction,
  handler: (agent: WithId<Agent>) => Promise<FhirResponse>
): Promise<FhirResponse> {
  const { repo } = getAuthenticatedContext();
  const checkEachAgent = interaction !== AccessPolicyInteraction.READ;

  if (checkEachAgent && !repo.supportsInteraction(interaction, 'Agent')) {
    return [forbidden];
  }

  const count = singularize(req.query._count);
  if (count && Number.parseInt(count, 10) > MAX_AGENTS_PER_PAGE) {
    return [badRequest(`'_count' of ${count} is greater than max of ${MAX_AGENTS_PER_PAGE}`)];
  }

  const agents = await getAgentsForRequest(req, repo);
  if (!agents?.length) {
    return [badRequest('No agent(s) for given query')];
  }

  // The Agents found above are read copies, which may lack meta.project and hidden fields, so check the stored version
  const runIfPermitted = async (agent: WithId<Agent>): Promise<FhirResponse> => {
    if (checkEachAgent && !(await repo.canPerformInteractionById(interaction, 'Agent', agent.id))) {
      throw new OperationOutcomeError(forbidden);
    }
    return handler(agent);
  };

  if (req.params.id) {
    return runIfPermitted(agents[0]);
  }

  const promises = agents.map(runIfPermitted);
  const results = await Promise.allSettled(promises);
  const entries: BundleEntry<Parameters>[] = [];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'rejected') {
      entries.push(
        makeResultWrapperEntry(
          result.reason instanceof OperationOutcomeError ? result.reason.outcome : serverError(result.reason as Error),
          agents[i]
        )
      );
      continue;
    }
    const [outcome, params] = result.value;
    if (!(isOk(outcome) && params)) {
      entries.push(makeResultWrapperEntry(outcome, agents[i]));
      continue;
    }
    entries.push(makeResultWrapperEntry(params as Parameters, agents[i]));
  }

  return [
    allOk,
    {
      resourceType: 'Bundle',
      type: 'collection',
      entry: entries,
    } satisfies Bundle<Parameters>,
  ];
}

export function makeResultWrapperEntry(result: Parameters | OperationOutcome, agent: Agent): BundleEntry<Parameters> {
  return {
    resource: {
      resourceType: 'Parameters',
      parameter: [
        { name: 'agent', resource: agent },
        { name: 'result', resource: result },
      ],
    },
  };
}

export interface AgentMessageOptions {
  waitForResponse: boolean;
  timeout?: number;
}

export async function publishAgentRequest<T extends AgentResponseMessage = AgentResponseMessage>(
  agent: WithId<Agent>,
  message: AgentRequestMessage,
  options?: AgentMessageOptions
): Promise<[OperationOutcome] | [OperationOutcome, T | AgentError]> {
  if (options?.waitForResponse) {
    // Tag the message with a hostname-keyed callback id so the response is routed
    // back to this server process via the shared per-hostname callback channel,
    // avoiding a new Redis subscriber connection per in-flight request.
    message.callback = buildAgentCallbackId(randomUUID());

    await ensureCallbackSubscriber();
    // Rolling-deploy compatibility: a server still on the previous release publishes the
    // response to the callback id verbatim, so listen on that channel too until every
    // process is upgraded.
    await subscribeLegacyCallbackChannel(message.callback);
    const resultPromise = registerAgentCallback<T>(message.callback, options?.timeout ?? 5000);
    await publishRequestMessage(agent, message);
    return resultPromise;
  }

  await publishRequestMessage(agent, message);
  return [allOk];
}

export interface SendAndHandleAgentRequestOptions<T extends AgentResponseMessage = AgentResponseMessage> {
  successHandler?: (response: T) => Parameters;
  messageOptions?: Partial<AgentMessageOptions>;
}

export async function sendAndHandleAgentRequest<T extends AgentResponseMessage = AgentResponseMessage>(
  agent: WithId<Agent>,
  message: AgentRequestMessage,
  expectedResponseType: T['type'],
  options?: SendAndHandleAgentRequestOptions<T>
): Promise<FhirResponse> {
  // Send agent message
  const [outcome, result] = await publishAgentRequest<T>(agent, message, {
    ...options?.messageOptions,
    waitForResponse: true,
  });

  if (!result) {
    return [outcome];
  }

  if (result.type === 'agent:error') {
    throw new OperationOutcomeError(badRequest(result.body));
  }

  if (result.type === expectedResponseType) {
    const parameters = options?.successHandler?.(result);
    return parameters ? [outcome, parameters] : [outcome];
  }

  throw new OperationOutcomeError(serverError(new Error('Invalid response received from agent')));
}

function publishRequestMessage<T extends AgentRequestMessage = AgentRequestMessage>(
  agent: WithId<Agent>,
  message: T
): Promise<number> {
  return publish(getReferenceString(agent), JSON.stringify(message));
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotResponseStream } from '@medplum/core';
import {
  allOk,
  badRequest,
  getExtension,
  isOperationOutcome,
  isResource,
  isString,
  normalizeOperationOutcome,
  Operator,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Bot, OperationDefinition, Reference, ResourceType } from '@medplum/fhirtypes';
import { executeBot } from '../../bots/execute';
import {
  acceptsEventStream,
  getBotBodyInput,
  getBotDefaultHeaders,
  getBotProjectMembership,
  getBotRequestHeaders,
  isBinaryWithoutData,
} from '../../bots/utils';
import { r4ProjectId } from '../../constants';
import { getAuthenticatedContext } from '../../context';
import type { Repository } from '../repo';
import { searchUnique } from '../searchunique';
import { buildOutputParameters } from './utils/parameters';

/**
 * Dispatches a `$<code>` request to the Bot named by a matching `OperationDefinition`.
 * @param req - The FHIR request.
 * @param repo - The caller's repository.
 * @param rawBody - The unparsed JSON body, for a bot with `rawBody` set.
 * @param responseStream - Response stream to hand a streaming bot, when the transport can supply one.
 * @returns The FHIR response, or undefined if no custom operation matches. When a
 * streaming bot commits the response itself, the transport must check whether the
 * response was already sent rather than writing the returned outcome.
 */
export async function tryCustomOperation(
  req: FhirRequest,
  repo: Repository,
  rawBody?: Buffer,
  responseStream?: BotResponseStream
): Promise<FhirResponse | undefined> {
  // Parse the URL to find the operation code
  const parts = req.url.split('/');
  const operationPart = parts.find((part) => part.startsWith('$'));
  if (!operationPart) {
    // No operation found
    return undefined;
  }

  // Operations are found by code, which a super admin would resolve in every project. Every "not found" on a
  // FHIR route is retried here, so answer as for an unknown operation rather than with forbidden.
  if (repo.isSuperAdmin()) {
    return undefined;
  }

  // Search for the OperationDefinition resource
  const operationCode = operationPart.substring(1); // Remove the '$' prefix
  const operation = await searchUnique<OperationDefinition>(repo, {
    resourceType: 'OperationDefinition',
    filters: [
      { code: 'code', operator: Operator.EXACT, value: operationCode },
      // Base FHIR spec OperationDefinitions live in the R4 project, never have a Bot implementation,
      // and some share a code (e.g. CodeSystem and ValueSet $validate-code), which would match multiple
      { code: '_project', operator: Operator.NOT, value: r4ProjectId },
    ],
  });
  if (!operation) {
    // No operation definition found
    return undefined;
  }

  // Check if the operation is a custom operation
  const extension = getExtension(
    operation,
    'https://medplum.com/fhir/StructureDefinition/operationDefinition-implementation'
  );
  if (!extension) {
    // No implementation extension found
    return undefined;
  }

  // Check if the extension is a Bot reference
  const botReference = extension.valueReference;
  if (!botReference?.reference?.startsWith('Bot/')) {
    // Not a Bot reference
    return undefined;
  }

  const ctx = getAuthenticatedContext();

  // First read the bot as the user to verify access
  const userBot = await repo.readReference<Bot>(botReference as Reference<Bot>);

  // Then read the bot as system user to load extended metadata
  const systemRepo = repo.getSystemRepo();
  const bot = await systemRepo.readResource<Bot>('Bot', userBot.id);

  // Determine the input for the bot
  // For instance-level operations (e.g., /Patient/123/$my-operation), read the resource and use it as input
  // For system-level or type-level operations, use the request body (POST) or query string (GET)
  const operationIndex = parts.indexOf(operationPart);
  let input: any;
  if (operation.instance && operationIndex >= 3 && parts[operationIndex - 2] && parts[operationIndex - 1]) {
    const resourceType = parts[operationIndex - 2] as ResourceType;
    const resourceId = parts[operationIndex - 1];
    input = await repo.readResource(resourceType, resourceId);
  } else {
    input = req.method === 'POST' ? getBotBodyInput(bot, req.body, rawBody) : req.query;
  }

  // Execute the bot
  const runAs = await getBotProjectMembership(ctx, bot);
  const result = await executeBot({
    bot,
    runAs,
    callerLogin: runAs.id === ctx.membership.id ? ctx.login : undefined,
    entryPoint: 'custom-operation',
    runAsProject: ctx.project,
    requester: ctx.membership.profile,
    input,
    contentType: req.headers?.['content-type'] as string,
    headers: getBotRequestHeaders(req),
    traceId: ctx.traceId,
    defaultHeaders: getBotDefaultHeaders(req, bot),
    responseStream: bot.streamingEnabled && acceptsEventStream(req.headers) ? responseStream : undefined,
  });

  if (isOperationOutcome(result)) {
    return [result];
  }

  if (isBinaryWithoutData(result.returnValue)) {
    return [badRequest('Bot returned a Binary without data')];
  }

  if (!result.success) {
    const returnValue = result.returnValue;
    if (isOperationOutcome(returnValue)) {
      return [badRequest(result.logResult), returnValue];
    }
    // Lambda reports an unhandled error as { errorType, errorMessage }; prefer that over the full bot log
    if (isString(returnValue?.errorMessage)) {
      return [badRequest(returnValue.errorMessage)];
    }
    return [badRequest(result.logResult)];
  }

  if (isResource(result.returnValue, 'Parameters')) {
    return [allOk, result.returnValue];
  }

  try {
    // Note that buildOutputParameters will throw if the return value is invalid
    return [allOk, buildOutputParameters(operation, result.returnValue)];
  } catch (err) {
    return [normalizeOperationOutcome(err)];
  }
}

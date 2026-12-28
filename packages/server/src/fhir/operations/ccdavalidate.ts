// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  accepted,
  badRequest,
  concatUrls,
  deepClone,
  OperationOutcomeError,
  setRateLimitReset,
  tooManyRequests,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { RateLimiterRes } from 'rate-limiter-flexible';
import { RateLimiterRedis } from 'rate-limiter-flexible';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import { getRateLimitRedis } from '../../redis';
import { getAsyncJobTracking } from '../../workers/base';
import { addCcdaValidateJobData } from '../../workers/ccda-validate';
import { makeOperationDefinition } from './definitions';
import { AsyncJobExecutor } from './utils/asyncjobexecutor';
import { parseInputParameters } from './utils/parameters';

// Validation is rarely needed and costly, so it has its own strict limit
const VALIDATIONS_PER_USER_PER_HOUR = 10;

export const ccdaValidateOperation = makeOperationDefinition(
  { scope: 'system' },
  {
    name: 'CcdaValidate',
    code: 'ccda-validate',
    affectsState: false,
    parameter: [
      { use: 'in', name: 'document', type: 'string', min: 1, max: '1' },
      { use: 'out', name: 'return', type: 'OperationOutcome', min: 1, max: '1' },
    ],
  }
);

interface CcdaValidateParameters {
  document: string;
}

/**
 * Handles the system-level $ccda-validate operation, which validates C-CDA XML with `validateCcda`.
 *
 * C-CDA documents are routinely large, so validation always runs on a background worker:
 * the operation requires `Prefer: respond-async`, and the AsyncJob output holds the OperationOutcome.
 * @param req - The FHIR request.
 * @returns The FHIR response, the location of the AsyncJob.
 */
export async function ccdaValidateHandler(req: FhirRequest): Promise<FhirResponse> {
  if (req.headers?.['prefer'] !== 'respond-async') {
    return [badRequest('Operation requires "Prefer: respond-async"')];
  }
  const params = parseInputParameters<CcdaValidateParameters>(ccdaValidateOperation, req);
  await consumeRateLimit();

  const { repo, authState, requestId, traceId } = getAuthenticatedContext();
  const { baseUrl } = getConfig();
  const exec = new AsyncJobExecutor(repo);
  const asyncJob = await exec.init(concatUrls(baseUrl, 'fhir/R4/$ccda-validate'));
  await exec.run(async () => {
    await addCcdaValidateJobData({
      tracking: getAsyncJobTracking(asyncJob),
      document: params.document,
      authState,
      requestId,
      traceId,
    });
  });
  return [accepted(exec.getContentLocation(baseUrl))];
}

async function consumeRateLimit(): Promise<void> {
  if (!getConfig().rateLimitsEnabled) {
    return;
  }
  const limiter = new RateLimiterRedis({
    storeClient: getRateLimitRedis(),
    keyPrefix: 'medplum:rl:ccda-validate:',
    points: VALIDATIONS_PER_USER_PER_HOUR,
    duration: 60 * 60,
  });
  try {
    await limiter.consume(getAuthenticatedContext().authState.membership.id);
  } catch (err) {
    if (err instanceof Error) {
      throw err;
    }
    const outcome = deepClone(tooManyRequests);
    setRateLimitReset(outcome, (err as RateLimiterRes).msBeforeNext);
    throw new OperationOutcomeError(outcome);
  }
}

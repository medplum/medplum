// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { accepted, allOk, isOk, singularize } from '@medplum/core';
import type { FhirRequest, HttpMethod } from '@medplum/fhir-router';
import type { OperationOutcome } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { MICROVM_ASYNC_JOB_TYPE, reconcileMicrovmJob } from '../cloud/aws/microvm';
import { getConfig } from '../config/loader';
import { getAuthenticatedContext } from '../context';
import { asyncJobCancelHandler } from './operations/asyncjobcancel';
import { AsyncJobExecutor, readAsyncJob } from './operations/utils/asyncjobexecutor';
import { sendOutcome } from './outcomes';
import { sendFhirResponse } from './response';

// Asynchronous Job Status API
// https://hl7.org/fhir/async-bundle.html

export const jobRouter = Router();

const finalJobStatusCodes = ['completed', 'error', 'cancelled'];

jobRouter.get('/:id/status', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const id = singularize(req.params.id) ?? '';
  // This inexpensive read should be exempt from rate limits so that users can poll
  // for job state when the job exhausts the available FHIR quota
  let asyncJob = await readAsyncJob(id);

  if (asyncJob.type === MICROVM_ASYNC_JOB_TYPE && !finalJobStatusCodes.includes(asyncJob.status)) {
    // Nothing polls MicroVMs, so the handle is refreshed from AWS on read
    asyncJob = ctx.repo.removeHiddenFields(await reconcileMicrovmJob(ctx.repo.getSystemRepo(), asyncJob));
  }

  let outcome: OperationOutcome;
  if (finalJobStatusCodes.includes(asyncJob.status)) {
    outcome = allOk;
  } else {
    const exec = new AsyncJobExecutor(ctx.repo, asyncJob);
    outcome = accepted(exec.getContentLocation(getConfig().baseUrl));
  }

  return sendFhirResponse(req, res, outcome, asyncJob);
});

jobRouter.delete('/:id/status', async (req: Request, res: Response) => {
  let normalizedOutcome: OperationOutcome;
  const request: FhirRequest = {
    method: req.method as HttpMethod,
    url: req.originalUrl.replace('/fhir/R4', ''),
    pathname: '',
    params: req.params as Record<string, string>,
    query: {},
    body: req.body,
    headers: req.headers,
  };
  const [outcome] = await asyncJobCancelHandler(request);
  if (isOk(outcome)) {
    // We need an `accepted` outcome without the location set since the spec for async requests only wants the 202 header
    // And an optional OperationOutcome body
    // Source: https://www.hl7.org/fhir/R4/async.html#3.1.6.3.0.2
    /* 3.1.6.3.0.2 Response - Success
     * HTTP Status Code of 202 Accepted
     * Optionally a FHIR OperationOutcome in the body
     */
    normalizedOutcome = {
      resourceType: 'OperationOutcome',
      id: 'accepted',
      issue: [
        {
          severity: 'information',
          code: 'informational',
          details: {
            text: 'Accepted',
          },
        },
      ],
    };
  } else {
    normalizedOutcome = outcome;
  }
  sendOutcome(res, normalizedOutcome);
});

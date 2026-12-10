// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { accepted, badRequest, OperationOutcomeError } from '@medplum/core';
import type { Bundle } from '@medplum/fhirtypes';
import type { NextFunction, Request, Response } from 'express';
import { json } from 'express';
import { JSON_TYPE, runMiddleware } from './app';
import { getConfig } from './config/loader';
import type { ServerConfig } from './config/utils';
import { getAuthenticatedContext } from './context';
import { AsyncJobExecutor } from './fhir/operations/utils/asyncjobexecutor';
import { sendOutcome } from './fhir/outcomes';
import { getProjectScopedUrl } from './util/url';
import { queueBatchProcessing } from './workers/batch';

export function asyncBatchHandler(
  config: ServerConfig
): (req: Request, res: Response, next: NextFunction) => Promise<any> {
  return async function (req: Request, res: Response, next: NextFunction): Promise<any> {
    const { repo, project } = getAuthenticatedContext();
    if (req.get('prefer') !== 'respond-async') {
      next();
      return;
    }

    if (!project.features?.includes('async-batch')) {
      throw new OperationOutcomeError(badRequest('Async Batch feature not available'));
    }

    await runMiddleware(req, res, json({ type: JSON_TYPE, limit: config.maxBatchSize }));
    if (req.body.resourceType !== 'Bundle') {
      throw new OperationOutcomeError(badRequest('Expected request body to be a Bundle'));
    }
    const bundle = req.body as Bundle;

    if (bundle.type === 'transaction' && project.features?.includes('transaction-bundles')) {
      throw new OperationOutcomeError(
        badRequest('Transaction batches cannot be executed asynchronously', 'Bundle.type')
      );
    }

    if (bundle.entry?.some((entry) => isSecretValueOperation(entry.request?.url))) {
      throw new OperationOutcomeError(
        badRequest('Secret value operations cannot be executed asynchronously', 'Bundle.entry')
      );
    }

    const exec = new AsyncJobExecutor(repo);
    await exec.init(`${req.protocol}://${req.get('host') + req.originalUrl}`);
    await exec.run(async (asyncJob) => {
      await queueBatchProcessing(bundle, asyncJob);
    });

    const { baseUrl } = getConfig();
    sendOutcome(res, accepted(exec.getContentLocation(getProjectScopedUrl(req.originalUrl, baseUrl))));
  };
}

// Async batches store their input and output bundles, which would persist these operations' plaintext values
const secretValueOperations = ['$get-value', '$set-value'];

function isSecretValueOperation(url: string | undefined): boolean {
  if (!url) {
    return false;
  }
  let path = url.split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw path
  }
  return secretValueOperations.some((operation) => path.endsWith('/' + operation));
}

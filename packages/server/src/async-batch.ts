// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { accepted, badRequest, OperationOutcomeError } from '@medplum/core';
import type { Bundle, BundleEntry } from '@medplum/fhirtypes';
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

    if (containsSecretValueOperation(bundle)) {
      throw new OperationOutcomeError(
        badRequest('EncryptedSecret value operations cannot run asynchronously', 'Bundle.entry')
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

// The input bundle is persisted before the batch runs, so a $set-value value would be stored in plaintext
const secretValueOperations = ['$get-value', '$set-value'];

/**
 * Returns true if any request URL in the bundle, including in nested bundles, invokes an EncryptedSecret value operation.
 * @param bundle - The submitted bundle.
 * @returns True if the bundle must not run asynchronously.
 */
function containsSecretValueOperation(bundle: Bundle): boolean {
  // Walk every value with an explicit stack, so deeply nested input cannot overflow the call stack
  const stack: unknown[] = [bundle];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') {
      continue;
    }
    const url = (value as BundleEntry).request?.url;
    if (typeof url === 'string' && isSecretValueOperation(url)) {
      return true;
    }
    for (const child of Object.values(value)) {
      stack.push(child);
    }
  }
  return false;
}

function isSecretValueOperation(url: string): boolean {
  let path = url.split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw path
  }
  const segments = path.split('/');
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i]) {
      return secretValueOperations.includes(segments[i].toLowerCase());
    }
  }
  return false;
}

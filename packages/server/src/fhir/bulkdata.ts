// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  AccessPolicyInteraction,
  badRequest,
  ContentType,
  flatMapFilter,
  forbidden,
  isNotFound,
  notFound,
  OperationOutcomeError,
  singularize,
} from '@medplum/core';
import type { AsyncJob, BulkDataExport } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { getAuthenticatedContext } from '../context';
import { readAsyncJob } from './operations/utils/asyncjobexecutor';
import { rewriteAttachments, RewriteMode } from './rewrite';

// Bulk Data API
// https://hl7.org/fhir/uv/bulkdata/STU2/
// https://hl7.org/fhir/uv/bulkdata/STU2/OperationDefinition-group-export.html
// https://hl7.org/fhir/R4/async.html
// https://hl7.org/fhir/smart-app-launch/backend-services.html

export const bulkDataRouter = Router();

async function getExportResource(id: string): Promise<AsyncJob | BulkDataExport> {
  const { repo } = getAuthenticatedContext();
  let resource: AsyncJob | BulkDataExport;
  try {
    resource = await readAsyncJob(id);
  } catch (err: unknown) {
    if (err instanceof OperationOutcomeError && isNotFound(err.outcome)) {
      resource = await repo.readResource<BulkDataExport>('BulkDataExport', id);
    } else {
      throw err;
    }
  }

  return resource;
}

bulkDataRouter.get('/export/:id', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const id = singularize(req.params.id) ?? '';
  const bulkDataExport = await getExportResource(id);

  if (bulkDataExport.status === 'cancelled') {
    res.status(404).json(notFound);
    return;
  } else if (bulkDataExport.status === 'error') {
    res.status(400).json(badRequest('Bulk export failed'));
    return;
  } else if (bulkDataExport.status !== 'completed') {
    res.status(202).end();
    return;
  }

  const deleted = extractOutputParameters(bulkDataExport, 'deleted');
  const json = await rewriteAttachments(RewriteMode.PRESIGNED_URL, ctx.repo, {
    transactionTime: bulkDataExport.transactionTime,
    request: bulkDataExport.request,
    requiresAccessToken: false, // Rewritten attachments use presigned S3 URLs and do not require the access token
    output: extractOutputParameters(bulkDataExport, 'output'),
    error: extractOutputParameters(bulkDataExport, 'error'),
    // The IG makes `deleted` optional; omit it when deletions were not exported
    ...(deleted.length ? { deleted } : undefined),
  });
  res.status(200).type(ContentType.JSON).json(json);
});

bulkDataRouter.delete('/export/:id', async (req: Request, res: Response) => {
  const ctx = getAuthenticatedContext();
  const id = singularize(req.params.id) ?? '';
  const bulkDataExport = await getExportResource(id);

  if (bulkDataExport.status !== 'cancelled') {
    // As in AsyncJob/$cancel: authorize against the stored job with the caller's repo, then change
    // only the status with the system repo. Writing the whole job back through the caller's repo
    // recomputes its accounts, and a job has no patient to take them from, so the access policy
    // compartment it was created in is dropped: a caller whose AsyncJob access is limited to that
    // compartment is refused, and any other caller strips the job out of the compartment.
    const { resourceType } = bulkDataExport;
    if (!(await ctx.repo.canPerformInteractionById(AccessPolicyInteraction.UPDATE, resourceType, id))) {
      res.status(403).json(forbidden);
      return;
    }
    await ctx.systemRepo.patchResource(resourceType, id, [
      { op: 'test', path: '/status', value: bulkDataExport.status },
      { op: 'add', path: '/status', value: 'cancelled' },
    ]);
  }

  res.sendStatus(202);
});

function extractOutputParameters(input: BulkDataExport | AsyncJob | undefined, name: string): unknown[] {
  if (input?.resourceType === 'BulkDataExport') {
    switch (name) {
      case 'output':
        return input.output ?? [];
      case 'error':
        return input.error ?? [];
      case 'deleted':
        return input.deleted ?? [];
      default:
        return [];
    }
  }

  return flatMapFilter(input?.output?.parameter, (param) => {
    if (param.name === name) {
      return {
        type: param.part?.find((part) => part.name === 'type')?.valueCode,
        url: param.part?.find((part) => part.name === 'url')?.valueUri,
      };
    } else {
      return undefined;
    }
  });
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  badRequest,
  ContentType,
  flatMapFilter,
  getReferenceString,
  isNotFound,
  notFound,
  OperationOutcomeError,
  singularize,
} from '@medplum/core';
import type { AsyncJob, Binary, BulkDataExport, Reference } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { getAuthenticatedContext } from '../context';
import { readAsyncJob } from './operations/utils/asyncjobexecutor';
import type { Repository } from './repo';
import { rewriteAttachments, RewriteMode } from './rewrite';

// Bulk Data API
// https://hl7.org/fhir/uv/bulkdata/STU2/
// https://hl7.org/fhir/uv/bulkdata/STU2/OperationDefinition-group-export.html
// https://hl7.org/fhir/R4/async.html
// https://hl7.org/fhir/smart-app-launch/backend-services.html

export const bulkDataRouter = Router();

async function getExportResource(id: string): Promise<WithId<AsyncJob | BulkDataExport>> {
  const { repo } = getAuthenticatedContext();
  let resource: WithId<AsyncJob | BulkDataExport>;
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
  const id = singularize(req.params.id) ?? '';
  const bulkDataExport = await getExportResource(id);

  if (bulkDataExport.status !== 'cancelled') {
    bulkDataExport.status = 'cancelled';
    const { repo } = getAuthenticatedContext();
    await repo.updateResource(bulkDataExport);
    // Per the Bulk Data IG, DELETE on a completed export signals that the client is done with the files
    await expungeExportFiles(repo, bulkDataExport);
  }

  res.sendStatus(202);
});

const EXPORT_PARAMETER_NAMES = ['output', 'error', 'deleted'] as const;

/**
 * Permanently deletes the files listed in an export's manifest, including their bytes in binary storage.
 * Only Binaries whose `securityContext` is the export are deleted, so a manifest cannot name other Binaries.
 * @param repo - The repository of the caller, who has already updated the export.
 * @param bulkDataExport - The export.
 */
async function expungeExportFiles(repo: Repository, bulkDataExport: WithId<AsyncJob | BulkDataExport>): Promise<void> {
  const references: Reference<Binary>[] = [];
  for (const name of EXPORT_PARAMETER_NAMES) {
    for (const { url } of extractOutputParameters(bulkDataExport, name)) {
      if (url?.startsWith('Binary/')) {
        references.push({ reference: url });
      }
    }
  }
  if (references.length === 0) {
    return;
  }

  const systemRepo = repo.getSystemRepo();
  const exportReference = getReferenceString(bulkDataExport);
  const binaries = await systemRepo.readReferences(references);

  const binaryIds: string[] = [];
  for (const binary of binaries) {
    if (!(binary instanceof Error) && binary.securityContext?.reference === exportReference) {
      binaryIds.push(binary.id);
    }
  }
  if (binaryIds.length > 0) {
    await systemRepo.expungeResources('Binary', binaryIds);
  }
}

function extractOutputParameters(
  input: BulkDataExport | AsyncJob | undefined,
  name: string
): { type?: string; url?: string }[] {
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

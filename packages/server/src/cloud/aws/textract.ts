// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ComprehendMedicalClient, DetectEntitiesV2Command } from '@aws-sdk/client-comprehendmedical';
import type { GetDocumentAnalysisCommandOutput, GetDocumentTextDetectionCommandOutput } from '@aws-sdk/client-textract';
import {
  GetDocumentAnalysisCommand,
  GetDocumentTextDetectionCommand,
  StartDocumentAnalysisCommand,
  StartDocumentTextDetectionCommand,
  TextractClient,
} from '@aws-sdk/client-textract';
import type { Operation } from '@medplum/core';
import {
  AccessPolicyInteraction,
  ContentType,
  allOk,
  badRequest,
  createReference,
  forbidden,
  getReferenceString,
  sleep,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Binary, DocumentReference, Media, Reference, Resource } from '@medplum/fhirtypes';
import { Readable } from 'node:stream';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import type { Repository } from '../../fhir/repo';
import { getLogger } from '../../logger';
import { getBinaryStorage } from '../../storage/loader';
import { S3Storage } from './storage';

export async function awsTextractHandler(req: FhirRequest): Promise<FhirResponse> {
  const { project, repo } = getAuthenticatedContext();
  if (!project.features?.includes('aws-textract')) {
    return [badRequest('AWS Textract not enabled')];
  }

  const storage = getBinaryStorage();
  if (!(storage instanceof S3Storage)) {
    return [badRequest('AWS Textract requires S3 storage')];
  }

  const options = req.body as
    undefined | { comprehend?: boolean; queries?: { text: string; alias?: string; pages?: string[] }[] };
  const queries = options?.queries;
  if (
    queries !== undefined &&
    (!Array.isArray(queries) ||
      queries.length === 0 ||
      queries.length > 30 ||
      queries.some((q) => typeof q?.text !== 'string' || !q.text))
  ) {
    return [badRequest('queries must be an array of 1 to 30 objects, each with a text string')];
  }

  const { resourceType, id } = req.params;

  // Validate that the resource type is supported
  if (resourceType !== 'Media' && resourceType !== 'DocumentReference') {
    return [badRequest(`AWS Textract operation is not supported for resource type: ${resourceType}`)];
  }

  let inputBinary: Binary;
  let subject: any;
  let source: Reference<Media | DocumentReference>;

  if (resourceType === 'Media') {
    const inputMedia = await repo.readResource<Media>('Media', id);
    inputBinary = await repo.readReference<Binary>({ reference: inputMedia.content.url });
    subject = inputMedia.subject;
    source = createReference(inputMedia);
  } else {
    // DocumentReference
    const inputDocRef = await repo.readResource<DocumentReference>('DocumentReference', id);
    if (!inputDocRef.content || inputDocRef.content.length === 0) {
      return [badRequest('DocumentReference has no content attachments')];
    }

    const attachment = inputDocRef.content[0].attachment;
    if (!attachment?.url) {
      return [badRequest('DocumentReference attachment has no URL')];
    }

    inputBinary = await repo.readReference<Binary>({ reference: attachment.url });
    subject = inputDocRef.subject;
    source = createReference(inputDocRef);
  }

  // Linking updates the document, so check update access before running Textract. A caller who can read but
  // not update the document gets a 403 up front instead of a 200 with no link, and no Textract job or outputs.
  const options = req.body as undefined | { comprehend?: boolean; linkResults?: boolean };
  if (
    options?.linkResults === true &&
    resourceType === 'DocumentReference' &&
    !(await repo.canPerformInteractionById(AccessPolicyInteraction.UPDATE, 'DocumentReference', id))
  ) {
    return [forbidden];
  }

  // Output files share the input file's securityContext, or else reference the source resource
  const securityContext = inputBinary.securityContext ?? source;

  const { awsRegion } = getConfig();
  const bucket = storage.bucket;
  const key = storage.getKey(inputBinary);

  const textractClient = new TextractClient({ region: awsRegion });
  const DocumentLocation = { S3Object: { Bucket: bucket, Name: key } };
  const startResponse = queries
    ? await textractClient.send(
        new StartDocumentAnalysisCommand({
          DocumentLocation,
          FeatureTypes: ['QUERIES'],
          QueriesConfig: { Queries: queries.map((q) => ({ Text: q.text, Alias: q.alias, Pages: q.pages })) },
        })
      )
    : await textractClient.send(new StartDocumentTextDetectionCommand({ DocumentLocation }));
  const getResults = (
    NextToken?: string
  ): Promise<GetDocumentAnalysisCommandOutput | GetDocumentTextDetectionCommandOutput> =>
    queries
      ? textractClient.send(new GetDocumentAnalysisCommand({ JobId: startResponse.JobId, NextToken }))
      : textractClient.send(new GetDocumentTextDetectionCommand({ JobId: startResponse.JobId, NextToken }));

  let count = 0;
  let textractResult = undefined;

  try {
    while (!textractResult && count < 120) {
      count++;
      const response = await getResults();
      if (response.JobStatus === 'IN_PROGRESS') {
        await sleep(1000);
        continue;
      }

      // Otherwise, we're done
      textractResult = response;

      // Results may be paginated; follow NextToken to gather all blocks
      let nextToken = response.NextToken;
      while (nextToken) {
        const nextResponse = await getResults(nextToken);
        if (nextResponse.Blocks) {
          (textractResult.Blocks ??= []).push(...nextResponse.Blocks);
        }
        nextToken = nextResponse.NextToken;
      }
      textractResult.NextToken = undefined;
    }
  } catch (err: any) {
    getLogger().error('Error getting text detection:', err);
  }

  const saveOutput = (result: unknown, filename: string): Promise<Media> =>
    createBinaryAndMedia(
      repo,
      JSON.stringify(result, null, 2),
      filename,
      { subject, partOf: [source] },
      securityContext
    );

  const outputs = [await saveOutput(textractResult, 'textract.json')];

  if (options?.comprehend && textractResult?.Blocks) {
    const lines = textractResult.Blocks.filter((b) => b.BlockType === 'LINE').map((b) => b.Text ?? '');
    const text = lines.join('\n');
    const comprehendMedicalClient = new ComprehendMedicalClient({ region: awsRegion });
    const comprehendResult = await comprehendMedicalClient.send(new DetectEntitiesV2Command({ Text: text }));
    outputs.push(await saveOutput(comprehendResult, 'comprehend.json'));
  }

  // Opt-in, and only for a literal true: linking updates the caller's document, which can fire Subscriptions
  // on DocumentReference updates; one that runs $aws-textract again would loop. Skip when Textract did not
  // produce a result.
  const textractSucceeded = !!textractResult && textractResult.JobStatus !== 'FAILED';
  if (options?.linkResults === true && resourceType === 'DocumentReference' && textractSucceeded) {
    // The outputs are already saved, so a failed link should not fail the whole operation
    try {
      await linkOutputsToDocument(repo, id, outputs);
    } catch (err) {
      getLogger().warn('Failed to link Textract outputs to DocumentReference', {
        documentReference: id,
        outputs: outputs.map((media) => getReferenceString(media)),
        error: err,
      });
    }
  }

  return [allOk, textractResult as unknown as Resource];
}

/**
 * Appends the output Media to the source document's `context.related`.
 * The read and the patch run in one transaction, so the patch is built from the current document.
 * If another write to the document commits in between, the transaction fails with a serialization
 * error and `withTransaction` retries it, so a JSON Patch `add` on `context` or `context.related`
 * never replaces entries written concurrently.
 * @param repo - The caller's repository.
 * @param id - The source DocumentReference ID.
 * @param outputs - The output Media to link.
 */
async function linkOutputsToDocument(repo: Repository, id: string, outputs: Media[]): Promise<void> {
  const refs = outputs.map((media) => createReference(media));
  await repo.withTransaction(
    async (txRepo) => {
      const doc = await txRepo.readResource<DocumentReference>('DocumentReference', id);
      let ops: Operation[];
      if (!doc.context) {
        ops = [{ op: 'add', path: '/context', value: { related: refs } }];
      } else if (!doc.context.related) {
        ops = [{ op: 'add', path: '/context/related', value: refs }];
      } else {
        ops = refs.map((ref) => ({ op: 'add', path: '/context/related/-', value: ref }));
      }
      await txRepo.patchResource('DocumentReference', id, ops);
    },
    { resourceTypes: 'DocumentReference', source: 'awsTextract.linkOutputsToDocument' }
  );
}

async function createBinaryAndMedia(
  repo: Repository,
  content: string,
  filename: string,
  mediaProps: Partial<Media>,
  securityContext: Reference
): Promise<Media> {
  const contentType = ContentType.JSON;
  const binary = await repo.createResource<Binary>({
    resourceType: 'Binary',
    contentType,
    securityContext,
  });

  await getBinaryStorage().writeBinary(binary, filename, contentType, Readable.from(content));

  const media = await repo.createResource({
    resourceType: 'Media',
    status: 'completed',
    content: {
      contentType,
      url: getReferenceString(binary),
      title: filename,
    },
    ...mediaProps,
  });

  return media;
}

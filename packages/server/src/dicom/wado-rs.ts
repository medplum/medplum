// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, SearchRequest, WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  accessPolicySupportsInteraction,
  ContentType,
  getReferenceString,
  isString,
  Operator,
  parseSearchRequest,
} from '@medplum/core';
import type { Binary, Bundle, DicomInstance, DicomSeries, DicomStudy, Reference } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { getAuthenticatedContext } from '../context';
import { buildAccessPolicy } from '../fhir/accesspolicy';
import type { Repository } from '../fhir/repo';
import { getLogger } from '../logger';
import { getBinaryStorage } from '../storage/loader';

/**
 * Handles a DICOMweb WADO-RS "Retrieve study metadata" request.
 *
 * Request: GET {s}/studies/{study}/metadata
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4
 *
 * @param req - The HTTP request object, expected to contain the study UID as a path parameter.
 * @param res - The HTTP response object, used to send the metadata of every instance in the study as DICOM JSON.
 */
export async function handleRetrieveStudyMetadata(req: Request, res: Response): Promise<void> {
  const result = await resolveStudy(req.params.studyUid, res);
  if (!result) {
    return;
  }
  const { repo, study } = result;
  await sendMetadata(res, repo, [{ code: 'study', operator: Operator.EQUALS, value: `DicomStudy/${study.id}` }]);
}

/**
 * Handles a DICOMweb WADO-RS "Retrieve series metadata" request.
 *
 * Request: GET {s}/studies/{study}/series/{series}/metadata
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4
 *
 * @param req - The HTTP request object, expected to contain the study UID and series UID as path parameters.
 * @param res - The HTTP response object, used to send back the WADO-RS response with the series metadata in DICOM JSON format.
 */
export async function handleRetrieveSeriesMetadata(req: Request, res: Response): Promise<void> {
  const { studyUid, seriesUid } = req.params;
  const result = await resolveStudySeries(studyUid, seriesUid, res);
  if (!result) {
    return;
  }
  const { repo, series } = result;
  await sendMetadata(res, repo, [{ code: 'series', operator: Operator.EQUALS, value: `DicomSeries/${series.id}` }]);
}

/**
 * Handles a DICOMweb WADO-RS "Retrieve instance metadata" request.
 *
 * Request: GET {s}/studies/{study}/series/{series}/instances/{instance}/metadata
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4
 *
 * @param req - The HTTP request object, expected to contain the study, series and instance UIDs as path parameters.
 * @param res - The HTTP response object, used to send the instance metadata as a one-element DICOM JSON array.
 */
export async function handleRetrieveInstanceMetadata(req: Request, res: Response): Promise<void> {
  const result = await resolveInstance(req.params.studyUid, req.params.seriesUid, req.params.instanceUid, res);
  if (!result) {
    return;
  }
  res
    .status(200)
    .type(ContentType.DICOM_JSON)
    .json([JSON.parse(result.instance.metadata)]);
}

const METADATA_PAGE_SIZE = 250;

/**
 * Streams the stored DICOM JSON metadata of the matching instances as a DICOM JSON array.
 *
 * Instances whose stored metadata is not valid JSON are skipped, so that one bad value cannot make the whole
 * response invalid.
 *
 * @param res - The HTTP response.
 * @param repo - The caller's repository.
 * @param filters - The DicomInstance search filters.
 */
async function sendMetadata(res: Response, repo: Repository, filters: Filter[]): Promise<void> {
  const pages = readMetadataPages(repo, filters);
  // Read the first page before the response starts, so a failed search is still an error response
  const firstPage = await pages.next();

  async function* body(): AsyncGenerator<string> {
    let separator = '[';
    for (let page = firstPage; !page.done; page = await pages.next()) {
      if (page.value.length > 0) {
        yield separator + page.value.join(',');
        separator = ',';
      }
    }
    yield separator === '[' ? '[]' : ']';
  }

  res.status(200).type(ContentType.DICOM_JSON);
  await streamResponse(body(), res, 'Error streaming DICOM metadata');
}

/**
 * Reads the stored metadata strings of the matching instances, one page at a time.
 *
 * Pages are read in `_lastUpdated` order with cursor links. The DICOM worker updates instances, which moves
 * them to a later page, so an instance already read is skipped.
 *
 * @param repo - The caller's repository.
 * @param filters - The DicomInstance search filters.
 * @yields The valid metadata strings of each page.
 */
async function* readMetadataPages(repo: Repository, filters: Filter[]): AsyncGenerator<string[]> {
  const seen = new Set<string>();
  let searchRequest: SearchRequest<DicomInstance> | undefined = {
    resourceType: 'DicomInstance',
    filters,
    sortRules: [{ code: '_lastUpdated' }],
    count: METADATA_PAGE_SIZE,
  };
  while (searchRequest) {
    const bundle: Bundle<DicomInstance> = await repo.search<DicomInstance>(searchRequest);
    const page: string[] = [];
    for (const entry of bundle.entry ?? []) {
      const instance = entry.resource;
      if (!instance?.id || seen.has(instance.id)) {
        continue;
      }
      seen.add(instance.id);
      if (isJson(instance.metadata)) {
        page.push(instance.metadata);
      } else {
        getLogger().warn('Skipping DICOM instance with invalid metadata', { instanceId: instance.id });
      }
    }
    yield page;
    const nextUrl: string | undefined = bundle.link?.find((link) => link.relation === 'next')?.url;
    searchRequest = nextUrl ? parseSearchRequest<DicomInstance>(nextUrl) : undefined;
  }
}

function isJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pipes a response body that is generated after the response has started.
 *
 * @param body - The response body.
 * @param res - The HTTP response.
 * @param errorMessage - The message logged if the body fails.
 */
async function streamResponse(
  body: AsyncIterable<string | Buffer>,
  res: Response,
  errorMessage: string
): Promise<void> {
  try {
    await pipeline(body, res);
  } catch (err) {
    // A client that cancels the download is not a server error
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      getLogger().error(errorMessage, { err });
    }
  }
}

/**
 * Handles a DICOM web WADO-RS "Retrieve frames in an instance" request.
 *
 * Request: GET	{s}/studies/{study}/series/{series}/instances/{instance}/frames/{frames}
 *
 * See: http://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4
 *
 * @param req - The HTTP request object, expected to contain the instance UID and frame number as path parameters.
 * @param res - The HTTP response object, used to send back the WADO-RS response with the requested frame data in multipart/related format.
 */
export async function handleRetrieveInstanceFrame(req: Request, res: Response): Promise<void> {
  const { studyUid, seriesUid, instanceUid, frame } = req.params;
  if (!isString(frame)) {
    res.status(400).json({ error: 'Invalid frame number' });
    return;
  }

  const frameNumber = Number.parseInt(frame, 10);
  if (Number.isNaN(frameNumber) || frameNumber < 1) {
    res.status(400).json({ error: 'Invalid frame number' });
    return;
  }

  const result = await resolveInstance(studyUid, seriesUid, instanceUid, res);
  if (!result) {
    return;
  }
  const { repo, instance } = result;

  if (!instance.pixelData) {
    res.status(404).json({ error: 'Pixel data not found for instance' });
    return;
  }

  if (frameNumber > instance.pixelData.length) {
    res.status(416).json({ error: 'Requested frame number exceeds total frames available' });
    return;
  }

  const [pixelDataBinary] = await readInstanceFiles(repo, [[instance.pixelData[frameNumber - 1], instance]]);
  if (!pixelDataBinary) {
    res.status(404).json({ error: 'Pixel data not found for instance' });
    return;
  }

  try {
    const stream = await getBinaryStorage().readBinary(pixelDataBinary);
    const boundary = `medplum-${Date.now()}`;
    const contentType = pixelDataBinary.contentType || 'application/octet-stream';
    const responseContentType = `multipart/related; type=${contentType}; boundary=${boundary}`;
    const header = Buffer.from(`--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`);
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`);
    const chunks: Buffer[] = [header];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    chunks.push(closing);
    const output = Buffer.concat(chunks);
    res.status(200).contentType(responseContentType).send(output);
  } catch (err) {
    getLogger().error('Error reading pixel data for instance', { instanceId: instance.id, err });
    res.status(500).json({ error: 'Error reading pixel data' });
  }
}

/**
 * Handles a DICOMweb WADO-RS "Retrieve Study" request.
 *
 * Request: GET {s}/studies/{study}
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.4
 *
 * @param req - The HTTP request object, expected to contain the study UID as a path parameter.
 * @param res - The HTTP response object, used to stream the stored instances as multipart/related.
 */
export async function handleRetrieveStudy(req: Request, res: Response): Promise<void> {
  const result = await resolveStudy(req.params.studyUid, res);
  if (!result) {
    return;
  }
  const { repo, study } = result;
  await sendInstances(req, res, repo, [{ code: 'study', operator: Operator.EQUALS, value: `DicomStudy/${study.id}` }]);
}

/**
 * Handles a DICOMweb WADO-RS "Retrieve Series" request.
 *
 * Request: GET {s}/studies/{study}/series/{series}
 *
 * @param req - The HTTP request object, expected to contain the study and series UIDs as path parameters.
 * @param res - The HTTP response object, used to stream the stored instances as multipart/related.
 */
export async function handleRetrieveSeries(req: Request, res: Response): Promise<void> {
  const result = await resolveStudySeries(req.params.studyUid, req.params.seriesUid, res);
  if (!result) {
    return;
  }
  const { repo, series } = result;
  await sendInstances(req, res, repo, [
    { code: 'series', operator: Operator.EQUALS, value: `DicomSeries/${series.id}` },
  ]);
}

/**
 * Handles a DICOMweb WADO-RS "Retrieve Instance" request.
 *
 * Request: GET {s}/studies/{study}/series/{series}/instances/{instance}
 *
 * @param req - The HTTP request object, expected to contain the study, series and instance UIDs as path parameters.
 * @param res - The HTTP response object, used to stream the stored instance as multipart/related.
 */
export async function handleRetrieveInstance(req: Request, res: Response): Promise<void> {
  const { instanceUid } = req.params;
  if (!isString(instanceUid)) {
    res.status(400).json({ error: 'Invalid instance UID' });
    return;
  }
  const result = await resolveStudySeries(req.params.studyUid, req.params.seriesUid, res);
  if (!result) {
    return;
  }
  const { repo, series } = result;
  await sendInstances(req, res, repo, [
    { code: 'series', operator: Operator.EQUALS, value: `DicomSeries/${series.id}` },
    { code: 'sop-instance-uid', operator: Operator.EXACT, value: instanceUid },
  ]);
}

const EXPLICIT_VR_LITTLE_ENDIAN = '1.2.840.10008.1.2.1';

/** Implicit VR Little Endian and Explicit VR Big Endian "shall not be used" on DICOMweb (PS3.18 8.7.3.4). */
const NON_DICOMWEB_TRANSFER_SYNTAXES = new Set(['1.2.840.10008.1.2', '1.2.840.10008.1.2.2']);

/**
 * Streams the original stored files of the matching instances as a WADO-RS multipart/related response.
 *
 * Files are served as stored, without transcoding, so an instance is only returned if its stored
 * transfer syntax is known, allowed on DICOMweb, and acceptable to the client. If any instance is not,
 * the whole request fails with 406.
 *
 * @param req - The HTTP request, whose Accept header selects the acceptable transfer syntaxes.
 * @param res - The HTTP response.
 * @param repo - The caller's repository.
 * @param filters - The DicomInstance search filters.
 */
async function sendInstances(req: Request, res: Response, repo: Repository, filters: Filter[]): Promise<void> {
  const accepted = parseAcceptedTransferSyntaxes(req.headers.accept);
  if (!accepted) {
    res.status(406).json({ error: 'Only multipart/related; type="application/dicom" is supported' });
    return;
  }

  // Keyed by ID, because an instance updated mid-read moves to a later page and is read again
  const instancesById = new Map<string, WithId<DicomInstance>>();
  await repo.processAllResources<DicomInstance>(
    { resourceType: 'DicomInstance', filters, sortRules: [{ code: '_lastUpdated' }], count: 1000 },
    async (instance) => {
      instancesById.set(instance.id, instance);
    }
  );
  const instances = Array.from(instancesById.values());
  if (instances.length === 0) {
    res.status(404).json({ error: 'Instance not found' });
    return;
  }

  // Checked before the response starts, because a 406 cannot be sent once the first part is written
  for (const { transferSyntaxUid } of instances) {
    if (
      !transferSyntaxUid ||
      NON_DICOMWEB_TRANSFER_SYNTAXES.has(transferSyntaxUid) ||
      (accepted !== '*' && !accepted.has(transferSyntaxUid))
    ) {
      res.status(406).json({ error: 'Instance not available in an acceptable transfer syntax' });
      return;
    }
  }

  const binaries = await readInstanceFiles(
    repo,
    instances.map((instance) => [instance.raw, instance])
  );
  if (binaries.some((binary) => binary === undefined)) {
    res.status(404).json({ error: 'Instance file not found' });
    return;
  }

  const boundary = `medplum-${randomUUID()}`;
  res.status(200);
  res.setHeader('Content-Type', `multipart/related; type="application/dicom"; boundary=${boundary}`);
  async function* multipartBody(): AsyncGenerator<Buffer> {
    for (let i = 0; i < instances.length; i++) {
      const partType = `application/dicom; transfer-syntax=${instances[i].transferSyntaxUid}`;
      yield Buffer.from(`--${boundary}\r\nContent-Type: ${partType}\r\n\r\n`);
      yield* await getBinaryStorage().readBinary(binaries[i] as Binary);
      yield Buffer.from('\r\n');
    }
    yield Buffer.from(`--${boundary}--\r\n`);
  }

  await streamResponse(multipartBody(), res, 'Error streaming DICOM instances');
}

/**
 * Reads stored files of DICOM instances: their `raw` files or pixel data frames.
 *
 * SMART Imaging Access defines `ImagingStudy` read as covering retrieval of the study's content. A SMART scope
 * on `ImagingStudy` therefore restores `Binary` read when the caller's access policy grants it before scopes
 * narrow it: the files are read as the caller, with `Binary` read added to its effective access policy. Then
 * only files whose `securityContext` is their instance are served, as STOW-RS and the DICOM worker set it, so
 * an instance cannot serve another file by referencing it.
 * See: https://build.fhir.org/ig/argonautproject/smart-imaging/en/specification.html
 *
 * @param repo - The caller's repository.
 * @param files - Each file reference, with the instance it belongs to, as read by the caller.
 * @returns Each file, or undefined if it cannot be served.
 */
async function readInstanceFiles(
  repo: Repository,
  files: [Reference<Binary>, WithId<DicomInstance>][]
): Promise<(WithId<Binary> | undefined)[]> {
  const accessPolicy = repo.effectiveAccessPolicy();
  const { authState } = getAuthenticatedContext();
  const viaImagingStudy =
    !!accessPolicy &&
    repo.supportsInteraction(AccessPolicyInteraction.READ, 'ImagingStudy') &&
    !repo.supportsInteraction(AccessPolicyInteraction.READ, 'Binary') &&
    accessPolicySupportsInteraction(
      await buildAccessPolicy(authState.onBehalfOfMembership ?? authState.membership),
      AccessPolicyInteraction.READ,
      'Binary'
    );
  const fileRepo = viaImagingStudy
    ? repo.withOverrideConfig({
        accessPolicy: {
          ...accessPolicy,
          resource: [
            ...(accessPolicy.resource ?? []),
            { resourceType: 'Binary', interaction: [AccessPolicyInteraction.READ] },
          ],
        },
      })
    : repo;
  const results = await fileRepo.readReferences<Binary>(files.map(([reference]) => reference));
  return results.map((file, i) =>
    file instanceof Error || (viaImagingStudy && file.securityContext?.reference !== getReferenceString(files[i][1]))
      ? undefined
      : file
  );
}

/**
 * Parses the transfer syntaxes a WADO-RS client accepts for native DICOM instances.
 *
 * Each `multipart/related; type="application/dicom"` media range names at most one transfer
 * syntax, defaulting to Explicit VR Little Endian. A missing Accept header, or
 * a wildcard media range, is treated as a request for the default.
 *
 * @param accept - The Accept header.
 * @returns '*' for any transfer syntax, the set of acceptable UIDs, or undefined if none is acceptable.
 */
function parseAcceptedTransferSyntaxes(accept: string | undefined): '*' | Set<string> | undefined {
  if (!accept) {
    return new Set([EXPLICIT_VR_LITTLE_ENDIAN]);
  }
  const result = new Set<string>();
  for (const range of splitOutsideQuotes(accept, ',')) {
    const [mediaType, ...paramParts] = splitOutsideQuotes(range, ';');
    const params = new Map<string, string>();
    for (const part of paramParts) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        params.set(
          part.slice(0, eq).trim().toLowerCase(),
          part
            .slice(eq + 1)
            .trim()
            .replace(/^"(.*)"$/, '$1')
        );
      }
    }
    if (params.get('q') !== undefined && Number(params.get('q')) === 0) {
      continue;
    }
    const type = mediaType.trim().toLowerCase();
    if (type === '*/*' || type === 'multipart/*') {
      result.add(EXPLICIT_VR_LITTLE_ENDIAN);
    } else if (
      type === 'multipart/related' &&
      (params.get('type') ?? 'application/dicom').toLowerCase() === 'application/dicom'
    ) {
      const transferSyntax = params.get('transfer-syntax') ?? EXPLICIT_VR_LITTLE_ENDIAN;
      if (transferSyntax === '*') {
        return '*';
      }
      result.add(transferSyntax);
    }
  }
  return result.size > 0 ? result : undefined;
}

function splitOutsideQuotes(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const c of value) {
    if (c === '"') {
      quoted = !quoted;
    }
    if (c === separator && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts;
}

interface StudyResult {
  readonly repo: Repository;
  readonly study: DicomStudy;
}

async function resolveStudy(studyUid: unknown, res: Response): Promise<StudyResult | undefined> {
  if (!isString(studyUid)) {
    res.status(400).json({ error: 'Invalid study UID' });
    return undefined;
  }

  const { repo } = getAuthenticatedContext();
  const study = await repo.searchOne<DicomStudy>({
    resourceType: 'DicomStudy',
    filters: [{ code: 'study-instance-uid', operator: Operator.EXACT, value: studyUid }],
  });

  if (!study) {
    res.status(404).json({ error: 'Study not found' });
    return undefined;
  }

  return { repo, study };
}

interface StudySeriesResult {
  readonly repo: Repository;
  readonly series: DicomSeries;
}

async function resolveStudySeries(
  studyUid: unknown,
  seriesUid: unknown,
  res: Response
): Promise<StudySeriesResult | undefined> {
  if (!isString(studyUid)) {
    res.status(400).json({ error: 'Invalid study UID' });
    return undefined;
  }

  if (!isString(seriesUid)) {
    res.status(400).json({ error: 'Invalid series UID' });
    return undefined;
  }

  const result = await resolveStudy(studyUid, res);
  if (!result) {
    return undefined;
  }
  const { repo, study } = result;

  const series = await repo.searchOne<DicomSeries>({
    resourceType: 'DicomSeries',
    filters: [
      { code: 'study', operator: Operator.EQUALS, value: `DicomStudy/${study.id}` },
      { code: 'series-instance-uid', operator: Operator.EXACT, value: seriesUid },
    ],
  });

  if (!series) {
    res.status(404).json({ error: 'Series not found' });
    return undefined;
  }

  return { repo, series };
}

interface InstanceResult {
  readonly repo: Repository;
  readonly instance: WithId<DicomInstance>;
}

async function resolveInstance(
  studyUid: unknown,
  seriesUid: unknown,
  instanceUid: unknown,
  res: Response
): Promise<InstanceResult | undefined> {
  if (!isString(instanceUid)) {
    res.status(400).json({ error: 'Invalid instance UID' });
    return undefined;
  }

  const result = await resolveStudySeries(studyUid, seriesUid, res);
  if (!result) {
    return undefined;
  }
  const { repo, series } = result;

  const instance = await repo.searchOne<DicomInstance>({
    resourceType: 'DicomInstance',
    filters: [
      { code: 'series', operator: Operator.EQUALS, value: `DicomSeries/${series.id}` },
      { code: 'sop-instance-uid', operator: Operator.EXACT, value: instanceUid },
    ],
  });

  if (!instance) {
    res.status(404).json({ error: 'Instance not found' });
    return undefined;
  }

  return { repo, instance };
}

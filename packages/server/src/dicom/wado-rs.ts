// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, WithId } from '@medplum/core';
import { ContentType, isString, Operator } from '@medplum/core';
import type { Binary, DicomInstance, DicomSeries, DicomStudy } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { getAuthenticatedContext } from '../context';
import type { Repository } from '../fhir/repo';
import { getLogger } from '../logger';
import { getBinaryStorage } from '../storage/loader';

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
  const instances = await repo.searchResources<DicomInstance>({
    resourceType: 'DicomInstance',
    filters: [{ code: 'series', operator: Operator.EQUALS, value: `DicomSeries/${series.id}` }],
    // Use the server max page size. A CT/MR series commonly has hundreds of instances;
    // the default page size of 20 would silently truncate the series in the viewer.
    count: 1000,
  });
  res
    .status(200)
    .type(ContentType.DICOM_JSON)
    .json(instances.map((instance) => JSON.parse(instance.metadata)));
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
  if (!isString(instanceUid)) {
    res.status(400).json({ error: 'Invalid instance UID' });
    return;
  }

  if (!isString(frame)) {
    res.status(400).json({ error: 'Invalid frame number' });
    return;
  }

  const frameNumber = Number.parseInt(frame, 10);
  if (Number.isNaN(frameNumber) || frameNumber < 1) {
    res.status(400).json({ error: 'Invalid frame number' });
    return;
  }

  const result = await resolveStudySeries(studyUid, seriesUid, res);
  if (!result) {
    return;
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
    return;
  }

  if (!instance.pixelData) {
    res.status(404).json({ error: 'Pixel data not found for instance' });
    return;
  }

  if (frameNumber > instance.pixelData.length) {
    res.status(416).json({ error: 'Requested frame number exceeds total frames available' });
    return;
  }

  try {
    const pixelDataBinary = await repo.readReference<Binary>(instance.pixelData[frameNumber - 1]);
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

/**
 * Streams the original stored files of the matching instances as a WADO-RS multipart/related response.
 *
 * Files are served as stored, without transcoding, so an instance is only returned if its stored
 * transfer syntax is acceptable to the client. If any instance is not, the whole request fails with 406.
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

  const instances: WithId<DicomInstance>[] = [];
  await repo.processAllResources<DicomInstance>(
    { resourceType: 'DicomInstance', filters, count: 1000 },
    async (instance) => {
      instances.push(instance);
    }
  );
  if (instances.length === 0) {
    res.status(404).json({ error: 'Instance not found' });
    return;
  }

  const binaries = await repo.readReferences<Binary>(instances.map((instance) => instance.raw));
  if (binaries.some((binary) => binary instanceof Error)) {
    res.status(404).json({ error: 'Instance file not found' });
    return;
  }

  // With a specific list of transfer syntaxes, every instance has to be checked before the response
  // starts, because a 406 cannot be sent once the first part is written. Instances stored before
  // DicomInstance.transferSyntaxUid was recorded are checked by reading the start of their file.
  if (accepted !== '*') {
    for (let i = 0; i < instances.length; i++) {
      let transferSyntaxUid = instances[i].transferSyntaxUid;
      if (!transferSyntaxUid) {
        const file = await openDicomFile(binaries[i] as Binary);
        file.close();
        transferSyntaxUid = file.transferSyntaxUid;
      }
      if (!transferSyntaxUid || !accepted.has(transferSyntaxUid)) {
        res.status(406).json({ error: `Instance not available in an acceptable transfer syntax` });
        return;
      }
    }
  }

  const boundary = `medplum-${randomUUID()}`;
  res.status(200);
  res.setHeader('Content-Type', `multipart/related; type="application/dicom"; boundary=${boundary}`);
  try {
    for (let i = 0; i < instances.length; i++) {
      const file = await openDicomFile(binaries[i] as Binary);
      try {
        const transferSyntaxUid = instances[i].transferSyntaxUid ?? file.transferSyntaxUid;
        const partType = transferSyntaxUid
          ? `application/dicom; transfer-syntax=${transferSyntaxUid}`
          : 'application/dicom';
        await writeResponse(res, Buffer.from(`--${boundary}\r\nContent-Type: ${partType}\r\n\r\n`));
        await writeResponse(res, file.head);
        for await (const chunk of file.rest) {
          await writeResponse(res, chunk);
        }
        await writeResponse(res, Buffer.from('\r\n'));
      } finally {
        file.close();
      }
    }
    await writeResponse(res, Buffer.from(`--${boundary}--\r\n`));
    res.end();
  } catch (err) {
    getLogger().error('Error streaming DICOM instances', { err });
    res.destroy(err as Error);
  }
}

async function writeResponse(res: Response, chunk: Buffer): Promise<void> {
  if (res.destroyed) {
    throw new Error('Client disconnected');
  }
  if (!res.write(chunk)) {
    await Promise.race([once(res, 'drain'), once(res, 'close')]);
  }
}

interface OpenDicomFile {
  /** The transfer syntax from the file meta information, or undefined if the file has none. */
  readonly transferSyntaxUid: string | undefined;
  /** The bytes already read to find the transfer syntax. */
  readonly head: Buffer;
  /** The rest of the file. */
  readonly rest: AsyncIterable<Buffer>;
  readonly close: () => void;
}

/**
 * Opens a stored DICOM file and reads just enough of it to find its transfer syntax.
 *
 * DicomInstance.metadata omits the file meta information group (0002), so the transfer syntax is
 * only available from the file itself.
 *
 * @param binary - The stored DICOM file.
 * @returns The transfer syntax, the bytes read so far, and the rest of the file.
 */
async function openDicomFile(binary: Binary): Promise<OpenDicomFile> {
  const stream = await getBinaryStorage().readBinary(binary);
  const iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let head = Buffer.alloc(0);
  let transferSyntaxUid = readTransferSyntaxUid(head);
  while (transferSyntaxUid === null && head.length < MAX_FILE_META_BYTES) {
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    head = Buffer.concat([head, Buffer.from(next.value)]);
    transferSyntaxUid = readTransferSyntaxUid(head);
  }
  return {
    transferSyntaxUid: transferSyntaxUid ?? undefined,
    head,
    rest: { [Symbol.asyncIterator]: () => iterator },
    close: () => stream.destroy(),
  };
}

const MAX_FILE_META_BYTES = 64 * 1024;

// Explicit VR elements with a 4 byte length, after 2 reserved bytes (PS3.5 7.1.2)
const LONG_LENGTH_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);

/**
 * Reads the Transfer Syntax UID (0002,0010) from the start of a DICOM PS3.10 file.
 *
 * The file meta information is always Explicit VR Little Endian, after a 128 byte preamble and "DICM".
 *
 * @param buffer - The start of the file.
 * @returns The transfer syntax; undefined if the file has none; null if more bytes are needed.
 */
export function readTransferSyntaxUid(buffer: Buffer): string | undefined | null {
  if (buffer.length < 132) {
    return null;
  }
  if (buffer.toString('latin1', 128, 132) !== 'DICM') {
    return undefined;
  }
  let offset = 132;
  for (;;) {
    if (buffer.length < offset + 12) {
      return null;
    }
    const group = buffer.readUInt16LE(offset);
    const element = buffer.readUInt16LE(offset + 2);
    if (group !== 0x0002 || element > 0x0010) {
      return undefined;
    }
    const vr = buffer.toString('latin1', offset + 4, offset + 6);
    const longLength = LONG_LENGTH_VRS.has(vr);
    const length = longLength ? buffer.readUInt32LE(offset + 8) : buffer.readUInt16LE(offset + 6);
    const valueOffset = offset + (longLength ? 12 : 8);
    if (element === 0x0010) {
      if (buffer.length < valueOffset + length) {
        return null;
      }
      return buffer.toString('latin1', valueOffset, valueOffset + length).replace(/[\0 ]+$/, '');
    }
    offset = valueOffset + length;
  }
}

/**
 * Parses the transfer syntaxes a WADO-RS client accepts for native DICOM instances.
 *
 * Each `multipart/related; type="application/dicom"` media range names at most one transfer
 * syntax, defaulting to Explicit VR Little Endian (PS3.18 8.7.3.5). A missing Accept header, or
 * a wildcard media range, is treated as a request for the default.
 *
 * @param accept - The Accept header.
 * @returns '*' for any transfer syntax, the set of acceptable UIDs, or undefined if none is acceptable.
 */
export function parseAcceptedTransferSyntaxes(accept: string | undefined): '*' | Set<string> | undefined {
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
    } else if (type === 'multipart/related' && (params.get('type') ?? 'application/dicom') === 'application/dicom') {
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

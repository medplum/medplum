// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter } from '@medplum/core';
import { ContentType, isString, Operator } from '@medplum/core';
import type { DicomSeries, DicomStudy } from '@medplum/fhirtypes';
import dcmjs from 'dcmjs';
import type { Request, Response } from 'express';
import { getAuthenticatedContext } from '../context';
import { medplumSeriesToDcmjsSeries, medplumStudyToDcmjsStudy, parseQueryInt } from './utils';

const { data } = dcmjs;
const { DicomMetaDictionary } = data;

/**
 * How a QIDO-RS matching key is matched.
 * - `uid`: UID list matching, values separated by `\` or `,`
 * - `string`: single value matching, or wildcard matching as `x*` or `*x*`
 * - `token`: any of the `\` or `,` separated codes
 * - `date`: single value or range matching on a DICOM date
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part04.html#sect_C.2.2.2
 */
type QidoMatchKind = 'uid' | 'string' | 'token' | 'date';

interface QidoMatchKey {
  readonly keyword: string;
  readonly tag: string;
  readonly code: string;
  readonly kind: QidoMatchKind;
}

const studyMatchKeys: QidoMatchKey[] = [
  { keyword: 'StudyInstanceUID', tag: '0020000D', code: 'study-instance-uid', kind: 'uid' },
  { keyword: 'PatientID', tag: '00100020', code: 'patient-id', kind: 'string' },
  { keyword: 'AccessionNumber', tag: '00080050', code: 'accession-number', kind: 'string' },
  { keyword: 'StudyID', tag: '00200010', code: 'study-id', kind: 'string' },
  { keyword: 'PatientName', tag: '00100010', code: 'patient-name', kind: 'string' },
  { keyword: 'ReferringPhysicianName', tag: '00080090', code: 'referring-physicians-name', kind: 'string' },
  { keyword: 'ModalitiesInStudy', tag: '00080061', code: 'modalities', kind: 'token' },
  { keyword: 'StudyDate', tag: '00080020', code: 'study-date', kind: 'date' },
];

const seriesMatchKeys: QidoMatchKey[] = [
  { keyword: 'SeriesInstanceUID', tag: '0020000E', code: 'series-instance-uid', kind: 'uid' },
  { keyword: 'SeriesNumber', tag: '00200011', code: 'series-number', kind: 'string' },
];

/** Query parameters that are not attribute matching, or that every response already satisfies. */
const nonMatchingParameters = new Set(['limit', 'offset', 'includefield']);

class QidoQueryError extends Error {}

interface QidoFilters {
  readonly filters: Filter[];
  readonly ignored: string[];
}

/**
 * Escapes a literal value for a search filter, where `,` separates alternatives and `\` escapes.
 * @param value - The literal value.
 * @returns The escaped value.
 */
function escapeSearchValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll(',', '\\,');
}

function splitMultipleValues(value: string): string[] {
  return value.split(/[\\,]/).filter(Boolean);
}

const dicomDateFormat = /^(\d{4})(\d{2})(\d{2})$/;

function dicomDateToFhirDate(value: string): string {
  const match = dicomDateFormat.exec(value);
  if (!match) {
    throw new QidoQueryError(`Invalid date: ${value}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // setUTCFullYear, unlike Date.UTC, does not map years 0-99 to 1900-1999
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new QidoQueryError(`Invalid date: ${value}`);
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Builds the filters for single value or wildcard matching on a string attribute.
 * `x*` is a prefix and `*x*` a substring, as OHIF sends; other wildcard positions have no search operator.
 * @param code - The search parameter code.
 * @param value - The query value.
 * @returns The filters, or undefined if the value cannot be matched.
 */
function buildStringMatchFilters(code: string, value: string): Filter[] | undefined {
  let operator: Operator = Operator.EXACT;
  let literal = value;
  if (value.length > 2 && value.startsWith('*') && value.endsWith('*')) {
    operator = Operator.CONTAINS;
    literal = value.slice(1, -1);
  } else if (value.endsWith('*')) {
    operator = Operator.STARTS_WITH;
    literal = value.slice(0, -1);
  }
  if (/[*?]/.test(literal)) {
    return undefined;
  }
  return [{ code, operator, value: escapeSearchValue(literal) }];
}

/**
 * Builds the filters for one matching key value.
 * @param key - The matching key.
 * @param value - The query value; empty and `*` values match everything.
 * @returns The filters, or undefined if the value cannot be matched.
 */
function buildMatchFilters(key: QidoMatchKey, value: string): Filter[] | undefined {
  if (value === '' || /^\*+$/.test(value)) {
    return [];
  }
  switch (key.kind) {
    case 'uid':
    case 'token': {
      const values = splitMultipleValues(value);
      if (values.length === 0) {
        return [];
      }
      return [
        { code: key.code, operator: key.kind === 'uid' ? Operator.EXACT : Operator.EQUALS, value: values.join(',') },
      ];
    }
    case 'date': {
      const range = value.split('-');
      if (range.length === 1) {
        return [{ code: key.code, operator: Operator.EQUALS, value: dicomDateToFhirDate(value) }];
      }
      if (range.length !== 2 || (!range[0] && !range[1])) {
        throw new QidoQueryError(`Invalid date range: ${value}`);
      }
      const filters: Filter[] = [];
      if (range[0]) {
        filters.push({
          code: key.code,
          operator: Operator.GREATER_THAN_OR_EQUALS,
          value: dicomDateToFhirDate(range[0]),
        });
      }
      if (range[1]) {
        filters.push({ code: key.code, operator: Operator.LESS_THAN_OR_EQUALS, value: dicomDateToFhirDate(range[1]) });
      }
      return filters;
    }
    case 'string':
      return buildStringMatchFilters(key.code, value);
    default:
      return undefined;
  }
}

/**
 * Converts QIDO-RS matching query parameters to search filters.
 * Matching keys are identified by keyword or by tag. Unsupported keys are ignored, as the standard
 * requires, and reported. Every value of a repeated key must match.
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_8.3.4
 * @param query - The request query parameters.
 * @param matchKeys - The supported matching keys.
 * @returns The filters and the ignored parameters.
 */
function parseQidoFilters(query: Request['query'], matchKeys: QidoMatchKey[]): QidoFilters {
  const filters: Filter[] = [];
  const ignored: string[] = [];
  for (const [name, raw] of Object.entries(query)) {
    if (nonMatchingParameters.has(name)) {
      continue;
    }
    if (name === 'fuzzymatching') {
      if (raw === 'true') {
        ignored.push(name);
      }
      continue;
    }
    const key = matchKeys.find((k) => k.keyword === name || k.tag === name.toUpperCase());
    const values = Array.isArray(raw) ? raw : [raw];
    const keyFilters = key && values.every(isString) ? values.map((v) => buildMatchFilters(key, v)) : undefined;
    if (!keyFilters || keyFilters.some((f) => f === undefined)) {
      ignored.push(name);
      continue;
    }
    filters.push(...(keyFilters as Filter[][]).flat());
  }
  return { filters, ignored };
}

/**
 * Parses the QIDO-RS filters for a request, or sends a 400 response if the query is invalid.
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 * @param matchKeys - The supported matching keys.
 * @returns The filters, or undefined if a response was sent.
 */
function getQidoFilters(req: Request, res: Response, matchKeys: QidoMatchKey[]): Filter[] | undefined {
  let result: QidoFilters;
  try {
    result = parseQidoFilters(req.query, matchKeys);
  } catch (err) {
    if (err instanceof QidoQueryError) {
      res.status(400).json({ error: err.message });
      return undefined;
    }
    throw err;
  }
  if (result.ignored.length > 0) {
    // Parameter names come from the client; keep only characters that are safe in a quoted header value
    const names = result.ignored.map((name) => name.replaceAll(/[^\w.-]/g, '?')).join(', ');
    res.setHeader('Warning', `299 - "The following query parameters were not applied: ${names}"`);
  }
  return result.filters;
}

/**
 * Handles a DICOMweb QIDO-RS "Query based on ID for DICOM Objects" request for the /studies endpoint.
 *
 * Request: GET {s}/studies?...
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.6
 *
 * @param req - The HTTP request object, expected to contain query parameters for filtering DICOM studies.
 * @param res - The HTTP response object, used to send back the QIDO-RS response with matching DICOM studies.
 */
export async function handleSearchStudies(req: Request, res: Response): Promise<void> {
  const filters = getQidoFilters(req, res, studyMatchKeys);
  if (!filters) {
    return;
  }
  const { repo } = getAuthenticatedContext();
  const studies = await repo.searchResources<DicomStudy>({
    resourceType: 'DicomStudy',
    filters,
    count: parseQueryInt(req.query.limit),
    offset: parseQueryInt(req.query.offset),
  });
  res
    .status(200)
    .type(ContentType.DICOM_JSON)
    .json(studies.map((study) => DicomMetaDictionary.denaturalizeDataset(medplumStudyToDcmjsStudy(study))));
}

/**
 * Handles a DICOMweb QIDO-RS "Query based on ID for DICOM Objects" request for the /studies/{studyUid}/series endpoint.
 *
 * Request: GET {s}/studies/{studyUid}/series?...
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/html/part18.html#sect_10.6
 *
 * @param req - The HTTP request object, expected to contain the study UID as a path parameter.
 * @param res - The HTTP response object, used to send back the QIDO-RS response with matching DICOM series.
 */
export async function handleSearchSeries(req: Request, res: Response): Promise<void> {
  const { studyUid } = req.params;
  if (!isString(studyUid)) {
    res.status(400).json({ error: 'Invalid study UID' });
    return;
  }
  const filters = getQidoFilters(req, res, seriesMatchKeys);
  if (!filters) {
    return;
  }

  const { repo } = getAuthenticatedContext();
  const study = await repo.searchOne<DicomStudy>({
    resourceType: 'DicomStudy',
    filters: [{ code: 'study-instance-uid', operator: Operator.EXACT, value: studyUid }],
  });

  if (!study) {
    res.status(404).json({ error: 'Study not found' });
    return;
  }

  const seriesList = await repo.searchResources<DicomSeries>({
    resourceType: 'DicomSeries',
    filters: [{ code: 'study', operator: Operator.EQUALS, value: `DicomStudy/${study.id}` }, ...filters],
    count: parseQueryInt(req.query.limit),
    offset: parseQueryInt(req.query.offset),
  });

  res
    .status(200)
    .type(ContentType.DICOM_JSON)
    .json(
      seriesList.map((series) => DicomMetaDictionary.denaturalizeDataset(medplumSeriesToDcmjsSeries(study, series)))
    );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SearchRequest, WithId } from '@medplum/core';
import {
  accepted,
  AccessPolicyInteraction,
  arrayify,
  badRequest,
  concatUrls,
  getReferenceString,
  getResourceTypes,
  isString,
  OperationOutcomeError,
  Operator,
  parseSearchRequest,
  projectAdminResourceTypes,
  protectedResourceTypes,
  singularize,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { BundleEntry, Project, Resource, ResourceType } from '@medplum/fhirtypes';
import { getConfig } from '../../config/loader';
import { getAuthenticatedContext } from '../../context';
import { queueBulkExport } from '../../workers/bulk-export';
import { getPatientCompartmentParams, getPatientResourceTypes } from '../patient';
import type { Repository } from '../repo';
import { getSelectQueryForSearch } from '../search';
import { makeOperationDefinition } from './definitions';
import { BulkExporter } from './utils/bulkexporter';
import { parseInputParameters } from './utils/parameters';

const operation = makeOperationDefinition(
  { scope: 'system' },
  {
    name: 'export',
    code: 'export',
    parameter: [
      { use: 'in', name: '_since', type: 'instant', min: 0, max: '1' },
      { use: 'in', name: '_type', type: 'string', min: 0, max: '*' },
      { use: 'in', name: '_typeFilter', type: 'string', min: 0, max: '*' },
    ],
  }
);

interface ExportInput {
  _since?: string;
  _type?: string | string[];
  _typeFilter?: string | string[];
}

export interface ExportParameters {
  since?: string;
  types?: string[];
  typeFilters?: string[];
}

/**
 * Handles a bulk export request.
 *
 * Endpoint
 *   [fhir base]/$export
 *
 * See: https://hl7.org/fhir/uv/bulkdata/export.html
 * See: https://hl7.org/fhir/R4/async.html
 * @param req - The FHIR request.
 * @returns The FHIR response.
 */
export async function bulkExportHandler(req: FhirRequest): Promise<FhirResponse> {
  return startExport(req, 'System');
}

/**
 * Handles a Patient export request.
 *
 * Endpoint
 *   [fhir base]/Patient/$export
 *
 * See: https://hl7.org/fhir/uv/bulkdata/export.html#endpoint---all-patients
 * See: https://hl7.org/fhir/R4/async.html
 * @param req - The FHIR request.
 * @returns The FHIR response.
 */
export async function patientExportHandler(req: FhirRequest): Promise<FhirResponse> {
  return startExport(req, 'Patient');
}

async function startExport(req: FhirRequest, exportType: 'System' | 'Patient'): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  const { baseUrl } = getConfig();
  const { since, types, typeFilters } = parseExportParameters(req);
  const typeFilterSearches = parseTypeFilters(ctx.repo, typeFilters);
  const includeDeleted = !!since && ctx.membership.admin === true && !hasRestrictiveAccessPolicy(ctx.repo);

  const exporter = new BulkExporter(ctx.repo);
  const bulkDataExport = await exporter.start(concatUrls(baseUrl, 'fhir/R4' + req.pathname));

  await queueBulkExport(bulkDataExport, {
    exportLevel: exportType,
    types,
    since,
    typeFilters: typeFilterSearches,
    includeDeleted,
  });

  return [accepted(`${baseUrl}fhir/R4/bulkdata/export/${bulkDataExport.id}`)];
}

/**
 * Parses bulk export parameters from the query string and, for POST requests, a Parameters body.
 * Body values take precedence over query string values for each parameter.
 * @param req - The FHIR request.
 * @returns The parsed export parameters.
 */
export function parseExportParameters(req: FhirRequest): ExportParameters {
  const body = req.method === 'POST' ? parseInputParameters<ExportInput>(operation, req) : {};
  // parseInputParameters returns [] for an omitted repeating parameter
  const types = body._type?.length ? arrayify(body._type) : arrayify(req.query._type);
  const typeFilters = body._typeFilter?.length ? arrayify(body._typeFilter) : arrayify(req.query._typeFilter);
  // A non-string value[x] in the body parses as undefined
  if ((types && !types.every(isString)) || (typeFilters && !typeFilters.every(isString))) {
    throw new OperationOutcomeError(
      badRequest('_type and _typeFilter values must be strings', ['_type', '_typeFilter'])
    );
  }
  return {
    since: body._since ?? singularize(req.query._since),
    // The IG requires repeated _type parameters, but comma-delimited values are kept for compatibility
    types: types?.flatMap((type) => type.split(',')),
    typeFilters,
  };
}

/**
 * The Bulk Data IG recommends rejecting unsupported _typeFilter requests rather than exporting unfiltered data.
 * @param typeFilters - The requested _typeFilter values.
 */
export function assertNoTypeFilters(typeFilters: string[] | undefined): void {
  if (typeFilters?.length) {
    throw new OperationOutcomeError(badRequest('_typeFilter is not supported', '_typeFilter'));
  }
}

/**
 * Parses and validates _typeFilter values before an export job starts.
 * @param repo - The repository used to validate each search.
 * @param typeFilters - The requested _typeFilter values.
 * @returns One search request per _typeFilter value.
 */
function parseTypeFilters(repo: Repository, typeFilters: string[] | undefined): SearchRequest[] | undefined {
  return typeFilters?.map((typeFilter) => {
    // parseSearchRequest throws a plain Error for an empty string
    const search = typeFilter ? parseSearchRequest(typeFilter) : undefined;
    // Reject paths such as Patient/123/Observation, which would otherwise parse as a plain Observation search.
    // Only search criteria are allowed, so also reject result controls such as _sort, _count, and _include.
    if (
      search?.resourceType !== typeFilter.split('?')[0] ||
      Object.keys(search).some((key) => key !== 'resourceType' && key !== 'filters')
    ) {
      throw new OperationOutcomeError(badRequest(`Unsupported _typeFilter: ${typeFilter}`, '_typeFilter'));
    }
    // Throws if the filters are invalid for the resource type
    getSelectQueryForSearch(repo, { ...search });
    return search;
  });
}

export const exportPageSize = 1000;

export async function exportResources(
  exporter: BulkExporter,
  project: Project,
  types: string[] | undefined,
  exportLevel: string,
  since?: string,
  typeFilters?: SearchRequest[],
  includeDeleted?: boolean
): Promise<void> {
  for (const resourceType of getExportResourceTypes(exporter.repo, exportLevel, types)) {
    const typeFilterSearches = typeFilters?.filter((search) => search.resourceType === resourceType);
    await exportResourceType(exporter, resourceType, exportPageSize, since, typeFilterSearches);
    // _typeFilter criteria cannot be evaluated against deleted rows, so omit deletions for filtered types
    if (includeDeleted && since && !typeFilterSearches?.length) {
      await exportDeletedResourceType(exporter, resourceType, since);
    }
  }

  // Close the exporter
  await exporter.close(project);
}

/**
 * Deleted rows keep only id, project, and lastUpdated, so access policy criteria and compartments
 * would silently drop them from the `deleted` output. Project admin resource types are exempt
 * because their admin criteria only match on `_project` or `_id`.
 * @param repo - The repository.
 * @returns True if the access policy filters any non-admin resource type by criteria or compartment.
 */
function hasRestrictiveAccessPolicy(repo: Repository): boolean {
  return !!repo
    .effectiveAccessPolicy()
    ?.resource?.some((p) => !projectAdminResourceTypes.includes(p.resourceType) && (p.criteria || p.compartment));
}

/**
 * Writes resources of one type deleted since the given time to the `deleted` output,
 * one transaction Bundle of DELETE entries per page.
 * @param exporter - The bulk exporter.
 * @param resourceType - The resource type.
 * @param since - Only include resources deleted at or after this time.
 */
async function exportDeletedResourceType(
  exporter: BulkExporter,
  resourceType: ResourceType,
  since: string
): Promise<void> {
  let entry: BundleEntry[] = [];
  const flush = async (): Promise<void> => {
    if (entry.length) {
      await exporter.writeDeletedBundle({ resourceType: 'Bundle', type: 'transaction', entry });
      entry = [];
    }
  };
  await exporter.repo.processAllResources(
    {
      resourceType,
      count: exportPageSize,
      filters: [
        { code: '_deleted', operator: Operator.EQUALS, value: 'true' },
        { code: '_lastUpdated', operator: Operator.GREATER_THAN_OR_EQUALS, value: since },
        { code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: exporter.transactionTime },
      ],
      sortRules: [{ code: '_lastUpdated', descending: false }],
    },
    async (resource) => {
      entry.push({ request: { method: 'DELETE', url: getReferenceString(resource) } });
      if (entry.length >= exportPageSize) {
        await flush();
      }
    }
  );
  await flush();
}

export async function exportResourceType<T extends Resource>(
  exporter: BulkExporter,
  resourceType: T['resourceType'],
  count: number,
  since?: string,
  typeFilters?: SearchRequest[],
  onResource?: (resource: WithId<T>) => void
): Promise<void> {
  const repo = exporter.repo;
  const sinceFilters = since ? [{ code: '_lastUpdated', operator: Operator.GREATER_THAN_OR_EQUALS, value: since }] : [];
  // Multiple _typeFilter values for a type are ORed: each runs its own paginated search, and dedupe holds
  // every exported ID of the type in memory until closeWriter. A single search yields each resource once,
  // so it skips dedupe tracking.
  const skipDedupe = !typeFilters || typeFilters.length <= 1;
  for (const typeFilter of typeFilters?.length ? typeFilters : [undefined]) {
    const searchRequest: SearchRequest<T> = {
      resourceType,
      count,
      filters: [
        ...sinceFilters,
        { code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: exporter.transactionTime },
        ...(typeFilter?.filters ?? []),
      ],
      sortRules: [{ code: '_lastUpdated', descending: false }],
    };
    await repo.processAllResources(searchRequest, async (resource) => {
      onResource?.(resource);
      await exporter.writeResource(resource, { skipDedupe });
    });
  }

  // Close writer and free memory for this resource type immediately
  await exporter.closeWriter(resourceType);
}

/**
 * Returns the resource types to export for an export level, limited to the requested types the caller can search.
 * @param repo - The caller's repository.
 * @param exportLevel - The export level: System, Patient, or Group.
 * @param types - The requested _type values, if any.
 * @returns The resource types to export.
 */
export function getExportResourceTypes(
  repo: Repository,
  exportLevel: string,
  types: string[] | undefined
): ResourceType[] {
  return getResourceTypesByExportLevel(exportLevel).filter(
    (resourceType) =>
      canBeExported(resourceType) &&
      (!types || types.includes(resourceType)) &&
      repo.supportsInteraction(AccessPolicyInteraction.SEARCH, resourceType)
  );
}

function getResourceTypesByExportLevel(exportLevel: string): ResourceType[] {
  if (exportLevel === 'Patient') {
    return getPatientResourceTypes();
  }

  if (exportLevel === 'Group') {
    // Only these types can have a Patient in their compartments column
    return getPatientResourceTypes().filter((resourceType) => getPatientCompartmentParams(resourceType)?.length);
  }

  return getResourceTypes();
}

const unexportedResourceTypes = [
  'Binary',
  'CodeSystem',
  'OperationDefinition',
  'SearchParameter',
  'StructureDefinition',
  'ValueSet',
  'BulkDataExport',
  'AsyncJob',
  'AuditEvent',
  'Login',
];

function canBeExported(resourceType: string): boolean {
  return !unexportedResourceTypes.includes(resourceType) && !protectedResourceTypes.includes(resourceType);
}

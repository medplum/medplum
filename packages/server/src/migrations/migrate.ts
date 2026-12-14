// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { FileBuilder } from '@medplum/core';
import {
  deepClone,
  deepEquals,
  EMPTY,
  getResourceTypes,
  indexSearchParameterBundle,
  indexStructureDefinitionBundle,
  isString,
  SearchParameterType,
} from '@medplum/core';
import { readJson, SEARCH_PARAMETER_BUNDLE_FILES } from '@medplum/definitions';
import type { Bundle, ResourceType, SearchParameter } from '@medplum/fhirtypes';
import assert from 'node:assert';
import type { PoolClient } from 'pg';
import { escapeIdentifier } from 'pg';
import { systemResourceProjectId } from '../constants';
import { getStandardAndDerivedSearchParameters } from '../fhir/lookups/util';
import type { ColumnSearchParameterImplementation, SearchParameterImplementation } from '../fhir/searchparameter';
import { getSearchParameterImplementation } from '../fhir/searchparameter';
import type { PgQueryable, SqlFunctionDefinition } from '../fhir/sql';
import { getSearchParamColumnType, MedplumUnaccentFn, TokenArrayToTextFn } from '../fhir/sql';
import { globalLogger } from '../logger';
import * as fns from './migrate-functions';
import {
  ColumnNameAbbreviations,
  escapeMixedCaseIdentifier,
  escapeUnicode,
  getColumns,
  getFunctionDefinition,
  parseIndexDefinition,
  TableNameAbbreviations,
  tsVectorExpression,
} from './migrate-utils';
import type {
  CheckConstraintDefinition,
  ColumnDefinition,
  IndexDefinition,
  IndexType,
  MigrationAction,
  MigrationActionResult,
  PhasalMigration,
  SchemaDefinition,
  TableDefinition,
} from './types';
import { SerialColumnTypes } from './types';

// Custom SQL functions should be avoided unless absolutely necessary.
// Do not add any functions to this list unless you have a really good reason for doing so.
const TargetFunctions: SqlFunctionDefinition[] = [TokenArrayToTextFn];

export function indexStructureDefinitionsAndSearchParameters(): void {
  indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
  indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
  indexStructureDefinitionBundle(readJson('fhir/r4/profiles-medplum.json') as Bundle);

  for (const filename of SEARCH_PARAMETER_BUNDLE_FILES) {
    const bundle = readJson(filename) as Bundle<SearchParameter>;
    indexSearchParameterBundle(bundle);
  }
}

export type BuildMigrationOptions = {
  dbClient: PgQueryable;
  dropUnmatchedIndexes?: boolean;
  analyzeResourceTables?: boolean;
  writeSchema?: boolean;
  skipMigration?: boolean;
};

export function combine(migrations: PhasalMigration[]): PhasalMigration {
  return {
    preDeploy: migrations.flatMap((m) => m.preDeploy),
    postDeploy: migrations.flatMap((m) => m.postDeploy),
  };
}

export function buildSchema(builder: FileBuilder): void {
  const targetDefinition = buildTargetDefinition();

  const actions: MigrationAction[] = [];

  for (const targetFunction of targetDefinition.functions) {
    actions.push({
      type: 'CREATE_FUNCTION',
      name: targetFunction.name,
      createQuery: targetFunction.createQuery,
    });
  }

  for (const targetTable of targetDefinition.tables) {
    actions.push({ type: 'CREATE_TABLE', definition: targetTable });
  }
  writeSchema(builder, actions);
}

export async function generateMigrationActions(options: BuildMigrationOptions): Promise<PhasalMigration> {
  let actions: PhasalMigration = {
    preDeploy: [],
    postDeploy: [],
  };
  const startDefinition = await buildStartDefinition(options);
  const targetDefinition = buildTargetDefinition();

  for (const targetFunction of targetDefinition.functions) {
    const startFunction = startDefinition.functions.find((f) => f.name === targetFunction.name);
    if (!startFunction) {
      actions.preDeploy.push({
        type: 'CREATE_FUNCTION',
        name: targetFunction.name,
        createQuery: targetFunction.createQuery,
      });
    }
  }

  const matchedStartTables = new Set<TableDefinition>();
  for (const targetTable of targetDefinition.tables) {
    const startTable = startDefinition.tables.find((t) => t.name === targetTable.name);
    if (startTable) {
      matchedStartTables.add(startTable);
      actions = combine([
        actions,
        generateColumnsActions(startTable, targetTable),
        generateIndexesActions(startTable, targetTable, options),
        generateConstraintsActions(startTable, targetTable),
      ]);
    } else {
      actions.preDeploy.push({ type: 'CREATE_TABLE', definition: targetTable });
    }
  }

  for (const startTable of startDefinition.tables) {
    if (!matchedStartTables.has(startTable)) {
      actions.postDeploy.push({ type: 'DROP_TABLE', tableName: startTable.name });
    }
  }

  if (options.analyzeResourceTables) {
    for (const resourceType of getResourceTypes()) {
      actions.preDeploy.push({ type: 'ANALYZE_TABLE', tableName: resourceType });
    }
  }
  return actions;
}

async function buildStartDefinition(options: BuildMigrationOptions): Promise<SchemaDefinition> {
  const db = options.dbClient;

  const functions: SqlFunctionDefinition[] = [];
  for (const func of TargetFunctions) {
    const def = await getFunctionDefinition(db, func.name);
    if (def) {
      functions.push(def);
    }
  }

  const tableNames = await getTableNames(db);
  const tables: TableDefinition[] = [];

  for (const tableName of tableNames) {
    tables.push(await getTableDefinition(db, tableName));
  }

  return { tables, functions };
}

async function getTableNames(db: PgQueryable): Promise<string[]> {
  const rs = await db.query("SELECT * FROM information_schema.tables WHERE table_schema='public'");
  return rs.rows.map((row) => row.table_name);
}

async function getTableDefinition(db: PgQueryable, name: string): Promise<TableDefinition> {
  return {
    name,
    columns: await getColumns(db, name),
    indexes: await getIndexes(db, name),
    constraints: await getCheckConstraints(db, name),
  };
}

async function getIndexes(db: PgQueryable, tableName: string): Promise<IndexDefinition[]> {
  const rs = await db.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=$1`, [tableName]);
  return rs.rows.map((row) => parseIndexDefinition(row.indexdef));
}

export function parseIndexName(indexdef: string): string | undefined {
  return /INDEX "?([^"]+)"? ON/i.exec(indexdef)?.[1];
}

export async function getCheckConstraints(
  db: PgQueryable,
  tableName: string
): Promise<(CheckConstraintDefinition & { valid: boolean })[]> {
  const rs = await db.query<{
    table_name: string;
    conname: string;
    contype: string;
    convalidated: boolean;
    condef: string;
  }>(
    `SELECT conrelid::regclass AS table_name, conname, contype, convalidated, pg_get_constraintdef(oid, TRUE) as condef
FROM pg_catalog.pg_constraint
WHERE connamespace = 'public'::regnamespace AND conrelid IN($1::regclass) AND contype = 'c'`,
    [escapeIdentifier(tableName)]
  );

  const cds: (CheckConstraintDefinition & { valid: boolean })[] = [];
  for (const row of rs.rows) {
    if (row.contype === 'c') {
      const expressionMatch = /CHECK \((.*)\)/.exec(row.condef);
      assert(expressionMatch, 'Could not parse check constraint expression from ' + row.condef);
      cds.push({
        name: row.conname,
        type: 'check',
        expression: expressionMatch[1],
        valid: row.convalidated,
      });
    }
  }
  return cds;
}

function buildTargetDefinition(): SchemaDefinition {
  const result: SchemaDefinition = { tables: [], functions: TargetFunctions };

  for (const resourceType of getResourceTypes()) {
    buildCreateTables(result, resourceType);
  }

  buildAddressTable(result);
  buildContactPointTable(result);
  buildIdentifierTable(result);
  buildHumanNameTable(result);
  buildCodingTable(result);
  buildCodingPropertyTable(result);
  buildCodeSystemPropertyTable(result);
  buildConceptMappingTable(result);
  buildCodingSystemTable(result);
  buildConceptMappingAttributeTable(result);
  buildDatabaseMigrationTable(result);

  return result;
}

export function buildCreateTables(result: SchemaDefinition, resourceType: ResourceType): void {
  const tableDefinition: TableDefinition = {
    name: resourceType,
    columns: [
      { name: 'id', type: 'UUID', primaryKey: true, notNull: true },
      { name: 'content', type: 'TEXT', notNull: true },
      { name: 'lastUpdated', type: 'TIMESTAMPTZ', notNull: true },
      { name: 'deleted', type: 'BOOLEAN', notNull: true, defaultValue: 'false' },
      { name: 'projectId', type: 'UUID', notNull: true },
      { name: '__version', type: 'INTEGER', notNull: true },
      { name: '_source', type: 'TEXT' },
      { name: '_profile', type: 'TEXT[]' },
    ],
    indexes: [
      { columns: ['lastUpdated'], indexType: 'btree' },
      { columns: ['projectId', 'lastUpdated'], indexType: 'btree' },
      { columns: ['projectId'], indexType: 'btree' },
      { columns: ['_source'], indexType: 'btree' },
      { columns: ['_profile'], indexType: 'gin' },
      { columns: ['__version'], indexType: 'btree' },
      // This index is used to efficiently paginate through resources during reindexing
      {
        columns: ['lastUpdated', '__version'],
        where: 'deleted = false',
        indexType: 'btree',
        indexNameOverride: `${resourceType}_reindex_idx`,
      },
    ],
  };

  if (resourceType !== 'Binary') {
    tableDefinition.columns.push({ name: 'compartments', type: 'UUID[]', notNull: true });
    tableDefinition.indexes.push({ columns: ['compartments'], indexType: 'gin' });
  }

  if (resourceType === 'Project') {
    tableDefinition.constraints = tableDefinition.constraints ?? [];
    tableDefinition.constraints.push({
      name: 'reserved_project_id_check',
      type: 'check',
      expression: `id <> '${systemResourceProjectId}'::uuid`,
    });
  }

  if (resourceType === 'Task') {
    tableDefinition.indexes.push({
      indexNameSuffix: 'not_completed_idx',
      indexType: 'gin',
      columns: ['projectId', 'status', '___tag', '__code'],
      where: "(deleted = false) AND (status <> 'completed'::text)",
      fastupdate: false,
    });
  }

  if (resourceType === 'Encounter') {
    tableDefinition.indexes.push({
      indexNameSuffix: 'unfinished_idx',
      indexType: 'gin',
      columns: ['projectId', 'status', '___tag', '__class', '__type'],
      where: "(deleted = false) AND (status <> 'finished'::text)",
      fastupdate: false,
    });
  }

  buildSearchColumns(tableDefinition, resourceType);
  buildSearchIndexes(tableDefinition, resourceType);
  result.tables.push(
    tableDefinition,
    {
      name: resourceType + '_History',
      columns: [
        { name: 'versionId', type: 'UUID', primaryKey: true, notNull: true },
        { name: 'id', type: 'UUID', notNull: true },
        { name: 'content', type: 'TEXT', notNull: true },
        { name: 'lastUpdated', type: 'TIMESTAMPTZ', notNull: true },
      ],
      indexes: [
        { columns: ['id'], indexType: 'btree' },
        { columns: ['lastUpdated'], indexType: 'btree' },
      ],
    },
    {
      name: resourceType + '_References',
      columns: [
        { name: 'resourceId', type: 'UUID', notNull: true },
        { name: 'targetId', type: 'UUID', notNull: true },
        { name: 'code', type: 'TEXT', notNull: true },
      ],
      compositePrimaryKey: ['resourceId', 'targetId', 'code'],
      indexes: [{ columns: ['targetId', 'code'], indexType: 'btree', include: ['resourceId'] }],
    }
  );
}

const IgnoredSearchParameters = new Set(['_id', '_lastUpdated', '_profile', '_compartment', '_source', '_project']);

function buildSearchColumns(tableDefinition: TableDefinition, resourceType: string): void {
  for (const searchParam of getStandardAndDerivedSearchParameters(resourceType)) {
    if (searchParam.type === 'composite') {
      continue;
    }

    if (IgnoredSearchParameters.has(searchParam.code)) {
      continue;
    }

    assert(
      searchParam.base?.includes(resourceType as ResourceType),
      `${searchParam.id}: SearchParameter.base ${searchParam.base.join(',')} does not include resourceType ${resourceType}`
    );

    const impl = getSearchParameterImplementation(resourceType, searchParam);
    for (const column of getSearchParameterColumns(impl)) {
      const existing = tableDefinition.columns.find((c) => c.name === column.name);
      if (existing) {
        assert(
          columnDefinitionsEqual(tableDefinition, existing, column),
          `Search Parameter ${searchParam.id ?? searchParam.code} attempting to define the same column on ${tableDefinition.name} with conflicting types: ${existing.type} vs ${column.type}`
        );
        continue;
      }
      tableDefinition.columns.push(column);
    }

    for (const index of getSearchParameterIndexes(resourceType, searchParam, impl)) {
      const existing = tableDefinition.indexes.find((i) => indexDefinitionsEqual(i, index));
      if (existing) {
        continue;
      }
      tableDefinition.indexes.push(index);
    }
  }

  for (const add of additionalSearchColumns) {
    if (add.table !== tableDefinition.name) {
      continue;
    }
    tableDefinition.columns.push({ name: add.column, type: add.type });
    tableDefinition.indexes.push({ columns: [add.column], indexType: add.indexType });
  }
}

const dateTimeRangeTypes: readonly SearchParameterType[] = [SearchParameterType.DATETIME, SearchParameterType.PERIOD];
const numericRangeTypes: readonly SearchParameterType[] = [SearchParameterType.NUMBER, SearchParameterType.QUANTITY];
function getSearchParameterColumns(impl: SearchParameterImplementation): ColumnDefinition[] {
  switch (impl.searchStrategy) {
    case 'token-column': {
      assert(
        impl.type === SearchParameterType.TEXT,
        'Expected SearchParameterDetails.type to be TEXT for token-column search strategy but got ' + impl.type
      );
      const columns = [
        { name: impl.tokenColumnName, type: 'UUID[]' },
        { name: impl.textSearchColumnName, type: 'TEXT[]' },
        { name: impl.sortColumnName, type: 'TEXT' },
      ];

      return columns;
    }
    case 'range-column':
      if (impl.type === SearchParameterType.DATE) {
        return [
          { name: impl.rangeColumnName, type: impl.array ? 'DATEMULTIRANGE' : 'DATERANGE' },
          { name: impl.sortColumnName, type: 'DATE' },
          // Keep original column during migration
          getColumnDefinition(impl as unknown as ColumnSearchParameterImplementation),
        ];
      } else if (dateTimeRangeTypes.includes(impl.type)) {
        return [
          { name: impl.rangeColumnName, type: impl.array ? 'TSTZMULTIRANGE' : 'TSTZRANGE' },
          { name: impl.sortColumnName, type: 'TIMESTAMPTZ' },
          // Keep original column during migration
          getColumnDefinition(impl as unknown as ColumnSearchParameterImplementation),
        ];
      } else if (numericRangeTypes.includes(impl.type)) {
        return [
          { name: impl.rangeColumnName, type: impl.array ? 'NUMMULTIRANGE' : 'NUMRANGE' },
          { name: impl.sortColumnName, type: 'NUMERIC' },
          // Keep original column during migration
          getColumnDefinition(impl as unknown as ColumnSearchParameterImplementation),
        ];
      } else {
        throw new Error('Unsupported range column type: ' + impl.type);
      }
    case 'column':
      return [getColumnDefinition(impl)];
    case 'lookup-table': {
      if (impl.sortColumnName) {
        return [{ name: impl.sortColumnName, type: 'TEXT' }];
      }
      return [];
    }
    default:
      throw new Error('Unexpected searchStrategy: ' + (impl as SearchParameterImplementation).searchStrategy);
  }
}

interface SearchParameterIndexVariant {
  prefix?: string[];
  suffix?: string[];
  indexTypes?: IndexType[];
}

const Unmodified: SearchParameterIndexVariant = {};
const ProjectScoped: SearchParameterIndexVariant = { prefix: ['projectId'] };

/**
 * Per-resource index variants, keyed by search parameter code. The listed variants replace the defaults
 * from {@link getSearchParameterIndexVariants}, so include `Unmodified` to keep the plain indexes as well.
 */
const SearchParameterIndexVariants: Partial<Record<ResourceType, Record<string, SearchParameterIndexVariant[]>>> = {
  Observation: {
    subject: [Unmodified, { suffix: ['date'] }],
    category: [ProjectScoped],
    code: [ProjectScoped],
    'value-quantity': [ProjectScoped],
    status: [ProjectScoped],
  },
  Task: {
    _tag: [ProjectScoped],
    'authored-on': [ProjectScoped],
    code: [ProjectScoped],
    'due-date': [ProjectScoped],
    priority: [ProjectScoped],
    status: [{ prefix: ['projectId'], suffix: ['lastUpdated'] }],
  },
  Appointment: {
    'appointment-type': [ProjectScoped],
    status: [ProjectScoped],
  },
  Communication: {
    category: [ProjectScoped],
    medium: [ProjectScoped],
    received: [ProjectScoped],
    status: [ProjectScoped],
    topic: [ProjectScoped],
  },
  DocumentReference: {
    status: [ProjectScoped],
    category: [ProjectScoped],
    type: [ProjectScoped],
  },
  Encounter: {
    status: [ProjectScoped],
    class: [ProjectScoped],
    _tag: [ProjectScoped],
  },
};

function getSearchParameterIndexVariants(
  resourceType: string,
  searchParam: SearchParameter,
  impl: SearchParameterImplementation
): SearchParameterIndexVariant[] {
  const override = SearchParameterIndexVariants[resourceType as ResourceType]?.[searchParam.code];
  if (override) {
    return override;
  }
  if (
    (impl.searchStrategy === 'column' || impl.searchStrategy === 'range-column') &&
    !impl.array &&
    (searchParam.code === 'date' || searchParam.code === 'sent')
  ) {
    // Don't add Project scope to range indexes yet
    return [Unmodified, { ...ProjectScoped, indexTypes: ['btree'] }];
  }
  return [Unmodified];
}

function applyIndexVariant(index: IndexDefinition, variant: SearchParameterIndexVariant): IndexDefinition {
  assert(
    !variant.suffix?.length || index.indexType === 'btree',
    `Index suffix columns are only supported on btree indexes, got ${index.indexType}`
  );
  return { ...index, columns: [...(variant.prefix ?? EMPTY), ...index.columns, ...(variant.suffix ?? EMPTY)] };
}

function getSearchParameterIndexes(
  resourceType: string,
  searchParam: SearchParameter,
  impl: SearchParameterImplementation
): IndexDefinition[] {
  const baseIndexes = getBaseSearchParameterIndexes(impl);
  return getSearchParameterIndexVariants(resourceType, searchParam, impl).flatMap((variant) =>
    baseIndexes
      .filter((index) => !variant.indexTypes || variant.indexTypes.includes(index.indexType))
      .map((index) => applyIndexVariant(index, variant))
  );
}

function getBaseSearchParameterIndexes(impl: SearchParameterImplementation): IndexDefinition[] {
  switch (impl.searchStrategy) {
    case 'token-column':
      return [
        { columns: [impl.tokenColumnName], indexType: 'gin' },
        {
          columns: [
            {
              expression: `${TokenArrayToTextFn.name}(${escapeIdentifier(impl.textSearchColumnName)}) gin_trgm_ops`,
              name: impl.textSearchColumnName + 'Trgm',
            },
          ],
          indexType: 'gin',
        },
      ];
    case 'range-column':
      return [
        // legacy index prior to range-column search strategy
        { columns: [impl.columnName], indexType: impl.array ? 'gin' : 'btree' },
        {
          columns: [impl.rangeColumnName, impl.sortColumnName],
          indexType: 'gist',
        },
      ];
    case 'column':
      return [{ columns: [impl.columnName], indexType: impl.array ? 'gin' : 'btree' }];
    case 'lookup-table':
      return impl.sortColumnName ? [{ columns: [impl.sortColumnName], indexType: 'btree' }] : [];
    default:
      throw new Error('Unexpected searchStrategy: ' + (impl as SearchParameterImplementation).searchStrategy);
  }
}

const additionalSearchColumns: { table: string; column: string; type: string; indexType: IndexType }[] = [
  { table: 'MeasureReport', column: 'period_range', type: 'TSTZRANGE', indexType: 'gist' },
];

function getColumnDefinition(impl: ColumnSearchParameterImplementation): ColumnDefinition {
  return { name: impl.columnName, type: getSearchParamColumnType(impl), notNull: false };
}

function buildSearchIndexes(result: TableDefinition, resourceType: ResourceType): void {
  if (resourceType === 'UserConfiguration') {
    const nameCol = result.columns.find((c) => c.name === 'name');
    assert(nameCol, 'Could not find UserConfiguration.name column');
    nameCol.defaultValue = "''::text";
  }

  if (resourceType === 'User') {
    result.indexes = result.indexes.filter((i) => !(i.columns.length === 1 && i.columns[0] === 'projectId'));
    result.indexes.push(
      { columns: ['project', 'email'], indexType: 'btree', unique: true },
      { columns: ['project', 'externalId'], indexType: 'btree', unique: true },
      {
        columns: ['projectId', { expression: 'lower(email) text_pattern_ops', name: 'emailLowerPattern' }],
        indexType: 'btree',
      }
    );
  }

  if (resourceType === 'Encounter') {
    result.indexes.push({ columns: ['compartments', 'deleted', 'appointment'], indexType: 'gin', unique: false });
  }

  // uniqueness of SearchParameter-based indexes cannot be specified anywhere, so do it manually here
  // perhaps this should  also be moved to getSearchParameterDetails. Or preferably, where ever the
  // implementation-specific parts of SearchParameterDetails are moved to?
  // Or maybe even better would be an extension on the SearchParameter resource itself that
  // getSearchParameterDetails looks for
  if (resourceType === 'DomainConfiguration') {
    const domainIdx = result.indexes.find((i) => i.columns.length === 1 && i.columns[0] === 'domain');
    assert(domainIdx, 'Could not find DomainConfiguration.domain index');
    domainIdx.unique = true;
  }

  if (resourceType === 'ServiceRequest') {
    const orderDetail = result.columns.find((c) => c.name === 'orderDetail');
    assert(orderDetail, 'Could not find ServiceRequest.orderDetail column');
    orderDetail.defaultValue = "'{}'::text[]";
  }

  if (resourceType === 'ProjectMembership') {
    const profileCol = result.columns.find((c) => c.name === 'profile');
    assert(profileCol, 'Could not find ProjectMembership.profile column');
    profileCol.defaultValue = "''::text";

    result.indexes.push(
      {
        columns: ['project', 'externalId'],
        indexType: 'btree',
        unique: true,
      },
      { columns: ['project', 'userName'], indexType: 'btree', unique: true }
    );
  }
}

function buildAddressTable(result: SchemaDefinition): void {
  const tableDefinition = buildLookupTable(
    result,
    'Address',
    ['address', 'city', 'country', 'postalCode', 'state', 'use'],
    [
      {
        columns: [{ expression: tsVectorExpression('simple', 'address'), name: 'address' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'postalCode'), name: 'postalCode' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'city'), name: 'city' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'use'), name: 'use' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'country'), name: 'country' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'state'), name: 'state' }],
        indexType: 'gin',
        indexNameSuffix: 'idx_tsv',
      },
    ]
  );
  addProjectIdToLookupTable(tableDefinition, { name: 'projectId', type: 'UUID' });
}

function buildContactPointTable(result: SchemaDefinition): void {
  buildLookupTable(result, 'ContactPoint', ['system', 'value']);
}

function buildIdentifierTable(result: SchemaDefinition): void {
  buildLookupTable(result, 'Identifier', ['system', 'value']);
}

function buildHumanNameTable(result: SchemaDefinition): void {
  const tableDefinition = buildLookupTable(
    result,
    'HumanName',
    ['name', 'given', 'family'],
    [
      {
        columns: [{ expression: 'name gin_trgm_ops', name: 'nameTrgm' }],
        indexType: 'gin',
      },
      {
        columns: [{ expression: 'given gin_trgm_ops', name: 'givenTrgm' }],
        indexType: 'gin',
      },
      {
        columns: [{ expression: 'family gin_trgm_ops', name: 'familyTrgm' }],
        indexType: 'gin',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'name'), name: 'name' }],
        indexType: 'gin',
        unique: false,
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'given'), name: 'given' }],
        indexType: 'gin',
        unique: false,
        indexNameSuffix: 'idx_tsv',
      },
      {
        columns: [{ expression: tsVectorExpression('simple', 'family'), name: 'family' }],
        indexType: 'gin',
        unique: false,
        indexNameSuffix: 'idx_tsv',
      },
    ]
  );
  addProjectIdToLookupTable(tableDefinition, { name: 'projectId', type: 'UUID', notNull: true });
}

function addProjectIdToLookupTable(tableDefinition: TableDefinition, projectIdColumn: ColumnDefinition): void {
  // Unscoped btree indexes stay for searches without a project filter; a multicolumn GIN index serves conditions
  // on any subset of its columns, so the scoped GIN indexes replace the unscoped ones
  tableDefinition.columns.push(projectIdColumn);
  tableDefinition.indexes = tableDefinition.indexes.flatMap((index) => {
    if (index.columns[0] === 'resourceId') {
      return [index];
    }
    const scoped = applyIndexVariant(index, ProjectScoped);
    return index.indexType === 'gin' ? [scoped] : [index, scoped];
  });
}

function buildLookupTable(
  result: SchemaDefinition,
  tableName: string,
  columns: string[],
  additionalIndexes?: IndexDefinition[]
): TableDefinition {
  const tableDefinition: TableDefinition = {
    name: tableName,
    columns: [{ name: 'resourceId', type: 'UUID', notNull: true }],
    indexes: [{ columns: ['resourceId'], indexType: 'btree' }],
  };

  for (const column of columns) {
    tableDefinition.columns.push({ name: column, type: 'TEXT' });
    tableDefinition.indexes.push({ columns: [column], indexType: 'btree' });
  }

  if (additionalIndexes?.length) {
    tableDefinition.indexes.push(...additionalIndexes);
  }

  result.tables.push(tableDefinition);
  return tableDefinition;
}

function buildCodingTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'Coding',
    columns: [
      { name: 'id', type: 'BIGSERIAL', primaryKey: true },
      { name: 'system', type: 'UUID', notNull: true },
      { name: 'code', type: 'TEXT', notNull: true },
      { name: 'display', type: 'TEXT' },
      { name: 'isSynonym', type: 'BOOLEAN', notNull: true },
      { name: 'synonymOf', type: 'BIGINT' },
      { name: 'language', type: 'TEXT' },
    ],
    indexes: [
      {
        columns: ['system', 'code'],
        indexType: 'btree',
        unique: true,
        include: ['id'],
        where: `"synonymOf" IS NULL`,
        indexNameSuffix: 'primary_idx',
      },
      {
        columns: [
          'system',
          'code',
          'display',
          { expression: `COALESCE("synonymOf", ('-1'::integer)::bigint)`, name: 'synonymOf' },
        ],
        indexType: 'btree',
        unique: true,
      },
      // Accent- and normalization-insensitive substring matching on display, e.g. filter "systeme"  matching "Système"
      {
        columns: [
          'system',
          { expression: `${MedplumUnaccentFn.name}(display) gin_trgm_ops`, name: 'displayUnaccentTrgm' },
        ],
        indexType: 'gin',
      },
      { columns: ['system', { expression: 'display gin_trgm_ops', name: 'displayTrgm' }], indexType: 'gin' },
      // Supports case-insensitive prefix matching on code, e.g. LOWER(code) LIKE 'abc%' under non-C collations
      // Partial on canonical rows only: this mirrors the primary_idx above and makes the index ~40% smaller
      {
        columns: ['system', { expression: 'lower(code) text_pattern_ops', name: 'codeLowerPattern' }],
        indexType: 'btree',
        where: `"synonymOf" IS NULL`,
      },
    ],
  });
}

function buildCodingPropertyTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'Coding_Property',
    columns: [
      { name: 'coding', type: 'BIGINT', notNull: true },
      { name: 'property', type: 'BIGINT', notNull: true },
      { name: 'target', type: 'BIGINT' },
      { name: 'value', type: 'TEXT', notNull: true },
    ],
    indexes: [
      {
        columns: ['target', 'property', 'coding'],
        indexType: 'btree',
        unique: false,
        where: '(target IS NOT NULL) AND (target > 0)',
        indexNameOverride: 'Coding_Property_reverse_rel_lookup_idx',
      },
      { columns: ['coding', 'property'], indexType: 'btree', unique: false, indexNameSuffix: '_idx' },
      {
        columns: ['property', 'value', 'coding', 'target'],
        indexType: 'btree',
        unique: true,
        indexNameSuffix: 'full_idx',
      },
    ],
  });
}

function buildCodeSystemPropertyTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'CodeSystem_Property',
    columns: [
      { name: 'id', type: 'BIGSERIAL', primaryKey: true },
      { name: 'system', type: 'UUID', notNull: true },
      { name: 'code', type: 'TEXT', notNull: true },
      { name: 'type', type: 'TEXT', notNull: true },
      { name: 'uri', type: 'TEXT' },
      { name: 'description', type: 'TEXT' },
    ],
    indexes: [{ columns: ['system', 'code'], indexType: 'btree', unique: true, include: ['id'] }],
  });
}

function buildConceptMappingTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'ConceptMapping',
    columns: [
      { name: 'id', type: 'BIGINT', primaryKey: true, identity: 'ALWAYS' },
      { name: 'conceptMap', type: 'UUID', notNull: true },
      { name: 'sourceSystem', type: 'BIGINT', notNull: true },
      { name: 'sourceCode', type: 'TEXT', notNull: true },
      { name: 'targetSystem', type: 'BIGINT', notNull: true },
      { name: 'targetCode', type: 'TEXT', notNull: true },
      { name: 'relationship', type: 'TEXT' },
      { name: 'sourceDisplay', type: 'TEXT' },
      { name: 'targetDisplay', type: 'TEXT' },
      { name: 'comment', type: 'TEXT' },
    ],
    indexes: [
      {
        indexNameOverride: 'ConceptMapping_map_forward_idx',
        indexType: 'btree',
        columns: ['conceptMap', 'sourceSystem', 'sourceCode', 'targetSystem', 'targetCode'],
      },
      {
        indexNameOverride: 'ConceptMapping_map_reverse_idx',
        indexType: 'btree',
        columns: ['conceptMap', 'targetSystem', 'targetCode', 'sourceSystem'],
      },
    ],
  });
}

function buildCodingSystemTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'CodingSystem',
    columns: [
      { name: 'id', type: 'BIGINT', primaryKey: true, identity: 'ALWAYS' },
      { name: 'system', type: 'TEXT', notNull: true },
    ],
    indexes: [{ columns: ['system'], indexType: 'btree', unique: true, include: ['id'] }],
  });
}

function buildConceptMappingAttributeTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'ConceptMapping_Attribute',
    columns: [
      { name: 'mapping', type: 'BIGINT', notNull: true },
      { name: 'uri', type: 'TEXT', notNull: true },
      { name: 'type', type: 'TEXT', notNull: true },
      { name: 'value', type: 'TEXT', notNull: true },
      { name: 'kind', type: 'TEXT', notNull: true },
    ],
    compositePrimaryKey: ['mapping', 'uri', 'type', 'value', 'kind'],
    indexes: [],
  });
}

function buildDatabaseMigrationTable(result: SchemaDefinition): void {
  result.tables.push({
    name: 'DatabaseMigration',
    columns: [
      { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true },
      { name: 'version', type: 'INTEGER', notNull: true },
      { name: 'dataVersion', type: 'INTEGER', notNull: true },
      { name: 'firstBoot', type: 'BOOLEAN', notNull: true, defaultValue: 'false' },
    ],
    indexes: [],
  });
}

export async function executeMigrationActions(
  client: PoolClient,
  results: MigrationActionResult[],
  actions: MigrationAction[]
): Promise<void> {
  for (const action of actions) {
    switch (action.type) {
      case 'ANALYZE_TABLE':
        await fns.analyzeTable(client, results, action.tableName);
        break;
      case 'CREATE_FUNCTION': {
        await fns.query(client, results, action.createQuery);
        break;
      }
      case 'CREATE_TABLE': {
        const queries = getCreateTableQueries(action.definition, { includeIfExists: true });
        for (const query of queries) {
          await fns.query(client, results, query);
        }
        break;
      }
      case 'DROP_TABLE': {
        const query = getDropTableQuery(action.tableName);
        await fns.query(client, results, query);
        break;
      }
      case 'ADD_COLUMN': {
        const query = getAddColumnQuery(action.tableName, action.columnDefinition);
        await fns.query(client, results, query);
        break;
      }
      case 'DROP_COLUMN': {
        const query = getDropColumnQuery(action.tableName, action.columnName);
        await fns.query(client, results, query);
        break;
      }
      case 'ALTER_COLUMN_SET_DEFAULT': {
        const query = getAlterColumnSetDefaultQuery(action.tableName, action.columnName, action.defaultValue);
        await fns.query(client, results, query);
        break;
      }
      case 'ALTER_COLUMN_DROP_DEFAULT': {
        const query = getAlterColumnDropDefaultQuery(action.tableName, action.columnName);
        await fns.query(client, results, query);
        break;
      }
      case 'ALTER_COLUMN_UPDATE_NOT_NULL': {
        if (action.notNull) {
          await fns.nonBlockingAlterColumnNotNull(client, results, action.tableName, action.columnName);
        } else {
          const query = getAlterColumnUpdateNotNullQuery(action.tableName, action.columnName, action.notNull);
          await fns.query(client, results, query);
        }
        break;
      }
      case 'ALTER_COLUMN_TYPE': {
        const query = getAlterColumnTypeQuery(action.tableName, action.columnName, action.columnType);
        await fns.query(client, results, query);
        break;
      }
      case 'CREATE_INDEX': {
        await fns.idempotentCreateIndex(client, results, action.indexName, action.createIndexSql);
        break;
      }
      case 'DROP_INDEX': {
        await fns.query(client, results, getDropIndexQuery(action.indexName));
        break;
      }
      case 'DROP_INVALID_INDEX': {
        await fns.dropInvalidIndexConcurrently(client, results, action.schemaName, action.indexName);
        break;
      }
      case 'REINDEX_CONCURRENTLY': {
        await fns.reindexConcurrently(client, results, action.target, action.name);
        break;
      }
      case 'ADD_CONSTRAINT': {
        await fns.nonBlockingAddCheckConstraint(
          client,
          results,
          action.tableName,
          action.constraintName,
          action.constraintExpression
        );
        break;
      }
    }
  }
}

function writeSchema(b: FileBuilder, actions: MigrationAction[]): void {
  b.append(String.raw`\set ON_ERROR_STOP true`);
  b.append(String.raw`\set QUIET on`);
  b.newLine();

  b.appendNoWrap(String.raw`DROP DATABASE IF EXISTS medplum;`);
  b.appendNoWrap(String.raw`CREATE DATABASE medplum;`);
  b.newLine();

  b.appendNoWrap(String.raw`\c medplum`);
  b.newLine();

  b.append('DO $$');
  b.append('BEGIN');
  b.append(`  IF current_database() NOT IN ('medplum') THEN`);
  b.append(`    RAISE EXCEPTION 'Connected to wrong database: %', current_database();`);
  b.append('  END IF;');
  b.append('END $$;');
  b.newLine();

  b.appendNoWrap(`CREATE EXTENSION IF NOT EXISTS btree_gin;`);
  b.appendNoWrap(`CREATE EXTENSION IF NOT EXISTS btree_gist;`);
  b.appendNoWrap(`CREATE EXTENSION IF NOT EXISTS pg_trgm;`);
  b.appendNoWrap(`CREATE EXTENSION IF NOT EXISTS pgstattuple;`);
  b.newLine();

  for (const action of actions) {
    switch (action.type) {
      case 'CREATE_FUNCTION': {
        b.appendNoWrap(ensureEndsWithSemicolon(escapeUnicode(action.createQuery)));
        b.newLine();
        break;
      }
      case 'CREATE_TABLE': {
        const queries = getCreateTableQueries(action.definition, { includeIfExists: false });
        for (const query of queries) {
          b.appendNoWrap(ensureEndsWithSemicolon(query));
        }
        b.newLine();
        break;
      }
      default:
        throw new Error('Unsupported writeSchema action type: ' + action.type);
    }
  }
}

export function writePostDeployActionsToBuilder(b: FileBuilder, actions: MigrationAction[]): void {
  b.append("import type { PoolClient } from 'pg';");
  b.append("import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';");
  b.append("import * as fns from '../migrate-functions';");
  b.append("import type { MigrationActionResult } from '../types';");
  b.append("import type { CustomPostDeployMigration } from './types';");
  b.newLine();
  b.append('export const migration: CustomPostDeployMigration = {');
  b.append("  type: 'custom',");
  b.append('  prepareJobData: prepareCustomMigrationJobData,');
  b.append('  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),');
  b.append('};');
  b.newLine();
  b.append('// prettier-ignore'); // To prevent prettier from reformatting the SQL statements
  b.append('async function callback(client: PoolClient, results: MigrationActionResult[]): Promise<void> {');
  b.indentCount++;
  writeActionsToBuilder(b, actions);
  b.indentCount--;
  b.append('}');
}

export function writePreDeployActionsToBuilder(b: FileBuilder, actions: MigrationAction[]): void {
  b.append("import type { PoolClient } from 'pg';");
  b.append("import * as fns from '../migrate-functions';");
  b.newLine();
  b.append('// prettier-ignore'); // To prevent prettier from reformatting the SQL statements
  b.append('export async function run(client: PoolClient): Promise<void> {');
  b.indentCount++;
  b.append('const results: { name: string; durationMs: number }[] = []');
  writeActionsToBuilder(b, actions);
  b.indentCount--;
  b.append('}');
}

export function writeActionsToBuilder(b: FileBuilder, actions: MigrationAction[]): void {
  for (const action of actions) {
    switch (action.type) {
      case 'ANALYZE_TABLE':
        b.appendNoWrap(`await fns.analyzeTable(client, results, '${action.tableName}');`);
        break;
      case 'CREATE_FUNCTION': {
        b.appendNoWrap(`await fns.query(client, results, \`${escapeUnicode(action.createQuery)}\`);`);
        break;
      }
      case 'CREATE_TABLE': {
        const queries = getCreateTableQueries(action.definition, { includeIfExists: true });
        for (const query of queries) {
          b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        }
        break;
      }
      case 'DROP_TABLE': {
        const query = getDropTableQuery(action.tableName);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'ADD_COLUMN': {
        const query = getAddColumnQuery(action.tableName, action.columnDefinition);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'DROP_COLUMN': {
        const query = getDropColumnQuery(action.tableName, action.columnName);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'ALTER_COLUMN_SET_DEFAULT': {
        const query = getAlterColumnSetDefaultQuery(action.tableName, action.columnName, action.defaultValue);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'ALTER_COLUMN_DROP_DEFAULT': {
        const query = getAlterColumnDropDefaultQuery(action.tableName, action.columnName);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'ALTER_COLUMN_UPDATE_NOT_NULL': {
        if (action.notNull) {
          b.appendNoWrap(
            `await fns.nonBlockingAlterColumnNotNull(client, results, \`${action.tableName}\`, \`${action.columnName}\`);`
          );
        } else {
          const query = getAlterColumnUpdateNotNullQuery(action.tableName, action.columnName, action.notNull);
          b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        }
        break;
      }
      case 'ALTER_COLUMN_TYPE': {
        const query = getAlterColumnTypeQuery(action.tableName, action.columnName, action.columnType);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'CREATE_INDEX': {
        b.appendNoWrap(
          `await fns.idempotentCreateIndex(client, results, '${action.indexName}', \`${action.createIndexSql}\`);`
        );
        break;
      }
      case 'DROP_INDEX': {
        const query = getDropIndexQuery(action.indexName);
        b.appendNoWrap(`await fns.query(client, results, \`${query}\`);`);
        break;
      }
      case 'DROP_INVALID_INDEX': {
        b.appendNoWrap(
          `await fns.dropInvalidIndexConcurrently(client, results, '${action.schemaName}', '${action.indexName}');`
        );
        break;
      }
      case 'REINDEX_CONCURRENTLY': {
        b.appendNoWrap(
          `await fns.reindexConcurrently(client, results, '${action.target}', ${JSON.stringify(action.name)});`
        );
        break;
      }
      case 'ADD_CONSTRAINT': {
        b.appendNoWrap(
          `await fns.nonBlockingAddConstraint(client, results, '${action.tableName}', '${action.constraintName}', \`${action.constraintExpression}\`);`
        );
        break;
      }
      default: {
        action satisfies never;
        throw new Error('Unsupported action type', { cause: action });
      }
    }
  }
}

function generateColumnsActions(startTable: TableDefinition, targetTable: TableDefinition): PhasalMigration {
  let actions: PhasalMigration = {
    preDeploy: [],
    postDeploy: [],
  };
  for (const targetColumn of targetTable.columns) {
    const startColumn = startTable.columns.find((c) => c.name === targetColumn.name);
    if (!startColumn) {
      actions.preDeploy.push({ type: 'ADD_COLUMN', tableName: targetTable.name, columnDefinition: targetColumn });
    } else if (!columnDefinitionsEqual(startTable, startColumn, targetColumn)) {
      actions = combine([actions, generateAlterColumnActions(targetTable, startColumn, targetColumn)]);
    }
  }
  for (const startColumn of startTable.columns) {
    if (!targetTable.columns.some((c) => c.name === startColumn.name)) {
      actions.postDeploy.push({ type: 'DROP_COLUMN', tableName: targetTable.name, columnName: startColumn.name });
    }
  }
  return actions;
}

function generateAlterColumnActions(
  tableDefinition: TableDefinition,
  startDef: ColumnDefinition,
  targetDef: ColumnDefinition
): PhasalMigration {
  const actions: PhasalMigration = {
    preDeploy: [],
    postDeploy: [],
  };
  if (startDef.defaultValue !== targetDef.defaultValue) {
    if (targetDef.defaultValue) {
      actions.postDeploy.push({
        type: 'ALTER_COLUMN_SET_DEFAULT',
        tableName: tableDefinition.name,
        columnName: targetDef.name,
        defaultValue: targetDef.defaultValue,
      });
    } else {
      actions.postDeploy.push({
        type: 'ALTER_COLUMN_DROP_DEFAULT',
        tableName: tableDefinition.name,
        columnName: targetDef.name,
      });
    }
  }

  if (startDef.notNull !== targetDef.notNull) {
    actions.postDeploy.push({
      type: 'ALTER_COLUMN_UPDATE_NOT_NULL',
      tableName: tableDefinition.name,
      columnName: targetDef.name,
      notNull: targetDef.notNull ?? false,
    });
  }

  if (startDef.type !== targetDef.type) {
    actions.postDeploy.push({
      type: 'ALTER_COLUMN_TYPE',
      tableName: tableDefinition.name,
      columnName: targetDef.name,
      columnType: targetDef.type,
    });
  }
  return actions;
}

export function getCreateTableQueries(tableDef: TableDefinition, options: { includeIfExists: boolean }): string[] {
  const queries: string[] = [];
  const createTableLines = [];
  for (const column of tableDef.columns) {
    const parts: string[] = [escapeIdentifier(column.name), column.type];
    if (column.identity) {
      parts.push(`GENERATED ${column.identity} AS IDENTITY`);
    }
    if (column.primaryKey) {
      parts.push('PRIMARY KEY');
    }
    if (column.notNull && !column.primaryKey && !column.identity) {
      parts.push('NOT NULL');
    }
    if (column.defaultValue) {
      assert(
        column.identity === undefined,
        `Cannot set default value on identity column ${tableDef.name}.${column.name}`
      );
      parts.push(`DEFAULT ${column.defaultValue}`);
    }
    createTableLines.push(`  ${parts.join(' ')}`);
  }

  if (tableDef.compositePrimaryKey !== undefined && tableDef.compositePrimaryKey.length > 0) {
    createTableLines.push(`  PRIMARY KEY (${tableDef.compositePrimaryKey.map(escapeMixedCaseIdentifier).join(', ')})`);
  }

  for (const constraint of tableDef.constraints ?? EMPTY) {
    assert(constraint.type === 'check', `Unsupported constraint type: ${constraint.type}`);
    createTableLines.push(`  CONSTRAINT "${constraint.name}" CHECK (${constraint.expression})`);
  }

  queries.push(
    [
      `CREATE TABLE ${options.includeIfExists ? 'IF NOT EXISTS ' : ''}${escapeIdentifier(tableDef.name)} (`,
      createTableLines.join(',\n'),
      ')',
    ].join('\n')
  );

  for (const indexDef of tableDef.indexes) {
    if (indexDef.primaryKey) {
      continue;
    }
    const indexName = getIndexName(tableDef.name, indexDef);
    const createIndexSql = buildIndexSql(tableDef.name, indexName, indexDef, {
      concurrent: false,
      ifNotExists: options.includeIfExists,
    });
    queries.push(createIndexSql);
  }

  return queries;
}

function getDropTableQuery(tableName: string): string {
  return `DROP TABLE IF EXISTS "${tableName}"`;
}

function getAddColumnQuery(tableName: string, columnDefinition: ColumnDefinition): string {
  const { name, type, notNull, primaryKey, defaultValue } = columnDefinition;
  return `ALTER TABLE IF EXISTS "${tableName}" ADD COLUMN IF NOT EXISTS "${name}" ${type}${notNull ? ' NOT NULL' : ''}${primaryKey ? ' PRIMARY KEY' : ''}${defaultValue ? ' DEFAULT ' + defaultValue : ''}`;
}

function getDropColumnQuery(tableName: string, columnName: string): string {
  return `ALTER TABLE IF EXISTS "${tableName}" DROP COLUMN IF EXISTS "${columnName}"`;
}

function getAlterColumnSetDefaultQuery(tableName: string, columnName: string, defaultValue: string): string {
  return `ALTER TABLE IF EXISTS "${tableName}" ALTER COLUMN "${columnName}" SET DEFAULT ${defaultValue}`;
}

function getAlterColumnDropDefaultQuery(tableName: string, columnName: string): string {
  return `ALTER TABLE IF EXISTS "${tableName}" ALTER COLUMN "${columnName}" DROP DEFAULT`;
}

function getAlterColumnUpdateNotNullQuery(tableName: string, columnName: string, notNull: boolean): string {
  return `ALTER TABLE IF EXISTS "${tableName}" ALTER COLUMN "${columnName}" ${notNull ? 'SET' : 'DROP'} NOT NULL`;
}

function getAlterColumnTypeQuery(tableName: string, columnName: string, columnType: string): string {
  return `ALTER TABLE IF EXISTS "${tableName}" ALTER COLUMN "${columnName}" TYPE ${columnType}`;
}

function getDropIndexQuery(indexName: string): string {
  return `DROP INDEX CONCURRENTLY IF EXISTS "${indexName}"`;
}

export function generateIndexesActions(
  startTable: TableDefinition,
  targetTable: TableDefinition,
  options: BuildMigrationOptions
): PhasalMigration {
  const actions: PhasalMigration = {
    preDeploy: [],
    postDeploy: [],
  };

  const matchedIndexes = new Set<IndexDefinition>();
  const seenIndexNames = new Set<string>();

  const computedIndexes: IndexDefinition[] = [];
  let pkIndex: IndexDefinition | undefined;
  if (targetTable.compositePrimaryKey) {
    pkIndex = {
      columns: targetTable.compositePrimaryKey,
      indexType: 'btree',
      unique: true,
      primaryKey: true,
    };
  } else {
    const pkColumn = targetTable.columns.find((c) => c.primaryKey);
    if (pkColumn) {
      pkIndex = {
        columns: [pkColumn.name],
        indexType: 'btree',
        unique: true,
        primaryKey: true,
      };
    }
  }
  if (pkIndex) {
    computedIndexes.push(pkIndex);
  }
  for (const targetIndex of [...targetTable.indexes, ...computedIndexes]) {
    const indexName = getIndexName(targetTable.name, targetIndex);
    assert(!seenIndexNames.has(indexName), new Error('Duplicate index name: ' + indexName, { cause: targetIndex }));
    seenIndexNames.add(indexName);

    // A physical index can satisfy multiple structurally identical target declarations, such as a unique index
    // declaration that duplicates a primary key. Preserve that compatibility while preferring the expected name.
    const matchingStartIndexes = startTable.indexes.filter((i) => indexDefinitionsEqual(i, targetIndex));
    // REINDEX CONCURRENTLY can leave a duplicate _ccnew/_ccold index behind after a failure. Prefer the expected
    // name, then any established legacy name, so the temporary copy is the index classified as unmatched.
    const startIndex =
      matchingStartIndexes.find((i) => parseIndexName(i.indexdef ?? '') === indexName) ??
      matchingStartIndexes.find((i) => !isConcurrentReindexTemporaryIndex(i)) ??
      matchingStartIndexes[0];
    if (startIndex) {
      matchedIndexes.add(startIndex);
    } else {
      const createIndexSql = buildIndexSql(targetTable.name, indexName, targetIndex, {
        concurrent: true,
        ifNotExists: true,
      });
      actions.postDeploy.push({ type: 'CREATE_INDEX', indexName, createIndexSql });
    }
  }

  for (const startIndex of startTable.indexes) {
    if (!matchedIndexes.has(startIndex)) {
      globalLogger.info(
        `[${startTable.name}] Existing index should not exist: ${startIndex.indexdef || JSON.stringify(startIndex)}`
      );
      if (options?.dropUnmatchedIndexes) {
        const indexName = parseIndexName(startIndex.indexdef ?? '');
        assert(indexName, new Error('Could not extract index name from ' + startIndex.indexdef, { cause: startIndex }));
        actions.preDeploy.push({ type: 'DROP_INDEX', indexName });
      }
    }
  }
  return actions;
}

function isConcurrentReindexTemporaryIndex(index: IndexDefinition): boolean {
  return /_cc(?:new|old)\d*$/.test(parseIndexName(index.indexdef ?? '') ?? '');
}

export function generateConstraintsActions(startTable: TableDefinition, targetTable: TableDefinition): PhasalMigration {
  const actions: PhasalMigration = {
    preDeploy: [],
    postDeploy: [],
  };

  const matchedConstraints = new Set<CheckConstraintDefinition>();
  const seenNames = new Set<string>();

  for (const targetConstraint of targetTable.constraints ?? EMPTY) {
    assert(
      !seenNames.has(targetConstraint.name),
      new Error('Duplicate constraint name: ' + targetConstraint.name, { cause: targetConstraint })
    );
    seenNames.add(targetConstraint.name);

    const startConstraint = startTable.constraints?.find((c) => constraintDefinitionsEqual(c, targetConstraint));
    if (startConstraint) {
      matchedConstraints.add(startConstraint);
    } else {
      actions.postDeploy.push({
        type: 'ADD_CONSTRAINT',
        tableName: targetTable.name,
        constraintName: targetConstraint.name,
        constraintExpression: targetConstraint.expression,
      });
    }
  }

  for (const startConstraint of startTable.constraints ?? EMPTY) {
    if (!matchedConstraints.has(startConstraint)) {
      globalLogger.info(
        `[${startTable.name}] Existing constraint should not exist: ${startConstraint.expression || JSON.stringify(startConstraint)}`
      );
    }
  }
  return actions;
}

function getIndexName(tableName: string, index: IndexDefinition): string {
  if (index.indexNameOverride) {
    return index.indexNameOverride;
  }

  if (index.primaryKey) {
    return tableName + '_pkey';
  }

  let columnNames = index.columns.map((c) => (typeof c === 'string' ? c : c.name));
  let suffix = index.indexNameSuffix ?? 'idx';

  // Range indexes end with (value, valueSort); name them by the value column, after any prefix columns
  const [value, sort] = index.columns.slice(-2);
  if (index.columns.length >= 2 && isString(value) && isString(sort) && sort === `${value}Sort`) {
    columnNames = columnNames.slice(0, -1);
    suffix = 'sorted_idx';
  }

  let indexName = applyAbbreviations(tableName, TableNameAbbreviations) + '_';
  indexName += columnNames.map((c) => applyAbbreviations(c, ColumnNameAbbreviations)).join('_');
  indexName += '_' + suffix;

  assert(indexName.length <= 63, 'Index name too long: ' + indexName);
  return indexName;
}

function buildIndexSql(
  tableName: string,
  indexName: string,
  index: IndexDefinition,
  options: { concurrent: boolean; ifNotExists: boolean }
): string {
  let result = 'CREATE ';

  if (index.unique) {
    result += 'UNIQUE ';
  }

  result += 'INDEX ';

  if (options.concurrent) {
    result += 'CONCURRENTLY ';
  }

  if (options.ifNotExists) {
    result += 'IF NOT EXISTS ';
  }

  result += '"';
  result += indexName;
  result += '" ON "';
  result += tableName;
  result += '" ';

  if (index.indexType !== 'btree') {
    result += 'USING ' + index.indexType + ' ';
  }

  result += '(';
  result += index.columns.map((c) => (typeof c === 'string' ? `"${c}"` : c.expression)).join(', ');
  result += ')';

  if (index.include) {
    result += ' INCLUDE (';
    result += index.include.map((c) => `"${c}"`).join(', ');
    result += ')';
  }

  if (index.fastupdate !== undefined) {
    assert(index.indexType === 'gin', `fastupdate is only supported for GIN indexes: ${indexName}`);
    result += ` WITH (fastupdate = ${index.fastupdate ? 'on' : 'off'})`;
  }

  if (index.where) {
    result += ' WHERE (';
    result += index.where;
    result += ')';
  }

  return result;
}

export function indexDefinitionsEqual(a: IndexDefinition, b: IndexDefinition): boolean {
  // An unspecified fastupdate means "no opinion", so it only differs when both sides set it
  if (a.fastupdate !== undefined && b.fastupdate !== undefined && a.fastupdate !== b.fastupdate) {
    return false;
  }

  const [aPrime, bPrime] = [a, b].map((d) => {
    return {
      ...d,
      unique: (d.primaryKey || d.unique) ?? false,
      // parseIndexDefinition does not include primary key information
      primaryKey: undefined,
      // for expressions, ignore names since those are only used for index name generation
      columns: d.columns.map((c) => (typeof c === 'string' ? c : c.expression)),
      // don't care about these
      indexNameOverride: undefined,
      indexNameSuffix: undefined,
      indexdef: undefined,
      fastupdate: undefined,
    };
  });

  return deepEquals(aPrime, bPrime);
}

/**
 * Translate SERIAL types to INT types based on {@link https://www.postgresql.org/docs/16/datatype-numeric.html#DATATYPE-SERIAL}
 * Translate IDENTITY types to NOT NULL
 *
 * @param tableDef - the table definition
 * @param inputColumnDef - the column definition to desugar
 * @returns the desugared column definition if it was a SERIAL/IDENTITY column, otherwise the original column definition
 */
function desugarColumnDefinition(tableDef: TableDefinition, inputColumnDef: ColumnDefinition): ColumnDefinition {
  if (SerialColumnTypes.has(inputColumnDef.type.toLocaleUpperCase())) {
    const columnDef = deepClone(inputColumnDef);
    columnDef.type = columnDef.type.toLocaleUpperCase().replace('SERIAL', 'INT');
    columnDef.notNull = true;
    const sequenceName = [tableDef.name, columnDef.name, 'seq'].join('_');
    columnDef.defaultValue = `nextval('${escapeIdentifier(sequenceName)}'::regclass)`;
    return columnDef;
  }

  if (inputColumnDef.identity) {
    const columnDef = deepClone(inputColumnDef);
    columnDef.identity = undefined;
    columnDef.notNull = true;
    return columnDef;
  }

  return inputColumnDef;
}

export function columnDefinitionsEqual(table: TableDefinition, a: ColumnDefinition, b: ColumnDefinition): boolean {
  // Populate optional fields with default values before comparing
  for (const def of [a, b]) {
    def.defaultValue ??= undefined;
    def.notNull ??= false;
    def.primaryKey ??= false;
  }

  // deepEquals has FHIR-specific logic, but ColumnDefinition is simple enough that it works fine
  return deepEquals(desugarColumnDefinition(table, a), desugarColumnDefinition(table, b));
}

export function constraintDefinitionsEqual(a: CheckConstraintDefinition, b: CheckConstraintDefinition): boolean {
  return deepEquals({ ...a, valid: undefined }, { ...b, valid: undefined });
}

function applyAbbreviations(name: string, abbreviations: Record<string, string | undefined>): string {
  let result = name;

  // Shorten _References suffix to _Refs
  if (result.endsWith('_References')) {
    result = result.slice(0, -'References'.length) + 'Refs';
  }

  for (const [original, abbrev] of Object.entries(abbreviations as Record<string, string>)) {
    result = result.replace(original, abbrev);
  }
  return result;
}

function ensureEndsWithSemicolon(query: string): string {
  if (query.endsWith(';')) {
    return query;
  }
  return query + ';';
}

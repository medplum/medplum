// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { FileBuilder, loadDataType } from '@medplum/core';
import { escapeIdentifier } from 'pg';
import type { Mock, MockInstance } from 'vitest';
import { loadTestConfig } from '../config/loader';
import { closeDatabase, DatabaseMode, getDatabasePool, initDatabase } from '../database';
import { GLOBAL_SHARD_ID } from '../fhir/sharding';
import { globalLogger } from '../logger';
import {
  buildCreateTables,
  buildSchema,
  columnDefinitionsEqual,
  combine,
  executeMigrationActions,
  generateConstraintsActions,
  generateIndexesActions,
  generateMigrationActions,
  getCreateTableQueries,
  indexStructureDefinitionsAndSearchParameters,
  parseIndexName,
  writeActionsToBuilder,
  writePostDeployActionsToBuilder,
  writePreDeployActionsToBuilder,
} from './migrate';
import * as fns from './migrate-functions';
import type {
  ColumnDefinition,
  MigrationAction,
  MigrationActionResult,
  SchemaDefinition,
  TableDefinition,
} from './types';

describe('Generator', () => {
  let consoleLogSpy: MockInstance;
  beforeAll(async () => {
    indexStructureDefinitionsAndSearchParameters();

    const config = await loadTestConfig();
    await initDatabase(config);
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterAll(async () => {
    consoleLogSpy.mockRestore();
    await closeDatabase();
  });

  describe('buildSchema', () => {
    test('generates schema without errors', () => {
      const schemaBuilder = new FileBuilder();
      buildSchema(schemaBuilder);
      expect(() => schemaBuilder.toString()).not.toThrow();
    });

    test('creates btree_gist extension', () => {
      const schemaBuilder = new FileBuilder();
      buildSchema(schemaBuilder);
      expect(schemaBuilder.toString()).toContain('CREATE EXTENSION IF NOT EXISTS btree_gist;');
    });
  });

  describe('generateMigrationActions', () => {
    const shardId = GLOBAL_SHARD_ID;
    test('generates migration without errors', async () => {
      await expect(
        generateMigrationActions({
          dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
          dropUnmatchedIndexes: false,
          analyzeResourceTables: true,
        })
      ).resolves.toBeDefined();
    });

    test('returns PhasalMigration with preDeploy and postDeploy arrays', async () => {
      const result = await generateMigrationActions({
        dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
        dropUnmatchedIndexes: false,
        analyzeResourceTables: false,
      });

      expect(result).toHaveProperty('preDeploy');
      expect(result).toHaveProperty('postDeploy');
      expect(Array.isArray(result.preDeploy)).toBe(true);
      expect(Array.isArray(result.postDeploy)).toBe(true);
    });

    test('creating a new table is a preDeploy migration', async () => {
      // create a fake data type to build migrations for
      loadDataType({
        resourceType: 'StructureDefinition',
        id: 'TestExample',
        name: 'TestExample',
        url: 'https://medplum.com/fhir/StructureDefinition/TestExample',
        status: 'draft',
        description: 'Fake resource used for test examples',
        kind: 'resource',
        abstract: false,
        type: 'TestExample',
        baseDefinition: 'http://hl7.org/fhir/StructureDefinition/DomainResource',
        snapshot: {
          element: [
            {
              id: 'TestExample',
              path: 'TestExample',
              min: 0,
              max: '*',
            },
            {
              id: 'TestExample.id',
              path: 'TestExample.id',
              min: 0,
              max: '1',
              type: [{ code: 'string' }],
            },
          ],
        },
      });

      const result = await generateMigrationActions({
        dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
      });

      expect(result.preDeploy).toContainEqual(expect.objectContaining({ type: 'CREATE_TABLE' }));

      expect(result.postDeploy).not.toContainEqual(expect.objectContaining({ type: 'CREATE_TABLE' }));
    });
  });

  describe('combine', () => {
    test('merges multiple PhasalMigration objects', () => {
      const action1: MigrationAction = { type: 'DROP_INDEX', indexName: 'idx1' };
      const action2: MigrationAction = { type: 'CREATE_INDEX', indexName: 'idx2', createIndexSql: 'CREATE INDEX ...' };
      const action3: MigrationAction = { type: 'DROP_INDEX', indexName: 'idx3' };

      const result = combine([
        { preDeploy: [action1], postDeploy: [action2] },
        { preDeploy: [action3], postDeploy: [] },
      ]);

      expect(result.preDeploy).toEqual([action1, action3]);
      expect(result.postDeploy).toEqual([action2]);
    });

    test('preserves action order within each phase', () => {
      const actions: MigrationAction[] = [
        { type: 'DROP_INDEX', indexName: 'idx1' },
        { type: 'DROP_INDEX', indexName: 'idx2' },
        { type: 'DROP_INDEX', indexName: 'idx3' },
      ];

      const result = combine([
        { preDeploy: [actions[0]], postDeploy: [] },
        { preDeploy: [actions[1]], postDeploy: [] },
        { preDeploy: [actions[2]], postDeploy: [] },
      ]);

      expect(result.preDeploy).toEqual(actions);
    });
  });

  describe('buildCreateTables', () => {
    test('Patient', () => {
      const result: SchemaDefinition = { tables: [], functions: [] };
      buildCreateTables(result, 'Patient');
      expect(result.tables.map((t) => t.name)).toStrictEqual(['Patient', 'Patient_History', 'Patient_References']);

      const table = result.tables.find((t) => t.name === 'Patient') as TableDefinition;
      expect(table).toBeDefined();

      const tokenCodes = [
        '_compartmentIdentifier',
        '_security',
        '_tag',
        'email',
        'generalPractitionerIdentifier',
        'identifier',
        'language',
        'linkIdentifier',
        'organizationIdentifier',
        'phone',
        'telecom',
      ];

      const sharedTokenCodes = [
        '_compartmentIdentifier',
        '_security',
        'generalPractitionerIdentifier',
        'linkIdentifier',
        'organizationIdentifier',
      ];

      const expectedColumns: ColumnDefinition[] = [
        {
          name: 'id',
          type: 'UUID',
          primaryKey: true,
          notNull: true,
        },
        {
          name: 'content',
          type: 'TEXT',
          notNull: true,
        },
        {
          name: 'lastUpdated',
          type: 'TIMESTAMPTZ',
          notNull: true,
        },
        {
          name: 'deleted',
          type: 'BOOLEAN',
          notNull: true,
          defaultValue: 'false',
        },
        {
          name: 'compartments',
          type: 'UUID[]',
          notNull: true,
        },
        {
          name: 'projectId',
          type: 'UUID',
          notNull: true,
        },
        {
          name: '__version',
          type: 'INTEGER',
          notNull: true,
        },
        {
          name: '_source',
          type: 'TEXT',
        },
        {
          name: '_profile',
          type: 'TEXT[]',
        },
        {
          name: 'active',
          type: 'BOOLEAN',
          notNull: false,
        },
        {
          name: 'birthdate',
          type: 'DATE',
          notNull: false,
        },
        {
          name: 'deathDate',
          type: 'TIMESTAMPTZ',
          notNull: false,
        },
        {
          name: 'deceased',
          type: 'BOOLEAN',
          notNull: false,
        },
        {
          name: 'gender',
          type: 'TEXT',
          notNull: false,
        },
        {
          name: 'generalPractitioner',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: 'link',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: 'organization',
          type: 'TEXT',
          notNull: false,
        },
        {
          name: 'phonetic',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: 'ethnicity',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: 'genderIdentity',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: 'race',
          type: 'TEXT[]',
          notNull: false,
        },
        {
          name: '__sharedTokens',
          type: 'UUID[]',
        },
        {
          name: '__sharedTokensText',
          type: 'TEXT[]',
        },
        {
          name: '__familySort',
          type: 'TEXT',
        },
        {
          name: '__givenSort',
          type: 'TEXT',
        },
        {
          name: '__nameSort',
          type: 'TEXT',
        },
        ...tokenCodes.flatMap((code) => {
          // both dedicated and shared tokens have a sort column
          const expectedCols = [
            {
              name: `__${code}Sort`,
              type: 'TEXT',
            },
          ];

          // add dedicated columns
          if (!sharedTokenCodes.includes(code)) {
            expectedCols.push(
              {
                name: `__${code}`,
                type: 'UUID[]',
              },
              {
                name: `__${code}Text`,
                type: 'TEXT[]',
              }
            );
          }

          return expectedCols;
        }),
        {
          name: '__birthdate',
          type: 'DATERANGE',
        },
        {
          name: '__birthdateSort',
          type: 'DATE',
        },
        {
          name: '__deathDate',
          type: 'TSTZRANGE',
        },
        {
          name: '__deathDateSort',
          type: 'TIMESTAMPTZ',
        },
      ];

      const sortFn = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);
      const actual: ColumnDefinition[] = toSorted(table.columns, sortFn);
      const expected = toSorted(expectedColumns, sortFn);
      expect(actual.map((c) => c.name)).toStrictEqual(expected.map((c) => c.name));
      for (let i = 0; i < actual.length; i++) {
        expect(columnDefinitionsEqual(table, actual[i], expected[i])).toBe(true);
      }
    });

    describe('search parameter index variants', () => {
      function getTable(resourceType: 'Task' | 'Appointment' | 'Observation' | 'MedicationRequest'): TableDefinition {
        const result: SchemaDefinition = { tables: [], functions: [] };
        buildCreateTables(result, resourceType);
        return result.tables.find((t) => t.name === resourceType) as TableDefinition;
      }

      function getIndexColumns(table: TableDefinition): string[][] {
        return table.indexes.map((i) => i.columns.map((c) => (typeof c === 'string' ? c : c.name)));
      }

      test('Task indexes replaced with project-scoped variants', () => {
        const columns = getIndexColumns(getTable('Task'));
        expect(columns).toContainEqual(['projectId', 'status', 'lastUpdated']);
        expect(columns).toContainEqual(['projectId', 'authoredOn']);
        expect(columns).toContainEqual(['projectId', 'dueDate']);
        expect(columns).toContainEqual(['projectId', 'priority']);
        expect(columns).toContainEqual(['projectId', '___tag']);
        expect(columns).toContainEqual(['projectId', '___tagTextTrgm']);
        expect(columns).toContainEqual(['projectId', '__code']);
        expect(columns).toContainEqual(['projectId', '__codeTextTrgm']);
        expect(columns).toContainEqual(['projectId', '__dueDate', '__dueDateSort']);
        expect(columns).toContainEqual(['projectId', '__authoredOn', '__authoredOnSort']);

        for (const plain of [
          ['status'],
          ['authoredOn'],
          ['dueDate'],
          ['priority'],
          ['___tag'],
          ['___tagTextTrgm'],
          ['__code'],
          ['__codeTextTrgm'],
          ['__dueDate', '__dueDateSort'],
          ['__authoredOn', '__authoredOnSort'],
        ]) {
          expect(columns).not.toContainEqual(plain);
        }
      });

      test('date project-scopes btree index but leaves range index unscoped', () => {
        const table = getTable('Appointment');
        const columns = getIndexColumns(table);
        expect(columns).toContainEqual(['date']);
        expect(columns).toContainEqual(['projectId', 'date']);
        expect(columns).toContainEqual(['__date', '__dateSort']);
        expect(columns).not.toContainEqual(['projectId', '__date', '__dateSort']);

        const queries = getCreateTableQueries(table, { includeIfExists: false });
        expect(queries).toContain(
          'CREATE INDEX "Appointment___date_sorted_idx" ON "Appointment" USING gist ("__date", "__dateSort")'
        );
        expect(queries).toContain(
          'CREATE INDEX "Appointment___end_sorted_idx" ON "Appointment" USING gist ("__end", "__endSort")'
        );
      });

      test('array date is not project-scoped', () => {
        const columns = getIndexColumns(getTable('MedicationRequest'));
        expect(columns).toContainEqual(['date']);
        expect(columns).toContainEqual(['__date', '__dateSort']);
        expect(columns).not.toContainEqual(['projectId', 'date']);
        expect(columns).not.toContainEqual(['projectId', '__date', '__dateSort']);
      });

      test('Observation subject with date sort suffix', () => {
        const columns = getIndexColumns(getTable('Observation'));
        expect(columns).toContainEqual(['subject']);
        expect(columns).toContainEqual(['subject', 'date']);
      });

      test('HumanName project-scopes its GIN indexes and keeps unscoped btree ones', () => {
        const schemaBuilder = new FileBuilder();
        buildSchema(schemaBuilder);
        const schema = schemaBuilder.toString();

        expect(schema).toContain('"projectId" UUID');
        for (const column of ['name', 'given', 'family']) {
          expect(schema).toContain(`CREATE INDEX "HumanName_${column}_idx" ON "HumanName" ("${column}");`);
          expect(schema).toContain(
            `CREATE INDEX "HumanName_projectId_${column}_idx" ON "HumanName" ("projectId", "${column}");`
          );
          expect(schema).not.toContain(`"HumanName_${column}Trgm_idx"`);
          expect(schema).toContain(
            `CREATE INDEX "HumanName_projectId_${column}Trgm_idx" ON "HumanName" USING gin ("projectId", ${column} gin_trgm_ops);`
          );
          expect(schema).not.toContain(`"HumanName_${column}_idx_tsv"`);
          expect(schema).toContain(
            `CREATE INDEX "HumanName_projectId_${column}_idx_tsv" ON "HumanName" USING gin ("projectId", `
          );
        }
        expect(schema).not.toContain('"HumanName_projectId_resourceId_idx"');
      });

      test('Address replaces unscoped GIN indexes with project-scoped ones', () => {
        const schemaBuilder = new FileBuilder();
        buildSchema(schemaBuilder);
        const schema = schemaBuilder.toString();

        for (const column of ['address', 'city', 'country', 'postalCode', 'state', 'use']) {
          expect(schema).not.toContain(`"Address_${column}_idx_tsv"`);
          expect(schema).toContain(
            `CREATE INDEX "Address_projectId_${column}_idx_tsv" ON "Address" USING gin ("projectId", `
          );
        }
      });
    });

    describe('identity columns', () => {
      test('create table', () => {
        const tableDef: TableDefinition = {
          name: 'IdentityColumns',
          columns: [
            {
              name: 'id',
              type: 'BIGINT',
              primaryKey: true,
              identity: 'ALWAYS',
            },
            {
              name: 'byDefaultId',
              type: 'BIGINT',
              primaryKey: true,
              identity: 'BY DEFAULT',
            },
          ],
          indexes: [],
        };
        const queries = getCreateTableQueries(tableDef, { includeIfExists: false });
        expect(queries).toStrictEqual([
          [
            'CREATE TABLE "IdentityColumns" (',
            '  "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
            '  "byDefaultId" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY',
            ')',
          ].join('\n'),
        ]);
      });

      test('identity column with defaultValue', () => {
        const tableDef: TableDefinition = {
          name: 'IdentityColumns',
          columns: [
            {
              name: 'id',
              type: 'BIGINT',
              primaryKey: true,
              identity: 'ALWAYS',
              defaultValue: `nextval('${escapeIdentifier('IdentityColumns_id_seq')}::regclass)`,
            },
          ],
          indexes: [],
        };
        expect(() => getCreateTableQueries(tableDef, { includeIfExists: false })).toThrow(
          'Cannot set default value on identity column IdentityColumns.id'
        );
      });
    });
  });

  describe('generateConstraintsActions', () => {
    test('logs when start has an unmatched constraint', () => {
      const loggerSpy = vi.spyOn(globalLogger, 'info').mockImplementation(() => {});

      const startTable: TableDefinition = {
        name: 'TestTable',
        columns: [{ name: 'id', type: 'UUID', primaryKey: true, notNull: true }],
        indexes: [],
        constraints: [{ type: 'check', name: 'leftover_check', expression: 'id IS NOT NULL' }],
      };
      const targetTable: TableDefinition = {
        name: 'TestTable',
        columns: [{ name: 'id', type: 'UUID', primaryKey: true, notNull: true }],
        indexes: [],
        constraints: [],
      };

      const result = generateConstraintsActions(startTable, targetTable);

      expect(result.preDeploy).toEqual([]);
      expect(result.postDeploy).toEqual([]);
      expect(loggerSpy).toHaveBeenCalledWith('[TestTable] Existing constraint should not exist: id IS NOT NULL');

      loggerSpy.mockRestore();
    });
  });

  describe('generateIndexesActions', () => {
    const shardId = GLOBAL_SHARD_ID;
    test('allows a primary key to satisfy a structurally identical unique index declaration', () => {
      const startTable: TableDefinition = {
        name: 'Coding',
        columns: [{ name: 'id', type: 'BIGSERIAL', primaryKey: true }],
        indexes: [
          {
            columns: ['id'],
            indexType: 'btree',
            unique: true,
            indexdef: 'CREATE UNIQUE INDEX "Coding_pkey" ON public."Coding" USING btree (id)',
          },
        ],
      };
      const targetTable: TableDefinition = {
        name: 'Coding',
        columns: [{ name: 'id', type: 'BIGSERIAL', primaryKey: true }],
        indexes: [{ columns: ['id'], indexType: 'btree', unique: true }],
      };

      const result = generateIndexesActions(startTable, targetTable, {
        dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
        dropUnmatchedIndexes: true,
      });

      expect(result).toEqual({ preDeploy: [], postDeploy: [] });
    });

    test('drops concurrent rebuild indexes instead of valid indexes with the same definition', () => {
      const primaryKeyDefinition = {
        columns: ['resourceId', 'targetId', 'code'],
        indexType: 'btree' as const,
        unique: true,
      };
      const targetIdDefinition = {
        columns: ['targetId', 'code'],
        indexType: 'btree' as const,
        include: ['resourceId'],
      };
      const startTable: TableDefinition = {
        name: 'AuditEvent_References',
        columns: [],
        indexes: [
          {
            ...primaryKeyDefinition,
            indexdef:
              'CREATE UNIQUE INDEX "AuditEvent_References_pkey_ccnew" ON public."AuditEvent_References" USING btree ("resourceId", "targetId", code)',
          },
          {
            ...primaryKeyDefinition,
            indexdef:
              'CREATE UNIQUE INDEX "AuditEvent_References_pkey" ON public."AuditEvent_References" USING btree ("resourceId", "targetId", code)',
          },
          {
            ...targetIdDefinition,
            indexdef:
              'CREATE INDEX "AuditEvent_References_targetId_code_idx_ccnew" ON public."AuditEvent_References" USING btree ("targetId", code) INCLUDE ("resourceId")',
          },
          {
            ...targetIdDefinition,
            indexdef:
              'CREATE INDEX "AuditEvent_References_targetId_code_idx" ON public."AuditEvent_References" USING btree ("targetId", code) INCLUDE ("resourceId")',
          },
        ],
      };
      const targetTable: TableDefinition = {
        name: 'AuditEvent_References',
        columns: [],
        compositePrimaryKey: primaryKeyDefinition.columns,
        indexes: [targetIdDefinition],
      };

      const result = generateIndexesActions(startTable, targetTable, {
        dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
        dropUnmatchedIndexes: true,
      });

      expect(result).toEqual({
        preDeploy: [
          { type: 'DROP_INDEX', indexName: 'AuditEvent_References_pkey_ccnew' },
          { type: 'DROP_INDEX', indexName: 'AuditEvent_References_targetId_code_idx_ccnew' },
        ],
        postDeploy: [],
      });
    });

    test('creates GIN index with fastupdate before WHERE', () => {
      const startTable: TableDefinition = { name: 'Task', columns: [], indexes: [] };
      const targetTable: TableDefinition = {
        name: 'Task',
        columns: [],
        indexes: [
          {
            indexNameOverride: 'Task_open_idx',
            indexType: 'gin',
            columns: ['projectId', 'status'],
            where: 'deleted = false',
            fastupdate: false,
          },
        ],
      };

      const result = generateIndexesActions(startTable, targetTable, {
        dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
      });

      expect(result.postDeploy).toEqual([
        {
          type: 'CREATE_INDEX',
          indexName: 'Task_open_idx',
          createIndexSql:
            'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Task_open_idx" ON "Task" USING gin ("projectId", "status") WITH (fastupdate = off) WHERE (deleted = false)',
        },
      ]);
    });

    test('rejects fastupdate on non-GIN index', () => {
      const targetTable: TableDefinition = {
        name: 'Task',
        columns: [],
        indexes: [{ columns: ['status'], indexType: 'btree', fastupdate: false }],
      };

      expect(() =>
        generateIndexesActions({ name: 'Task', columns: [], indexes: [] }, targetTable, {
          dbClient: getDatabasePool(DatabaseMode.WRITER, shardId),
        })
      ).toThrow('fastupdate is only supported for GIN indexes');
    });
  });

  describe('parseIndexName', () => {
    test('parse index name with quotes', () => {
      const indexdef = 'CREATE INDEX "Account_Token_code_idx" ON "Account_Token" USING btree (code)';
      const indexName = parseIndexName(indexdef);
      expect(indexName).toBe('Account_Token_code_idx');
    });

    test('parse index name without quotes', () => {
      const indexdef = 'CREATE INDEX account_token_code_idx ON account_token USING btree (code)';
      const indexName = parseIndexName(indexdef);
      expect(indexName).toBe('account_token_code_idx');
    });
  });
});

function toSorted<T>(array: T[], sortFn: (a: T, b: T) => number): T[] {
  const newArray = Array.from(array);
  newArray.sort(sortFn);
  return newArray;
}

// Shared test fixtures for migration action tests
const testTableDef: TableDefinition = {
  name: 'TestTable',
  columns: [
    { name: 'id', type: 'UUID', primaryKey: true, notNull: true },
    { name: 'name', type: 'TEXT' },
  ],
  indexes: [{ columns: ['name'], indexType: 'btree' }],
};

type MigrationActionTestCase = {
  name: string;
  action: MigrationAction;
  builderExpected: string | string[];
  executionCheck: (mocks: {
    mockQuery: MockInstance;
    mockAnalyzeTable: MockInstance;
    mockDropInvalidIndexConcurrently: MockInstance;
    mockReindexConcurrently: MockInstance;
    mockIdempotentCreateIndex: MockInstance;
    mockNonBlockingAlterColumnNotNull: MockInstance;
    mockNonBlockingAddCheckConstraint: MockInstance;
    mockClient: { query: Mock };
    results: MigrationActionResult[];
  }) => void;
};

const migrationActionTestCases: MigrationActionTestCase[] = [
  {
    name: 'ANALYZE_TABLE',
    action: { type: 'ANALYZE_TABLE', tableName: 'Patient' },
    builderExpected: "await fns.analyzeTable(client, results, 'Patient');",
    executionCheck: ({ mockAnalyzeTable, mockClient, results }) => {
      expect(mockAnalyzeTable).toHaveBeenCalledWith(mockClient, results, 'Patient');
    },
  },
  {
    name: 'CREATE_FUNCTION',
    action: {
      type: 'CREATE_FUNCTION',
      name: 'my_func',
      createQuery: 'CREATE FUNCTION my_func() RETURNS void AS $$ $$ LANGUAGE sql',
    },
    builderExpected:
      'await fns.query(client, results, `CREATE FUNCTION my_func() RETURNS void AS $$ $$ LANGUAGE sql`);',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'CREATE FUNCTION my_func() RETURNS void AS $$ $$ LANGUAGE sql'
      );
    },
  },
  {
    name: 'CREATE_TABLE',
    action: { type: 'CREATE_TABLE', definition: testTableDef },
    builderExpected: [
      'CREATE TABLE IF NOT EXISTS "TestTable"',
      '"id" UUID PRIMARY KEY',
      '"name" TEXT',
      'CREATE INDEX IF NOT EXISTS "TestTable_name_idx"',
    ],
    executionCheck: ({ mockQuery }) => {
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[0][2]).toContain('CREATE TABLE IF NOT EXISTS "TestTable"');
      expect(mockQuery.mock.calls[1][2]).toContain('CREATE INDEX IF NOT EXISTS "TestTable_name_idx"');
    },
  },
  {
    name: 'DROP_TABLE',
    action: { type: 'DROP_TABLE', tableName: 'OldTable' },
    builderExpected: 'DROP TABLE IF EXISTS "OldTable"',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(mockClient, results, 'DROP TABLE IF EXISTS "OldTable"');
    },
  },
  {
    name: 'ADD_COLUMN',
    action: {
      type: 'ADD_COLUMN',
      tableName: 'Patient',
      columnDefinition: { name: 'newCol', type: 'TEXT', notNull: true, defaultValue: "'default'" },
    },
    builderExpected: [
      'ALTER TABLE IF EXISTS "Patient" ADD COLUMN IF NOT EXISTS "newCol" TEXT NOT NULL',
      "DEFAULT 'default'",
    ],
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        expect.stringContaining('ALTER TABLE IF EXISTS "Patient" ADD COLUMN IF NOT EXISTS "newCol" TEXT NOT NULL')
      );
    },
  },
  {
    name: 'DROP_COLUMN',
    action: { type: 'DROP_COLUMN', tableName: 'Patient', columnName: 'oldCol' },
    builderExpected: 'ALTER TABLE IF EXISTS "Patient" DROP COLUMN IF EXISTS "oldCol"',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'ALTER TABLE IF EXISTS "Patient" DROP COLUMN IF EXISTS "oldCol"'
      );
    },
  },
  {
    name: 'ALTER_COLUMN_SET_DEFAULT',
    action: { type: 'ALTER_COLUMN_SET_DEFAULT', tableName: 'Patient', columnName: 'status', defaultValue: "'active'" },
    builderExpected: 'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "status" SET DEFAULT \'active\'',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "status" SET DEFAULT \'active\''
      );
    },
  },
  {
    name: 'ALTER_COLUMN_DROP_DEFAULT',
    action: { type: 'ALTER_COLUMN_DROP_DEFAULT', tableName: 'Patient', columnName: 'status' },
    builderExpected: 'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "status" DROP DEFAULT',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "status" DROP DEFAULT'
      );
    },
  },
  {
    name: 'ALTER_COLUMN_UPDATE_NOT_NULL (true)',
    action: { type: 'ALTER_COLUMN_UPDATE_NOT_NULL', tableName: 'Patient', columnName: 'name', notNull: true },
    builderExpected: 'await fns.nonBlockingAlterColumnNotNull(client, results, `Patient`, `name`);',
    executionCheck: ({ mockNonBlockingAlterColumnNotNull, mockQuery, mockClient, results }) => {
      expect(mockNonBlockingAlterColumnNotNull).toHaveBeenCalledWith(mockClient, results, 'Patient', 'name');
      expect(mockQuery).not.toHaveBeenCalled();
    },
  },
  {
    name: 'ALTER_COLUMN_UPDATE_NOT_NULL (false)',
    action: { type: 'ALTER_COLUMN_UPDATE_NOT_NULL', tableName: 'Patient', columnName: 'name', notNull: false },
    builderExpected: 'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "name" DROP NOT NULL',
    executionCheck: ({ mockQuery, mockNonBlockingAlterColumnNotNull, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "name" DROP NOT NULL'
      );
      expect(mockNonBlockingAlterColumnNotNull).not.toHaveBeenCalled();
    },
  },
  {
    name: 'ALTER_COLUMN_TYPE',
    action: { type: 'ALTER_COLUMN_TYPE', tableName: 'Patient', columnName: 'age', columnType: 'INTEGER' },
    builderExpected: 'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "age" TYPE INTEGER',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(
        mockClient,
        results,
        'ALTER TABLE IF EXISTS "Patient" ALTER COLUMN "age" TYPE INTEGER'
      );
    },
  },
  {
    name: 'CREATE_INDEX',
    action: {
      type: 'CREATE_INDEX',
      indexName: 'Patient_name_idx',
      createIndexSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Patient_name_idx" ON "Patient" ("name")',
    },
    builderExpected:
      'await fns.idempotentCreateIndex(client, results, \'Patient_name_idx\', `CREATE INDEX CONCURRENTLY IF NOT EXISTS "Patient_name_idx" ON "Patient" ("name")`);',
    executionCheck: ({ mockIdempotentCreateIndex, mockClient, results }) => {
      expect(mockIdempotentCreateIndex).toHaveBeenCalledWith(
        mockClient,
        results,
        'Patient_name_idx',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "Patient_name_idx" ON "Patient" ("name")'
      );
    },
  },
  {
    name: 'DROP_INDEX',
    action: { type: 'DROP_INDEX', indexName: 'old_index' },
    builderExpected: 'DROP INDEX CONCURRENTLY IF EXISTS "old_index"',
    executionCheck: ({ mockQuery, mockClient, results }) => {
      expect(mockQuery).toHaveBeenCalledWith(mockClient, results, 'DROP INDEX CONCURRENTLY IF EXISTS "old_index"');
    },
  },
  {
    name: 'DROP_INVALID_INDEX',
    action: { type: 'DROP_INVALID_INDEX', schemaName: 'public', indexName: 'Patient_name_idx_ccnew' },
    builderExpected: "await fns.dropInvalidIndexConcurrently(client, results, 'public', 'Patient_name_idx_ccnew');",
    executionCheck: ({ mockDropInvalidIndexConcurrently, mockClient, results }) => {
      expect(mockDropInvalidIndexConcurrently).toHaveBeenCalledWith(
        mockClient,
        results,
        'public',
        'Patient_name_idx_ccnew'
      );
    },
  },
  {
    name: 'REINDEX_CONCURRENTLY',
    action: { type: 'REINDEX_CONCURRENTLY', target: 'INDEX', name: 'Patient_name_idx' },
    builderExpected: 'await fns.reindexConcurrently(client, results, \'INDEX\', "Patient_name_idx");',
    executionCheck: ({ mockReindexConcurrently, mockClient, results }) => {
      expect(mockReindexConcurrently).toHaveBeenCalledWith(mockClient, results, 'INDEX', 'Patient_name_idx');
    },
  },
  {
    name: 'ADD_CONSTRAINT',
    action: {
      type: 'ADD_CONSTRAINT',
      tableName: 'Project',
      constraintName: 'check_id',
      constraintExpression: "id <> '00000000-0000-0000-0000-000000000000'::uuid",
    },
    builderExpected:
      "await fns.nonBlockingAddConstraint(client, results, 'Project', 'check_id', `id <> '00000000-0000-0000-0000-000000000000'::uuid`);",
    executionCheck: ({ mockNonBlockingAddCheckConstraint, mockClient, results }) => {
      expect(mockNonBlockingAddCheckConstraint).toHaveBeenCalledWith(
        mockClient,
        results,
        'Project',
        'check_id',
        "id <> '00000000-0000-0000-0000-000000000000'::uuid"
      );
    },
  },
];

describe('writeActionsToBuilder and executeMigrationActions', () => {
  let mockClient: { query: Mock };
  let mockQuery: MockInstance;
  let mockAnalyzeTable: MockInstance;
  let mockDropInvalidIndexConcurrently: MockInstance;
  let mockReindexConcurrently: MockInstance;
  let mockIdempotentCreateIndex: MockInstance;
  let mockNonBlockingAlterColumnNotNull: MockInstance;
  let mockNonBlockingAddCheckConstraint: MockInstance;

  beforeEach(() => {
    mockClient = { query: vi.fn() };
    mockQuery = vi.spyOn(fns, 'query').mockResolvedValue({ rows: [], rowCount: 0 } as any);
    mockAnalyzeTable = vi.spyOn(fns, 'analyzeTable').mockResolvedValue(undefined);
    mockDropInvalidIndexConcurrently = vi.spyOn(fns, 'dropInvalidIndexConcurrently').mockResolvedValue(undefined);
    mockReindexConcurrently = vi.spyOn(fns, 'reindexConcurrently').mockResolvedValue(undefined);
    mockIdempotentCreateIndex = vi.spyOn(fns, 'idempotentCreateIndex').mockResolvedValue(undefined);
    mockNonBlockingAlterColumnNotNull = vi.spyOn(fns, 'nonBlockingAlterColumnNotNull').mockResolvedValue(undefined);
    mockNonBlockingAddCheckConstraint = vi.spyOn(fns, 'nonBlockingAddCheckConstraint').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('writePreDeployActionsToBuilder generates boilerplate', () => {
    const builder = new FileBuilder();
    writePreDeployActionsToBuilder(builder, []);
    const output = builder.toString();
    expect(output).toContain("import type { PoolClient } from 'pg';");
    expect(output).toContain("import * as fns from '../migrate-functions';");
    expect(output).toContain('export async function run(client: PoolClient): Promise<void>');
    expect(output).toContain('const results: { name: string; durationMs: number }[] = []');
  });

  test('writePostDeployActionsToBuilder generates boilerplate', () => {
    const builder = new FileBuilder();
    writePostDeployActionsToBuilder(builder, []);
    const output = builder.toString();
    expect(output).toContain(`
import type { PoolClient } from 'pg';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import * as fns from '../migrate-functions';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, callback),
};

// prettier-ignore
async function callback(client: PoolClient, results: MigrationActionResult[]): Promise<void> {
`);
  });

  test('writePostDeployActionsToBuilder includes actions in callback body', () => {
    const builder = new FileBuilder();
    const actions: MigrationAction[] = [
      {
        type: 'CREATE_INDEX',
        indexName: 'test_idx',
        createIndexSql: 'CREATE INDEX CONCURRENTLY test_idx ON foo (bar)',
      },
      { type: 'DROP_COLUMN', tableName: 'TestTable', columnName: 'oldColumn' },
    ];
    writePostDeployActionsToBuilder(builder, actions);
    const output = builder.toString();

    // Verify actions are included in the callback body
    expect(output).toContain('fns.idempotentCreateIndex');
    expect(output).toContain('test_idx');
    expect(output).toContain('DROP COLUMN IF EXISTS "oldColumn"');
  });

  test('writeActionsToBuilder does not generate boilerplate', () => {
    const builder = new FileBuilder();
    writeActionsToBuilder(builder, []);
    const output = builder.toString();
    expect(output).not.toContain("import type { PoolClient } from 'pg';");
  });

  test.each(migrationActionTestCases)('$name action', async ({ action, builderExpected, executionCheck }) => {
    // Test writeActionsToBuilder
    const builder = new FileBuilder();
    writeActionsToBuilder(builder, [action]);
    const output = builder.toString();
    const expectedStrings = Array.isArray(builderExpected) ? builderExpected : [builderExpected];
    for (const expected of expectedStrings) {
      expect(output).toContain(expected);
    }

    // Test executeMigrationActions
    const results: MigrationActionResult[] = [];
    await executeMigrationActions(mockClient as any, results, [action]);
    executionCheck({
      mockQuery,
      mockAnalyzeTable,
      mockDropInvalidIndexConcurrently,
      mockReindexConcurrently,
      mockIdempotentCreateIndex,
      mockNonBlockingAlterColumnNotNull,
      mockNonBlockingAddCheckConstraint,
      mockClient,
      results,
    });
  });
});

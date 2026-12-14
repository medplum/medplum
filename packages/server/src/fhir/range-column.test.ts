// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import type { Filter } from '@medplum/core';
import { getSearchParameter, getStatus, OperationOutcomeError, Operator, UCUM } from '@medplum/core';
import type {
  AllergyIntolerance,
  CarePlan,
  Condition,
  Observation,
  Period,
  Quantity,
  RiskAssessment,
  Timing,
} from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { buildRangeColumns, buildRangeColumnsSearchFilter, parseDateTimeToRange } from './range-column';
import type { Repository } from './repo';
import { buildSearchExpression } from './search';
import type { ColumnSearchParameterImplementation, RangeColumnSearchParameterImplementation } from './searchparameter';
import { getSearchParameterImplementation } from './searchparameter';
import { SelectQuery, SqlBuilder } from './sql';
import { loadStructureDefinitions } from './structure';

beforeAll(() => {
  loadStructureDefinitions();
});

describe('buildRangeColumns', () => {
  test('multi date range with mixed precision', () => {
    const onset = getSearchParameter('AllergyIntolerance', 'onset');
    if (!onset) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation(
      'AllergyIntolerance',
      onset
    ) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__onset');
    expect(impl.sortColumnName).toStrictEqual('__onsetSort');

    const resource: AllergyIntolerance = {
      resourceType: 'AllergyIntolerance',
      patient: { reference: `Patient/${randomUUID()}` },
      reaction: [
        {
          manifestation: [{ text: 'Hives' }],
          onset: '2026',
        },
        {
          manifestation: [{ text: 'Swelling' }],
          onset: '2028-01-31',
        },
      ],
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(onset, impl, columns, resource);

    expect(columns.__onset).toStrictEqual(
      `{[2026-01-01T00:00:00.000Z,2027-01-01T00:00:00.000Z),[2028-01-31T00:00:00.000Z,2028-02-01T00:00:00.000Z)}`
    );
    expect(columns.__onsetSort).toStrictEqual('2026-01-01T00:00:00.000Z');
  });

  test('single date time', () => {
    const valueDate = getSearchParameter('Observation', 'value-date');
    if (!valueDate) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', valueDate) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__valueDate');
    expect(impl.sortColumnName).toStrictEqual('__valueDateSort');

    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valueDateTime: '2026-04-01T12:34:56Z',
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(valueDate, impl, columns, resource);

    expect(columns.__valueDate).toStrictEqual(`[2026-04-01T12:34:56.000Z,2026-04-01T12:34:57.000Z)`);
    expect(columns.__valueDateSort).toStrictEqual('2026-04-01T12:34:56.000Z');
  });

  test.each([
    ['2025-11-02T09:11:52Z', '2025-11-02T09:11:53.000Z'],
    ['2025-11-02T09:11:52.039Z', '2025-11-02T09:11:52.040Z'],
  ])('date time range uses UTC precision around DST fallback: %s', (value, expectedEnd) => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const range = parseDateTimeToRange(value);
    expect(range.left?.toISOString()).toStrictEqual(new Date(value).toISOString());
    expect(range.right?.toISOString()).toStrictEqual(expectedEnd);
  });

  test.each([
    ['2028-05-15T14:30Z', '2028-05-15T14:31:00.000Z'],
    ['2028-05-15T14:30+05:30', '2028-05-15T09:01:00.000Z'],
  ])('date time range precision ignores the timezone suffix: %s', (value, expectedEnd) => {
    expect(parseDateTimeToRange(value).right?.toISOString()).toStrictEqual(expectedEnd);
  });

  test('approximate range for a future date is not inverted', () => {
    const range = parseDateTimeToRange(`${new Date().getUTCFullYear() + 2}`, true);
    expect(range.left?.getTime()).toBeLessThan(range.right?.getTime() as number);
  });

  test.each([
    ['9999-12-31', '[9999-12-31T00:00:00.000Z,10000-01-01T00:00:00.000Z)', '9999-12-31T00:00:00.000Z'],
    ['9999-12-31T23:00:00-05:00', '[10000-01-01T04:00:00.000Z,10000-01-01T04:00:01.000Z)', '10000-01-01T04:00:00.000Z'],
    [
      '0001-01-01T00:00:00+14:00',
      '[0001-12-31T10:00:00.000Z BC,0001-12-31T10:00:01.000Z BC)',
      '0001-12-31T10:00:00.000Z BC',
    ],
  ])('timestamps outside years 1-9999 use Postgres syntax: %s', (valueDateTime, expectedRange, expectedSort) => {
    const valueDate = getSearchParameter('Observation', 'value-date');
    if (!valueDate) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', valueDate) as RangeColumnSearchParameterImplementation;
    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valueDateTime,
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(valueDate, impl, columns, resource);

    expect(columns.__valueDate).toStrictEqual(expectedRange);
    expect(columns.__valueDateSort).toStrictEqual(expectedSort);
  });

  test.each<[Period, string | undefined, string | undefined]>([
    [
      { start: '2026-04-04T12:34:56Z', end: '2026-04-18T11:22:33.456Z' },
      `[2026-04-04T12:34:56.000Z,2026-04-18T11:22:33.456Z]`,
      '2026-04-04T12:34:56.000Z',
    ],
    [{ start: '2026-04-18T11:22:33.456Z' }, `[2026-04-18T11:22:33.456Z,)`, '2026-04-18T11:22:33.456Z'],
    [{ end: '2026-04-18T11:22:33.456Z' }, `(,2026-04-18T11:22:33.456Z]`, '2026-04-18T11:22:33.456Z'],
  ])('explicit Period: %j', (period, expectedRange, expectedSort) => {
    const valueDate = getSearchParameter('Observation', 'value-date');
    if (!valueDate) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', valueDate) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__valueDate');
    expect(impl.sortColumnName).toStrictEqual('__valueDateSort');

    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valuePeriod: period,
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(valueDate, impl, columns, resource);

    expect(columns.__valueDate).toStrictEqual(expectedRange);
    expect(columns.__valueDateSort).toStrictEqual(expectedSort);
  });

  test('improper Period with reversed endpoints', () => {
    const valueDate = getSearchParameter('Observation', 'value-date');
    if (!valueDate) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', valueDate) as RangeColumnSearchParameterImplementation;

    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valuePeriod: { start: '2026', end: '1996' }, // Time travel not permitted
    };

    expect(() => buildRangeColumns(valueDate, impl, {}, resource)).toThrow(
      'Period start must be less than or equal to end'
    );
  });

  test('multi number range', () => {
    const probability = getSearchParameter('RiskAssessment', 'probability');
    if (!probability) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation(
      'RiskAssessment',
      probability
    ) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__probability');
    expect(impl.sortColumnName).toStrictEqual('__probabilitySort');

    const resource: RiskAssessment = {
      resourceType: 'RiskAssessment',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      prediction: [
        {
          outcome: { text: 'bad' },
          probabilityDecimal: 0.005,
        },
        {
          outcome: { text: 'very bad' },
          probabilityRange: {
            low: { value: 0.001 },
            high: { value: 0.0049 },
          },
        },
        {
          outcome: { text: 'catastrophic' },
          probabilityRange: {
            low: { value: 0.00002 },
          },
        },
      ],
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(probability, impl, columns, resource);

    expect(columns.__probability).toStrictEqual(`{[0.005,0.005],[0.001,0.0049],[0.00002,)}`);
    expect(columns.__probabilitySort).toStrictEqual(0.00002);
  });

  test('Quantity range', () => {
    const value = getSearchParameter('Observation', 'value-quantity');
    if (!value) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', value) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__valueQuantity');
    expect(impl.sortColumnName).toStrictEqual('__valueQuantitySort');

    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valueQuantity: {
        value: 102,
        unit: 'deg.',
      },
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(value, impl, columns, resource);

    expect(columns.__valueQuantity).toStrictEqual(`[102,102]`);
    expect(columns.__valueQuantitySort).toStrictEqual(102);
  });

  test.each<[Quantity['comparator'], string]>([
    ['>', '(98.6,)'],
    ['>=', '[98.6,)'],
    ['<', '(,98.6)'],
    ['<=', '(,98.6]'],
  ])('Quantity range with comparator: %s', (comparator, expected) => {
    const value = getSearchParameter('Observation', 'value-quantity');
    if (!value) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Observation', value) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__valueQuantity');
    expect(impl.sortColumnName).toStrictEqual('__valueQuantitySort');

    const resource: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'test' },
      subject: { reference: `Patient/${randomUUID()}` },
      valueQuantity: {
        comparator,
        value: 98.6,
        unit: 'deg.',
      },
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(value, impl, columns, resource);

    expect(columns.__valueQuantity).toStrictEqual(expected);
    expect(columns.__valueQuantitySort).toStrictEqual(98.6);
  });

  test.each<[Timing, string, string]>([
    [
      { event: ['2024', '2026-02-11T12:34:56.999Z', '2000-01-01'] },
      `{[2000-01-01T00:00:00.000Z,2026-02-11T12:34:57.000Z)}`,
      '2000-01-01T00:00:00.000Z',
    ],
    [{ event: ['1999-12'] }, '{[1999-12-01T00:00:00.000Z,2000-01-01T00:00:00.000Z)}', '1999-12-01T00:00:00.000Z'],
    [
      {
        repeat: {
          boundsPeriod: {
            start: '2026-04-04T12:34:56Z',
            end: '2026-04-18T11:22:33.456Z',
          },
        },
      },
      '{[2026-04-04T12:34:56.000Z,2026-04-18T11:22:33.456Z]}',
      '2026-04-04T12:34:56.000Z',
    ],
  ])('Timing range %j', (timing, expectedRange, expectedSort) => {
    const activityDate = getSearchParameter('CarePlan', 'activity-date');
    if (!activityDate) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('CarePlan', activityDate) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual('__activityDate');
    expect(impl.sortColumnName).toStrictEqual('__activityDateSort');

    const resource: CarePlan = {
      resourceType: 'CarePlan',
      status: 'draft',
      intent: 'plan',
      subject: { reference: `Patient/${randomUUID()}` },
      activity: [
        {
          detail: {
            status: 'not-started',
            scheduledTiming: timing,
          },
        },
      ],
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(activityDate, impl, columns, resource);

    expect(columns.__activityDate).toStrictEqual(expectedRange);
    expect(columns.__activityDateSort).toStrictEqual(expectedSort);
  });

  test.each<[Partial<Condition>, string, string, string, string | number]>([
    [{ onsetAge: { value: 22, code: 'a', system: UCUM } }, 'onset-age', '__onsetAge', '[22,22]', 22],
    [
      { onsetRange: { low: { value: 22, code: 'a', system: UCUM }, high: { value: 25, code: 'a', system: UCUM } } },
      'onset-age',
      '__onsetAge',
      '[22,25]',
      22,
    ],
    [
      { onsetDateTime: '2026' },
      'onset-date',
      '__onsetDate',
      '[2026-01-01T00:00:00.000Z,2027-01-01T00:00:00.000Z)',
      '2026-01-01T00:00:00.000Z',
    ],
    [
      { onsetPeriod: { start: '2026-01-01', end: '2026-02-15' } },
      'onset-date',
      '__onsetDate',
      '[2026-01-01T00:00:00.000Z,2026-02-15T00:00:00.000Z]',
      '2026-01-01T00:00:00.000Z',
    ],
  ])('Search parameter over choice of type: %j', (resourceData, paramName, column, expectedRange, expectedSort) => {
    const param = getSearchParameter('Condition', paramName);
    if (!param) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Condition', param) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');
    expect(impl.rangeColumnName).toStrictEqual(column);
    expect(impl.sortColumnName).toStrictEqual(column + 'Sort');

    const resource: Condition = {
      resourceType: 'Condition',
      subject: { reference: `Patient/${randomUUID()}` },
      ...resourceData,
    };

    const columns: Record<string, any> = {};
    buildRangeColumns(param, impl, columns, resource);

    expect(columns[column]).toStrictEqual(expectedRange);
    expect(columns[column + 'Sort']).toStrictEqual(expectedSort);
  });

  test('Search parameter over choice of type: {"onsetString":"yesterday"}', () => {
    const param = getSearchParameter('Condition', 'onset-info');
    if (!param) {
      throw new Error('Missing search parameter');
    }

    // Third variant is not a range column type
    const impl = getSearchParameterImplementation('Condition', param) as ColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('column');
    expect(impl.columnName).toStrictEqual('onsetInfo');
  });
});

describe('buildRangeColumnsSearchFilter', () => {
  test('throws on incorrect search param type', () => {
    const gender = getSearchParameter('Patient', 'gender');
    if (!gender) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation('Patient', gender);
    expect(impl.searchStrategy).not.toStrictEqual('range-column');

    expect(() =>
      buildRangeColumnsSearchFilter('Patient', 'Patient', gender, {
        code: 'gender',
        operator: Operator.EQUALS,
        value: 'unknown',
      })
    ).toThrow('Invalid search strategy');
  });

  test.each<[Operator, string, string, string[]]>([
    [
      Operator.EQUALS,
      '2026',
      ' <@ $2',
      ['[2026-01-01T00:00:00.000Z,2027-01-01T00:00:00.000Z)', '[2026-01-01T00:00:00.000Z,2027-01-01T00:00:00.000Z)'],
    ],
    [
      Operator.EQUALS,
      '2020-02',
      ' <@ $2',
      ['[2020-02-01T00:00:00.000Z,2020-03-01T00:00:00.000Z)', '[2020-02-01T00:00:00.000Z,2020-03-01T00:00:00.000Z)'],
    ],
    [
      Operator.EQUALS,
      '2020-02-14T10:30Z',
      ' <@ $2',
      ['[2020-02-14T10:30:00.000Z,2020-02-14T10:31:00.000Z)', '[2020-02-14T10:30:00.000Z,2020-02-14T10:31:00.000Z)'],
    ],
    [
      Operator.NOT_EQUALS,
      '2020',
      'NOT (("AllergyIntolerance"."__onset" &&',
      ['[2020-01-01T00:00:00.000Z,2021-01-01T00:00:00.000Z)', '[2020-01-01T00:00:00.000Z,2021-01-01T00:00:00.000Z)'],
    ],
    [Operator.LESS_THAN, '2025-03-02T12:34:56Z', ' && $1', ['(,2025-03-02T12:34:56.000Z)']],
    [Operator.LESS_THAN_OR_EQUALS, '2024-04-04T12:34:56.789Z', ' && $1', ['(,2024-04-04T12:34:56.790Z)']],
    [Operator.GREATER_THAN, '2022', ' && $1', ['[2023-01-01T00:00:00.000Z,)']],
    [Operator.GREATER_THAN_OR_EQUALS, '2024-02-29T12:34:56Z', ' && $1', ['[2024-02-29T12:34:56.000Z,)']],
    [Operator.STARTS_AFTER, '2026-01-31', ' >> $1', ['[2026-01-31T00:00:00.000Z,2026-02-01T00:00:00.000Z)']],
    [Operator.ENDS_BEFORE, '2024-02-29', ' << $1', ['[2024-02-29T00:00:00.000Z,2024-03-01T00:00:00.000Z)']],
    [Operator.LESS_THAN_OR_EQUALS, '9999-12-31', ' && $1', ['(,10000-01-01T00:00:00.000Z)']],
    [Operator.MISSING, 'true', `"AllergyIntolerance"."__onset" IS NULL`, []],
    [Operator.MISSING, 'false', `"AllergyIntolerance"."__onset" IS NOT NULL`, []],
    [Operator.PRESENT, 'true', `"AllergyIntolerance"."__onset" IS NOT NULL`, []],
    [Operator.PRESENT, 'false', `"AllergyIntolerance"."__onset" IS NULL`, []],
    [Operator.APPROXIMATELY, '2025-03-02', ' && $1', [expect.not.stringContaining('2025-03-02')]],
  ])('constructs filter condition correctly for date value: %s %s', (operator, value, expectedSql, values) => {
    const onset = getSearchParameter('AllergyIntolerance', 'onset');
    if (!onset) {
      throw new Error('Missing search parameter');
    }
    const impl = getSearchParameterImplementation(
      'AllergyIntolerance',
      onset
    ) as RangeColumnSearchParameterImplementation;
    expect(impl.searchStrategy).toStrictEqual('range-column');

    const filter: Filter = { code: 'target-date', operator, value };
    const condition = buildRangeColumnsSearchFilter('AllergyIntolerance', 'AllergyIntolerance', onset, filter);

    const sql = new SqlBuilder();
    condition.buildSql(sql);
    expect(sql.toString()).toStrictEqual(expect.stringContaining(expectedSql));
    expect(sql.getValues()).toStrictEqual(values);
  });

  test('equals on a single-valued column checks containment', () => {
    const birthdate = getSearchParameter('Patient', 'birthdate');
    if (!birthdate) {
      throw new Error('Missing search parameter');
    }
    const filter: Filter = { code: 'birthdate', operator: Operator.EQUALS, value: '2020' };
    const sql = new SqlBuilder();
    buildRangeColumnsSearchFilter('Patient', 'Patient', birthdate, filter).buildSql(sql);
    expect(sql.toString()).toStrictEqual('"Patient"."__birthdate" <@ $1::daterange');
  });

  test('constructs basic numeric range filter', () => {
    const probability = getSearchParameter('RiskAssessment', 'probability');
    if (!probability) {
      throw new Error('Missing search parameter');
    }

    const filter: Filter = { code: 'probability', operator: Operator.LESS_THAN, value: '0.05' };
    const condition = buildRangeColumnsSearchFilter('RiskAssessment', 'RiskAssessment', probability, filter);

    const sql = new SqlBuilder();
    condition.buildSql(sql);
    expect(sql.toString()).toStrictEqual(expect.stringContaining(' && $1'));
    expect(sql.getValues()).toStrictEqual(['(,0.05)']);
  });

  test.each([
    ['Observation', 'value-quantity', 'undefined', 'Invalid quantity value: undefined'],
    ['RiskAssessment', 'probability', 'undefined', 'Invalid number value: undefined'],
  ] as const)('rejects %s?%s=%s', (resourceType, code, value, message) => {
    const param = getSearchParameter(resourceType, code);
    if (!param) {
      throw new Error('Missing search parameter');
    }

    let thrown: unknown;
    try {
      buildRangeColumnsSearchFilter(resourceType, resourceType, param, {
        code,
        operator: Operator.EQUALS,
        value,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OperationOutcomeError);
    const outcome = (thrown as OperationOutcomeError).outcome;
    expect(getStatus(outcome)).toBe(400);
    expect(outcome.issue[0]?.code).toBe('invalid');
    expect(outcome.issue[0]?.details?.text).toBe(message);
  });

  test('column search rejects undefined before binding double precision', () => {
    const repo = { supportsRangeSearch: () => false } as unknown as Repository;
    const selectQuery = new SelectQuery('Observation');
    let thrown: unknown;
    try {
      buildSearchExpression(repo, selectQuery, 'Observation', {
        resourceType: 'Observation',
        filters: [{ code: 'value-quantity', operator: Operator.EQUALS, value: 'undefined' }],
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OperationOutcomeError);
    const outcome = (thrown as OperationOutcomeError).outcome;
    expect(getStatus(outcome)).toBe(400);
    expect(outcome.issue[0]?.code).toBe('invalid');
    expect(outcome.issue[0]?.details?.text).toBe('Invalid quantity value: undefined');
  });

  test('column search binds the quantity number and ignores units', () => {
    const repo = { supportsRangeSearch: () => false } as unknown as Repository;
    const selectQuery = new SelectQuery('Observation');
    const expr = buildSearchExpression(repo, selectQuery, 'Observation', {
      resourceType: 'Observation',
      filters: [
        {
          code: 'value-quantity',
          operator: Operator.GREATER_THAN,
          value: '80|http://unitsofmeasure.org|kg',
        },
      ],
    });
    if (!expr) {
      throw new Error('Missing search expression');
    }
    const sql = new SqlBuilder();
    expr.buildSql(sql);
    expect(sql.toString()).toContain('"Observation"."valueQuantity" > $1');
    expect(sql.getValues()).toStrictEqual(['80']);
  });

  test('quantity units still match the numeric token', () => {
    const valueQuantity = getSearchParameter('Observation', 'value-quantity');
    if (!valueQuantity) {
      throw new Error('Missing search parameter');
    }

    const filter: Filter = {
      code: 'value-quantity',
      operator: Operator.EQUALS,
      value: '5.4|http://unitsofmeasure.org|kg',
    };
    const condition = buildRangeColumnsSearchFilter('Observation', 'Observation', valueQuantity, filter);
    const sql = new SqlBuilder();
    condition.buildSql(sql);
    expect(sql.getValues()).toStrictEqual(['[5.4,5.4]']);
  });

  test('constructs approximate numeric range filter', () => {
    const probability = getSearchParameter('RiskAssessment', 'probability');
    if (!probability) {
      throw new Error('Missing search parameter');
    }

    const filter: Filter = { code: 'probability', operator: Operator.APPROXIMATELY, value: '0.5' };
    const condition = buildRangeColumnsSearchFilter('RiskAssessment', 'RiskAssessment', probability, filter);

    const sql = new SqlBuilder();
    condition.buildSql(sql);
    expect(sql.toString()).toStrictEqual(expect.stringContaining(' && $1'));
    expect(sql.getValues()).toStrictEqual(['[0.45,0.55)']);
  });
});

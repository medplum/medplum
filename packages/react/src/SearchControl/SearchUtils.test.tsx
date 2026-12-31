// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, SearchRequest } from '@medplum/core';
import { Operator } from '@medplum/core';
import {
  addField,
  addFilter,
  addLastMonthFilter,
  addNextMonthFilter,
  addThisMonthFilter,
  addTodayFilter,
  addTomorrowFilter,
  addYearToDateFilter,
  addYesterdayFilter,
  buildFieldNameString,
  clearFilters,
  clearFiltersOnField,
  deleteFilter,
  getSortField,
  isSortDescending,
  setFilters,
  setOffset,
  setSort,
  toggleSort,
} from './SearchUtils';

describe('SearchUtils', () => {
  test('Set filters', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      offset: 10,
      filters: [
        {
          code: 'name',
          operator: Operator.EQUALS,
          value: 'eve',
        },
      ],
    };
    const filters: Filter[] = [
      {
        code: 'name',
        operator: Operator.EQUALS,
        value: 'alice',
      },
    ];
    const result = setFilters(original, filters);
    expect(result.filters?.length).toBe(1);
    expect(result.filters?.[0].value).toBe('alice');
    expect(result.offset).toBe(0);
  });

  test('Clear filters', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [
        {
          code: 'name',
          operator: Operator.EQUALS,
          value: 'eve',
        },
      ],
    };
    const result = clearFilters(original);
    expect(result.filters?.length).toBe(0);
  });

  test('Clear filters on field', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [
        {
          code: 'name',
          operator: Operator.EQUALS,
          value: 'eve',
        },
      ],
    };
    const result = clearFiltersOnField(original, 'name');
    expect(result.filters?.length).toBe(0);
  });

  test('Add filters', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [
        {
          code: 'name',
          operator: Operator.EQUALS,
          value: 'eve',
        },
      ],
    };
    const result = addFilter(original, 'name', Operator.EQUALS, 'alice');
    expect(result.filters?.length).toBe(2);
    expect(result.filters?.[0].value).toBe('eve');
    expect(result.filters?.[1].value).toBe('alice');
  });

  test('Add filters with clear option', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [
        {
          code: 'name',
          operator: Operator.EQUALS,
          value: 'eve',
        },
      ],
    };
    const result = addFilter(original, 'name', Operator.EQUALS, 'alice', true);
    expect(result.filters?.length).toBe(1);
    expect(result.filters?.[0].value).toBe('alice');
  });

  test('Add field', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [],
      fields: ['id', 'name'],
    };
    const result = addField(original, 'birthDate');
    expect(result.fields).toEqual(['id', 'name', 'birthDate']);
  });

  test('Add existing field', () => {
    const original: SearchRequest = {
      resourceType: 'Patient',
      filters: [],
      fields: ['id', 'name'],
    };
    const result = addField(original, 'name');
    expect(result.fields).toEqual(['id', 'name']);
  });

  test('Delete filter', () => {
    expect(deleteFilter({ resourceType: 'Patient' }, 0)).toEqual({
      resourceType: 'Patient',
    });

    expect(
      deleteFilter(
        {
          resourceType: 'Patient',
          filters: [
            {
              code: 'name',
              operator: Operator.EQUALS,
              value: 'eve',
            },
          ],
        },
        0
      )
    ).toEqual({
      resourceType: 'Patient',
      filters: [],
    });
  });

  test('Add yesterday filter', () => {
    expect(addYesterdayFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test('Add today filter', () => {
    expect(addTodayFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test('Add tomorrow filter', () => {
    expect(addTomorrowFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test.each([
    ['yesterday', new Date(2026, 8, 7, 12), addYesterdayFilter],
    ['today', new Date(2026, 8, 6, 12), addTodayFilter],
    ['tomorrow', new Date(2026, 8, 5, 12), addTomorrowFilter],
  ])('Add %s filter for the day Santiago skips midnight', (_, now, addDayFilter) => {
    vi.useFakeTimers({ now });
    try {
      const { filters } = addDayFilter({ resourceType: 'Patient' }, '_lastUpdated');
      expect(filters?.[0].value).toBe(new Date(2026, 8, 6).toISOString());
      expect(filters?.[1].value).toBe(new Date(2026, 8, 6, 23, 59, 59, 999).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  test('Add last month filter', () => {
    expect(addLastMonthFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test('Add this month filter', () => {
    expect(addThisMonthFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test('Add next month filter', () => {
    expect(addNextMonthFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test.each([
    ['next', new Date(2027, 0, 31, 12), addNextMonthFilter, new Date(2027, 1, 1), new Date(2027, 2, 1)],
    ['this', new Date(2027, 0, 31, 12), addThisMonthFilter, new Date(2027, 0, 1), new Date(2027, 1, 1)],
    ['last', new Date(2027, 2, 31, 12), addLastMonthFilter, new Date(2027, 1, 1), new Date(2027, 2, 1)],
  ])('Add %s month filter on the last day of a month', (_, now, addMonthFilter, start, nextStart) => {
    vi.useFakeTimers({ now });
    try {
      expect(addMonthFilter({ resourceType: 'Patient' }, 'birthdate').filters).toEqual([
        { code: 'birthdate', operator: Operator.GREATER_THAN_OR_EQUALS, value: start.toISOString() },
        {
          code: 'birthdate',
          operator: Operator.LESS_THAN_OR_EQUALS,
          value: new Date(nextStart.getTime() - 1).toISOString(),
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('Add year to date filter', () => {
    expect(addYearToDateFilter({ resourceType: 'Patient' }, '_lastUpdated')).toMatchObject({
      resourceType: 'Patient',
      filters: [
        {
          code: '_lastUpdated',
          operator: Operator.GREATER_THAN_OR_EQUALS,
        },
        {
          code: '_lastUpdated',
          operator: Operator.LESS_THAN_OR_EQUALS,
        },
      ],
    });
  });

  test('Set offset', () => {
    expect(setOffset({ resourceType: 'Patient' }, 1)).toMatchObject({
      resourceType: 'Patient',
      offset: 1,
    });
    expect(setOffset({ resourceType: 'Patient', offset: 10 }, 10)).toMatchObject({
      resourceType: 'Patient',
      offset: 10,
    });
    expect(setOffset({ resourceType: 'Patient', offset: 15 }, 20)).toMatchObject({
      resourceType: 'Patient',
      offset: 20,
    });
  });

  test('Set sort', () => {
    expect(setSort({ resourceType: 'Patient' }, 'name')).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });

    expect(setSort({ resourceType: 'Patient', sortRules: [{ code: 'name' }] }, 'name')).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });

    expect(
      setSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: false }],
        },
        'name'
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });

    expect(
      setSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: true }],
        },
        'name'
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });

    expect(setSort({ resourceType: 'Patient' }, 'name', true)).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });

    expect(setSort({ resourceType: 'Patient', sortRules: [{ code: 'name' }] }, 'name', true)).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });

    expect(
      setSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: false }],
        },
        'name',
        true
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });

    expect(
      setSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: true }],
        },
        'name',
        true
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });
  });

  test('Toggle sort', () => {
    expect(toggleSort({ resourceType: 'Patient' }, 'name')).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });

    expect(toggleSort({ resourceType: 'Patient', sortRules: [{ code: 'name' }] }, 'name')).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });

    expect(
      toggleSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: false }],
        },
        'name'
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: true,
        },
      ],
    });

    expect(
      toggleSort(
        {
          resourceType: 'Patient',
          sortRules: [{ code: 'name', descending: true }],
        },
        'name'
      )
    ).toMatchObject({
      resourceType: 'Patient',
      sortRules: [
        {
          code: 'name',
          descending: false,
        },
      ],
    });
  });

  test('Get sort field', () => {
    expect(getSortField({ resourceType: 'Patient' })).toBeUndefined();
    expect(getSortField({ resourceType: 'Patient', sortRules: [] })).toBeUndefined();
    expect(getSortField({ resourceType: 'Patient', sortRules: [{ code: 'name' }] })).toBe('name');
  });

  test('Is sort descending', () => {
    expect(isSortDescending({ resourceType: 'Patient' })).toBe(false);
    expect(isSortDescending({ resourceType: 'Patient', sortRules: [] })).toBe(false);
    expect(
      isSortDescending({
        resourceType: 'Patient',
        sortRules: [{ code: 'name' }],
      })
    ).toBe(false);
    expect(
      isSortDescending({
        resourceType: 'Patient',
        sortRules: [{ code: 'name', descending: true }],
      })
    ).toBe(true);
  });

  test('buildFieldName', () => {
    expect(buildFieldNameString('id')).toBe('ID');
    expect(buildFieldNameString('Id')).toBe('ID');
    expect(buildFieldNameString('_id')).toBe('ID');
    expect(buildFieldNameString('_Id')).toBe('ID');

    expect(buildFieldNameString('meta.versionId')).toBe('Version ID');
    expect(buildFieldNameString('_lastUpdated')).toBe('Last Updated');
    expect(buildFieldNameString('name')).toBe('Name');
    expect(buildFieldNameString('birthDate')).toBe('Birth Date');
    expect(buildFieldNameString('order-detail')).toBe('Order Detail');
  });
});

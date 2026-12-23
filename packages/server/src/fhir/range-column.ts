// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, SortRule, TypedValue } from '@medplum/core';
import {
  badRequest,
  evalFhirPathTyped,
  flatMapFilter,
  getSearchParameterDetails,
  isNumericSearchValue,
  OperationOutcomeError,
  Operator,
  SearchParameterType,
  toTypedValue,
} from '@medplum/core';
import type {
  Money,
  Period,
  Quantity,
  Range,
  Resource,
  ResourceType,
  SearchParameter,
  Timing,
} from '@medplum/fhirtypes';
import { shouldSearchParameterExist } from './presence';
import type { RangeColumnSearchParameterImplementation } from './searchparameter';
import { getSearchParameterImplementation, SearchStrategies } from './searchparameter';
import type { Expression, SelectQuery } from './sql';
import { ArraySubquery, Column, ColumnType, Condition, Conjunction, Negation } from './sql';

type Interval<T extends number | Date> = {
  left?: T;
  right?: T;
  lInc?: boolean;
  rInc?: boolean;
};

export function buildRangeColumns(
  searchParam: SearchParameter,
  impl: RangeColumnSearchParameterImplementation,
  columns: Record<string, any>,
  resource: Resource
): void {
  if (searchParam.type === 'date') {
    extractDateTimeParameter(searchParam, impl, resource, columns);
  } else if (searchParam.type === 'number' || searchParam.type === 'quantity') {
    extractNumberParameter(searchParam, impl, resource, columns);
  } else {
    throw new Error('Unsupported search parameter type for range column: ' + searchParam.type);
  }
}

function extractDateTimeParameter(
  searchParam: SearchParameter,
  impl: RangeColumnSearchParameterImplementation,
  resource: Resource,
  columns: Record<string, any>
): void {
  const details = getSearchParameterDetails(resource.resourceType, searchParam);
  const typedValues = evalFhirPathTyped(details.parsedExpression, [toTypedValue(resource)]);
  if (!typedValues.length) {
    return;
  }

  if (impl.array) {
    let lowest: Date | undefined;
    const values = flatMapFilter(typedValues, (v) => {
      const range = buildDateTimeRange(v);
      if (!range) {
        return undefined;
      }
      const lowerBound = range.left ?? range.right;
      if (!lowest || (lowerBound && lowest > lowerBound)) {
        lowest = lowerBound;
      }
      return formatRange(range);
    });
    columns[impl.rangeColumnName] = `{${values.join(',')}}`;
    columns[impl.sortColumnName] = lowest && formatTimestamp(lowest);
    columns[impl.columnName] = typedValues.map((t) => t.value);
  } else {
    const range = buildDateTimeRange(typedValues[0]);
    if (range) {
      columns[impl.rangeColumnName] = formatRange(range);
      const bound = range.left ?? range.right;
      columns[impl.sortColumnName] = bound && formatTimestamp(bound);
      columns[impl.columnName] = typedValues[0].value;
    }
  }
}

function buildDateTimeRange(typed: TypedValue): Interval<Date> | undefined {
  switch (typed.type) {
    case 'Period':
      return buildRangeFromPeriod(typed.value);
    case 'Timing': {
      const t = typed.value as Timing;
      if (t.event) {
        const sortedTimestamps = t.event.toSorted((a, b) => a.localeCompare(b));
        const start = parseDateTimeToRange(sortedTimestamps[0]);
        const end = parseDateTimeToRange(sortedTimestamps.at(-1) as string);
        return {
          lInc: start.lInc,
          left: start.left,
          right: end.right,
          rInc: end.rInc,
        };
      } else if (t.repeat?.boundsPeriod) {
        return buildRangeFromPeriod(t.repeat.boundsPeriod);
      } else {
        return undefined;
      }
    }
    case 'date':
    case 'dateTime':
      return parseDateTimeToRange(typed.value);
    case 'instant': {
      const d = new Date(typed.value);
      return { lInc: true, left: d, right: d, rInc: true };
    }
    default:
      throw new Error('Cannot build datetime range from ' + typed.type);
  }
}

function buildRangeFromPeriod({ start, end }: Period): Interval<Date> {
  const range: Interval<Date> = {};
  if (start) {
    range.left = new Date(start);
    range.lInc = true;
  }
  if (end) {
    range.right = new Date(end);
    range.rInc = true;
  }
  if (range.left && range.right && range.left > range.right) {
    throw new OperationOutcomeError(badRequest('Period start must be less than or equal to end'));
  }
  return range;
}

export function parseDateTimeToRange(dt: string, approximate?: boolean): Interval<Date> {
  let start = new Date(dt);
  let end = new Date(start); // Copy start time before modifying
  const [datePart, timePart] = dt.split('T');
  const time = timePart?.replace(/(Z|[+-]\d{2}:\d{2})$/, '');
  if (!time) {
    if (datePart.length <= 4) {
      end.setUTCFullYear(end.getUTCFullYear() + 1);
    } else if (datePart.length <= 7) {
      end.setUTCMonth(end.getUTCMonth() + 1);
    } else {
      end.setUTCDate(end.getUTCDate() + 1);
    }
  } else if (time.includes('.')) {
    end.setUTCMilliseconds(end.getUTCMilliseconds() + 1);
  } else if (time.length <= 5) {
    end.setUTCMinutes(end.getUTCMinutes() + 1);
  } else {
    end.setUTCSeconds(end.getUTCSeconds() + 1);
  }

  if (approximate) {
    // Recommended approximation is 10% of the gap between now and the date, in either direction
    const startTime = start.getTime();
    const deltaMs = Math.abs(Date.now() - startTime) * 0.1;
    start = new Date(startTime - deltaMs);
    end = new Date(end.getTime() + deltaMs);
  }
  return { lInc: true, left: start, right: end, rInc: false };
}

function formatRange(r: Interval<any>): string {
  return `${r.lInc ? '[' : '('}${formatEndpoint(r.left)},${formatEndpoint(r.right)}${r.rInc ? ']' : ')'}`;
}

function formatEndpoint(e: number | Date | undefined): string {
  if (e instanceof Date) {
    return formatTimestamp(e);
  }
  return e?.toString() ?? '';
}

/**
 * Formats a Date for Postgres. Outside years 0000–9999, `toISOString` uses the extended year format
 * (`+010000-…`, `-000001-…`), which Postgres misreads as a time zone offset. Postgres also has no year 0,
 * so years before 1 AD use the `BC` suffix.
 * @param d - The date to format.
 * @returns The timestamp string accepted by Postgres.
 */
function formatTimestamp(d: Date): string {
  const iso = d.toISOString();
  const year = d.getUTCFullYear();
  if (year > 9999) {
    return iso.replace(/^\+0*/, '');
  }
  if (year < 1) {
    return String(1 - year).padStart(4, '0') + iso.substring(iso.indexOf('-', 1)) + ' BC';
  }
  return iso;
}

function extractNumberParameter(
  searchParam: SearchParameter,
  impl: RangeColumnSearchParameterImplementation,
  resource: Resource,
  columns: Record<string, any>
): void {
  const details = getSearchParameterDetails(resource.resourceType, searchParam);
  const typedValues = evalFhirPathTyped(details.parsedExpression, [toTypedValue(resource)]);
  if (!typedValues.length) {
    return;
  }

  if (impl.array) {
    let lowest: number | undefined;
    const values = flatMapFilter(typedValues, (v) => {
      const range = buildNumericRange(v);
      if (!range) {
        return undefined;
      }
      const lowerBound = range.left ?? range.right;
      if (lowest === undefined || (lowerBound !== undefined && lowest > lowerBound)) {
        lowest = lowerBound;
      }
      return formatRange(range);
    });
    columns[impl.rangeColumnName] = `{${values.join(',')}}`;
    columns[impl.sortColumnName] = lowest;
  } else {
    const range = buildNumericRange(typedValues[0]);
    if (range) {
      const value = formatRange(range);
      columns[impl.rangeColumnName] = value;
      columns[impl.sortColumnName] = range.left ?? range.right;
    }
  }
}

function buildNumericRange(typed: TypedValue): Interval<number> | undefined {
  switch (typed.type) {
    case 'Range': {
      const { low, high } = typed.value as Range;
      const range: Interval<number> = {};
      if (low?.value !== undefined) {
        range.left = low.value;
        range.lInc = true;
      }
      if (high?.value !== undefined) {
        range.right = high.value;
        range.rInc = true;
      }
      return range;
    }
    case 'decimal':
    case 'integer':
    case 'unsignedInt':
    case 'positiveInt':
      return parseNumberToRange(typed.value);
    case 'Money': // Not technically a Quantity, but referenced by ChargeItem.priceOverride
    case 'Distance': // Specialized subtypes of Quantity are included
    case 'Age':
    case 'Count':
    case 'Duration':
    case 'SimpleQuantity':
    case 'Quantity': {
      const q = typed.value as Quantity | Money;
      if (q.value === undefined) {
        return undefined;
      }
      const range = parseNumberToRange(q.value);
      if ('comparator' in q && q.comparator) {
        switch (q.comparator) {
          case '<':
            range.left = undefined;
            range.lInc = false;
            range.rInc = false;
            break;
          case '<=':
            range.left = undefined;
            range.lInc = false;
            range.rInc = true;
            break;
          case '>':
            range.lInc = false;
            range.right = undefined;
            range.rInc = false;
            break;
          case '>=':
            range.lInc = true;
            range.right = undefined;
            range.rInc = false;
            break;
        }
      }
      return range;
    }
    default:
      throw new Error('Cannot build numeric range from ' + typed.type);
  }
}

function parseNumberToRange(n: number, approximate?: boolean): Interval<number> {
  // TODO: Implement precision range
  let low = n;
  let high = n;
  let inclusive = true;
  if (approximate) {
    low = low - 0.1 * n;
    high = high + 0.1 * n;
    inclusive = false;
  }
  return { lInc: true, left: low, right: high, rInc: inclusive };
}

/**
 * Adds "order by" clause to the select query builder.
 * @param selectQuery - The select query builder.
 * @param impl - The search parameter implementation.
 * @param sortRule - The sort rule details.
 */
export function addRangeColumnsOrderBy(
  selectQuery: SelectQuery,
  impl: RangeColumnSearchParameterImplementation,
  sortRule: SortRule
): void {
  /*
    [R4 spec behavior](https://www.hl7.org/fhir/r4/search.html#_sort):
    A search parameter can refer to an element that repeats, and therefore there can be
    multiple values for a given search parameter for a single resource. In this case,
    the sort is based on the item in the set of multiple parameters that comes earliest in
    the specified sort order when ordering the returned resources.

    Current behavior:
    Sorts by the lower bound of the range. This can result
    in possibly unexpected/surprising result ordering when a resource has multiple range
    values for the same field, or if the range is unbounded to the left.
  */
  selectQuery.orderBy(new Column(undefined, impl.sortColumnName), sortRule.descending);
}

/**
 * Builds a condition matching when the search range fully contains the target range.
 * For array columns, at least one of the target ranges must be contained.
 * See: https://hl7.org/fhir/R4/search.html#prefix
 * @param column - The range column.
 * @param array - True if the column is a multirange.
 * @param range - The formatted search range.
 * @param colType - The range column type.
 * @returns The SQL condition.
 */
function buildRangeContainedBy(
  column: Column,
  array: boolean | undefined,
  range: string,
  colType: ColumnType
): Expression {
  if (!array) {
    return new Condition(column, 'RANGE_CONTAINED_BY', range, colType);
  }
  // The overlap check is redundant but lets Postgres use the index before unnesting
  return new Conjunction([
    new Condition(column, 'RANGE_OVERLAPS', range, colType),
    new ArraySubquery(
      column,
      new Condition(new Column(undefined, column.effectiveColumnName), 'RANGE_CONTAINED_BY', range, colType)
    ),
  ]);
}

export function buildRangeColumnsSearchFilter(
  resourceType: ResourceType,
  tableName: string,
  param: SearchParameter,
  filter: Filter
): Expression {
  const impl = getSearchParameterImplementation(resourceType, param);
  if (impl.searchStrategy !== SearchStrategies.RANGE_COLUMN) {
    throw new Error('Invalid search strategy: ' + impl.searchStrategy);
  }

  const approximate = filter.operator === Operator.APPROXIMATELY;
  let range: Interval<number | Date>;
  let colType: ColumnType;
  if (param.type === 'date') {
    range = parseDateTimeToRange(
      impl.type === SearchParameterType.DATE ? filter.value.substring(0, 10) : filter.value,
      approximate
    );
    colType = impl.type === SearchParameterType.DATE ? ColumnType.DATERANGE : ColumnType.TSTZRANGE;
  } else {
    if (
      filter.operator !== Operator.MISSING &&
      filter.operator !== Operator.PRESENT &&
      !isNumericSearchValue(param.type === 'quantity' ? 'quantity' : 'number', filter.value)
    ) {
      const kind = param.type === 'quantity' ? 'quantity' : 'number';
      throw new OperationOutcomeError(badRequest(`Invalid ${kind} value: ${filter.value}`));
    }
    range = parseNumberToRange(Number.parseFloat(filter.value), approximate);
    colType = ColumnType.NUMRANGE;
  }
  const column = new Column(tableName, impl.rangeColumnName);
  switch (filter.operator) {
    case Operator.APPROXIMATELY: // Approximate target range calculated above, match against it here
      return new Condition(column, 'RANGE_OVERLAPS', formatRange(range), colType);
    case Operator.EXACT: // Alias needed for _filter search
    case Operator.EQUALS:
      return buildRangeContainedBy(column, impl.array, formatRange(range), colType);
    case Operator.NOT:
    case Operator.NOT_EQUALS:
      return new Negation(buildRangeContainedBy(column, impl.array, formatRange(range), colType));
    case Operator.LESS_THAN:
      return new Condition(
        column,
        'RANGE_OVERLAPS',
        `(,${formatEndpoint(range.left)}${range.lInc ? ')' : ']'}`,
        colType
      );
    case Operator.LESS_THAN_OR_EQUALS:
      return new Condition(
        column,
        'RANGE_OVERLAPS',
        `(,${formatEndpoint(range.right)}${range.rInc ? ']' : ')'}`,
        colType
      );
    case Operator.GREATER_THAN:
      return new Condition(
        column,
        'RANGE_OVERLAPS',
        `${range.rInc ? '(' : '['}${formatEndpoint(range.right)},)`,
        colType
      );
    case Operator.GREATER_THAN_OR_EQUALS:
      return new Condition(
        column,
        'RANGE_OVERLAPS',
        `${range.lInc ? '[' : '('}${formatEndpoint(range.left)},)`,
        colType
      );
    case Operator.STARTS_AFTER:
      return new Condition(column, 'RANGE_STRICTLY_RIGHT_OF', formatRange(range), colType);
    case Operator.ENDS_BEFORE:
      return new Condition(column, 'RANGE_STRICTLY_LEFT_OF', formatRange(range), colType);
    case Operator.MISSING:
    case Operator.PRESENT: {
      const shouldExist = shouldSearchParameterExist(filter.operator, filter.value);
      return new Condition(column, shouldExist ? '!=' : '=', null);
    }
    default:
      throw new Error(`Unknown FHIR operator: ${filter.operator}`);
  }
}

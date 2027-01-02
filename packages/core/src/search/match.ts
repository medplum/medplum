// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Period, Resource, SearchParameter } from '@medplum/fhirtypes';
import { LRUCache } from '../cache';
import type { FhirPathAtom } from '../fhirpath/atoms';
import { evalFhirPathTyped, parseFhirPath } from '../fhirpath/parse';
import { toPeriod, toTypedValue } from '../fhirpath/utils';
import type { TypedValue } from '../types';
import { globalSchema } from '../types';
import { EMPTY, splitN } from '../utils';
import { getParsedExpressionForResourceType } from './details';
import type { SearchableToken } from './ir';
import {
  convertToSearchableDates,
  convertToSearchableReferences,
  convertToSearchableStrings,
  convertToSearchableTokens,
} from './ir';
import type { Filter, SearchRequest } from './search';
import { expandCanonicalVersionFilter, Operator, splitSearchOnComma } from './search';

/**
 * Determines if the resource matches the search request.
 * @param resource - The resource that was created or updated.
 * @param searchRequest - The subscription criteria as a search request.
 * @returns True if the resource satisfies the search request.
 */
export function matchesSearchRequest(resource: Resource, searchRequest: SearchRequest): boolean {
  if (searchRequest.resourceType !== resource.resourceType) {
    return false;
  }
  for (const filter of searchRequest.filters ?? EMPTY) {
    if (!matchesSearchFilter(resource, searchRequest, filter)) {
      return false;
    }
  }
  return true;
}

// Two level cache, because building a combined "type + expression" key on every lookup is about 10× slower
const searchExprCache = new LRUCache<Map<string, FhirPathAtom>>(1000);

function getSearchExpression(resourceType: string, searchParam: SearchParameter): FhirPathAtom {
  const expression = searchParam.expression as string;
  let byType = searchExprCache.get(expression);
  if (!byType) {
    byType = new Map();
    searchExprCache.set(expression, byType);
  }
  let ast = byType.get(resourceType);
  if (!ast) {
    ast =
      searchParam.type === 'composite'
        ? parseFhirPath(expression)
        : getParsedExpressionForResourceType(resourceType, expression);
    byType.set(resourceType, ast);
  }
  return ast;
}

/**
 * Determines if the resource matches the search filter.
 * @param resource - The resource that was created or updated.
 * @param searchRequest - The search request.
 * @param filter - One of the filters of a subscription criteria.
 * @returns True if the resource satisfies the search filter.
 */
function matchesSearchFilter(resource: Resource, searchRequest: SearchRequest, filter: Filter): boolean {
  const canonical = expandCanonicalVersionFilter(searchRequest.resourceType, filter);
  if (canonical) {
    const matches = (f: Filter): boolean => matchesSearchFilter(resource, searchRequest, f);
    return canonical.connective === 'or'
      ? canonical.groups.some((group) => group.every(matches))
      : canonical.groups.every((group) => group.some(matches));
  }
  const searchParam = globalSchema.types[searchRequest.resourceType]?.searchParams?.[filter.code];
  if (!searchParam) {
    throw new Error(`Unknown search parameter: ${searchRequest.resourceType}.${filter.code}`);
  }
  const typedValues = evalFhirPathTyped(getSearchExpression(searchRequest.resourceType, searchParam), [
    toTypedValue(resource),
  ]);
  if (filter.operator === Operator.MISSING || filter.operator === Operator.PRESENT) {
    return matchesMissingOrPresent(typedValues, filter);
  }
  switch (searchParam.type) {
    case 'reference':
      return matchesReferenceFilter(searchParam, typedValues, filter);
    case 'string':
    case 'uri':
      return matchesStringFilter(typedValues, filter);
    case 'token':
      return matchesTokenFilter(typedValues, filter);
    case 'date':
      return matchesDateFilter(typedValues, filter);
    default:
      // Unknown search parameter or search parameter type
      // Default fail the check
      return false;
  }
}

function matchesMissingOrPresent(typedValues: TypedValue[], filter: Filter): boolean {
  const exists = typedValues.length > 0;
  const desired =
    (filter.operator === Operator.MISSING && filter.value === 'false') ||
    (filter.operator === Operator.PRESENT && filter.value === 'true');
  return desired === exists;
}

function matchesReferenceFilter(searchParam: SearchParameter, typedValues: TypedValue[], filter: Filter): boolean {
  const negated = isNegated(filter.operator);

  if (filter.value === '' && typedValues.length === 0) {
    // If the filter operator is "equals", then the filter matches.
    // If the filter operator is "not equals", then the filter does not match.
    return filter.operator === Operator.EQUALS;
  }

  // Normalize the values array into reference strings
  const references = convertToSearchableReferences(typedValues);

  for (const filterValue of splitSearchOnComma(filter.value)) {
    let match = false;
    if (filterValue.includes('/')) {
      match = references.includes(filterValue);
    } else if (searchParam.target?.length === 1 || filter.code === '_compartment') {
      // If the filter value does not include a resource type, then it can match any reference that ends with '/' + filterValue
      // This is only allowed if the search parameter has a single target type,
      // or if the search parameter is _compartment (which is a special case for backwards compatibility reasons)
      match = references.some((reference) => reference?.endsWith('/' + filterValue));
    }
    if (match) {
      return !negated;
    }
  }
  // If "not equals" and no matches, then return true
  // If "equals" and no matches, then return false
  return negated;
}

function matchesTokenFilter(typedValues: TypedValue[], filter: Filter): boolean {
  const resourceValues = convertToSearchableTokens(typedValues);
  const filterValues = splitSearchOnComma(filter.value);
  for (let i = 0; i < filterValues.length; i++) {
    // As in database search: `_id` and `_project` use the id after the last '/', and other values are trimmed
    const filterValue = filterValues[i];
    filterValues[i] =
      filter.code === '_id' || filter.code === '_project'
        ? filterValue.slice(filterValue.lastIndexOf('/') + 1)
        : filterValue.trim();
  }
  const negated = isNegated(filter.operator);
  for (const resourceValue of resourceValues) {
    for (const filterValue of filterValues) {
      const match = matchesTokenValue(resourceValue, filterValue);
      if (match) {
        return !negated;
      }
    }
  }
  // If "not equals" and no matches, then return true
  // If "equals" and no matches, then return false
  return negated;
}

function matchesTokenValue(resourceValue: SearchableToken, filterValue: string): boolean {
  // As in database search, stored values are trimmed
  const resourceSystem = resourceValue.system?.trim().toLowerCase();
  const resourceCode = resourceValue.value?.trim().toLowerCase();
  if (filterValue.includes('|')) {
    // As in database search, only the first '|' separates the system from the code
    const [system, value] = splitN(filterValue, '|', 2).map((s) => s.toLowerCase());
    if (!system && !value) {
      return false;
    } else if (!system) {
      // [parameter]=|[code]: the value of [code] matches a Coding.code or Identifier.value, and the Coding/Identifier has no system property
      return !resourceSystem && resourceCode === value;
    }

    // [parameter]=[system]|: any element where the value of [system] matches the system property of the Identifier or Coding
    // [parameter]=[system]|[code]: the value of [code] matches a Coding.code or Identifier.value, and the value of [system] matches the system property of the Identifier or Coding
    return resourceSystem === system && (!value || resourceCode === value);
  }

  // [parameter]=[code]: the value of [code] matches a Coding.code or Identifier.value irrespective of the value of the system property
  return resourceCode === filterValue.toLowerCase();
}

function matchesStringFilter(typedValues: TypedValue[], filter: Filter): boolean {
  const resourceValues = convertToSearchableStrings(typedValues);
  const filterValues = splitSearchOnComma(filter.value);
  const negated = isNegated(filter.operator);
  for (const resourceValue of resourceValues) {
    for (const filterValue of filterValues) {
      const match = matchesStringValue(resourceValue, filterValue);
      if (match) {
        return !negated;
      }
    }
  }
  // If "not equals" and no matches, then return true
  // If "equals" and no matches, then return false
  return negated;
}

function matchesStringValue(resourceValue: string, filterValue: string): boolean {
  return resourceValue.toLowerCase().includes(filterValue.toLowerCase());
}

function matchesDateFilter(typedValues: TypedValue[], filter: Filter): boolean {
  const resourceValues = convertToSearchableDates(typedValues);
  const filterValues = splitSearchOnComma(filter.value);
  const negated = isNegated(filter.operator);
  for (const resourceValue of resourceValues) {
    for (const filterValue of filterValues) {
      const match = matchesDateValue(resourceValue, filter.operator, filterValue);
      if (match) {
        return !negated;
      }
    }
  }
  // If "not equals" and no matches, then return true
  // If "equals" and no matches, then return false
  return negated;
}

function matchesDateValue(resourceValue: Period, operator: Operator, filterValue: string): boolean {
  if (!resourceValue) {
    return false;
  }
  const filterPeriod = toPeriod(filterValue);
  if (!filterPeriod) {
    return false;
  }

  const resourceStart = resourceValue.start ?? '0000';
  const resourceEnd = resourceValue.end ?? '9999';
  const filterStart = filterPeriod.start as string;
  const filterEnd = filterPeriod.end as string;

  switch (operator) {
    case Operator.APPROXIMATELY:
    case Operator.EQUALS:
    case Operator.NOT_EQUALS: // Negation handled in the caller
      return resourceStart < filterEnd && resourceEnd > filterStart;
    case Operator.LESS_THAN:
      return resourceStart < filterStart;
    case Operator.GREATER_THAN:
      return resourceEnd > filterEnd;
    case Operator.LESS_THAN_OR_EQUALS:
      return resourceStart <= filterEnd;
    case Operator.GREATER_THAN_OR_EQUALS:
      return resourceEnd >= filterStart;
    case Operator.STARTS_AFTER:
      return resourceStart > filterEnd;
    case Operator.ENDS_BEFORE:
      return resourceEnd < filterStart;
    default:
      return false;
  }
}

function isNegated(operator: Operator): boolean {
  return operator === Operator.NOT_EQUALS || operator === Operator.NOT;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { OperationOutcome, Resource, ResourceType, SearchParameter } from '@medplum/fhirtypes';
import { evalFhirPathTyped } from '../fhirpath/parse';
import { badRequest, OperationOutcomeError } from '../outcomes';
import type { TypedValue } from '../types';
import { globalSchema, stringifyTypedValue } from '../types';
import { isValidCalendarDate } from '../typeschema/validation';
import { append, EMPTY, sortStringArray } from '../utils';

export const DEFAULT_SEARCH_COUNT = 20;
export const DEFAULT_MAX_SEARCH_COUNT = 1000;

export interface SearchRequest<T extends Resource = Resource> {
  readonly resourceType: T['resourceType'];
  filters?: Filter[];
  sortRules?: SortRule[];
  cursor?: string;
  offset?: number;
  count?: number;
  fields?: string[];
  name?: string;
  total?: 'none' | 'estimate' | 'accurate';
  include?: IncludeTarget[];
  revInclude?: IncludeTarget[];
  summary?: 'true' | 'text' | 'data';
  format?: string;
  pretty?: boolean;
  types?: T['resourceType'][];
}

export interface Filter {
  code: string;
  operator: Operator;
  value: string;
}

export interface SortRule {
  code: string;
  descending?: boolean;
}

export interface IncludeTarget {
  resourceType: string;
  searchParam: string;
  targetType?: string;
  modifier?: 'iterate';
}

/**
 * Search operators.
 * These operators represent "modifiers" and "prefixes" in FHIR search.
 * See: https://www.hl7.org/fhir/search.html
 */
export const Operator = {
  EQUALS: 'eq',
  NOT_EQUALS: 'ne',

  // Numbers
  GREATER_THAN: 'gt',
  LESS_THAN: 'lt',
  GREATER_THAN_OR_EQUALS: 'ge',
  LESS_THAN_OR_EQUALS: 'le',

  // Dates
  STARTS_AFTER: 'sa',
  ENDS_BEFORE: 'eb',
  APPROXIMATELY: 'ap',

  // String
  CONTAINS: 'contains',
  STARTS_WITH: 'sw',
  EXACT: 'exact',

  // Token
  TEXT: 'text',
  NOT: 'not',
  ABOVE: 'above',
  BELOW: 'below',
  IN: 'in',
  NOT_IN: 'not-in',
  OF_TYPE: 'of-type',

  // All
  MISSING: 'missing',
  PRESENT: 'present',

  // Reference
  IDENTIFIER: 'identifier',

  // _include and _revinclude
  ITERATE: 'iterate',
} as const;
export type Operator = (typeof Operator)[keyof typeof Operator];

/**
 * Parameter names may specify a modifier as a suffix.
 * The modifiers are separated from the parameter name by a colon.
 * See: https://www.hl7.org/fhir/search.html#modifiers
 */
const MODIFIER_OPERATORS: Record<string, Operator> = {
  contains: Operator.CONTAINS,
  exact: Operator.EXACT,
  above: Operator.ABOVE,
  below: Operator.BELOW,
  text: Operator.TEXT,
  not: Operator.NOT,
  in: Operator.IN,
  'not-in': Operator.NOT_IN,
  'of-type': Operator.OF_TYPE,
  missing: Operator.MISSING,
  identifier: Operator.IDENTIFIER,
  iterate: Operator.ITERATE,
};

/**
 * For the ordered parameter types of number, date, and quantity,
 * a prefix to the parameter value may be used to control the nature
 * of the matching.
 * See: https://www.hl7.org/fhir/search.html#prefix
 */
const PREFIX_OPERATORS: Record<string, Operator> = {
  eq: Operator.EQUALS,
  ne: Operator.NOT_EQUALS,
  lt: Operator.LESS_THAN,
  le: Operator.LESS_THAN_OR_EQUALS,
  gt: Operator.GREATER_THAN,
  ge: Operator.GREATER_THAN_OR_EQUALS,
  sa: Operator.STARTS_AFTER,
  eb: Operator.ENDS_BEFORE,
  ap: Operator.APPROXIMATELY,
  sw: Operator.STARTS_WITH,
};

/**
 * Parses a search URL into a search request.
 * @param url - The original search URL or the FHIR resource type.
 * @param query - Optional collection of additional query string parameters.
 * @returns A parsed SearchRequest.
 */
export function parseSearchRequest<T extends Resource = Resource>(
  url: URL | string,
  query?: Record<string, string[] | string | undefined>
): SearchRequest<T> {
  if (!url) {
    throw new Error('Invalid search URL');
  }

  // Parse the input into path and search parameters
  let pathname = '';
  let searchParams: URLSearchParams | undefined = undefined;
  if (typeof url === 'string') {
    if (url.includes('?')) {
      const [path, search] = url.split('?');
      pathname = path;
      searchParams = new URLSearchParams(search);
    } else {
      pathname = url;
    }
  } else if (typeof url === 'object') {
    pathname = url.pathname;
    searchParams = url.searchParams;
  }

  // Next, parse out the resource type from the URL
  // By convention, the resource type is the last non-empty part of the path
  let resourceType: ResourceType;
  if (pathname.includes('/')) {
    resourceType = pathname.split('/').filter(Boolean).pop() as ResourceType;
  } else {
    resourceType = pathname as ResourceType;
  }

  // Next, parse out the search parameters
  // First, we convert the URLSearchParams to an array of key-value pairs
  const queryArray: [string, string][] = [];
  if (searchParams) {
    // Not `push(...entries)`: spreading applies each entry as a separate argument,
    // which overflows the stack on very large queries.
    for (const entry of searchParams) {
      queryArray.push(entry);
    }
  }

  // Next, we merge in the query object
  // This is an optional set of additional query parameters
  // which should be added to the URL
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          queryArray.push([key, v]);
        }
      } else {
        queryArray.push([key, value ?? '']);
      }
    }
  }

  // Finally we can move on to the actual parsing
  return parseSearchImpl(resourceType, queryArray);
}

function parseSearchImpl<T extends Resource = Resource>(
  resourceType: T['resourceType'],
  query: Iterable<[string, string]>
): SearchRequest<T> {
  const searchRequest: SearchRequest<T> = {
    resourceType,
  };

  const seenFilters = new Set<string>();
  for (const [key, value] of query) {
    parseKeyValue(searchRequest, seenFilters, key, value);
  }

  return searchRequest;
}

/**
 * Appends a filter to the search request, skipping exact duplicates.
 *
 * Repeated occurrences of a search parameter are ANDed together, so a filter identical to one
 * already present cannot change the result set. Deduping here limits the blast radius of degenerate
 * queries, e.g. same parameter repeated thousands of times, from reaching the SQL builder as well as
 * the serialized query string in search response links and the AuditEvent query, each of which scales
 * with the filter count.
 * @param searchRequest - The search request being built.
 * @param seen - Keys of the filters already added. Mutated as filters are appended.
 * @param filter - The filter to add.
 */
function appendFilter(searchRequest: SearchRequest, seen: Set<string>, filter: Filter): void {
  // NUL separated so that values containing the separator cannot forge another filter's key.
  const key = `${filter.code}\0${filter.operator}\0${filter.value}`;
  if (!seen.has(key)) {
    seen.add(key);
    searchRequest.filters = append(searchRequest.filters, filter);
  }
}

function parseKeyValue(searchRequest: SearchRequest, seenFilters: Set<string>, key: string, value: string): void {
  let code: string;
  let modifier: string;

  const colonIndex = key.indexOf(':');
  if (colonIndex >= 0) {
    code = key.substring(0, colonIndex);
    modifier = key.substring(colonIndex + 1);
  } else {
    code = key;
    modifier = '';
  }

  // Ignore the '_' parameter
  // This is added by React Native when `no-cache` strategy is used to bust the cache presumably
  if (code === '_') {
    return;
  }

  if (code === '_has' || key.includes('.')) {
    appendFilter(searchRequest, seenFilters, { code: key, operator: Operator.EQUALS, value });
    return;
  }

  switch (code) {
    case '_sort':
      parseSortRule(searchRequest, value);
      break;

    case '_cursor':
      searchRequest.cursor = value;
      break;

    case '_count':
      searchRequest.count = Number.parseInt(value, 10);
      break;

    case '_offset':
      searchRequest.offset = Number.parseInt(value, 10);
      break;

    case '_total':
      searchRequest.total = value as 'none' | 'estimate' | 'accurate';
      break;

    case '_summary':
      if (value === 'count') {
        searchRequest.total = 'accurate';
        searchRequest.count = 0;
      } else if (value === 'true' || value === 'data' || value === 'text') {
        searchRequest.summary = value;
      }
      break;

    case '_include': {
      const target = parseIncludeTarget(value);
      if (modifier === 'iterate') {
        target.modifier = Operator.ITERATE;
      }
      searchRequest.include = append(searchRequest.include, target);
      break;
    }

    case '_revinclude': {
      const target = parseIncludeTarget(value);
      if (modifier === 'iterate') {
        target.modifier = Operator.ITERATE;
      }
      searchRequest.revInclude = append(searchRequest.revInclude, target);
      break;
    }

    case '_fields':
    case '_elements':
      searchRequest.fields = value.split(',');
      break;

    case '_type':
      searchRequest.types = value.split(',') as Resource['resourceType'][];
      break;

    case '_format':
      searchRequest.format = value;
      break;

    case '_pretty':
      searchRequest.pretty = value === 'true';
      break;

    default: {
      const param = globalSchema.types[searchRequest.resourceType]?.searchParams?.[code];
      if (param) {
        appendFilter(searchRequest, seenFilters, parseParameter(param, Operator.EQUALS, modifier, value));
      } else {
        appendFilter(searchRequest, seenFilters, parseUnknownParameter(code, modifier, value));
      }
    }
  }
}

function parseSortRule(searchRequest: SearchRequest, value: string): void {
  for (const field of value.split(',')) {
    let code: string;
    let descending = false;
    if (field.startsWith('-')) {
      code = field.substring(1);
      descending = true;
    } else {
      code = field;
    }
    if (!searchRequest.sortRules) {
      searchRequest.sortRules = [];
    }
    searchRequest.sortRules.push({ code, descending });
  }
}

const presenceOperators: Operator[] = [Operator.MISSING, Operator.PRESENT];
export function parseParameter(
  searchParam: SearchParameter,
  operator: Operator,
  modifier: string,
  value: string
): Filter {
  if (presenceOperators.includes((modifier as Operator) || operator)) {
    return {
      code: searchParam.code,
      operator: (modifier as Operator) || operator,
      value,
    };
  }

  switch (searchParam.type) {
    // Ordered types that can have a prefix modifier on the value
    case 'number':
    case 'date':
    case 'quantity': {
      const { operator, value: searchValue } = parsePrefix(value, (modifier as Operator) || Operator.EQUALS);
      if (!isValidSearchValue(searchParam, searchValue)) {
        throw new OperationOutcomeError(
          badRequest(`Invalid format for ${searchParam.type} search parameter: ${searchValue}`)
        );
      }
      return { code: searchParam.code, operator, value: searchValue };
    }

    // Lookup types that support a variety of modifiers on the search parameter
    case 'reference':
    case 'string':
    case 'token':
    case 'uri': {
      if (!isValidSearchValue(searchParam, value)) {
        throw new OperationOutcomeError(
          badRequest(`Invalid format for ${searchParam.type} search parameter: ${value}`)
        );
      }
      return { code: searchParam.code, operator: parseModifier(modifier) ?? operator, value };
    }
    default:
      throw new Error('Unrecognized search parameter type: ' + searchParam.type);
  }
}

function parseUnknownParameter(code: string, modifier: string, value: string): Filter {
  let operator: Operator = Operator.EQUALS;
  if (modifier) {
    operator = modifier as Operator;
  } else if (value.length >= 2) {
    const prefix = value.substring(0, 2);
    if (prefix in PREFIX_OPERATORS) {
      if (value.length === 2 || value.at(2)?.match(/\d/)) {
        operator = prefix as Operator;
        value = value.substring(prefix.length);
      }
    }
  }
  return { code, operator, value };
}

function parsePrefix(input: string, defaultOperator: Operator): { operator: Operator; value: string } {
  const prefix = input.substring(0, 2);
  const prefixOperator = PREFIX_OPERATORS[prefix];
  if (prefixOperator) {
    return { operator: prefixOperator, value: input.substring(2) };
  }
  return { operator: defaultOperator, value: input };
}

function parseModifier(modifier: string): Operator | undefined {
  return MODIFIER_OPERATORS[modifier];
}

function parseIncludeTarget(input: string): IncludeTarget {
  const parts = input.split(':');

  if (parts.includes('*')) {
    throw new OperationOutcomeError(badRequest(`'*' is not supported as a value for search inclusion parameters`));
  }

  if (parts.length === 1) {
    // Full wildcard, not currently supported
    throw new OperationOutcomeError(
      badRequest(`Invalid include value '${input}': must be of the form ResourceType:search-parameter`)
    );
  } else if (parts.length === 2) {
    return {
      resourceType: parts[0],
      searchParam: parts[1],
    };
  } else if (parts.length === 3) {
    return {
      resourceType: parts[0],
      searchParam: parts[1],
      targetType: parts[2],
    };
  } else {
    throw new OperationOutcomeError(badRequest(`Invalid include value '${input}'`));
  }
}

/**
 * Date search values follow the FHIR search spec, not the dateTime datatype.
 *
 * A stored dateTime is a recorded moment, so the datatype requires seconds whenever a time is present.
 * A search value describes a window of time, so the search spec allows hours and minutes without seconds,
 * e.g. `2028-05-15T14:30` means any time during that minute, just as `2028` means any time in that year.
 * The search spec also requires minutes whenever an hour is present, so `2028-05-15T14` is rejected.
 * A time zone offset is only allowed with a time, and leap seconds (`:60`) are rejected because JavaScript cannot parse them.
 *
 * Shares its structure with `validationRegexes.dateTime` in typeschema/validation.ts; fixes to the shared
 * parts (year, month, day) usually apply to both.
 *
 * See: https://hl7.org/fhir/R4/search.html#date
 */
const searchDateRegex =
  /^(\d(\d(\d[1-9]|[1-9]0)|[1-9]00)|[1-9]000)(-(0[1-9]|1[0-2])(-(0[1-9]|[1-2]\d|3[0-1])(T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00))?)?)?)?$/; // NOSONAR

function isValidSearchValue(searchParam: SearchParameter, searchValue: string): boolean {
  switch (searchParam.type) {
    case 'date':
      return searchDateRegex.test(searchValue) && isValidCalendarDate(searchValue);
    case 'number':
    case 'quantity':
      return isNumericSearchValue(searchParam.type, searchValue);
    default:
      return true;
  }
}

/**
 * FHIR decimal syntax for number and quantity search values.
 * @see https://hl7.org/fhir/R4/datatypes.html#decimal
 */
const FHIR_DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * Returns true if a number or quantity search value uses FHIR decimal syntax.
 *
 * Number values may be a comma-separated list of decimals.
 * Quantity values use `[number]|[system]|[code]`; only the number is checked.
 * Prefixes such as `gt` must already be removed.
 * @param type - The search parameter type, `number` or `quantity`.
 * @param value - The search value with any operator prefix removed.
 * @returns True when every numeric token is a FHIR decimal.
 */
export function isNumericSearchValue(type: 'number' | 'quantity', value: string): boolean {
  if (type === 'quantity') {
    const pipe = value.indexOf('|');
    return FHIR_DECIMAL.test(pipe === -1 ? value : value.slice(0, pipe));
  }
  return splitSearchOnComma(value).every((part) => FHIR_DECIMAL.test(part));
}

const subexpressionPattern = /{{([^{}]+)}}/g;

/**
 * Parses an extended FHIR search criteria string (i.e. application/x-fhir-query).
 *
 * @example Evaluating a FHIRPath subexpression
 *
 * ```typescript
 * const query = 'Patient?name={{ %patient.name }}';
 * const variables = { patient: { name: 'John Doe' } };
 * const request = parseXFhirQuery(query, variables);
 * console.log(request.filters[0].value); // "John Doe"
 * ```
 *
 * @see https://hl7.org/fhir/fhir-xquery.html
 * @param query - The X-Fhir-Query string to parse
 * @param variables - Values to pass into embedded FHIRPath expressions
 * @param context - The context collection to evaluate over
 * @returns The parsed search request
 */
export function parseXFhirQuery(
  query: string,
  variables: Record<string, TypedValue>,
  context: TypedValue[] = []
): SearchRequest {
  query = query.replaceAll(subexpressionPattern, (_, expr) => {
    const replacement = evalFhirPathTyped(expr, context, variables);
    if (replacement.length !== 1) {
      return '';
    }
    return encodeURIComponent(stringifyTypedValue(replacement[0]));
  });
  return parseSearchRequest(query);
}

/**
 * Formats a search definition object into a query string.
 * Note: The return value does not include the resource type.
 * @param definition - The search definition.
 * @returns Formatted URL.
 */
export function formatSearchQuery(definition: SearchRequest): string {
  const params: string[] = [];

  if (definition.fields) {
    params.push('_fields=' + definition.fields.join(','));
  }

  for (const filter of definition.filters ?? EMPTY) {
    params.push(formatFilter(filter));
  }

  if (definition.sortRules && definition.sortRules.length > 0) {
    params.push(formatSortRules(definition.sortRules));
  }

  if (definition.cursor !== undefined) {
    params.push('_cursor=' + encodeURIComponent(definition.cursor));
  }

  if (definition.offset !== undefined && definition.offset !== 0) {
    params.push('_offset=' + definition.offset);
  }

  if (definition.count !== undefined) {
    params.push('_count=' + definition.count);
  }

  if (definition.total !== undefined) {
    params.push('_total=' + definition.total);
  }

  if (definition.types && definition.types.length > 0) {
    params.push('_type=' + definition.types.join(','));
  }

  for (const target of definition.include ?? EMPTY) {
    params.push(formatIncludeTarget('_include', target));
  }
  for (const target of definition.revInclude ?? EMPTY) {
    params.push(formatIncludeTarget('_revinclude', target));
  }

  if (params.length === 0) {
    return '';
  }

  sortStringArray(params);
  return '?' + params.join('&');
}

function formatFilter(filter: Filter): string {
  const modifier = filter.operator in MODIFIER_OPERATORS ? ':' + filter.operator : '';
  const prefix = filter.operator !== Operator.EQUALS && filter.operator in PREFIX_OPERATORS ? filter.operator : '';
  return `${filter.code}${modifier}=${prefix}${encodeURIComponent(filter.value)}`;
}

function formatSortRules(sortRules: SortRule[]): string {
  return '_sort=' + sortRules.map((sr) => (sr.descending ? '-' + sr.code : sr.code)).join(',');
}

function formatIncludeTarget(kind: '_include' | '_revinclude', target: IncludeTarget): string {
  return (
    kind +
    (target.modifier ? ':' + target.modifier : '') +
    '=' +
    target.resourceType +
    ':' +
    target.searchParam +
    (target.targetType ? ':' + target.targetType : '')
  );
}

/**
 * Splits a FHIR search value on commas.
 * Respects backslash escape.
 *
 * See: https://hl7.org/fhir/r4/search.html#escaping
 *
 * @param input - The FHIR search value to split.
 * @returns The individual search values.
 */
export function splitSearchOnComma(input: string): string[] {
  const result: string[] = [];
  let current = '';
  let escaped = false;

  for (const c of input) {
    if (escaped) {
      current += c;
      escaped = false;
    } else if (c === '\\') {
      escaped = true;
    } else if (c === ',') {
      result.push(current);
      current = '';
    } else {
      current += c;
    }
  }

  // Push the last segment
  result.push(current);
  return result;
}

/**
 * A canonical URL search with `|version` suffixes, expanded into `url` and `version` filters.
 *
 * - `connective: 'or'`: the resource matches if it matches every filter of at least one group.
 * - `connective: 'and'`: the resource matches if it matches at least one filter of every group.
 */
export interface CanonicalVersionSearch {
  readonly connective: 'and' | 'or';
  readonly groups: Filter[][];
}

const CANONICAL_VERSION_SKIP_OPERATORS: readonly Operator[] = [
  Operator.MISSING,
  Operator.PRESENT,
  Operator.IN,
  Operator.NOT_IN,
];

/**
 * Expands a canonical URL search with `|version` suffixes into `url` and `version` filters.
 *
 * FHIR R4 3.1.1.4.9: for `uri` parameters that refer to canonical URLs, servers SHOULD support
 * automatically detecting a |[version] portion as part of the search parameter, and interpreting
 * that portion as a search on the version.
 *
 * For example, `url=foo,bar|v1` becomes `url=foo` OR (`url=bar` AND `version=v1`).
 * The filter's operator applies to the `url` part, and the version must match exactly.
 * A negated operator (`:not`, `ne`) negates the whole search:
 * `url:not=foo,bar|v1` becomes `url:not=foo` AND (`url:not=bar` OR `version:not=v1`).
 *
 * Only applies to the `url` search parameter (type `uri`) of resource types that also have a `version`
 * search parameter, when at least one value has a version. Backslash escapes are kept in the returned
 * values, and an escaped `\\|` is not a version separator.
 * @param resourceType - The FHIR resource type.
 * @param filter - The search filter.
 * @returns The expanded search, or undefined if the filter is not a versioned canonical URL search.
 */
export function expandCanonicalVersionFilter(resourceType: string, filter: Filter): CanonicalVersionSearch | undefined {
  if (
    filter.code !== 'url' ||
    !filter.value.includes('|') ||
    CANONICAL_VERSION_SKIP_OPERATORS.includes(filter.operator)
  ) {
    return undefined;
  }
  const searchParams = globalSchema.types[resourceType]?.searchParams;
  if (searchParams?.url?.type !== 'uri' || !searchParams.version) {
    return undefined;
  }

  const canonicals = splitCanonicalSearchValues(filter.value);
  if (!canonicals.some((c) => c.version)) {
    return undefined;
  }

  const negated = isNegatedOperator(filter.operator);
  const versionOperator = negated ? filter.operator : Operator.EQUALS;
  return {
    connective: negated ? 'and' : 'or',
    groups: canonicals.map(({ url, version }) => {
      const group: Filter[] = [{ code: 'url', operator: filter.operator, value: url }];
      if (version) {
        group.push({ code: 'version', operator: versionOperator, value: version });
      }
      return group;
    }),
  };
}

/**
 * Splits a raw (still escaped) search value on unescaped commas, and each value at its last unescaped `|`.
 * Values keep their backslash escapes. A value with an empty url or version part is kept whole, without a version.
 * @param value - The raw search value.
 * @returns The canonical URL and optional version of each value.
 */
function splitCanonicalSearchValues(value: string): { url: string; version?: string }[] {
  const result: { url: string; version?: string }[] = [];
  let start = 0;
  let pipe = -1;
  let escaped = false;
  for (let i = 0; i <= value.length; i++) {
    const c = value[i];
    if (escaped && i < value.length) {
      escaped = false;
    } else if (c === '\\') {
      escaped = true;
    } else if (c === '|') {
      pipe = i;
    } else if (c === ',' || i === value.length) {
      const url = value.slice(start, pipe < 0 ? i : pipe);
      const version = pipe < 0 ? '' : value.slice(pipe + 1, i);
      result.push(url && version ? { url, version } : { url: value.slice(start, i) });
      start = i + 1;
      pipe = -1;
    }
  }
  return result;
}

function isNegatedOperator(operator: Operator): boolean {
  return operator === Operator.NOT || operator === Operator.NOT_EQUALS;
}

/**
 * Escapes a literal string for use as a single FHIR search value.
 * Backslash-escapes commas and backslashes, so that the value is not split into multiple "or" values.
 * This is the inverse of `splitSearchOnComma`.
 *
 * See: https://hl7.org/fhir/r4/search.html#escaping
 *
 * @param input - The literal string to search for.
 * @returns The escaped FHIR search value.
 */
export function escapeSearchValue(input: string): string {
  return input.replaceAll(/[\\,]/g, '\\$&');
}

function invalidSearchModifier(modifier: string, searchParameterCodeOrId: string): OperationOutcome {
  return badRequest(`Invalid modifier :${modifier} for ${searchParameterCodeOrId}`);
}

export function invalidSearchOperator(operator: Operator, searchParameterCodeOrId: string): OperationOutcome {
  if (operator in MODIFIER_OPERATORS) {
    return invalidSearchModifier(operator, searchParameterCodeOrId);
  }
  return badRequest(`Invalid operator ${operator} for ${searchParameterCodeOrId}`);
}

/**
 * Returns true if the search filter is a chained search (forward chain or reverse chain via `_has`).
 * @param filter - The search filter.
 * @returns True if the filter is a chained search filter.
 */
export function isChainedSearchFilter(filter: Filter): boolean {
  return filter.code.startsWith('_has:') || filter.code.includes('.');
}

export function getSearchResourceTypes(searchRequest: SearchRequest): ResourceType[] {
  return searchRequest.types ?? [searchRequest.resourceType];
}

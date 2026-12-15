// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { allOk, append, badRequest, EMPTY, isEmpty, OperationOutcomeError } from '@medplum/core';
import type { FhirRepository, FhirRequest, FhirResponse, FhirRouteOptions, FhirRouter } from '@medplum/fhir-router';
import type {
  CodeSystem,
  CodeSystemProperty,
  Coding,
  ValueSet,
  ValueSetComposeInclude,
  ValueSetComposeIncludeConcept,
  ValueSetComposeIncludeFilter,
  ValueSetExpansionContains,
} from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { DatabaseMode } from '../../database';
import { getLogger } from '../../logger';
import { foldText } from '../../util/text';
import type { Repository } from '../repo';
import { repoAccess } from '../repository/access-tracker';
import type { Expression, PgQueryable } from '../sql';
import {
  Column,
  Condition,
  Conjunction,
  Constant,
  Disjunction,
  escapeLikeString,
  MedplumUnaccentFn,
  Negation,
  Parameter,
  SelectQuery,
  SqlFunction,
  Union,
} from '../sql';
import { validateCodings } from './codesystemvalidatecode';
import { getOperationDefinition } from './definitions';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';
import {
  abstractProperty,
  addDescendants,
  addPropertyFilter,
  findAncestor,
  findTerminologyResource,
  getParentProperty,
  selectCoding,
} from './utils/terminology';

const operation = getOperationDefinition('ValueSet', 'expand');
const MAX_FILTER_TOKENS = 10;

type ValueSetExpandParameters = {
  url?: string;
  filter?: string;
  offset?: number;
  count?: number;
  excludeNotForUI?: boolean;
  includeDesignations?: boolean;
  displayLanguage?: string;
  valueSet?: ValueSet;
};

/**
 * Implements FHIR ValueSet expansion.
 * @see https://www.hl7.org/fhir/operation-valueset-expand.html
 * @param req - The incoming request.
 * @param _repo - The current user FHIR repository.
 * @param _router - The router for router options.
 * @param options - Additional route options.
 * @returns The server response.
 */
export async function expandOperator(
  req: FhirRequest,
  _repo: FhirRepository,
  _router: FhirRouter,
  options?: FhirRouteOptions
): Promise<FhirResponse> {
  const params = parseInputParameters<ValueSetExpandParameters>(operation, req);
  const filter = params.filter;
  if (filter !== undefined && typeof filter !== 'string') {
    return [badRequest('Invalid filter')];
  }
  if (filter?.includes('\0')) {
    throw new OperationOutcomeError(badRequest('Filter value cannot contain null bytes'));
  }
  if (filter && filter.trim().split(/\s+/g).length > MAX_FILTER_TOKENS) {
    return [badRequest(`Filter value cannot contain more than ${MAX_FILTER_TOKENS} tokens`)];
  }
  params.filter = filter?.trim() || undefined;

  const repo = getAuthenticatedContext().repo;
  if (!options?.batch) {
    repo.setMode(DatabaseMode.READER);
  }

  let valueSet = params.valueSet;
  if (req.params.id) {
    valueSet = await repo.readResource<ValueSet>('ValueSet', req.params.id);
  } else if (!valueSet) {
    let url = params.url;
    if (!url) {
      return [badRequest('Missing url')];
    }

    const pipeIndex = url.indexOf('|');
    if (pipeIndex >= 0) {
      url = url.substring(0, pipeIndex);
    }

    valueSet = await findTerminologyResource<ValueSet>(repo, 'ValueSet', url);
  }

  if (params.filter && params.count === undefined) {
    params.count = 10; // Default to small page size for typeahead queries
  }
  const result = await expandValueSet(repo, valueSet, params);

  return [allOk, buildOutputParameters(operation, result)];
}

const MAX_EXPANSION_SIZE = 1000;

function flattenConcepts(
  concepts: ValueSetComposeIncludeConcept[] | ValueSetExpansionContains[] | Coding[],
  options?: {
    filter?: string;
    system?: string;
    displayLanguage?: string;
    dropUntranslated?: boolean;
    excludeNotForUI?: boolean;
  }
): ValueSetExpansionContains[] {
  const result: ValueSetExpansionContains[] = [];
  for (const concept of concepts) {
    const system = (concept as Coding).system ?? options?.system;
    const isAbstract = 'abstract' in concept && concept.abstract;
    if (!system && (concept.code || !isAbstract)) {
      throw new Error('Missing system for Coding');
    }
    if (isAbstract && options?.excludeNotForUI) {
      continue;
    }
    const filter = options?.filter;
    const display = getDisplayText(concept, options?.displayLanguage);
    if (!display && options?.displayLanguage && options?.dropUntranslated) {
      continue;
    }
    if (!filter || matchesTextFilter(concept.code, display, filter)) {
      result.push({ system, code: concept.code, display, ...(isAbstract && { abstract: true }) });
    }
  }

  return result;
}

// Include children even if their parent is an abstract group without a code.
function flattenExpansion(entries: ValueSetExpansionContains[]): ValueSetExpansionContains[] {
  return entries.flatMap((entry) => (entry.contains ? [...flattenExpansion(entry.contains), entry] : entry));
}

export function getFullExpansion(valueSet: ValueSet): ValueSetExpansionContains[] | undefined {
  const expansion = valueSet.expansion;
  if (!expansion?.contains?.length || expansion.parameter || expansion.offset) {
    return undefined;
  }
  const entries = expansion.contains.some((e) => e.contains)
    ? flattenExpansion(expansion.contains)
    : expansion.contains;
  return expansion.total === undefined || expansion.total === entries.length ? entries : undefined;
}

/**
 * Collects the codes explicitly excluded from a ValueSet for one include.
 * @param valueSet - The ValueSet whose composition supplies the exclusions.
 * @param include - The system and version being expanded or validated.
 * @returns Codes listed in matching `compose.exclude.concept` entries.
 */
export function getExcludedCodes(valueSet: ValueSet, include: ValueSetComposeInclude): Set<string> {
  const codes = new Set<string>();
  for (const exclude of valueSet.compose?.exclude ?? EMPTY) {
    if (exclude.system === include.system && (!exclude.version || exclude.version === include.version)) {
      for (const concept of exclude.concept ?? EMPTY) {
        codes.add(concept.code);
      }
    }
  }
  return codes;
}

export async function expandValueSet(
  repo: Repository,
  valueSet: ValueSet,
  params: ValueSetExpandParameters
): Promise<ValueSet> {
  if ((params.offset ?? 0) < 0 || (params.count ?? 0) < 0) {
    throw new OperationOutcomeError(badRequest('ValueSet expansion offset and count must be non-negative'));
  }
  // count=0 asks for the total before paging, without returning any concepts.
  const stored = getFullExpansion(valueSet);
  const countOnly = params.count === 0;
  const expandedSet = await computeExpansion(
    repo,
    valueSet,
    countOnly ? { ...params, count: undefined, offset: undefined } : params,
    stored
  );
  if (stored) {
    const offset = params.offset ?? 0;
    const count = Math.min(params.count ?? MAX_EXPANSION_SIZE, MAX_EXPANSION_SIZE);
    valueSet.expansion = {
      total: expandedSet.length,
      timestamp: new Date().toISOString(),
      ...(params.offset !== undefined && { offset }),
      contains: expandedSet.slice(offset, offset + count),
    };
  } else if (countOnly) {
    valueSet.expansion = {
      timestamp: new Date().toISOString(),
      ...(expandedSet.length <= MAX_EXPANSION_SIZE && { total: expandedSet.length }),
      contains: [],
    };
  } else if (expandedSet.length >= MAX_EXPANSION_SIZE) {
    valueSet.expansion = {
      total: MAX_EXPANSION_SIZE + 1,
      timestamp: new Date().toISOString(),
      contains: expandedSet.slice(0, MAX_EXPANSION_SIZE),
    };
  } else {
    valueSet.expansion = {
      total: expandedSet.length,
      timestamp: new Date().toISOString(),
      contains: expandedSet.slice(0, params.count),
    };
  }
  return valueSet;
}

async function computeExpansion(
  repo: Repository,
  valueSet: ValueSet,
  params: ValueSetExpandParameters,
  stored: ValueSetExpansionContains[] | undefined,
  terminologyResources: Record<string, WithId<CodeSystem> | WithId<ValueSet>> = Object.create(null)
): Promise<ValueSetExpansionContains[]> {
  if (stored) {
    return flattenConcepts(stored, {
      filter: params.filter,
      displayLanguage: params.displayLanguage,
      dropUntranslated: true,
      excludeNotForUI: params.excludeNotForUI,
    });
  }

  if (!valueSet.compose?.include.length) {
    throw new OperationOutcomeError(badRequest('Missing ValueSet definition', 'ValueSet.compose.include'));
  }

  const maxCount = params.count ?? MAX_EXPANSION_SIZE;
  const expansion: ValueSetExpansionContains[] = [];
  for (const include of valueSet.compose.include) {
    if (include.valueSet) {
      for (const url of include.valueSet) {
        const includedValueSet = await findTerminologyResource<ValueSet>(repo, 'ValueSet', url);
        terminologyResources[includedValueSet.url as string] = includedValueSet;

        const nestedExpansion = await computeExpansion(
          repo,
          includedValueSet,
          {
            ...params,
            count: maxCount - expansion.length,
          },
          getFullExpansion(includedValueSet),
          terminologyResources
        );
        expansion.push(...nestedExpansion);

        if (expansion.length >= maxCount) {
          // Skip further expansion
          break;
        }
      }
      continue;
    }
    if (!include.system) {
      throw new OperationOutcomeError(
        badRequest('Missing system URL for ValueSet include', 'ValueSet.compose.include.system')
      );
    }

    if (expansion.length >= maxCount) {
      // Skip further expansion
      break;
    }

    const codeSystem =
      (terminologyResources[include.system] as WithId<CodeSystem>) ??
      (await findTerminologyResource(repo, 'CodeSystem', include.system));
    terminologyResources[include.system] = codeSystem;

    const excluded = getExcludedCodes(valueSet, include);
    if (include.concept) {
      // Under displayLanguage, an enumerated concept's display is resolved from the CodeSystem by
      // validateCodings below, so the text filter has nothing to match against until after that
      const deferredFilter = params.displayLanguage ? params.filter : undefined;
      const codings = flattenConcepts(
        include.concept.filter((c) => !excluded.has(c.code)),
        {
          system: include.system,
          displayLanguage: params.displayLanguage,
          filter: deferredFilter ? undefined : params.filter,
        }
      );
      for (const c of await validateEnumeratedConcepts(repo, codeSystem, codings, params)) {
        if (c && (!deferredFilter || matchesTextFilter(c.code, c.display, deferredFilter))) {
          c.id = undefined;
          expansion.push(c);
        }
      }
    } else {
      await includeInExpansion(repo, include, expansion, codeSystem, params, excluded);
    }
  }

  return expansion;
}

async function validateEnumeratedConcepts(
  repo: Repository,
  codeSystem: WithId<CodeSystem>,
  codings: Coding[],
  params: ValueSetExpandParameters
): Promise<(Coding | undefined)[]> {
  if (codings.length && params.excludeNotForUI && codeSystem.property?.some((p) => p.uri === abstractProperty)) {
    // Check the original codes before applying translated displays or designation overrides.
    const db = repo.getDatabaseClient(
      repoAccess.sqlRead('CodeSystem', { source: 'expand.validateEnumeratedConcepts' })
    );
    await hydrateCodeSystemProperties(db, codeSystem);
    const query = selectCoding(codeSystem.id, ...codings.map((c) => c.code as string)).where('synonymOf', '=', null);
    const rows = await addAbstractFilter(query, codeSystem).execute(db);
    const selectable = new Set(rows.map((row) => row.code));
    codings = codings.filter((c) => selectable.has(c.code));
  }

  // A display populated by flattenConcepts under displayLanguage came from a ValueSet designation override
  const overriddenIndexes: number[] = [];
  const translatedIndexes: number[] = [];
  if (params.displayLanguage) {
    for (let i = 0; i < codings.length; i++) {
      (codings[i].display ? overriddenIndexes : translatedIndexes).push(i);
    }
  }
  if (!overriddenIndexes.length) {
    return validateCodings(repo, codeSystem, codings, params);
  }

  const overridden = await validateCodings(
    repo,
    codeSystem,
    overriddenIndexes.map((i) => codings[i])
  );
  const translated = translatedIndexes.length
    ? await validateCodings(
        repo,
        codeSystem,
        translatedIndexes.map((i) => codings[i]),
        params
      )
    : EMPTY;

  const result = new Array<Coding | undefined>(codings.length);
  overriddenIndexes.forEach((index, i) => (result[index] = overridden[i]));
  translatedIndexes.forEach((index, i) => (result[index] = translated[i]));
  return result;
}

async function includeInExpansion(
  repo: Repository,
  include: ValueSetComposeInclude,
  expansion: ValueSetExpansionContains[],
  codeSystem: WithId<CodeSystem>,
  params: ValueSetExpandParameters,
  excluded: Set<string>
): Promise<void> {
  const db = repo.getDatabaseClient(
    // for non resource tables derived from CodeSystem, e.g. Coding and CodeSystem_Property
    repoAccess.sqlRead('CodeSystem', { source: 'expand.includeInExpansion' })
  );
  await hydrateCodeSystemProperties(db, codeSystem);

  const strategy = await chooseParentFilterStrategy(db, include, codeSystem, params);
  const query = expansionQuery(include, codeSystem, params, strategy);
  if (!query) {
    return;
  }

  if (excluded.size) {
    query.whereExpr(new Negation(new Condition(new Column(query.effectiveTableName, 'code'), 'IN', [...excluded])));
  }
  const results = await query.execute(db);
  addExpansionItems(results as ExpansionRow[], expansion, codeSystem);
}

interface ExpansionRow {
  code: string;
  display: string | null;
  synonymOf: string | null;
  language: string | null;
}

/**
 * Adds rows from the database to the computed expansion, deduplicating/collecting synonyms of the same code
 * together into one entry.
 * @param rows - The database rows containing codes and display strings.
 * @param expansion - The expansion currently being generated.
 * @param codeSystem - The CodeSystem from which the codes are drawn.
 */
export function addExpansionItems(
  rows: ExpansionRow[],
  expansion: ValueSetExpansionContains[],
  codeSystem: WithId<CodeSystem>
): void {
  const system = codeSystem.url;
  for (const { code, display, synonymOf, language } of rows) {
    const ex = expansion.find((o) => o.code === code);
    if (ex) {
      if (isEmpty(synonymOf)) {
        // Incoming display string is the primary, replacing the one currently in the expansion
        if (ex.display) {
          ex.designation = append(ex.designation, { language: codeSystem.language, value: ex.display });
        }
        ex.display = display ?? undefined;
      } else if (display) {
        // Incoming display string is a synonym for the code already in the expansion
        ex.designation = append(ex.designation, { language: language ?? undefined, value: display });
      }
    } else {
      // New code being added to the expansion
      expansion.push({ system, code, display: display ?? undefined });
    }
  }
}

/**
 * Hydrate property IDs to optimize expensive DB queries.
 * @param db - Database connection
 * @param codeSystem - CodeSystem resource to hydrate
 */
export async function hydrateCodeSystemProperties(db: PgQueryable, codeSystem: WithId<CodeSystem>): Promise<void> {
  const propertyIds = await new SelectQuery('CodeSystem_Property')
    .column('id')
    .column('code')
    .where('system', '=', codeSystem.id)
    .execute(db);

  if (codeSystem.property?.length !== propertyIds.length && codeSystem.hierarchyMeaning === 'is-a') {
    // Implicit hierarchy property may be present; add it to the CodeSystem so it can be populated
    const parentProp = getParentProperty(codeSystem);
    codeSystem.property = append(codeSystem.property, parentProp);
  }
  // Populate property IDs from the database
  for (const property of codeSystem.property ?? EMPTY) {
    property.id = propertyIds.find((row) => row.code === property.code)?.id;
  }
}

export function expansionQuery(
  include: ValueSetComposeInclude,
  codeSystem: WithId<CodeSystem>,
  params?: ValueSetExpandParameters,
  strategy?: ParentFilterStrategy
): SelectQuery | undefined {
  let query: SelectQuery | undefined = new SelectQuery('Coding')
    .column('id')
    .column('code')
    .column('display')
    .column('synonymOf')
    .column('language')
    .where('system', '=', codeSystem.id);

  if (include.filter?.length) {
    query = applyValueSetFilters(query, include.filter, codeSystem, params, strategy);
  }
  if (params) {
    query = applyExpansionFilters(query, codeSystem, params);
  }
  return query;
}

function applyValueSetFilters(
  query: SelectQuery,
  filters: ValueSetComposeIncludeFilter[],
  codeSystem: WithId<CodeSystem>,
  params?: ValueSetExpandParameters,
  strategy?: ParentFilterStrategy
): SelectQuery | undefined {
  for (const condition of filters) {
    switch (condition.op) {
      case 'is-a':
      case 'descendent-of': {
        const parentProperty = getParentProperty(codeSystem);
        if (!parentProperty?.id) {
          return undefined;
        }
        const newQuery = addParentFilter(
          query,
          codeSystem,
          condition,
          parentProperty as WithId<CodeSystemProperty>,
          params,
          strategy
        );
        if (!newQuery) {
          return undefined;
        }
        query = newQuery;
        break;
      }

      case 'exists':
      case '=':
      case 'in': {
        const property = codeSystem.property?.find((p) => p.code === condition.property);
        if (!property?.id) {
          return undefined;
        }
        query = addPropertyFilter(query, condition, property as WithId<CodeSystemProperty>);
        break;
      }

      default:
        getLogger().warn('Unknown filter type in ValueSet', { filter: condition });
        return undefined; // Unknown filter type, don't make DB query with incorrect filters
    }
  }

  return query;
}

/**
 * Strategy for resolving an `is-a`/`descendent-of` include combined with a text filter.
 * - `ancestor`: correlated `EXISTS(findAncestor …)` per trigram candidate — best for selective filters
 * - `descendant`: materialize the subtree once via `addDescendants` and filter within it,
 *   capping the worst-case cost at the subtree-materialize floor rather than scaling with candidates
 */
export type ParentFilterStrategy = 'ancestor' | 'descendant';

/**
 * Candidate-count crossover for choosing between the `ancestor` and `descendant` strategies. Tuned to the
 * representative dataset: on a ~132k-node subtree the per-candidate ancestor walk costs ~60× a per-descendant
 * enumeration step, so materializing the subtree wins once the filter matches more than ~2000 candidate codes.
 */
const CANDIDATE_THRESHOLD = 2000;

/** Below this length a filter can't use the trigram index, so SQL matches the code exactly and skips display */
const MIN_SUBSTRING_FILTER_LENGTH = 3;

function isCodePrefixFilter(filterText: string): boolean {
  return filterText.length >= MIN_SUBSTRING_FILTER_LENGTH;
}

function filterWords(filterText: string): string[] {
  return filterText.split(/\s+/g);
}

/**
 * Builds the text-filter predicate used by `$expand` filtering: an exact code match, plus (for filters of at
 * least 3 characters) a per-word accent-insensitive `display` substring match. Below 3 characters the display
 * branch cannot use the trigram GIN index, so only the exact code is matched.
 * @param codeSystem - The CodeSystem being expanded (with resolved id).
 * @param filterText - The `filter` parameter value.
 * @param tableName - Table/alias that the `code` column belongs to (`Coding` or the descendant CTE).
 * @param displayLanguage - The requested display language, if any.
 * @returns The WHERE expression selecting rows that match the filter text.
 */
function buildFilterPredicate(
  codeSystem: WithId<CodeSystem>,
  filterText: string,
  tableName: string,
  displayLanguage?: string
): Expression {
  // Below 3 characters the display-substring branch cannot use the trigram GIN index
  // (a substring needs at least one full trigram), so match on the code alone.
  const matchDisplay = filterText.length >= MIN_SUBSTRING_FILTER_LENGTH;

  // Restrict the `code` branch to canonical rows: synonyms for the same code are redundant. This scoping lets the planner
  // use the partial `(system, lower(code)) WHERE "synonymOf" IS NULL` index, keeping the `code` branch of the query plan
  // well-indexed. The `display` branch intentionally still matches synonym rows, so alternate terms remain searchable.
  if (!displayLanguage) {
    const codeCondition = new Conjunction([
      buildCodeMatch(filterText, tableName),
      new Condition(new Column(tableName, 'synonymOf'), '=', null),
    ]);
    return matchDisplay ? new Disjunction([codeCondition, buildDisplayMatch(filterText, tableName)]) : codeCondition;
  }

  // The display to match against lives on the translation rows, which the canonical-row anchor in
  // applyExpansionFilters excludes, so collect matching codes in a subquery and semi-join the outer query onto it
  const codeArm = new SelectQuery('Coding')
    .column('code')
    .where('system', '=', codeSystem.id)
    .where('synonymOf', '=', null)
    .whereExpr(buildCodeMatch(filterText, 'Coding'));
  let candidates: Expression = codeArm;
  if (matchDisplay) {
    const displayArm = new SelectQuery('Coding')
      .column('code')
      .where('system', '=', codeSystem.id)
      .where('language', '=', displayLanguage)
      .whereExpr(buildDisplayMatch(filterText, 'Coding'));
    // UNION ALL: the semi-join below makes duplicate candidate codes irrelevant, so skip the dedup pass
    candidates = new Union(codeArm, displayArm).all();
  }
  return new Condition(new Column(tableName, 'code'), 'IN_SUBQUERY', candidates);
}

function buildCodeMatch(filterText: string, tableName: string): Expression {
  return isCodePrefixFilter(filterText)
    ? new Condition(new Column(tableName, 'code'), 'LOWER_LIKE', `${escapeLikeString(filterText)}%`)
    : new Condition(new Column(tableName, 'code'), '=', filterText);
}

function buildDisplayMatch(filterText: string, tableName: string): Expression {
  const conditions = filterWords(filterText).map(
    (word) => new Condition(new Column(tableName, 'display'), 'UNACCENT_ILIKE', `%${escapeLikeString(word)}%`)
  );
  return new Conjunction(conditions);
}

function buildDisplayMatchRank(filterText: string, tableName: string): Expression {
  return new Conjunction(
    filterWords(filterText).map((word) => {
      const pattern = `%${escapeLikeString(word)}%`;
      return new Disjunction([
        new Condition(new Column(tableName, 'display'), 'ILIKE', pattern), // Cheaper check first to short-circuit
        new Condition(new Column(tableName, 'display'), 'UNACCENT_ILIKE', pattern),
      ]);
    })
  );
}

/**
 * Anchors the query on canonical rows and attaches each code's translation in the requested language, replacing
 * the projected display with the translated one. Codes without a translation drop out of the expansion, since the
 * join is an inner one.
 * @param query - The expansion query, projecting the columns of `ExpansionRow`.
 * @param codeSystem - The CodeSystem being expanded (with resolved id).
 * @param displayLanguage - The requested display language.
 * @param filterText - The `filter` parameter value, if any, used to choose among a code's designations.
 * @returns The column holding the translated display, for use in ordering.
 */
function joinTranslation(
  query: SelectQuery,
  codeSystem: WithId<CodeSystem>,
  displayLanguage: string,
  filterText?: string
): Column {
  // Staying anchored on canonical rows keeps the property and hierarchy filters working against a single row per code
  const anchorAlias = query.effectiveTableName;
  query.where(new Column(anchorAlias, 'synonymOf'), '=', null);

  const innerAlias = 'translation';
  const translation = new SelectQuery('Coding', undefined, innerAlias)
    .column(new Column(innerAlias, 'display'))
    .column(new Column(innerAlias, 'language'))
    .where(new Column(innerAlias, 'system'), '=', codeSystem.id)
    .where(new Column(innerAlias, 'code'), '=', new Column(anchorAlias, 'code'))
    .where(new Column(innerAlias, 'language'), '=', displayLanguage);

  if (filterText && filterText.length >= MIN_SUBSTRING_FILTER_LENGTH) {
    translation.orderByExpr(buildDisplayMatchRank(filterText, innerAlias), true);
  }
  translation.orderBy(new Column(innerAlias, 'id')).limit(1);

  const translationAlias = query.getNextJoinAlias();
  query.join('INNER JOIN LATERAL', translation, translationAlias, new Constant('true'));

  const displayColumn = new Column(translationAlias, 'display');
  query
    .clearColumns() // Replace rather than append: the descendant CTE projects its own display/language columns
    .column(new Column(anchorAlias, 'id'))
    .column(new Column(anchorAlias, 'code'))
    .column(displayColumn)
    .column(new Column(translationAlias, 'language'))
    .column(new Column(anchorAlias, 'synonymOf')); // Always NULL, per the canonical-row anchor above
  return displayColumn;
}

/**
 * Counts, up to `limit`, the codes in a CodeSystem whose display/code matches the filter text.
 * Used to choose the parent-filter strategy.
 * @param db - Database client.
 * @param codeSystem - The CodeSystem being expanded (with resolved id).
 * @param filterText - The `filter` parameter value.
 * @param limit - Upper bound on the count (candidates beyond this don't change the decision).
 * @param displayLanguage - The requested display language, if any.
 * @returns The number of matching candidate codes, capped at `limit`.
 */
export async function countCandidatesBounded(
  db: PgQueryable,
  codeSystem: WithId<CodeSystem>,
  filterText: string,
  limit: number,
  displayLanguage?: string
): Promise<number> {
  const inner = new SelectQuery('Coding')
    .column('id')
    .where('system', '=', codeSystem.id)
    .where('synonymOf', '=', null)
    .whereExpr(buildFilterPredicate(codeSystem, filterText, 'Coding', displayLanguage))
    .limit(limit);
  const countQuery = new SelectQuery('c', inner).raw('COUNT(*)::int AS "count"');
  const rows = await countQuery.execute(db);
  return rows[0]?.count ?? 0;
}

/**
 * Chooses the parent-filter strategy for an include. Only applies to a single `is-a`/`descendent-of` filter
 * combined with a text filter of at least 3 characters.
 * A bounded candidate count decides between walking ancestors (selective filter) and materializing the subtree
 * (broad filter), or undefined otherwise when the decision is not applicable.
 * @param db - Database client.
 * @param include - The ValueSet compose include being expanded.
 * @param codeSystem - The CodeSystem being expanded (with resolved id).
 * @param params - The expand parameters (notably `filter`).
 * @returns The chosen strategy, or undefined when the cost-based choice does not apply.
 */
async function chooseParentFilterStrategy(
  db: PgQueryable,
  include: ValueSetComposeInclude,
  codeSystem: WithId<CodeSystem>,
  params: ValueSetExpandParameters
): Promise<ParentFilterStrategy | undefined> {
  const filterText = params.filter;
  if (!filterText || filterText.length < MIN_SUBSTRING_FILTER_LENGTH || include.filter?.length !== 1) {
    return undefined;
  }
  const op = include.filter[0].op;
  if (op !== 'is-a' && op !== 'descendent-of') {
    return undefined;
  }

  const count = await countCandidatesBounded(
    db,
    codeSystem,
    filterText,
    CANDIDATE_THRESHOLD + 1,
    params.displayLanguage
  );
  return count > CANDIDATE_THRESHOLD ? 'descendant' : 'ancestor';
}

export function addParentFilter(
  query: SelectQuery,
  codeSystem: WithId<CodeSystem>,
  condition: ValueSetComposeIncludeFilter,
  parentProperty: WithId<CodeSystemProperty>,
  params?: ValueSetExpandParameters,
  strategy: ParentFilterStrategy = 'ancestor'
): SelectQuery | undefined {
  if (params?.filter && strategy === 'ancestor') {
    if (params.filter.length < MIN_SUBSTRING_FILTER_LENGTH) {
      return undefined; // Must specify minimum filter length to make this expensive query workable
    }

    const base = new SelectQuery('Coding', undefined, 'origin')
      .column('id')
      .column('code')
      .column('display')
      .column('synonymOf')
      .column('language')
      .where(new Column('origin', 'system'), '=', codeSystem.id)
      .where(new Column('origin', 'code'), '=', new Column('Coding', 'code'));

    // For a selective text filter, test ancestry per candidate row: the trigram-matched set is small, so a
    // correlated EXISTS(walk up to the ancestor) is cheaper than materializing the whole subtree.
    const ancestorQuery = findAncestor(base, codeSystem, parentProperty, condition.value);
    query.whereExpr(new SqlFunction('EXISTS', [ancestorQuery]));
  } else {
    // No filter, or a broad text filter over a large subtree: materialize the descendant set once
    // and let applyExpansionFilters filter within it, instead of walking ancestors for every candidate
    query = addDescendants(query, codeSystem, parentProperty, condition.value);
  }
  if (condition.op !== 'is-a') {
    query.where(new Column(query.effectiveTableName, 'code'), '!=', condition.value);
  }
  return query;
}

function applyExpansionFilters(
  query: SelectQuery | undefined,
  codeSystem: WithId<CodeSystem>,
  params: ValueSetExpandParameters
): SelectQuery | undefined {
  if (!query) {
    return undefined;
  }

  const tableAlias = query.effectiveTableName;
  const displayColumn = params.displayLanguage
    ? joinTranslation(query, codeSystem, params.displayLanguage, params.filter)
    : new Column(tableAlias, 'display');

  if (!params.displayLanguage && !params.includeDesignations) {
    // Include translations of codes only by request
    query.where('language', '=', null);
  }

  if (params.filter) {
    const filterText = params.filter;
    query
      .whereExpr(buildFilterPredicate(codeSystem, filterText, tableAlias, params.displayLanguage))
      // Surface exact code match ahead of longer prefix and code-only matches, which would otherwise sort arbitrarily
      .orderByExpr(new Condition(new Column(tableAlias, 'code'), '=', filterText), true)
      .orderByExpr(
        new SqlFunction('strict_word_similarity', [unaccent(displayColumn), unaccent(new Parameter(filterText))]),
        true
      )
      // Final tiebreaker so the overall order is deterministic
      .orderBy(new Column(tableAlias, 'code'));
  }

  if (params.excludeNotForUI) {
    query = addAbstractFilter(query, codeSystem);
  }

  query.limit((params.count ?? MAX_EXPANSION_SIZE) + 1).offset(params.offset ?? 0);
  return query;
}

export function addAbstractFilter(query: SelectQuery, codeSystem: WithId<CodeSystem>): SelectQuery {
  const property = codeSystem.property?.find((p) => p.uri === abstractProperty);
  if (!property?.id) {
    return query; // Cannot add database filter; all found Coding rows must be considered selectable
  }

  // Only a true notSelectable property marks the code as abstract.
  const propertyTable = query.getNextJoinAlias();
  query.join(
    'LEFT JOIN',
    'Coding_Property',
    propertyTable,
    new Conjunction([
      new Condition(new Column(query.effectiveTableName, 'id'), '=', new Column(propertyTable, 'coding')),
      new Condition(new Column(propertyTable, 'property'), '=', property.id),
      new Condition(new Column(propertyTable, 'value'), '=', 'true'),
    ])
  );
  query.where(new Column(propertyTable, 'value'), '=', null);

  return query;
}

function unaccent(expr: Expression): Expression {
  return new SqlFunction(MedplumUnaccentFn.name, [expr]);
}

/**
 * In-memory counterpart of {@link buildFilterPredicate}, for enumerated concepts and stored expansions.
 * @param code - The concept's code.
 * @param display - The concept's display text.
 * @param filterText - The `filter` parameter value.
 * @returns True when the concept matches the filter.
 */
function matchesTextFilter(code: string | undefined, display: string | undefined, filterText: string): boolean {
  if (code) {
    const codeMatches = isCodePrefixFilter(filterText)
      ? code.toLowerCase().startsWith(filterText.toLowerCase())
      : code === filterText;
    if (codeMatches) {
      return true;
    }
  }
  if (!display || !isCodePrefixFilter(filterText)) {
    return false;
  }
  const foldedDisplay = foldText(display);
  return filterWords(foldText(filterText)).every((word) => foldedDisplay.includes(word));
}

function getDisplayText(
  concept: ValueSetComposeIncludeConcept | ValueSetExpansionContains | Coding,
  language?: string
): string | undefined {
  if (language) {
    return (concept as ValueSetExpansionContains).designation?.find((d) => d.language === language)?.value;
  }
  return concept.display;
}

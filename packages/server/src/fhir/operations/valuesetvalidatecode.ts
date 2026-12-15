// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { OperationOutcomeError, allOk, badRequest } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type {
  CodeSystem,
  CodeSystemProperty,
  CodeableConcept,
  Coding,
  ValueSet,
  ValueSetComposeInclude,
  ValueSetComposeIncludeFilter,
} from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import type { Repository } from '../repo';
import { repoAccess } from '../repository/access-tracker';
import { Column, SelectQuery, SqlFunction } from '../sql';
import { validateCoding } from './codesystemvalidatecode';
import { getOperationDefinition } from './definitions';
import { addAbstractFilter, getExcludedCodes, getFullExpansion, hydrateCodeSystemProperties } from './expand';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';
import {
  abstractProperty,
  addPropertyFilter,
  findAncestor,
  findTerminologyResource,
  getParentProperty,
  selectCoding,
} from './utils/terminology';

const operation = getOperationDefinition('ValueSet', 'validate-code');

type ValueSetValidateCodeParameters = {
  url?: string;
  code?: string;
  system?: string;
  coding?: Coding;
  codeableConcept?: CodeableConcept;
  display?: string;
  abstract?: boolean;
};

// Implements FHIR "Value Set Validation"
// http://hl7.org/fhir/R4/valueset-operation-validate-code.html

export async function valueSetValidateOperation(req: FhirRequest): Promise<FhirResponse> {
  const params = parseInputParameters<ValueSetValidateCodeParameters>(operation, req);
  const repo = getAuthenticatedContext().repo;

  let valueSet: ValueSet;
  if (req.params.id) {
    valueSet = await repo.readResource<ValueSet>('ValueSet', req.params.id);
  } else if (params.url) {
    valueSet = await findTerminologyResource<ValueSet>(repo, 'ValueSet', params.url);
  } else {
    return [badRequest('No ValueSet specified')];
  }

  const codings: Coding[] = [];
  if (params.system && params.code) {
    codings.push({ system: params.system, code: params.code, display: params.display });
  } else if (params.coding) {
    codings.push(params.coding);
  } else if (params.codeableConcept?.coding) {
    codings.push(...params.codeableConcept.coding);
  } else {
    return [badRequest('No coding specified')];
  }

  const found = await validateCodingInValueSet(repo, valueSet, codings, params.abstract);

  const output = {
    result: Boolean(found) && (!params.display || found?.display === params.display),
    display: found?.display,
  };

  return [allOk, buildOutputParameters(operation, output)];
}

export async function validateCodingInValueSet(
  repo: Repository,
  valueSet: ValueSet,
  codings: Coding[],
  allowAbstract = true
): Promise<Coding | undefined> {
  const expansion = getFullExpansion(valueSet);
  if (expansion) {
    const includes = valueSet.compose?.include;
    const defaultSystem = includes?.length === 1 ? includes[0].system : undefined;
    const found = expansion.find(
      (e) =>
        (allowAbstract || !e.abstract) &&
        codings.some((c) => c.code && e.system === (c.system ?? defaultSystem) && e.code === c.code)
    );
    const system = found?.system ?? defaultSystem;
    if (found && system) {
      const codeSystem = await findTerminologyResource<CodeSystem>(repo, 'CodeSystem', system).catch(() => undefined);
      return validateCoding(repo, codeSystem && codeSystem.content !== 'example' ? codeSystem : system, found);
    }
  } else if (valueSet.compose) {
    for (const include of valueSet.compose.include) {
      const found = await findIncludedCode(repo, include, codings, allowAbstract, getExcludedCodes(valueSet, include));
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

async function findIncludedCode(
  repo: Repository,
  include: ValueSetComposeInclude,
  codings: Coding[],
  allowAbstract: boolean,
  excluded: Set<string>
): Promise<Coding | undefined> {
  if (!include.system) {
    throw new OperationOutcomeError(
      badRequest('Missing system URL for ValueSet include', 'ValueSet.compose.include.system')
    );
  }

  const candidates = codings.filter(
    (c): c is Coding & { code: string } =>
      !!c.code &&
      !excluded.has(c.code) &&
      (!c.system || c.system === include.system) &&
      (!include.concept || include.concept.some((i) => i.code === c.code))
  );
  if (!candidates.length) {
    return undefined;
  }

  // A filter needs the CodeSystem. An explicit list can still establish membership without it.
  const lookup = findTerminologyResource<CodeSystem>(repo, 'CodeSystem', include.system);
  const codeSystem = await (include.filter ? lookup : lookup.catch(() => undefined));
  let found: Coding | undefined = candidates[0];
  const excludeAbstract = !allowAbstract && codeSystem?.property?.some((p) => p.uri === abstractProperty);
  if (codeSystem && (include.filter || excludeAbstract)) {
    const db = repo.getDatabaseClient(
      repoAccess.sqlRead('CodeSystem', { source: 'valuesetvalidatecode.includeHasCoding' })
    );
    await hydrateCodeSystemProperties(db, codeSystem);

    // Check all candidates in one query, then choose the first match in the input order.
    const query = buildFilterQuery(
      candidates.map((c) => c.code),
      include.filter ?? [],
      codeSystem
    );
    if (!query) {
      return undefined;
    }
    if (excludeAbstract) {
      addAbstractFilter(query, codeSystem);
      query.where('synonymOf', '=', null);
    }
    const results = await query.execute(db);
    const matched = new Set(results.map((row) => row.code));
    found = candidates.find((c) => matched.has(c.code));
  }

  if (!found) {
    return undefined;
  }
  // System-less codings inherit the system of the matching include.
  return validateCoding(repo, codeSystem && codeSystem.content !== 'example' ? codeSystem : include.system, {
    ...found,
    system: include.system,
  });
}

/**
 * Builds a single query selecting whichever of the given codes satisfy every filter, combining the filters as
 * AND-ed predicates. Returns undefined when a filter can never be satisfied (unknown op or missing property), in
 * which case no code belongs to the include.
 * @param codes - The codes being validated; all are checked in one query.
 * @param filters - The filters from the ValueSet include, all of which must be satisfied.
 * @param codeSystem - The CodeSystem the codes are drawn from, with hydrated property IDs.
 * @returns A query selecting the codes that satisfy all filters, or undefined if none can.
 */
function buildFilterQuery(
  codes: string[],
  filters: ValueSetComposeIncludeFilter[],
  codeSystem: WithId<CodeSystem>
): SelectQuery | undefined {
  const query = selectCoding(codeSystem.id, ...codes);

  for (const filter of filters) {
    switch (filter.op) {
      case '=':
      case 'in': {
        const property = codeSystem.property?.find((p) => p.code === filter.property);
        if (!property?.id) {
          return undefined;
        }
        addPropertyFilter(query, filter, property as WithId<CodeSystemProperty>);
        break;
      }
      case 'is-a':
      case 'descendent-of': {
        const parentProperty = getParentProperty(codeSystem);
        if (!parentProperty.id) {
          return undefined;
        }
        // Correlated EXISTS walking up from the candidate's own row, so the ancestry check composes with the
        // other filters on the same query rather than requiring a separate round-trip.
        const base = new SelectQuery('Coding', undefined, 'origin')
          .column('id')
          .column('code')
          .column('synonymOf')
          .where(new Column('origin', 'system'), '=', codeSystem.id)
          .where(new Column('origin', 'code'), '=', new Column(query.effectiveTableName, 'code'));
        const ancestorQuery = findAncestor(
          base,
          codeSystem,
          parentProperty as WithId<CodeSystemProperty>,
          filter.value
        );
        query.whereExpr(new SqlFunction('EXISTS', [ancestorQuery]));
        if (filter.op !== 'is-a') {
          query.where('code', '!=', filter.value);
        }
        break;
      }
      default:
        getAuthenticatedContext().logger.warn('Unknown filter type in ValueSet', { filter: filter.op });
        return undefined; // Unknown filter type, don't make DB query with incorrect filters
    }
  }

  return query;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SEARCH_PARAMETER_BUNDLE_FILES, readJson } from '@medplum/definitions';
import type { Bundle, Resource, SearchParameter } from '@medplum/fhirtypes';
import { UCUM } from '../../constants';
import { getSearchParameterDetails } from '../../search/details';
import type { TypedValue } from '../../types';
import { getSearchParameters, indexSearchParameterBundle, isResource } from '../../types';
import type { TypedValueWithPath } from '../../typeschema/crawler';
import { crawlTypedValue } from '../../typeschema/crawler';
import type { Constraint } from '../../typeschema/types';
import { getDataType, indexStructureDefinitionBundle } from '../../typeschema/types';
import type { FhirPathAtom } from '../atoms';
import { toTypedValue } from '../utils';

/** Loads the base StructureDefinitions and SearchParameters indexed by the Medplum server. */
export function loadSchemas(): void {
  for (const file of ['fhir/r4/profiles-types.json', 'fhir/r4/profiles-resources.json', 'fhir/r4/profiles-medplum.json']) {
    indexStructureDefinitionBundle(readJson(file) as Bundle);
  }
  for (const file of SEARCH_PARAMETER_BUNDLE_FILES) {
    indexSearchParameterBundle(readJson(file) as Bundle<SearchParameter>);
  }
}

/** Codes skipped by the server row builder; see `buildColumn` in packages/server/src/fhir/repository/row-builder.ts */
const SERVER_SKIPPED_CODES: Record<string, true> = {
  _id: true,
  _lastUpdated: true,
  _compartment: true,
  '_compartment:identifier': true,
  _deleted: true,
  _project: true,
};

export interface SearchExpression {
  readonly code: string;
  /** Original SearchParameter.expression; may cover several resource types. */
  readonly expression: string;
  /** Expression narrowed to this resource type, as evaluated when indexing a resource. */
  readonly parsed: FhirPathAtom;
}

/**
 * Returns the search parameter expressions evaluated by the server when writing a resource of the given type.
 * @param resourceType - The resource type.
 * @returns One entry per indexed search parameter.
 */
export function getIndexedSearchExpressions(resourceType: string): SearchExpression[] {
  const result: SearchExpression[] = [];
  for (const searchParam of Object.values(getSearchParameters(resourceType) ?? {})) {
    if (searchParam.code in SERVER_SKIPPED_CODES || searchParam.type === 'composite' || !searchParam.expression) {
      continue;
    }
    const details = getSearchParameterDetails(resourceType, searchParam);
    result.push({ code: searchParam.code, expression: searchParam.expression, parsed: details.parsedExpression });
  }
  return result;
}

/** Same keys as `skippedConstraintKeys` in typeschema/validation.ts. */
const VALIDATOR_SKIPPED_CONSTRAINTS: Record<string, true> = { 'ele-1': true, 'dom-3': true, 'org-1': true, 'sdf-19': true };

export interface ConstraintEvaluation {
  readonly key: string;
  readonly expression: string;
  readonly input: TypedValueWithPath[];
  readonly variables: Record<string, TypedValue>;
}

/**
 * Records every constraint evaluation `validateResource` performs for the resource,
 * with the same inputs and variables, so the FHIRPath share of validation can be replayed in isolation.
 * @param resource - The resource to validate.
 * @returns The constraint evaluations, in validator order.
 */
export function recordConstraintEvaluations(resource: Resource): ConstraintEvaluation[] {
  const result: ConstraintEvaluation[] = [];
  const root = toTypedValue(resource);
  const ucum = toTypedValue(UCUM);
  const resourceStack: Resource[] = [resource];

  const record = (constraints: Constraint[] | undefined, value: TypedValueWithPath): void => {
    for (const constraint of constraints ?? []) {
      if (constraint.severity !== 'error' || constraint.key in VALIDATOR_SKIPPED_CONSTRAINTS) {
        continue;
      }
      const variables: Record<string, TypedValue> = {
        '%context': value,
        '%ucum': ucum,
        '%resource': toTypedValue(resourceStack.at(-1)),
      };
      if (isResource(root.value)) {
        variables['%rootResource'] = root;
      }
      result.push({ key: constraint.key, expression: constraint.expression, input: [value], variables });
    }
  };

  const schema = getDataType(root.type);
  record(schema.constraints, { ...root, path: schema.path });
  crawlTypedValue(
    root,
    {
      onEnterResource: (_path, obj) => resourceStack.push(obj.value),
      onExitResource: () => resourceStack.pop(),
      visitProperty: (_parent, key, _path, propertyValues, schema) => {
        const element = schema.elements[key];
        for (const value of propertyValues) {
          for (const v of Array.isArray(value) ? value : [value]) {
            if (v.value !== undefined) {
              record(element.constraints, v);
            }
          }
        }
      },
    },
    { schema, initialPath: schema.path }
  );
  return result;
}

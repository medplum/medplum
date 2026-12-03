// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
import type { Resource } from '@medplum/fhirtypes';
import { bench, describe } from 'vitest';
import { LRUCache } from '../cache';
import type { Token } from '../fhirlexer/tokenize';
import { validateResource } from '../typeschema/validation';
import { buildCorpus } from './__bench__/corpus';
import type { ConstraintEvaluation, SearchExpression } from './__bench__/workloads';
import { getIndexedSearchExpressions, loadSchemas, recordConstraintEvaluations } from './__bench__/workloads';
import type { FhirPathAtom } from './atoms';
import { evalFhirPath, evalFhirPathTyped, initFhirPathParserBuilder, parseFhirPath } from './parse';
import { tokenize } from './tokenize';
import { toTypedValue } from './utils';

/*
 * Benchmarks for each stage of FHIRPath evaluation, run over a corpus of realistic resources.
 *
 * Every benchmark iteration is one pass over the full corpus of one resource type, so `mean` is the cost of
 * processing that many resources; the workload sizes are logged once at startup to convert to per-call costs.
 *
 * Workloads:
 * - Search parameter indexing: every search parameter expression the server evaluates when writing the resource
 * - Validation constraints: every invariant `validateResource` evaluates, with the validator's inputs and variables
 *
 * Run with `npm run bench -- fhirpath`.
 */

loadSchemas();

const corpus = buildCorpus();
const parserBuilder = initFhirPathParserBuilder();
const benchOptions = { time: 1000, warmupTime: 250 };

interface Workload {
  readonly resources: Resource[];
  readonly searchExpressions: SearchExpression[];
  /** Original (multi-resource) search parameter expression strings, as passed to the parser. */
  readonly expressionStrings: string[];
  /** Pre-tokenized `expressionStrings`; the parser consumes its token array, so each run gets a copy. */
  readonly tokens: Token[][];
  /** `expressionStrings` parsed without narrowing to the resource type. */
  readonly unnarrowed: FhirPathAtom[];
  readonly constraints: ConstraintEvaluation[];
}

function buildWorkload(resources: Resource[], resourceType: string): Workload {
  const searchExpressions = getIndexedSearchExpressions(resourceType);
  const expressionStrings = searchExpressions.map((e) => e.expression);
  return {
    resources,
    searchExpressions,
    expressionStrings,
    tokens: expressionStrings.map(tokenize),
    unnarrowed: expressionStrings.map(parseFhirPath),
    constraints: resources.flatMap(recordConstraintEvaluations),
  };
}

const workloads: Record<string, Workload> = {
  Observation: buildWorkload(corpus.Observation, 'Observation'),
  Patient: buildWorkload(corpus.Patient, 'Patient'),
  Task: buildWorkload(corpus.Task, 'Task'),
};

console.table(
  Object.fromEntries(
    Object.entries(workloads).map(([type, w]) => [
      type,
      {
        resources: w.resources.length,
        searchExpressions: w.searchExpressions.length,
        searchEvalsPerPass: w.resources.length * w.searchExpressions.length,
        constraintEvalsPerPass: w.constraints.length,
        avgResourceBytes: Math.round(
          w.resources.reduce((sum, r) => sum + JSON.stringify(r).length, 0) / w.resources.length
        ),
      },
    ])
  )
);

for (const [resourceType, w] of Object.entries(workloads)) {
  describe(`${resourceType}: parse`, () => {
    bench(
      'tokenize',
      () => {
        for (const expr of w.expressionStrings) {
          tokenize(expr);
        }
      },
      benchOptions
    );

    bench(
      'parse tokens to AST',
      () => {
        for (const tokens of w.tokens) {
          parserBuilder.construct(tokens.slice()).consumeAndParse();
        }
      },
      benchOptions
    );

    bench(
      'parseFhirPath (tokenize + parse)',
      () => {
        for (const expr of w.expressionStrings) {
          parseFhirPath(expr);
        }
      },
      benchOptions
    );
  });

  describe(`${resourceType}: search parameter indexing`, () => {
    bench(
      'toTypedValue(resource)',
      () => {
        const callsPerResource = w.searchExpressions.length;
        for (const resource of w.resources) {
          for (let i = 0; i < callsPerResource; i++) {
            toTypedValue(resource);
          }
        }
      },
      benchOptions
    );

    bench(
      'AST eval only',
      () => {
        for (const resource of w.resources) {
          const input = [toTypedValue(resource)];
          for (const { parsed } of w.searchExpressions) {
            parsed.eval({ variables: {} }, input);
          }
        }
      },
      benchOptions
    );

    bench(
      'evalFhirPathTyped(atom) [server row builder path]',
      () => {
        for (const resource of w.resources) {
          for (const { parsed } of w.searchExpressions) {
            evalFhirPathTyped(parsed, [toTypedValue(resource)]);
          }
        }
      },
      benchOptions
    );

    bench(
      'evalFhirPath(atom) [untyped API]',
      () => {
        for (const resource of w.resources) {
          for (const { parsed } of w.searchExpressions) {
            evalFhirPath(parsed, resource);
          }
        }
      },
      benchOptions
    );

    bench(
      'evalFhirPathTyped(atom), un-narrowed expression',
      () => {
        for (const resource of w.resources) {
          for (const parsed of w.unnarrowed) {
            evalFhirPathTyped(parsed, [toTypedValue(resource)]);
          }
        }
      },
      benchOptions
    );

    const cache = new LRUCache<FhirPathAtom>(1000);
    bench(
      'evalFhirPathTyped(string, LRUCache), un-narrowed expression',
      () => {
        for (const resource of w.resources) {
          for (const expr of w.expressionStrings) {
            evalFhirPathTyped(expr, [toTypedValue(resource)], {}, cache);
          }
        }
      },
      benchOptions
    );
  });

  describe(`${resourceType}: validation`, () => {
    const cache = new LRUCache<FhirPathAtom>(1000);
    bench(
      'constraint expressions (replayed)',
      () => {
        for (const c of w.constraints) {
          evalFhirPathTyped(c.expression, c.input, c.variables, cache);
        }
      },
      benchOptions
    );

    bench(
      'validateResource (end to end)',
      () => {
        for (const resource of w.resources) {
          validateResource(resource);
        }
      },
      benchOptions
    );
  });
}

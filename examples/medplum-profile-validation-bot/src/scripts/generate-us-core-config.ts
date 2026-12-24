// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

// Generates a PROFILE_VALIDATION_PROFILES value covering every US Core resource profile, from
// the published US Core 6.1.0 NPM package (hl7.fhir.us.core#6.1.0).
//
// Which element decides when a profile applies is a judgment call, recorded per profile in
// DECISIONS below. Every code in the output is read from the IG package, never typed here. The
// script fails if the IG has a profile with no decision, or a decision names a missing profile.
//
// Usage:
//   curl -L -o /tmp/us-core-6.1.0.tgz https://hl7.org/fhir/us/core/STU6.1/package.tgz
//   mkdir -p /tmp/uscore && tar -xzf /tmp/us-core-6.1.0.tgz -C /tmp/uscore
//   npm run generate:us-core -- /tmp/uscore/package examples/us-core-6.1.0.json

import type { Coding, ElementDefinition, StructureDefinition, ValueSet } from '@medplum/fhirtypes';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Decision =
  /** The only US Core profile for its type: applies to every resource of that type. */
  | { kind: 'always' }
  /** Applies when no other rule for the type does (US Core's catch-all profiles). */
  | { kind: 'fallback' }
  /** Applies when an element carries the code(s) the profile fixes on a required slice. */
  | { kind: 'pattern'; element: 'category' | 'code'; slice?: string }
  /** Applies when an element carries a code from the ValueSet bound to it in the profile. */
  | { kind: 'valueset'; element: 'category' | 'code'; slice?: string }
  /** A hand-written FHIRPath condition, for profiles no single code identifies. */
  | { kind: 'fhirpath'; when: string; reason: string };

const ALWAYS: Decision = { kind: 'always' };

/** One entry per US Core 6.1.0 resource profile, keyed by StructureDefinition id. */
const DECISIONS: Record<string, Decision> = {
  // Single-profile types
  'us-core-allergyintolerance': ALWAYS,
  'us-core-careteam': ALWAYS,
  'us-core-coverage': ALWAYS,
  'us-core-documentreference': ALWAYS,
  'us-core-encounter': ALWAYS,
  'us-core-goal': ALWAYS,
  'us-core-immunization': ALWAYS,
  'us-core-location': ALWAYS,
  'us-core-medication': ALWAYS,
  'us-core-medicationdispense': ALWAYS,
  'us-core-medicationrequest': ALWAYS,
  'us-core-organization': ALWAYS,
  'us-core-patient': ALWAYS,
  'us-core-practitioner': ALWAYS,
  'us-core-practitionerrole': ALWAYS,
  'us-core-procedure': ALWAYS,
  'us-core-provenance': ALWAYS,
  'us-core-questionnaireresponse': ALWAYS,
  'us-core-relatedperson': ALWAYS,
  'us-core-servicerequest': ALWAYS,
  'us-core-specimen': ALWAYS,

  // The profile is for assessment-and-plan care plans, which it marks with a required category.
  'us-core-careplan': { kind: 'pattern', element: 'category', slice: 'AssessPlan' },

  // Implantable devices have no deciding code. Devices implanted in a patient must reference
  // them, so a patient reference is the closest marker; this skips non-patient Devices.
  'us-core-implantable-device': {
    kind: 'fhirpath',
    when: 'patient.exists()',
    reason: 'no deciding code; implantable devices reference the patient',
  },

  // Condition
  'us-core-condition-encounter-diagnosis': { kind: 'pattern', element: 'category', slice: 'us-core' },
  'us-core-condition-problems-health-concerns': { kind: 'valueset', element: 'category', slice: 'us-core' },

  // DiagnosticReport
  'us-core-diagnosticreport-lab': { kind: 'pattern', element: 'category', slice: 'LaboratorySlice' },
  'us-core-diagnosticreport-note': { kind: 'valueset', element: 'category', slice: 'us-core' },

  // Observation: categories
  'us-core-observation-clinical-result': { kind: 'valueset', element: 'category', slice: 'us-core' },
  'us-core-observation-lab': { kind: 'pattern', element: 'category', slice: 'us-core' },
  'us-core-vital-signs': { kind: 'pattern', element: 'category', slice: 'VSCat' },
  'us-core-observation-screening-assessment': { kind: 'pattern', element: 'category', slice: 'survey' },
  'us-core-simple-observation': { kind: 'fallback' },

  // Observation: specific codes (category alone is shared, e.g. social-history or vital-signs)
  'us-core-smokingstatus': { kind: 'valueset', element: 'code' },
  'us-core-observation-occupation': { kind: 'pattern', element: 'code' },
  'us-core-observation-pregnancyintent': { kind: 'pattern', element: 'code' },
  'us-core-observation-pregnancystatus': { kind: 'pattern', element: 'code' },
  'us-core-observation-sexual-orientation': { kind: 'pattern', element: 'code' },
  'us-core-blood-pressure': { kind: 'pattern', element: 'code' },
  'us-core-bmi': { kind: 'pattern', element: 'code' },
  'us-core-body-height': { kind: 'pattern', element: 'code' },
  'us-core-body-temperature': { kind: 'pattern', element: 'code' },
  'us-core-body-weight': { kind: 'pattern', element: 'code' },
  'us-core-head-circumference': { kind: 'pattern', element: 'code' },
  'us-core-heart-rate': { kind: 'pattern', element: 'code' },
  'us-core-pulse-oximetry': { kind: 'pattern', element: 'code', slice: 'PulseOx' },
  'us-core-respiratory-rate': { kind: 'pattern', element: 'code' },
  'pediatric-bmi-for-age': { kind: 'pattern', element: 'code' },
  'pediatric-weight-for-height': { kind: 'pattern', element: 'code' },
  'head-occipital-frontal-circumference-percentile': { kind: 'pattern', element: 'code' },
};

interface Rule {
  url: string;
  when?: string;
  fallback?: true;
}

function main(): void {
  const [igDir, outPath] = process.argv.slice(2);
  if (!igDir || !outPath) {
    throw new Error('Usage: generate-us-core-config <extracted IG package dir> <output.json>');
  }
  const files = readdirSync(igDir);
  const read = <T>(file: string): T => JSON.parse(readFileSync(join(igDir, file), 'utf8')) as T;
  const profiles = files
    .filter((f) => f.startsWith('StructureDefinition-') && f.endsWith('.json'))
    .map((f) => read<StructureDefinition>(f))
    .filter((sd) => sd.kind === 'resource' && sd.derivation === 'constraint');
  const valueSets = new Map(
    files
      .filter((f) => f.startsWith('ValueSet-') && f.endsWith('.json'))
      .map((f) => read<ValueSet>(f))
      .map((vs) => [vs.url as string, vs])
  );

  const missing = profiles.filter((sd) => !DECISIONS[sd.id as string]).map((sd) => sd.id);
  const unknown = Object.keys(DECISIONS).filter((id) => !profiles.some((sd) => sd.id === id));
  if (missing.length || unknown.length) {
    throw new Error(
      `Decisions out of sync with the IG. No decision: ${missing.join(', ') || '-'}. Not in IG: ${unknown.join(', ') || '-'}`
    );
  }

  const config: Record<string, (Rule | string)[]> = {};
  for (const id of Object.keys(DECISIONS)) {
    const sd = profiles.find((p) => p.id === id) as StructureDefinition;
    const rule = buildRule(sd, DECISIONS[id], valueSets);
    (config[sd.type] ??= []).push(rule);
  }
  const sorted = Object.fromEntries(
    Object.keys(config)
      .sort()
      .map((type) => [type, config[type]])
  );
  writeFileSync(outPath, JSON.stringify(sorted, null, 2) + '\n');
  const count = Object.values(sorted).reduce((n, rules) => n + rules.length, 0);
  console.log(`Wrote ${count} rules for ${Object.keys(sorted).length} resource types to ${outPath}`);
}

function buildRule(sd: StructureDefinition, decision: Decision, valueSets: Map<string, ValueSet>): Rule | string {
  const url = sd.url;
  switch (decision.kind) {
    case 'always':
      return url;
    case 'fallback':
      return { url, fallback: true };
    case 'fhirpath':
      return { url, when: decision.when };
    case 'pattern':
      return { url, when: whenAnyCoding(decision.element, patternCodings(sd, decision.element, decision.slice)) };
    case 'valueset':
      return {
        url,
        when: whenAnyCoding(decision.element, valueSetCodings(sd, decision.element, decision.slice, valueSets)),
      };
    default:
      throw new Error(`Unknown decision for ${sd.id}`);
  }
}

function element(sd: StructureDefinition, id: string): ElementDefinition | undefined {
  return sd.snapshot?.element.find((e) => e.id === id);
}

/**
 * Codings a profile fixes on `<Type>.<element>[:slice]`: a CodeableConcept or Coding pattern, or
 * fixed system and code children. The element must be required.
 * @param sd - The profile.
 * @param name - The element name, `category` or `code`.
 * @param slice - The slice name, if the codes are on a slice.
 * @returns The fixed codings.
 */
function patternCodings(sd: StructureDefinition, name: string, slice: string | undefined): Coding[] {
  const base = `${sd.type}.${name}`;
  const candidates = slice ? [`${base}:${slice}`, `${base}.coding:${slice}`] : [base];
  for (const id of candidates) {
    const el = element(sd, id);
    if (!el) {
      continue;
    }
    if (el.min === 0) {
      throw new Error(`${sd.id}: ${id} is optional, so it can't decide applicability`);
    }
    const concept = el.patternCodeableConcept ?? el.fixedCodeableConcept;
    if (concept?.coding?.length) {
      return requireCodes(sd, id, concept.coding);
    }
    const coding = el.patternCoding ?? el.fixedCoding;
    if (coding) {
      return requireCodes(sd, id, [coding]);
    }
    const system = element(sd, `${id}.coding.system`)?.fixedUri;
    const code = element(sd, `${id}.coding.code`)?.fixedCode;
    if (system && code) {
      return [{ system, code }];
    }
  }
  throw new Error(`${sd.id}: no fixed or pattern coding on ${candidates.join(' or ')}`);
}

/**
 * Every code in the IG ValueSet bound to `<Type>.<element>[:slice]`, which must be an enumerated list.
 * @param sd - The profile.
 * @param name - The element name, `category` or `code`.
 * @param slice - The slice name, if the binding is on a slice.
 * @param valueSets - The IG ValueSets by URL.
 * @returns The ValueSet's codings.
 */
function valueSetCodings(
  sd: StructureDefinition,
  name: string,
  slice: string | undefined,
  valueSets: Map<string, ValueSet>
): Coding[] {
  const id = `${sd.type}.${name}${slice ? `:${slice}` : ''}`;
  const binding = element(sd, id)?.binding;
  if (!binding?.valueSet || (binding.strength !== 'required' && binding.strength !== 'extensible')) {
    throw new Error(`${sd.id}: ${id} has no required or extensible binding`);
  }
  const vsUrl = binding.valueSet.split('|')[0];
  const vs = valueSets.get(vsUrl);
  if (!vs?.compose?.include?.length) {
    throw new Error(`${sd.id}: ValueSet ${vsUrl} is not in the IG package`);
  }
  const codings: Coding[] = [];
  for (const include of vs.compose.include) {
    if (!include.system || include.filter?.length || include.valueSet?.length || !include.concept?.length) {
      throw new Error(`${sd.id}: ValueSet ${vsUrl} is not a plain list of codes; give it a hand-written rule`);
    }
    codings.push(...include.concept.map((c) => ({ system: include.system, code: c.code })));
  }
  return codings;
}

function requireCodes(sd: StructureDefinition, id: string, codings: Coding[]): Coding[] {
  if (codings.some((c) => !c.system || !c.code)) {
    throw new Error(`${sd.id}: ${id} has a coding without system and code`);
  }
  return codings;
}

/**
 * Builds a FHIRPath condition: the element has at least one coding matching any given system and code.
 * @param name - The element name.
 * @param codings - The system and code pairs.
 * @returns The FHIRPath expression.
 */
function whenAnyCoding(name: string, codings: Coding[]): string {
  const bySystem = new Map<string, string[]>();
  for (const { system, code } of codings) {
    bySystem.set(system as string, [...(bySystem.get(system as string) ?? []), code as string]);
  }
  const clauses = [...bySystem].map(([system, codes]) => {
    const codeTest = codes.map((code) => `code = ${quote(code)}`).join(' or ');
    return `(system = ${quote(system)} and (${codeTest}))`;
  });
  return `${name}.coding.where(${clauses.join(' or ')}).exists()`;
}

function quote(value: string): string {
  if (value.includes("'") || value.includes('\\')) {
    throw new Error(`Unexpected character in ${value}`);
  }
  return `'${value}'`;
}

main();

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { evalFhirPath, toTypedValue } from '@medplum/core';
import type { BotEvent, MedplumClient, TypedValue } from '@medplum/core';
import missouri from './configs/missouri.json';
import type { SandataConfig } from './sandata-evv';

/*
 * State configuration.
 *
 * Sandata states share one record structure but differ in identifiers, codes, and a handful of extra fields. Rather
 * than code per state, each state is a configuration object (JSON), and everything that differs is data:
 *
 *   - Identifier rules: which FHIR identifier holds the client and employee IDs, and how to clean them up
 *     ("transform") and check them ("pattern") before sending. Missouri pads both to 8 digits.
 *   - Extra fields ("fields"): any field a state wants beyond the core record, described by where the value comes
 *     from (a FHIRPath expression over %patient, %caregiver, %encounter, and %agency), how to clean it up, whether
 *     it is required, and what a valid value looks like. Missouri adds ClientBirthDate (required) and ClientPhone.
 *   - Services: the payer, program, procedure code, and modifiers (in order) for each visit type.
 *   - Which Sandata errors clear on their own and should be retried ("retry"), and the order records are sent in.
 *
 * Fields every state shares (names, address, calls, times) are built in code, in sandata-evv.ts.
 *
 * Choose a configuration with the Bot secret SANDATA_CONFIG: "example" (the default), "missouri", or
 * "Binary/{id}" for a JSON configuration stored in Medplum, which can be changed without redeploying the Bots.
 * Keys starting with "_" are comments and are ignored.
 */

/** A cleanup step applied to a value before it is sent. */
export type Transform =
  | 'digitsOnly'
  | 'uppercase'
  | 'trim'
  | 'maskSsn'
  | 'date'
  | 'utcDateTime'
  | { readonly padStart: readonly [number, string] }
  | { readonly truncate: number };

/** How to fill one Sandata field. */
export interface FieldRule {
  /** A fixed value. */
  readonly value?: string | number | boolean | null;
  /**
   * A FHIRPath expression for the value, evaluated with %patient, %caregiver, %encounter, and %agency. The first
   * result is used, unless the rule has items.
   */
  readonly from?: string;
  /** Cleanup steps, applied in order. */
  readonly transform?: readonly Transform[];
  /** The record isn't sent if the value is empty. */
  readonly required?: boolean;
  /** A regular expression the value must match. */
  readonly pattern?: string;
  /** For array fields: one object per result of `from`, with each sub-field evaluated against that result. */
  readonly items?: Readonly<Record<string, FieldRule>>;
}

/** The FHIR resources a visit's records are built from, as FHIRPath variables. */
export interface FieldContext {
  readonly patient: object;
  readonly caregiver: object;
  readonly encounter: object;
  readonly agency: object;
}

const STRING_TRANSFORMS = new Set(['digitsOnly', 'uppercase', 'trim', 'maskSsn', 'date', 'utcDateTime']);

/** Example configuration. Replace these values with the ones from your state's specification. */
export const EXAMPLE_CONFIG: SandataConfig = {
  provider: { qualifier: 'MedicaidID', identifierSystem: 'https://example.com/fhir/state-medicaid-provider-id' },
  client: {
    qualifier: 'ClientMedicaidID',
    visitQualifier: 'ClientMedicaidID',
    identifierSystem: 'https://example.com/fhir/state-medicaid-id',
  },
  employee: { qualifier: 'EmployeeSSN', identifierSystem: 'http://hl7.org/fhir/sid/us-ssn', maskSsn: true },
  timeZone: 'US/Eastern',
  serviceCodeSystem: 'https://example.com/fhir/CodeSystem/home-care-services',
  services: {
    'personal-care': { payerId: 'STATE_MEDICAID', payerProgram: 'PCS', procedureCode: 'T1019' },
    homemaker: { payerId: 'STATE_MEDICAID', payerProgram: 'PCS', procedureCode: 'S5130' },
  },
  taskCodeSystem: 'https://example.com/fhir/CodeSystem/home-care-tasks',
  // Placeholder IDs: each state publishes its own task list
  taskIds: {
    bathing: '100',
    'dressing-grooming': '101',
    'meal-preparation': '102',
    laundry: '103',
  },
  reasonCodeSystem: 'https://example.com/fhir/CodeSystem/evv-reason-codes',
  visitEventSystem: 'https://example.com/fhir/CodeSystem/visit-verification-event',
};

/** Missouri, from samples in Missouri's EVV vendor materials. Verify every code against the current specification. */
export const MISSOURI_CONFIG = validateConfig(missouri as unknown as SandataConfig);

const BUILT_IN_CONFIGS: Record<string, SandataConfig> = { example: EXAMPLE_CONFIG, missouri: MISSOURI_CONFIG };

/**
 * Loads the configuration named by the SANDATA_CONFIG Bot secret.
 * @param medplum - The Medplum client.
 * @param secrets - The Bot secrets.
 * @returns The validated configuration.
 */
export async function loadConfig(medplum: MedplumClient, secrets: BotEvent['secrets']): Promise<SandataConfig> {
  const name = secrets['SANDATA_CONFIG']?.valueString?.trim() || 'example';
  if (name.startsWith('Binary/')) {
    const blob = await medplum.download(name);
    return validateConfig(JSON.parse(await blob.text()) as SandataConfig);
  }
  const config = BUILT_IN_CONFIGS[name];
  if (!config) {
    throw new Error(
      `Unknown SANDATA_CONFIG "${name}". Use ${Object.keys(BUILT_IN_CONFIGS).join(', ')}, or Binary/{id}`
    );
  }
  return config;
}

/**
 * Checks a configuration, so mistakes fail when it is loaded rather than while sending.
 * @param config - The configuration.
 * @returns The configuration.
 */
export function validateConfig(config: SandataConfig): SandataConfig {
  const problems: string[] = [];
  const checkTransforms = (where: string, transforms: readonly Transform[] | undefined): void => {
    for (const t of transforms ?? []) {
      if (typeof t === 'string' ? !STRING_TRANSFORMS.has(t) : !('padStart' in t) && !('truncate' in t)) {
        problems.push(`${where}: unknown transform ${JSON.stringify(t)}`);
      }
    }
  };
  const checkPattern = (where: string, pattern: string | undefined): void => {
    try {
      if (pattern !== undefined) {
        RegExp(pattern).test('');
      }
    } catch {
      problems.push(`${where}: invalid pattern ${pattern}`);
    }
  };
  const checkRule = (where: string, rule: FieldRule): void => {
    if (rule.value === undefined && !rule.from) {
      problems.push(`${where}: needs "value" or "from"`);
    }
    checkTransforms(where, rule.transform);
    checkPattern(where, rule.pattern);
    for (const [name, item] of Object.entries(rule.items ?? {})) {
      checkRule(`${where}.${name}`, item);
    }
  };

  for (const key of ['provider', 'client', 'employee'] as const) {
    if (!config[key]?.qualifier || !config[key]?.identifierSystem) {
      problems.push(`${key}: needs qualifier and identifierSystem`);
    }
    checkTransforms(`${key}.transform`, config[key]?.transform);
    checkPattern(`${key}.pattern`, config[key]?.pattern);
  }
  if (Object.keys(withoutComments(config.services ?? {})).length === 0) {
    problems.push('services: needs at least one service');
  }
  for (const [type, rules] of Object.entries(withoutComments(config.fields ?? {}))) {
    if (!['clients', 'employees', 'visits'].includes(type)) {
      problems.push(`fields: unknown record type ${type} (use clients, employees, or visits)`);
    }
    for (const [field, rule] of Object.entries(withoutComments(rules ?? {}))) {
      checkRule(`fields.${type}.${field}`, rule);
    }
  }
  for (const type of config.sendOrder ?? []) {
    if (type !== 'clients' && type !== 'employees') {
      problems.push(`sendOrder: unknown record type ${type}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid Sandata configuration:\n${problems.join('\n')}`);
  }
  return config;
}

/**
 * Returns an object without its comment keys (keys starting with "_").
 * @param record - The object.
 * @returns The object without comment keys.
 */
export function withoutComments<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('_')));
}

/**
 * Applies cleanup steps to a value.
 * @param value - The value.
 * @param transforms - The cleanup steps.
 * @returns The cleaned-up value.
 */
export function applyTransforms(value: string, transforms: readonly Transform[] | undefined): string {
  let result = value;
  for (const t of transforms ?? []) {
    if (t === 'digitsOnly') {
      result = result.replace(/\D/g, '');
    } else if (t === 'uppercase') {
      result = result.toUpperCase();
    } else if (t === 'trim') {
      result = result.trim();
    } else if (t === 'maskSsn') {
      result = `0000${result.replace(/\D/g, '').slice(-5)}`;
    } else if (t === 'date') {
      result = result.slice(0, 10);
    } else if (t === 'utcDateTime') {
      result = new Date(result).toISOString().replace(/\.\d{3}Z$/, 'Z');
    } else if ('padStart' in t) {
      result = result.padStart(t.padStart[0], t.padStart[1]);
    } else if ('truncate' in t) {
      result = result.slice(0, t.truncate);
    }
  }
  return result;
}

/**
 * Fills the extra fields of one record from the configuration's field rules.
 * @param rules - The field rules for this record type.
 * @param context - The visit's resources.
 * @param label - A label for error messages, for example "Client".
 * @returns The field values, and a problem description for each required field that is empty or invalid.
 */
export function evaluateFields(
  rules: Readonly<Record<string, FieldRule>> | undefined,
  context: FieldContext,
  label: string
): { values: Record<string, unknown>; problems: string[] } {
  const variables: Record<string, TypedValue> = {
    '%patient': toTypedValue(context.patient),
    '%caregiver': toTypedValue(context.caregiver),
    '%encounter': toTypedValue(context.encounter),
    '%agency': toTypedValue(context.agency),
  };
  const values: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [field, rule] of Object.entries(withoutComments(rules ?? {}))) {
    let value: unknown;
    try {
      value = evaluateRule(rule, context.encounter, variables);
    } catch (err) {
      // A FHIRPath expression that can't be evaluated is a configuration problem; report it like missing data
      problems.push(`${label} field ${field} couldn't be evaluated: ${(err as Error).message}`);
      continue;
    }
    if (checkValue(rule, value, `${label} field ${field}`, problems)) {
      values[field] = value;
    }
    // Check the sub-fields of array fields too, for example each phone number
    if (rule.items && Array.isArray(value)) {
      for (const [i, item] of value.entries()) {
        for (const [name, sub] of Object.entries(rule.items)) {
          checkValue(sub, (item as Record<string, unknown>)[name], `${label} field ${field}[${i}].${name}`, problems);
        }
      }
    }
  }
  return { values, problems };
}

/**
 * Checks a value against its rule's required and pattern settings.
 * @param rule - The rule.
 * @param value - The value.
 * @param label - A label for error messages.
 * @param problems - Problems are added here.
 * @returns True if the value should be sent.
 */
function checkValue(rule: FieldRule, value: unknown, label: string, problems: string[]): boolean {
  const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  if (empty) {
    if (rule.required) {
      problems.push(`${label} is required but empty${rule.from ? ` (from ${rule.from})` : ''}`);
    }
    return false;
  }
  if (rule.pattern && typeof value === 'string' && !new RegExp(rule.pattern).test(value)) {
    problems.push(`${label} is "${value}", which doesn't match ${rule.pattern}`);
    return false;
  }
  return true;
}

function evaluateRule(rule: FieldRule, input: unknown, variables: Record<string, TypedValue>): unknown {
  if (rule.value !== undefined) {
    return rule.value;
  }
  const results = evalFhirPath(rule.from as string, input, variables);
  if (rule.items) {
    return results.map((item) =>
      Object.fromEntries(
        Object.entries(rule.items as Record<string, FieldRule>).map(([name, sub]) => [
          name,
          evaluateRule(sub, item, variables) ?? null,
        ])
      )
    );
  }
  const first = results[0];
  if (first === undefined || first === null) {
    return undefined;
  }
  return typeof first === 'string' || typeof first === 'number'
    ? applyTransforms(String(first), rule.transform)
    : first;
}

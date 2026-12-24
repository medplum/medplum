// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { FhirPathAtom } from '@medplum/core';
import { evalFhirPath, parseFhirPath } from '@medplum/core';
import type { ProjectSetting, Resource, ResourceType } from '@medplum/fhirtypes';

// Shape check only. `isResourceType` from @medplum/core depends on loaded type definitions,
// which the Bot runtime does not load, so it rejects every type there. A misspelled type
// matches no Subscription input and is caught by reviewing the secret.
const RESOURCE_TYPE_PATTERN = /^[A-Z][A-Za-z]+$/;

/** Bot secret: JSON object mapping resource type to advisory profiles and when each applies. */
export const PROFILES_SECRET = 'PROFILE_VALIDATION_PROFILES';

/** Bot secret: comma-separated report destinations, `log` and/or `task`. Defaults to `log`. */
export const REPORT_SECRET = 'PROFILE_VALIDATION_REPORT';

export type ReportMode = 'log' | 'task';

/** One advisory profile and, optionally, the condition under which it applies to a resource. */
export interface ProfileRule {
  readonly url: string;
  /** FHIRPath evaluated against the resource; the profile applies when it is `true`. Absent: always applies. */
  readonly when?: string;
  readonly whenAtom?: FhirPathAtom;
  /** Applies only when no non-fallback rule for the resource type applies (a catch-all profile). */
  readonly fallback?: boolean;
}

export interface ProfileValidationConfig {
  readonly profiles: Partial<Record<ResourceType, ProfileRule[]>>;
  readonly report: ReadonlySet<ReportMode>;
}

const REPORT_MODES: readonly ReportMode[] = ['log', 'task'];

const PROFILES_SHAPE = `{"Patient": ["https://..."], "Observation": [{"url": "https://...", "when": "<FHIRPath>"}, {"url": "https://...", "fallback": true}]}`;

/**
 * Reads the Bot configuration from its secrets. Throws on any malformed value so that a
 * misconfigured Bot fails visibly instead of silently validating nothing.
 * @param secrets - The Bot event secrets.
 * @returns The parsed configuration.
 */
export function readConfig(secrets: Record<string, ProjectSetting>): ProfileValidationConfig {
  return {
    profiles: readProfiles(secrets[PROFILES_SECRET]?.valueString),
    report: readReport(secrets[REPORT_SECRET]?.valueString),
  };
}

/**
 * Returns the configured profiles that apply to this resource. A resource can match several
 * (for example `us-core-vital-signs` and `us-core-blood-pressure`); each one is validated.
 * Fallback rules apply only when no other rule for the type does.
 * @param config - The Bot configuration.
 * @param resource - The saved resource.
 * @returns The applicable profile URLs, in configured order.
 */
export function applicableProfiles(config: ProfileValidationConfig, resource: Resource): string[] {
  const rules = config.profiles[resource.resourceType] ?? [];
  const matched = rules.filter((rule) => !rule.fallback && ruleApplies(rule, resource));
  const applicable = matched.length > 0 ? matched : rules.filter((rule) => rule.fallback);
  return applicable.map((rule) => rule.url);
}

function ruleApplies(rule: ProfileRule, resource: Resource): boolean {
  if (!rule.whenAtom) {
    return true;
  }
  const result = evalFhirPath(rule.whenAtom, resource);
  if (result.length === 0) {
    return false; // FHIRPath empty: the condition could not be met, e.g. a missing element.
  }
  if (result.length === 1 && typeof result[0] === 'boolean') {
    return result[0];
  }
  // A condition that isn't boolean (e.g. a missing `.exists()`) would otherwise silently decide.
  throw new Error(`${PROFILES_SECRET}: "when" for ${rule.url} must return a boolean; got ${JSON.stringify(result)}`);
}

function readProfiles(raw: string | undefined): Partial<Record<ResourceType, ProfileRule[]>> {
  if (!raw) {
    throw new Error(`Missing Bot secret ${PROFILES_SECRET}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${PROFILES_SECRET} must be a JSON object such as ${PROFILES_SHAPE}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${PROFILES_SECRET} must be a JSON object such as ${PROFILES_SHAPE}`);
  }
  const profiles: Partial<Record<ResourceType, ProfileRule[]>> = {};
  for (const [resourceType, entries] of Object.entries(parsed)) {
    if (!RESOURCE_TYPE_PATTERN.test(resourceType)) {
      throw new Error(`${PROFILES_SECRET}: invalid resource type name ${resourceType}`);
    }
    if (!Array.isArray(entries)) {
      throw new Error(`${PROFILES_SECRET}: ${resourceType} must map to an array of profiles`);
    }
    profiles[resourceType as ResourceType] = entries.map((entry) => readRule(resourceType, entry));
  }
  return profiles;
}

function readRule(resourceType: string, entry: unknown): ProfileRule {
  if (typeof entry === 'string' && entry) {
    return { url: entry };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${PROFILES_SECRET}: ${resourceType} entries must be a profile URL or {"url", "when"}`);
  }
  const { url, when, fallback, ...rest } = entry as Record<string, unknown>;
  if (typeof url !== 'string' || !url) {
    throw new Error(`${PROFILES_SECRET}: ${resourceType} entry is missing "url"`);
  }
  if (Object.keys(rest).length > 0) {
    throw new Error(`${PROFILES_SECRET}: ${url} has unknown keys ${Object.keys(rest).join(', ')}`);
  }
  if (fallback !== undefined) {
    if (fallback !== true) {
      throw new Error(`${PROFILES_SECRET}: "fallback" for ${url} must be true or omitted`);
    }
    if (when !== undefined) {
      throw new Error(`${PROFILES_SECRET}: ${url} cannot have both "when" and "fallback"`);
    }
    return { url, fallback: true };
  }
  if (when === undefined) {
    return { url };
  }
  if (typeof when !== 'string' || !when.trim()) {
    throw new Error(`${PROFILES_SECRET}: "when" for ${url} must be a non-empty FHIRPath string`);
  }
  let whenAtom: FhirPathAtom;
  try {
    whenAtom = parseFhirPath(when);
  } catch (err) {
    throw new Error(`${PROFILES_SECRET}: "when" for ${url} is not valid FHIRPath: ${(err as Error).message}`);
  }
  return { url, when, whenAtom };
}

function readReport(raw: string | undefined): ReadonlySet<ReportMode> {
  const modes = (raw ?? 'log')
    .split(',')
    .map((mode) => mode.trim())
    .filter(Boolean);
  if (modes.length === 0) {
    throw new Error(`${REPORT_SECRET} must list at least one of: ${REPORT_MODES.join(', ')}`);
  }
  for (const mode of modes) {
    if (!REPORT_MODES.includes(mode as ReportMode)) {
      throw new Error(`${REPORT_SECRET}: unknown mode ${mode}; use ${REPORT_MODES.join(', ')}`);
    }
  }
  return new Set(modes as ReportMode[]);
}

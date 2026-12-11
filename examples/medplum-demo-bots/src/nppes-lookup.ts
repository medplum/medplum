// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotEvent, MedplumClient } from '@medplum/core';
import { formatHumanName, generateId, normalizeErrorString } from '@medplum/core';
import type {
  Address,
  Bundle,
  BundleEntry,
  CodeableConcept,
  ContactPoint,
  Extension,
  HumanName,
  Identifier,
  OperationOutcome,
  OperationOutcomeIssue,
  Practitioner,
  PractitionerQualification,
  PractitionerRole,
  Reference,
} from '@medplum/fhirtypes';

// NPPES NPI Registry search -> FHIR searchset Bundle. Nothing saved; callers decide what to store.
// Runs server-side because NPPES sends no CORS headers (browsers can't call it directly).
// Per individual (NPI-1): Practitioner (match) + PractitionerRole (include), linked by urn:uuid fullUrl.
// Individual providers only: NPI-1 is always sent; organization inputs are rejected.
// Skipped records (e.g. malformed) -> one OperationOutcome entry (outcome). NPPES `Errors` -> throws.
// NPPES casing (upper case) is kept as-is; format for display in the app.
// API docs: https://npiregistry.cms.hhs.gov/api-page

const NPPES_ENDPOINT = 'https://npiregistry.cms.hhs.gov/api/';
const NPPES_API_VERSION = '2.1';

export type PractitionerBundle = Bundle<Practitioner | PractitionerRole | OperationOutcome>;

// FHIR systems
export const NPI_SYSTEM = 'http://hl7.org/fhir/sid/us-npi';
export const NUCC_SYSTEM = 'http://nucc.org/provider-taxonomy';
export const DEGREE_LICENSE_SYSTEM = 'http://terminology.hl7.org/CodeSystem/v2-0360';
export const USPS_SYSTEM = 'https://www.usps.com/';
// Da Vinci Plan-Net extension carrying where a qualification is valid; see provider-credentials docs
export const PLAN_NET_QUALIFICATION_EXT =
  'http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/practitioner-qualification';
// Role identifier (value = NPI) for update-or-create. Don't change: saved roles depend on it.
// Roles have no standard business id; mirrors SERVICE_FACILITY_ROLE_SYSTEM in react-scheduling.
export const NPPES_PRACTITIONER_ROLE_SYSTEM = 'https://medplum.com/fhir/nppes-practitioner-role';

// Bot input = NPPES query params
export interface NppesLookupInput {
  number?: string; // 10-digit NPI
  enumeration_type?: 'NPI-1'; // always NPI-1 (individuals); NPI-2 rejected
  taxonomy_description?: string;
  first_name?: string; // trailing * ok
  use_first_name_alias?: boolean;
  last_name?: string; // trailing * ok
  address_purpose?: 'LOCATION' | 'MAILING' | 'PRIMARY' | 'SECONDARY';
  city?: string;
  state?: string; // not allowed alone
  postal_code?: string;
  country_code?: string;
  limit?: number; // 1-200, NPPES default 10
  skip?: number; // max 1000
  pretty?: boolean;
}

export interface NppesApiResponse {
  result_count: number;
  results: NppesRecord[];
  Errors?: { description: string; field?: string; number?: string }[]; // rejected search
}

// NPPES record fields we map (NPPES omits empty fields)
export interface NppesRecord {
  number: string;
  enumeration_type: 'NPI-1' | 'NPI-2';
  basic: NppesBasic;
  addresses?: NppesAddress[];
  taxonomies?: NppesTaxonomy[];
  other_names?: NppesOtherName[];
}

export interface NppesBasic {
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  name_prefix?: string;
  name_suffix?: string;
  credential?: string; // free text, e.g. "M.D." or "MSW, LICSW"
  sex?: string; // M | F
  status?: string; // A = active
}

// other names on file; NPPES name searches match these too. Empty fields can be null.
export interface NppesOtherName {
  type?: string; // Former Name | Professional Name | Other Name
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  prefix?: string | null;
  suffix?: string | null;
  credential?: string | null;
}

export interface NppesAddress {
  address_purpose: string; // LOCATION = practice, MAILING
  address_1?: string;
  address_2?: string;
  city?: string;
  state?: string;
  postal_code?: string; // 5 or 9 digits, no dash
  country_code?: string;
  telephone_number?: string;
  fax_number?: string;
}

export interface NppesTaxonomy {
  code: string; // NUCC
  desc: string;
  primary: boolean;
  state?: string | null;
  license?: string | null;
}

const allowedInputKeys = new Set<string>([
  'number',
  'enumeration_type',
  'taxonomy_description',
  'first_name',
  'use_first_name_alias',
  'last_name',
  'address_purpose',
  'city',
  'state',
  'postal_code',
  'country_code',
  'limit',
  'skip',
  'pretty',
]);

const ORGANIZATION_ONLY_KEYS = new Set<string>(['organization_name', 'name_purpose']);

function validateInput(input: unknown): NppesLookupInput {
  if (input === undefined || input === null) {
    throw new Error('NPPES lookup input is required.');
  }

  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('NPPES lookup input must be an object.');
  }

  const typedInput = input as Record<string, unknown>;
  let hasSearchCriterion = false;

  for (const [key, value] of Object.entries(typedInput)) {
    // organization searches only return NPI-2 records, which this bot can't convert
    if (ORGANIZATION_ONLY_KEYS.has(key) || (key === 'enumeration_type' && value !== 'NPI-1' && value !== '')) {
      throw new Error(`NPPES lookup supports individual providers (NPI-1) only; "${key}" is not supported.`);
    }

    if (!allowedInputKeys.has(key)) {
      throw new Error(`NPPES lookup input includes unsupported field: ${key}`);
    }

    // empty values are dropped, not sent, so they don't count as criteria
    if (value === undefined || value === null || value === '') {
      continue;
    }

    hasSearchCriterion = true;

    if (key === 'number' && (typeof value !== 'string' || !/^\d{10}$/.test(value))) {
      throw new Error('NPPES lookup "number" must be a 10-digit string.');
    }

    if (key === 'limit' && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 200)) {
      throw new Error('NPPES lookup "limit" must be an integer between 1 and 200.');
    }

    if (key === 'skip' && (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1000)) {
      throw new Error('NPPES lookup "skip" must be an integer between 0 and 1000.');
    }
  }

  if (!hasSearchCriterion) {
    throw new Error('NPPES lookup requires at least one search criterion.');
  }

  return typedInput;
}

export async function handler(_medplum: MedplumClient, event: BotEvent<NppesLookupInput>): Promise<PractitionerBundle> {
  const input = validateInput(event.input);

  const params = new URLSearchParams();
  params.set('version', NPPES_API_VERSION);
  params.set('enumeration_type', 'NPI-1'); // individuals only; NPPES doesn't count this as a criterion

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === '' || key === 'enumeration_type') {
      continue;
    }
    params.set(key, String(value));
  }

  const url = `${NPPES_ENDPOINT}?${params.toString()}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`NPPES API request failed: ${response.status} ${response.statusText} — ${body}`);
  }

  // NPPES returns HTTP 200 with `Errors` for rejected searches (e.g. state alone), so check explicitly
  const body = (await response.json()) as NppesApiResponse;
  if (body.Errors?.length) {
    throw new Error(`NPPES rejected the search: ${body.Errors.map((e) => e.description).join('; ')}`);
  }
  return toPractitionerBundle(body.results ?? []);
}

// --- NPPES -> FHIR field mappers ---
// Each returns undefined for missing input so empty FHIR fields are omitted, not set to [] or ''.

// trimmed, or undefined if empty. NPPES uses "--" for an empty name prefix/suffix.
function clean(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed !== '--' ? trimmed : undefined;
}

interface NameParts {
  first?: string | null;
  middle?: string | null;
  last?: string | null;
  prefix?: string | null;
  suffix?: string | null;
}

function buildHumanName(parts: NameParts, use: HumanName['use']): HumanName | undefined {
  const given = [clean(parts.first), clean(parts.middle)].filter((n): n is string => !!n);
  const family = clean(parts.last);
  if (!family && given.length === 0) {
    return undefined;
  }
  const prefix = clean(parts.prefix);
  const suffix = clean(parts.suffix);
  return {
    use,
    family,
    given: given.length > 0 ? given : undefined,
    prefix: prefix ? [prefix] : undefined,
    suffix: suffix ? [suffix] : undefined,
  };
}

export function mapNppesName(basic: NppesBasic): HumanName | undefined {
  return buildHumanName(
    {
      first: basic.first_name,
      middle: basic.middle_name,
      last: basic.last_name,
      prefix: basic.name_prefix,
      suffix: basic.name_suffix,
    },
    'official'
  );
}

// NPPES other-name type -> HumanName.use. Other Name (and any unknown type) gets no use.
const OTHER_NAME_USE: Record<string, HumanName['use']> = {
  'Former Name': 'old',
  'Professional Name': 'usual',
};

function isSameName(a: HumanName, b: HumanName): boolean {
  return (
    a.family === b.family &&
    a.given?.join(' ') === b.given?.join(' ') &&
    a.prefix?.join(' ') === b.prefix?.join(' ') &&
    a.suffix?.join(' ') === b.suffix?.join(' ')
  );
}

// official name first (callers and the role display read name[0]), then other names.
// Other names are mapped so a result matched on, say, a former name shows that name.
// A name that repeats an earlier one (some providers list their current name as a Professional Name) is skipped.
export function mapNppesNames(record: Pick<NppesRecord, 'basic' | 'other_names'>): HumanName[] | undefined {
  const names: HumanName[] = [];
  const official = mapNppesName(record.basic);
  if (official) {
    names.push(official);
  }
  for (const other of record.other_names ?? []) {
    const name = buildHumanName(
      {
        first: other.first_name,
        middle: other.middle_name,
        last: other.last_name,
        prefix: other.prefix,
        suffix: other.suffix,
      },
      OTHER_NAME_USE[other.type?.trim() ?? '']
    );
    if (name && !names.some((n) => isSameName(n, name))) {
      names.push(name);
    }
  }
  return names.length > 0 ? names : undefined;
}

// M/F -> male/female, other -> unknown
export function mapNppesSex(sex: string | undefined): 'male' | 'female' | 'unknown' | undefined {
  switch (sex?.trim().toUpperCase()) {
    case undefined:
    case '':
      return undefined;
    case 'M':
      return 'male';
    case 'F':
      return 'female';
    default:
      return 'unknown';
  }
}

// A -> active
export function mapNppesStatus(status: string | undefined): boolean | undefined {
  const value = status?.trim().toUpperCase();
  if (!value) {
    return undefined;
  }
  return value === 'A';
}

// practice (LOCATION) address only; MAILING is often a PO box and not where the provider sees patients
export function getPracticeAddress(addresses: NppesAddress[] | undefined): NppesAddress | undefined {
  return addresses?.find((a) => a.address_purpose?.toUpperCase() === 'LOCATION');
}

// 100010000 -> 10001-0000
export function formatPostalCode(postalCode: string | undefined): string | undefined {
  const value = postalCode?.trim();
  if (!value) {
    return undefined;
  }
  return /^\d{9}$/.test(value) ? `${value.slice(0, 5)}-${value.slice(5)}` : value;
}

export function mapNppesAddress(address: NppesAddress | undefined): Address | undefined {
  if (!address) {
    return undefined;
  }
  const line = [clean(address.address_1), clean(address.address_2)].filter((l): l is string => !!l);
  return {
    use: 'work',
    type: 'physical',
    line: line.length > 0 ? line : undefined,
    city: clean(address.city),
    state: address.state?.trim().toUpperCase() || undefined,
    postalCode: formatPostalCode(address.postal_code),
    country: address.country_code?.trim().toUpperCase() || undefined,
  };
}

// work phone + fax
export function mapNppesTelecom(address: NppesAddress | undefined): ContactPoint[] | undefined {
  const telecom: ContactPoint[] = [];
  const phone = address?.telephone_number?.trim();
  const fax = address?.fax_number?.trim();
  if (phone) {
    telecom.push({ system: 'phone', value: phone, use: 'work' });
  }
  if (fax) {
    telecom.push({ system: 'fax', value: fax, use: 'work' });
  }
  return telecom.length > 0 ? telecom : undefined;
}

// NUCC specialties: primary first, no duplicate codes
// Same code repeats once per state license in NPPES. Codes come from NPPES as-is; nothing is mapped or invented.
// No Coding.display: NPPES `desc` is "Classification, Specialization" ("Social Worker, Clinical"), not NUCC's
// display ("Clinical Social Worker"), so it goes in `text` only.
export function mapNppesTaxonomies(taxonomies: NppesTaxonomy[] | undefined): CodeableConcept[] | undefined {
  const seen = new Set<string>();
  const specialties: CodeableConcept[] = [];
  const sorted = [...(taxonomies ?? [])].sort((a, b) => Number(b.primary) - Number(a.primary));
  for (const t of sorted) {
    const code = t.code?.trim();
    if (!code || seen.has(code)) {
      continue;
    }
    seen.add(code);
    specialties.push({ coding: [{ system: NUCC_SYSTEM, code }], text: t.desc });
  }
  return specialties.length > 0 ? specialties : undefined;
}

// NPPES credential (normalized: no periods/spaces, upper case) -> v2-0360 code, exact matches only.
// Deliberately short: v2-0360 has codes that collide with other meanings (MA = Master of Arts, not Medical Assistant).
const DEGREE_LICENSE_CODES: Record<string, string> = {
  MD: 'MD',
  DO: 'DO',
  NP: 'NP',
  PA: 'PA',
  RN: 'RN',
  PHARMD: 'PharmD',
  PHD: 'PHD',
};

// one qualification per comma-separated credential ("MSW, LICSW" -> 2). Coded only on an exact allowlist match.
export function mapNppesCredentials(credential: string | null | undefined): PractitionerQualification[] {
  const quals: PractitionerQualification[] = [];
  for (const part of credential?.split(',') ?? []) {
    const text = clean(part);
    if (!text) {
      continue;
    }
    const code = DEGREE_LICENSE_CODES[text.replace(/[.\s]/g, '').toUpperCase()];
    quals.push({ code: { coding: code ? [{ system: DEGREE_LICENSE_SYSTEM, code }] : undefined, text } });
  }
  return quals;
}

// one qualification per taxonomy row with a license number (NPPES repeats a code once per state license).
// Plan-Net requires a status; NPPES doesn't report license status, so it is always 'unknown'.
export function mapNppesLicenses(taxonomies: NppesTaxonomy[] | undefined): PractitionerQualification[] {
  const quals: PractitionerQualification[] = [];
  for (const t of taxonomies ?? []) {
    const code = clean(t.code);
    const license = clean(t.license);
    if (!code || !license) {
      continue;
    }
    const state = clean(t.state)?.toUpperCase();
    const planNet: Extension[] = [{ url: 'status', valueCode: 'unknown' }];
    if (state) {
      planNet.push({ url: 'whereValid', valueCodeableConcept: { coding: [{ system: USPS_SYSTEM, code: state }] } });
    }
    quals.push({
      identifier: [{ value: license }],
      code: { coding: [{ system: NUCC_SYSTEM, code }], text: clean(t.desc) },
      extension: [{ url: PLAN_NET_QUALIFICATION_EXT, extension: planNet }],
    });
  }
  return quals;
}

export function mapNppesQualifications(record: NppesRecord): PractitionerQualification[] | undefined {
  const quals = [...mapNppesCredentials(record.basic.credential), ...mapNppesLicenses(record.taxonomies)];
  return quals.length > 0 ? quals : undefined;
}

// --- NPPES -> Practitioner / PractitionerRole ---

// NPI-1 with 10-digit NPI only. Throws so toPractitionerBundle can skip the record and report it.
function assertIndividualProvider(record: NppesRecord): void {
  if (record.enumeration_type !== 'NPI-1') {
    throw new Error(
      `Only individual providers (NPI-1) can be converted to a Practitioner; got ${record.enumeration_type}`
    );
  }
  if (!/^\d{10}$/.test(record.number ?? '')) {
    throw new Error(`NPPES record has an invalid NPI: ${record.number}`);
  }
}

export function getNpiIdentifier(record: NppesRecord): Identifier {
  return { system: NPI_SYSTEM, value: record.number };
}

// not mapped yet: mailing address, endpoints
export function convertNppesToPractitioner(record: NppesRecord): Practitioner {
  assertIndividualProvider(record);
  const practice = getPracticeAddress(record.addresses);
  const address = mapNppesAddress(practice);
  return {
    resourceType: 'Practitioner',
    identifier: [getNpiIdentifier(record)],
    active: mapNppesStatus(record.basic.status),
    name: mapNppesNames(record),
    gender: mapNppesSex(record.basic.sex),
    telecom: mapNppesTelecom(practice),
    address: address ? [address] : undefined,
    qualification: mapNppesQualifications(record),
  };
}

// one role per NPI, holds specialties (Practitioner has no specialty field in R4)
// `practitioner` is passed in: a urn:uuid in the Bundle, replaced by the caller with the saved reference.
export function convertNppesToPractitionerRole(
  record: NppesRecord,
  practitioner: Reference<Practitioner>
): PractitionerRole {
  assertIndividualProvider(record);
  return {
    resourceType: 'PractitionerRole',
    identifier: [{ system: NPPES_PRACTITIONER_ROLE_SYSTEM, value: record.number }],
    active: mapNppesStatus(record.basic.status),
    practitioner,
    specialty: mapNppesTaxonomies(record.taxonomies),
  };
}

// --- searchset Bundle ---

// pair role -> Practitioner by fullUrl, not position; total = Practitioner count
// urn:uuid fullUrls because nothing is saved yet (no server ids). generateId() works in Lambda and VM context.
// A bad record is skipped rather than failing the whole search; skipped NPIs go in one OperationOutcome.
export function toPractitionerBundle(records: NppesRecord[]): PractitionerBundle {
  const entry: BundleEntry<Practitioner | PractitionerRole | OperationOutcome>[] = [];
  const skipped: OperationOutcomeIssue[] = [];
  let total = 0;

  for (const record of records) {
    try {
      const practitioner = convertNppesToPractitioner(record);
      const practitionerUrl = `urn:uuid:${generateId()}`;
      const role = convertNppesToPractitionerRole(record, {
        reference: practitionerUrl,
        display: formatHumanName(practitioner.name?.[0]) || undefined, // readable without resolving the link
      });
      entry.push(
        { fullUrl: practitionerUrl, resource: practitioner, search: { mode: 'match' } },
        { fullUrl: `urn:uuid:${generateId()}`, resource: role, search: { mode: 'include' } }
      );
      total++;
    } catch (err) {
      skipped.push({
        severity: 'warning',
        code: 'processing',
        details: { text: `Skipped NPI ${record?.number ?? '(unknown)'}: ${normalizeErrorString(err)}` },
      });
    }
  }

  const bundle: PractitionerBundle = { resourceType: 'Bundle', type: 'searchset', total };
  if (entry.length > 0) {
    bundle.entry = entry; // omit when empty (FHIR: no empty arrays)
  }
  if (skipped.length > 0) {
    bundle.entry ??= [];
    bundle.entry.push({
      fullUrl: `urn:uuid:${generateId()}`,
      resource: { resourceType: 'OperationOutcome', issue: skipped },
      search: { mode: 'outcome' },
    });
  }
  return bundle;
}

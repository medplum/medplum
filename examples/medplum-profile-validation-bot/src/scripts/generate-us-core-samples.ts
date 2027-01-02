// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

// Builds sample data for manually testing the Bot with examples/us-core-6.1.0.json.
//
// Every sample comes from the example resources published in the US Core 6.1.0 NPM package
// (hl7.fhir.us.core#6.1.0), so no codes are typed here.
// The output has:
// - one IG example for each US Core profile (resources they reference come along);
// - copies of a few examples with one element removed, to produce known violations;
// - edge cases the rules should skip or send to the fallback profile.
//
// Writes a batch Bundle and a Markdown table of what each sample should be checked against.
//
// Usage:
//   curl -L -o /tmp/us-core-6.1.0.tgz https://hl7.org/fhir/us/core/STU6.1/package.tgz
//   mkdir -p /tmp/uscore && tar -xzf /tmp/us-core-6.1.0.tgz -C /tmp/uscore
//   npm run generate:us-core-samples -- /tmp/uscore/package examples

import type { Bundle, BundleEntry, Resource, StructureDefinition } from '@medplum/fhirtypes';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applicableProfiles, PROFILES_SECRET, readConfig } from '../common/config';

export const SAMPLE_TAG_SYSTEM = 'https://medplum.com/profile-validation-sample';

/** One IG example per US Core profile, as `<file name without .json>`. */
const PROFILE_EXAMPLES = [
  'AllergyIntolerance-example',
  'CarePlan-colonoscopy',
  'CareTeam-example',
  'Condition-encounter-diagnosis-example1',
  'Condition-condition-duodenal-ulcer',
  'Coverage-coverage-example',
  'Device-udi-1',
  'DiagnosticReport-cbc',
  'DiagnosticReport-bone-density-report',
  'DocumentReference-episode-summary',
  'Encounter-1036',
  'Goal-goal-1',
  'Immunization-imm-1',
  'Location-hospital',
  'Medication-uscore-med1',
  'MedicationDispense-medicationdispense-example',
  'MedicationRequest-medicationrequest-coded-oral-axid',
  'Observation-capillary-refill-time-nail-bed',
  'Observation-cbc-erythrocytes',
  'Observation-PHQ9-item-example-44250-9',
  'Observation-simple-observation-cognitive-status',
  'Observation-some-day-smoker',
  'Observation-observation-occupation-unknown',
  'Observation-pregnancy-intent',
  'Observation-pregnancy-status',
  'Observation-sexual-orientation-example',
  'Observation-blood-pressure',
  'Observation-bmi',
  'Observation-height',
  'Observation-temperature',
  'Observation-weight',
  'Observation-head-circumference',
  'Observation-heart-rate',
  'Observation-oxygen-saturation',
  'Observation-respiratory-rate',
  'Observation-pediatric-bmi-example',
  'Observation-pediatric-wt-example',
  'Observation-ofc-percentile',
  'Organization-acme-lab',
  'Patient-example',
  'Practitioner-practitioner-1',
  'Procedure-rehab',
  'Provenance-example-targeted-provenance',
  'QuestionnaireResponse-hunger-vital-sign-example',
  'RelatedPerson-shaw-niece',
  'ServiceRequest-foodpantry-referral',
  'Specimen-specimen-example-serum',
];

interface Variant {
  key: string;
  from: string;
  purpose: string;
  /** Top-level element to remove. */
  remove: string;
  /** For a violation: the profile that requires the removed element (min >= 1, base min 0). */
  requiredBy?: string;
}

const US_CORE = 'http://hl7.org/fhir/us/core/StructureDefinition/';

const VARIANTS: Variant[] = [
  {
    key: 'patient-no-identifier',
    from: 'Patient-example',
    purpose: 'Violation: US Core requires Patient.identifier',
    remove: 'identifier',
    requiredBy: 'us-core-patient',
  },
  {
    key: 'lab-no-subject',
    from: 'Observation-cbc-erythrocytes',
    purpose: 'Violation: US Core requires a subject on lab results',
    remove: 'subject',
    requiredBy: 'us-core-observation-clinical-result',
  },
  {
    key: 'blood-pressure-no-category',
    from: 'Observation-blood-pressure',
    purpose: 'Chosen by LOINC code alone; violates the vital-signs category the profile requires',
    remove: 'category',
    requiredBy: 'us-core-blood-pressure',
  },
  {
    key: 'condition-no-category',
    from: 'Condition-encounter-diagnosis-example1',
    purpose: 'Gap: no category, so no Condition rule matches and it is not checked',
    remove: 'category',
  },
  {
    key: 'device-no-patient',
    from: 'Device-udi-1',
    purpose: 'Skipped: Device rule needs a patient',
    remove: 'patient',
  },
];

/**
 * Samples that Medplum's validator can't check today. The Bot fails these runs (a `processing`
 * error is not a conformance result). Confirmed with `$validate` against Medplum's validator.
 */
const VALIDATOR_ISSUES: Record<string, string> = {
  'Provenance-example-targeted-provenance':
    'Bot run fails: validator error "Invalid slice start before discriminator" on the US Core Provenance profile',
  'practitionerrole-minimal':
    'Bot run fails: invariant pd-1 (`telecom or endpoint`) throws in @medplum/core when either element is present',
};

interface Sample {
  key: string;
  resource: Resource;
  purpose: string;
  /** What the IG example claims in meta.profile, before it is stripped. */
  claimed: string[];
  /** True for copies with a profile-required element removed. */
  violates?: boolean;
}

function main(): void {
  const [igDir, outDir] = process.argv.slice(2);
  if (!igDir || !outDir) {
    throw new Error('Usage: generate-us-core-samples <extracted IG package dir> <output dir>');
  }
  const exampleDir = join(igDir, 'example');
  const examples = new Map<string, Resource>();
  for (const file of readdirSync(exampleDir).filter((f) => f.endsWith('.json'))) {
    examples.set(file.replace(/\.json$/, ''), readJson<Resource>(join(exampleDir, file)));
  }
  const byRef = new Map([...examples].map(([key, r]) => [`${r.resourceType}/${r.id}`, key]));
  const exampleOf = (key: string): Resource => {
    const resource = examples.get(key);
    if (!resource) {
      throw new Error(`No IG example ${key}`);
    }
    return resource;
  };

  // The profile examples plus everything they reference, transitively.
  const included = new Set<string>();
  const queue = [...PROFILE_EXAMPLES];
  while (queue.length) {
    const key = queue.pop() as string;
    if (included.has(key)) {
      continue;
    }
    included.add(key);
    for (const ref of references(exampleOf(key))) {
      const target = byRef.get(ref);
      if (target) {
        queue.push(target);
      } else if (/^[A-Z][A-Za-z]+\/[^/]+$/.test(ref)) {
        throw new Error(`${key} references ${ref}, which has no IG example`);
      }
    }
  }

  const urnFor = (key: string): string => `urn:uuid:${uuidFrom(key)}`;
  const refMap = new Map([...included].map((key) => [refOf(exampleOf(key)), urnFor(key)]));
  const samples: Sample[] = [...included].sort().map((key) => ({
    key,
    resource: exampleOf(key),
    claimed: (exampleOf(key).meta?.profile ?? []).map((p) => p.split('|')[0]),
    purpose: PROFILE_EXAMPLES.includes(key) ? 'IG example' : 'IG example (referenced by another sample)',
  }));

  for (const variant of VARIANTS) {
    const source = exampleOf(variant.from);
    if (!(variant.remove in source)) {
      throw new Error(`${variant.from} has no ${variant.remove}`);
    }
    if (variant.requiredBy) {
      assertRequired(igDir, variant.requiredBy, `${source.resourceType}.${variant.remove.replace(/DateTime$/, '[x]')}`);
    }
    const copy = structuredClone(source) as Resource & Record<string, unknown>;
    delete copy[variant.remove];
    samples.push({
      key: variant.key,
      resource: copy,
      claimed: [],
      purpose: variant.purpose,
      violates: !!variant.requiredBy,
    });
  }

  // Edge cases with no codes at all. Their references must be to samples above.
  for (const ref of ['Patient/example', 'Practitioner/practitioner-1', 'Organization/acme-lab']) {
    if (!refMap.has(ref)) {
      throw new Error(`${ref} is not in the sample set`);
    }
  }
  samples.push(
    {
      key: 'practitionerrole-minimal',
      purpose: 'Minimal PractitionerRole (the IG has no example)',
      claimed: [],
      resource: {
        resourceType: 'PractitionerRole',
        practitioner: { reference: 'Practitioner/practitioner-1' },
        organization: { reference: 'Organization/acme-lab' },
        telecom: [{ system: 'phone', value: '555-555-0100', use: 'work' }],
      },
    },
    {
      key: 'communication-not-us-core',
      purpose: 'Skipped: Communication has no US Core profile',
      claimed: [],
      resource: { resourceType: 'Communication', status: 'completed', subject: { reference: 'Patient/example' } },
    }
  );

  const config = readConfig({
    [PROFILES_SECRET]: {
      name: PROFILES_SECRET,
      valueString: readFileSync(join(outDir, 'us-core-6.1.0.json'), 'utf8'),
    },
  });

  const entries: BundleEntry[] = [];
  const rows = new Map<string, string>();
  // Servers that check references on write need each target saved before the resources that
  // point at it, so list every sample after the samples it references.
  for (const sample of dependencyOrder(samples, refMap, urnFor)) {
    const resource = prepare(sample, refMap);
    const expected = applicableProfiles(config, sample.resource).map((url) => url.replace(US_CORE, ''));
    const claimed = sample.claimed.map((url) => url.replace(US_CORE, ''));
    const gap = claimed.filter((p) => !expected.includes(p));
    const result = outcome(sample, expected);
    entries.push({
      fullUrl: urnFor(sample.key),
      resource,
      request: {
        method: 'POST',
        url: resource.resourceType,
        ifNoneExist: `_tag=${SAMPLE_TAG_SYSTEM}|${sample.key}`,
      },
    });
    const notes = [VALIDATOR_ISSUES[sample.key], gap.length ? `IG also claims: ${gap.join(', ')}` : undefined];
    rows.set(
      sample.key,
      `| \`${sample.key}\` | ${sample.purpose} | ${expected.join(', ') || '_none_'} | ${result} | ${notes
        .filter(Boolean)
        .join('; ')} |`
    );
  }

  const bundle: Bundle = { resourceType: 'Bundle', type: 'batch', entry: entries };
  writeFileSync(join(outDir, 'us-core-6.1.0-samples.json'), JSON.stringify(bundle, null, 2) + '\n');
  // The table keeps the readable order: IG examples first, then variants and edge cases.
  const tableRows = samples.map((sample) => rows.get(sample.key) as string);
  writeFileSync(join(outDir, 'us-core-6.1.0-samples.md'), table(tableRows));
  console.log(`Wrote ${entries.length} samples to ${outDir}`);
}

/**
 * Orders samples so each comes after every sample it references. Fails on a reference cycle,
 * which no ordering can save one at a time.
 * @param samples - The samples.
 * @param refMap - Example references (`Type/id`) to bundle fullUrls.
 * @param urnFor - The bundle fullUrl for a sample key.
 * @returns The samples in dependency order, otherwise in their original order.
 */
function dependencyOrder(samples: Sample[], refMap: Map<string, string>, urnFor: (key: string) => string): Sample[] {
  const byUrn = new Map(samples.map((sample) => [urnFor(sample.key), sample]));
  const ordered: Sample[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (sample: Sample, path: string[]): void => {
    const status = state.get(sample.key);
    if (status === 'done') {
      return;
    }
    if (status === 'visiting') {
      throw new Error(`Reference cycle: ${[...path, sample.key].join(' -> ')}`);
    }
    state.set(sample.key, 'visiting');
    for (const ref of references(sample.resource)) {
      const target = byUrn.get(refMap.get(ref) ?? '');
      if (target && target !== sample) {
        visit(target, [...path, sample.key]);
      }
    }
    state.set(sample.key, 'done');
    ordered.push(sample);
  };
  samples.forEach((sample) => visit(sample, []));
  return ordered;
}

/**
 * The expected Bot result for a sample.
 * @param sample - The sample.
 * @param expected - The profile ids it is checked against.
 * @returns A short description for the table.
 */
function outcome(sample: Sample, expected: string[]): string {
  if (VALIDATOR_ISSUES[sample.key]) {
    return 'Run fails';
  }
  if (expected.length === 0) {
    return 'Not checked';
  }
  if (sample.violates) {
    return `Violates ${expected.join(', ')}`;
  }
  return 'Conforms';
}

/**
 * Strips ids and meta, tags the sample, and points references at the other samples.
 * @param sample - The sample.
 * @param refMap - Example references (`Type/id`) to bundle fullUrls.
 * @returns The resource to put in the bundle.
 */
function prepare(sample: Sample, refMap: Map<string, string>): Resource {
  const copy = structuredClone(sample.resource) as Resource & Record<string, unknown>;
  delete copy.id;
  copy.meta = { tag: [{ system: SAMPLE_TAG_SYSTEM, code: sample.key }] };
  rewrite(copy, refMap);
  return copy;
}

function rewrite(node: unknown, refMap: Map<string, string>): void {
  if (Array.isArray(node)) {
    node.forEach((child) => rewrite(child, refMap));
  } else if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj.reference === 'string' && refMap.has(obj.reference)) {
      obj.reference = refMap.get(obj.reference);
    }
    Object.values(obj).forEach((child) => rewrite(child, refMap));
  }
}

function references(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    node.forEach((child) => references(child, out));
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'reference' && typeof value === 'string' && !value.startsWith('#')) {
        out.add(value);
      } else {
        references(value, out);
      }
    }
  }
  return out;
}

/**
 * Fails unless the profile requires the element and base FHIR does not, so removing it gives a
 * profile violation the server still accepts on write.
 * @param igDir - The extracted IG package.
 * @param profileId - The profile's StructureDefinition id.
 * @param path - The element path, such as `Patient.identifier`.
 */
function assertRequired(igDir: string, profileId: string, path: string): void {
  const sd = readJson<StructureDefinition>(join(igDir, `StructureDefinition-${profileId}.json`));
  const element = sd.snapshot?.element.find((e) => e.id === path);
  if (!element || (element.min ?? 0) < 1 || (element.base?.min ?? 0) > 0) {
    throw new Error(`${profileId}: ${path} is not a profile-only required element`);
  }
}

function table(rows: string[]): string {
  return `# US Core 6.1.0 sample data

Generated by \`npm run generate:us-core-samples\`. Load
[us-core-6.1.0-samples.json](us-core-6.1.0-samples.json) as a batch Bundle. Each resource is
tagged \`${SAMPLE_TAG_SYSTEM}|<sample>\` and created only if that tag is new.

"Profiles checked" is what the Bot should validate the sample against with
[us-core-6.1.0.json](us-core-6.1.0.json), prefix \`${US_CORE}\` omitted. "Expected" was confirmed
by running \`$validate\` for every sample and profile against a project with the US Core 6.1.0
profiles loaded, and again by loading this bundle with the Bot subscribed to
every type except PractitionerRole and Provenance: 75 runs, all succeeded, and the Bot reported
exactly the violations below (4 Tasks).

Bundle entries are ordered so each resource comes after the resources it references, for
servers that check references on write.

To load, then clean up:

\`\`\`bash
medplum post '' "$(cat examples/us-core-6.1.0-samples.json)"
\`\`\`

Check each entry's \`response.status\` in the result. To remove the samples, delete every
resource returned by \`<Type>?_tag=${SAMPLE_TAG_SYSTEM}|\` for each type, plus the Tasks the Bot
opened for them.

| Sample | Purpose | Profiles checked | Expected | Note |
|---|---|---|---|---|
${rows.join('\n')}
`;
}

function refOf(resource: Resource): string {
  return `${resource.resourceType}/${resource.id}`;
}

function uuidFrom(key: string): string {
  const hex = createHash('sha256').update(`profile-validation-sample:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

main();

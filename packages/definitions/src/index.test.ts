// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CodeSystem, CodeSystemConcept, StructureDefinition, ValueSet } from '@medplum/fhirtypes';
import { getDefinitionResource, readJson, STRUCTURE_DEFINITION_BUNDLE_FILES, TERMINOLOGY_BUNDLE_FILES } from '.';

function concepts(items: CodeSystemConcept[] = []): CodeSystemConcept[] {
  return items.flatMap((item) => [item, ...concepts(item.concept)]);
}

describe('Definitions', () => {
  test('Read FHIR schema JSON', () => {
    const result = readJson('fhir/r4/fhir.schema.json');
    expect(result).not.toBeNull();
  });

  test('Data directory', () => {
    const dataDir = readJson('fhir/r4/fhir.schema.json');
    expect(dataDir).not.toBeNull();

    // Call again to test caching
    const dataDir2 = readJson('fhir/r4/fhir.schema.json');
    expect(dataDir2).not.toBeNull();
  });
});

describe('AI Transparency', () => {
  const profiles = 'fhir/r4/profiles-aitransparency.json';
  const terminology = 'fhir/r4/valuesets-aitransparency.json';
  const ig = 'http://hl7.org/fhir/uv/aitransparency';
  const system = 'http://terminology.hl7.org/CodeSystem';

  test('Registers profiles and their dependencies for seeding', () => {
    expect(STRUCTURE_DEFINITION_BUNDLE_FILES).toContain(profiles);
    expect(TERMINOLOGY_BUNDLE_FILES).toContain(terminology);
    for (const name of [
      'AI-Device',
      'AI-InputPrompt',
      'AI-Provenance',
      'AI-ModelCard',
      'aitransparency.AIKind',
      'aitransparency.modelCardDescription',
    ]) {
      const profile = getDefinitionResource<StructureDefinition>(
        profiles,
        'StructureDefinition',
        `${ig}/StructureDefinition/${name}`
      );
      expect(profile.snapshot?.element.length).toBeGreaterThan(0);
    }
    const inputs = getDefinitionResource<CodeSystem>(terminology, 'CodeSystem', `${system}/AIinputsCS`);
    expect(inputs.concept?.map((c) => c.code)).toContain('AIInputPrompt');
  });

  test('Includes AIAST under provenance asserted by', () => {
    const values = getDefinitionResource<CodeSystem>(
      'fhir/r4/v3-codesystems.json',
      'CodeSystem',
      `${system}/v3-ObservationValue`
    );
    const parent = concepts(values.concept).find((c) => c.code === '_SECINTPRVABOBV');
    expect(parent?.concept?.map((c) => c.code)).toContain('AIAST');
  });

  test('Expands AI kinds to every specific device type without the generic root', () => {
    const devices = getDefinitionResource<CodeSystem>(terminology, 'CodeSystem', `${system}/AIdeviceTypeCS`);
    const kinds = getDefinitionResource<ValueSet>(terminology, 'ValueSet', `${ig}/ValueSet/AIdeviceTypeVS`);
    const root = devices.concept?.[0];
    expect(root?.code).toBe('Artificial-Intelligence');
    const expected = concepts(root?.concept).map((c) => ({
      system: devices.url,
      code: c.code,
      display: c.display,
      abstract: c.property?.find((p) => p.code === 'abstract')?.valueBoolean,
    }));
    expect(kinds.expansion?.total).toBe(expected.length);
    expect(kinds.expansion?.contains).toEqual(expected);
  });
});

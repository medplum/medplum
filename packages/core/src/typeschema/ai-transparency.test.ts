// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getDefinitionResource, readJson } from '@medplum/definitions';
import type {
  Bundle,
  Device,
  DocumentReference,
  Provenance,
  ProvenanceAgent,
  StructureDefinition,
} from '@medplum/fhirtypes';
import { applyDefaultValuesToResource } from '../default-values';
import { OperationOutcomeError } from '../outcomes';
import { deepClone } from '../utils';
import { indexStructureDefinitionBundle, parseStructureDefinition } from './types';
import { validateResource } from './validation';

describe('HL7 AI Transparency profiles', () => {
  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
  });

  test.each<[string, Device | DocumentReference, string, string]>([
    ['AI-Device', { resourceType: 'Device' }, 'AIdeviceTypeCS', 'Artificial-Intelligence'],
    [
      'AI-InputPrompt',
      {
        resourceType: 'DocumentReference',
        status: 'current',
        content: [{ attachment: { contentType: 'text/markdown', url: 'https://example.org/prompt' } }],
      },
      'AIinputsCS',
      'AIInputPrompt',
    ],
  ])('%s requires the specified type coding', (name, resource, system, code) => {
    const profile = getDefinitionResource<StructureDefinition>(
      'fhir/r4/profiles-aitransparency.json',
      'StructureDefinition',
      `http://hl7.org/fhir/uv/aitransparency/StructureDefinition/${name}`
    );
    const type = { coding: [{ system: `http://terminology.hl7.org/CodeSystem/${system}`, code }] };
    expect(validateResource({ ...resource, type }, { profile })).toEqual([]);
    expect(() => validateResource({ ...resource, type: { text: code } }, { profile })).toThrow(OperationOutcomeError);
  });

  test('AI-InputPrompt rejects an additional type coding', () => {
    const profile = getDefinitionResource<StructureDefinition>(
      'fhir/r4/profiles-aitransparency.json',
      'StructureDefinition',
      'http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-InputPrompt'
    );
    const prompt: DocumentReference = {
      resourceType: 'DocumentReference',
      status: 'current',
      type: {
        coding: [
          { system: 'http://terminology.hl7.org/CodeSystem/AIinputsCS', code: 'AIInputPrompt' },
          { system: 'https://example.com/types', code: 'extra' },
        ],
      },
      content: [{ attachment: { contentType: 'text/plain', url: 'Binary/example-prompt' } }],
    };
    expect(() => validateResource(prompt, { profile })).toThrow('Value does not match any slice in closed slicing');
  });

  describe('Slice with profile discriminator', () => {
    // AI-Provenance from the HL7 AI Transparency on FHIR IG 1.0.0 slices agent and entity on resolve()
    const provenanceProfile = getDefinitionResource<StructureDefinition>(
      'fhir/r4/profiles-aitransparency.json',
      'StructureDefinition',
      'http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-Provenance'
    );

    const aiReason = {
      coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationValue', code: 'AIAST' }],
    };
    const aiAgent: ProvenanceAgent = {
      type: { text: 'Author' },
      role: [
        {
          coding: [{ system: 'http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS', code: 'Artificial-Intelligence' }],
        },
      ],
      who: { reference: 'Device/example-ai' },
    };
    const baseProvenance: Provenance = {
      resourceType: 'Provenance',
      meta: { profile: [provenanceProfile.url] },
      target: [{ reference: 'ClinicalImpression/example-assessment' }],
      recorded: '2026-12-02T15:04:05Z',
      reason: [aiReason],
      agent: [aiAgent],
      entity: [
        {
          role: 'derivation',
          what: { reference: 'DocumentReference/example-prompt' },
          agent: [{ who: { reference: 'Practitioner/example-clinician' } }],
        },
      ],
    };

    test('Parses slices', () => {
      const schema = parseStructureDefinition(provenanceProfile);
      expect(schema.elements['agent'].slicing?.discriminator).toStrictEqual([
        { type: 'profile', path: 'who.resolve()' },
      ]);
      expect(schema.elements['entity'].slicing?.slices.map((s) => s.name)).toStrictEqual(['modelCard', 'inputPrompt']);
    });

    test('Other slicing is still enforced', () => {
      const provenance = { ...baseProvenance, reason: [{ text: 'not AI' }] };
      expect(() => validateResource(provenance, { profile: provenanceProfile })).toThrow(/AIReason/);
    });

    test('Default values do not add profile slice entries', () => {
      // Require a modelCard entity, which has a fixed role, so a min-fill would add an entity
      const sd = deepClone(provenanceProfile);
      const modelCard = sd.snapshot?.element?.find((e) => e.id === 'Provenance.entity:modelCard');
      if (modelCard) {
        modelCard.min = 1;
      }
      const withDefaults = applyDefaultValuesToResource(deepClone(baseProvenance), parseStructureDefinition(sd));
      expect((withDefaults as Provenance).entity).toHaveLength(1);
      expect(() => validateResource(withDefaults, { profile: sd })).not.toThrow();
    });

    test('contentReference does not copy slicing from the referenced element', () => {
      // Slice agent but not entity, so entity.agent is parsed outside any slicing context
      const sd = deepClone(provenanceProfile);
      const elements = sd.snapshot?.element ?? [];
      delete elements.find((e) => e.id === 'Provenance.entity')?.slicing;
      sd.snapshot = { element: elements.filter((e) => !e.id?.startsWith('Provenance.entity:')) };
      const entity = parseStructureDefinition(sd).innerTypes.find((t) => t.name === 'ProvenanceEntity');
      expect(entity?.elements['agent']).toMatchObject({ type: [{ code: 'ProvenanceAgent' }] });
      expect(entity?.elements['agent'].slicing).toBeUndefined();
    });

    const aiDeviceProfile = 'http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-Device';
    const humanProvenance: Provenance = {
      ...baseProvenance,
      agent: [{ who: { reference: 'Practitioner/example-clinician' } }],
    };

    test('Profile slice cardinality is not checked without referenced resource profiles', () => {
      expect(() => validateResource(humanProvenance, { profile: provenanceProfile })).not.toThrow();
    });

    test('AI agent matched by referenced resource profile', () => {
      for (const url of [aiDeviceProfile, aiDeviceProfile + '|1.0.0']) {
        const referenceProfiles = { 'Device/example-ai': [url] };
        expect(validateResource(baseProvenance, { profile: provenanceProfile, referenceProfiles })).toEqual([]);
      }
    });

    test('Enforces the matched agent fields and nested role slice', () => {
      const options = { profile: provenanceProfile, referenceProfiles: { 'Device/example-ai': [aiDeviceProfile] } };
      for (const override of [
        { type: undefined },
        { role: undefined },
        { role: [{ text: 'other' }] },
        { role: [...(aiAgent.role ?? []), ...(aiAgent.role ?? [])] },
      ]) {
        expect(() => validateResource({ ...baseProvenance, agent: [{ ...aiAgent, ...override }] }, options)).toThrow(
          /AIrole|Missing required property/
        );
      }
    });

    test('A pinned target requires the exact version', () => {
      const profile = deepClone(provenanceProfile);
      const who = profile.snapshot?.element?.find((e) => e.id === 'Provenance.agent:AIagent.who');
      if (who?.type?.[0]) {
        who.type[0].targetProfile = [aiDeviceProfile + '|1.0'];
      }
      const validate = (url: string): void => {
        validateResource(baseProvenance, { profile, referenceProfiles: { 'Device/example-ai': [url] } });
      };
      expect(() => validate(aiDeviceProfile + '|1.0')).not.toThrow();
      expect(() => validate(aiDeviceProfile + '|1.0.1')).toThrow(/AIagent/);
      expect(() => validate(aiDeviceProfile)).toThrow(/AIagent/);
    });

    test('Closed slicing rejects an unmatched extra agent even when AIagent is satisfied', () => {
      const profile = deepClone(provenanceProfile);
      const agent = profile.snapshot?.element?.find((e) => e.id === 'Provenance.agent');
      if (agent?.slicing) {
        agent.slicing.rules = 'closed';
      }
      const resource = { ...baseProvenance, agent: [aiAgent, ...humanProvenance.agent] };
      const referenceProfiles = { 'Device/example-ai': [aiDeviceProfile] };
      expect(() => validateResource(resource, { profile: provenanceProfile, referenceProfiles })).not.toThrow();
      expect(() => validateResource(resource, { profile, referenceProfiles })).toThrow(/closed slicing/);
    });

    test('Checks ordered slices and openAtEnd independently', () => {
      const profile = deepClone(provenanceProfile);
      const agent = profile.snapshot?.element?.find((e) => e.id === 'Provenance.agent');
      const human = { ...humanProvenance.agent[0], type: { text: 'Author' } };
      const validate = (agents: ProvenanceAgent[], referenceProfiles: Record<string, string[]>): void => {
        validateResource({ ...baseProvenance, agent: agents }, { profile, referenceProfiles });
      };
      const aiOnly = { 'Device/example-ai': [aiDeviceProfile] };
      const both = {
        ...aiOnly,
        'Practitioner/example-clinician': ['http://hl7.org/fhir/StructureDefinition/Practitioner'],
      };
      if (agent?.slicing) {
        agent.slicing.ordered = true;
        expect(() => validate([human, aiAgent], both)).toThrow(/out of order/);
        expect(() => validate([aiAgent, human], both)).not.toThrow();
        agent.slicing.ordered = false;
        agent.slicing.rules = 'openAtEnd';
      }
      expect(() => validate([human, aiAgent], both)).not.toThrow();
      expect(() => validate([human, aiAgent], aiOnly)).toThrow(/must follow/);
      expect(() => validate([aiAgent, human], aiOnly)).not.toThrow();
    });

    test('A required slice is enforced even when the optional parent is absent', () => {
      const profile = deepClone(provenanceProfile);
      const modelCard = profile.snapshot?.element?.find((e) => e.id === 'Provenance.entity:modelCard');
      if (modelCard) {
        modelCard.min = 1;
      }
      const options = { profile, referenceProfiles: { 'Device/example-ai': [aiDeviceProfile] } };
      expect(() => validateResource({ ...baseProvenance, entity: undefined }, options)).toThrow(/modelCard/);
    });

    test('Enforces fixed values only on matching entries', () => {
      const options = {
        profile: provenanceProfile,
        referenceProfiles: {
          'Device/example-ai': [aiDeviceProfile],
          'DocumentReference/example-prompt': [
            'http://hl7.org/fhir/uv/aitransparency/StructureDefinition/AI-ModelCard',
          ],
        },
      };
      const resource: Provenance = {
        ...baseProvenance,
        entity: [{ role: 'removal', what: { reference: 'DocumentReference/example-prompt' } }],
      };
      expect(() => validateResource(resource, options)).toThrow(/expected pattern/);
    });

    test('Profile discriminator without a field path is not enforced', () => {
      // Require a modelCard entity, but slice entity on a path the validator cannot resolve
      const sd = deepClone(provenanceProfile);
      const elements = sd.snapshot?.element ?? [];
      const entity = elements.find((e) => e.id === 'Provenance.entity');
      if (entity?.slicing?.discriminator) {
        entity.slicing.discriminator = [{ type: 'profile', path: '$this.resolve()' }];
      }
      const modelCard = elements.find((e) => e.id === 'Provenance.entity:modelCard');
      if (modelCard) {
        modelCard.min = 1;
      }
      const referenceProfiles = { 'Device/example-ai': [aiDeviceProfile] };
      expect(() => validateResource(baseProvenance, { profile: sd, referenceProfiles })).not.toThrow();
      expect(() => validateResource(humanProvenance, { profile: sd, referenceProfiles })).toThrow(/AIagent/);
    });

    test('Slices of a child element are not slices of the profile-sliced element', () => {
      const sd = deepClone(provenanceProfile);
      const elements = sd.snapshot?.element ?? [];
      const index = elements.findIndex((e) => e.id === 'Provenance.agent.extension');
      elements.splice(index + 1, 0, {
        id: 'Provenance.agent.extension:source',
        path: 'Provenance.agent.extension',
        sliceName: 'source',
        min: 0,
        max: '1',
        type: [{ code: 'Extension' }],
      });
      expect(parseStructureDefinition(sd).elements['agent'].slicing?.slices.map((s) => s.name)).toStrictEqual([
        'AIagent',
        'Humanagent',
      ]);
      const referenceProfiles = { 'Device/example-ai': [aiDeviceProfile] };
      expect(() => validateResource(baseProvenance, { profile: sd, referenceProfiles })).not.toThrow();
    });

    test('Missing AI agent', () => {
      // The referenced Device does not conform to AI-Device
      expect(() =>
        validateResource(baseProvenance, {
          profile: provenanceProfile,
          referenceProfiles: { 'Device/example-ai': ['http://hl7.org/fhir/StructureDefinition/Device'] },
        })
      ).toThrow(/AIagent/);
      expect(() =>
        validateResource(humanProvenance, {
          profile: provenanceProfile,
          referenceProfiles: {
            'Practitioner/example-clinician': ['http://hl7.org/fhir/StructureDefinition/Practitioner'],
          },
        })
      ).toThrow(/AIagent/);
    });
  });
});

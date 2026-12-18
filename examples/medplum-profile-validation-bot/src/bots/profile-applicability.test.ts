// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotEvent } from '@medplum/core';
import { allOk, OperationOutcomeError } from '@medplum/core';
import type {
  Condition,
  DiagnosticReport,
  Observation,
  Patient,
  Resource,
  StructureDefinition,
  Task,
} from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { applicableProfiles, PROFILES_SECRET, readConfig, REPORT_SECRET } from '../common/config';
import { TASK_RESOURCE_IDENTIFIER_SYSTEM } from '../common/report';
import { handler } from './profile-validation-bot';

const US_CORE = 'http://hl7.org/fhir/us/core/StructureDefinition/';
const OBS_CATEGORY = 'http://terminology.hl7.org/CodeSystem/observation-category';
const CONDITION_CATEGORY = 'http://terminology.hl7.org/CodeSystem/condition-category';
const usCore = readFileSync(resolve(import.meta.dirname, '../../examples/us-core-6.1.0.json'), 'utf8');

const LAB = `${US_CORE}us-core-observation-lab`;
const CLINICAL_RESULT = `${US_CORE}us-core-observation-clinical-result`;
const VITALS = `${US_CORE}us-core-vital-signs`;
const BP = `${US_CORE}us-core-blood-pressure`;
const SIMPLE = `${US_CORE}us-core-simple-observation`;

// The handler tests use the lab, vital signs and blood pressure rules from the generated file,
// without the catch-all, so that some Observations match no rule.
const handlerProfiles = JSON.stringify({
  Observation: (JSON.parse(usCore).Observation as { url: string }[]).filter((rule) =>
    [LAB, VITALS, BP].includes(rule.url)
  ),
});

function observation(category: string | undefined, loinc: string): Observation {
  return {
    resourceType: 'Observation',
    id: 'obs-1',
    status: 'final',
    category: category ? [{ coding: [{ system: OBS_CATEGORY, code: category }] }] : undefined,
    code: { coding: [{ system: 'http://loinc.org', code: loinc }] },
  };
}

function secrets(profiles: string, report?: string): BotEvent['secrets'] {
  const result: BotEvent['secrets'] = { [PROFILES_SECRET]: { name: PROFILES_SECRET, valueString: profiles } };
  if (report) {
    result[REPORT_SECRET] = { name: REPORT_SECRET, valueString: report };
  }
  return result;
}

describe('profile applicability', () => {
  // Expected matches follow the IG data the file was generated from. LOINC codes below are the
  // patterns fixed in the US Core profiles; 0000-0 is a placeholder that matches no rule.
  describe('US Core 6.1.0 example (all resource profiles)', () => {
    const config = readConfig(secrets(usCore));
    const urls = Object.values(JSON.parse(usCore) as Record<string, (string | { url: string })[]>)
      .flat()
      .map((rule) => (typeof rule === 'string' ? rule : rule.url));

    test('covers every US Core 6.1.0 resource profile once', () => {
      expect(urls).toHaveLength(49);
      expect(new Set(urls).size).toBe(49);
    });

    test('a lab result matches clinical result and lab', () => {
      expect(applicableProfiles(config, observation('laboratory', '0000-0'))).toEqual([CLINICAL_RESULT, LAB]);
    });

    test('blood pressure matches clinical result, vital signs and blood pressure', () => {
      expect(applicableProfiles(config, observation('vital-signs', '85354-9'))).toEqual([CLINICAL_RESULT, VITALS, BP]);
    });

    test('blood pressure without a category still matches the blood pressure profile', () => {
      expect(applicableProfiles(config, observation(undefined, '85354-9'))).toEqual([BP]);
    });

    test('an Observation no other rule covers falls back to simple observation', () => {
      expect(applicableProfiles(config, observation('social-history', '0000-0'))).toEqual([SIMPLE]);
      expect(applicableProfiles(config, observation(undefined, '0000-0'))).toEqual([SIMPLE]);
    });

    test('Condition: encounter diagnosis and problem list are told apart by category', () => {
      const condition = (code: string): Condition => ({
        resourceType: 'Condition',
        subject: { reference: 'Patient/1' },
        category: [{ coding: [{ system: CONDITION_CATEGORY, code }] }],
      });
      expect(applicableProfiles(config, condition('encounter-diagnosis'))).toEqual([
        `${US_CORE}us-core-condition-encounter-diagnosis`,
      ]);
      expect(applicableProfiles(config, condition('problem-list-item'))).toEqual([
        `${US_CORE}us-core-condition-problems-health-concerns`,
      ]);
    });

    test('DiagnosticReport: lab by v2-0074 LAB, everything else by nothing', () => {
      const report = (system: string, code: string): DiagnosticReport => ({
        resourceType: 'DiagnosticReport',
        status: 'final',
        code: {},
        category: [{ coding: [{ system, code }] }],
      });
      expect(applicableProfiles(config, report('http://terminology.hl7.org/CodeSystem/v2-0074', 'LAB'))).toEqual([
        `${US_CORE}us-core-diagnosticreport-lab`,
      ]);
      expect(applicableProfiles(config, report('http://example.org/other', 'x'))).toEqual([]);
    });

    test('Device: only devices with a patient', () => {
      expect(applicableProfiles(config, { resourceType: 'Device', patient: { reference: 'Patient/1' } })).toEqual([
        `${US_CORE}us-core-implantable-device`,
      ]);
      expect(applicableProfiles(config, { resourceType: 'Device' })).toEqual([]);
    });

    test('single-profile types always apply', () => {
      expect(applicableProfiles(config, { resourceType: 'Patient' })).toEqual([`${US_CORE}us-core-patient`]);
      expect(applicableProfiles(config, { resourceType: 'Encounter', status: 'finished', class: {} })).toEqual([
        `${US_CORE}us-core-encounter`,
      ]);
    });

    test('types US Core does not profile match nothing', () => {
      expect(applicableProfiles(config, { resourceType: 'Communication', status: 'completed' })).toEqual([]);
    });
  });

  describe('rules', () => {
    test('a plain URL always applies', () => {
      const config = readConfig(secrets(JSON.stringify({ Patient: ['https://example.org/p'] })));
      expect(applicableProfiles(config, { resourceType: 'Patient' })).toEqual(['https://example.org/p']);
    });

    test('an empty result does not apply', () => {
      const config = readConfig(
        secrets(JSON.stringify({ Patient: [{ url: 'https://example.org/p', when: "gender = 'female'" }] }))
      );
      expect(applicableProfiles(config, { resourceType: 'Patient' })).toEqual([]);
    });

    test('fallback rules apply only when no other rule does', () => {
      const config = readConfig(
        secrets(
          JSON.stringify({
            Patient: [
              { url: 'https://example.org/female', when: "gender = 'female'" },
              { url: 'https://example.org/other', fallback: true },
            ],
          })
        )
      );
      expect(applicableProfiles(config, { resourceType: 'Patient', gender: 'female' })).toEqual([
        'https://example.org/female',
      ]);
      expect(applicableProfiles(config, { resourceType: 'Patient', gender: 'male' })).toEqual([
        'https://example.org/other',
      ]);
    });

    test('a non-boolean result fails instead of guessing', () => {
      const config = readConfig(secrets(JSON.stringify({ Patient: [{ url: 'https://example.org/p', when: 'name' }] })));
      expect(() => applicableProfiles(config, { resourceType: 'Patient', name: [{ family: 'x' }] })).toThrow(
        'must return a boolean'
      );
    });

    test.each([
      ['invalid FHIRPath', { url: 'https://example.org/p', when: 'category.where(' }, 'not valid FHIRPath'],
      ['an empty when', { url: 'https://example.org/p', when: ' ' }, 'non-empty FHIRPath'],
      ['a missing url', { when: 'true' }, 'missing "url"'],
      ['an unknown key', { url: 'https://example.org/p', if: 'true' }, 'unknown keys if'],
      ['a number', 42, 'must be a profile URL'],
      [
        'fallback with when',
        { url: 'https://example.org/p', when: 'true', fallback: true },
        'both "when" and "fallback"',
      ],
      ['fallback false', { url: 'https://example.org/p', fallback: false }, 'must be true or omitted'],
    ])('rejects %s', (_name, entry, message) => {
      expect(() => readConfig(secrets(JSON.stringify({ Observation: [entry] })))).toThrow(message);
    });
  });

  describe('handler', () => {
    let medplum: MockClient;
    let validate: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      medplum = new MockClient();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const searchResources = medplum.searchResources.bind(medplum);
      vi.spyOn(medplum, 'searchResources').mockImplementation((async (
        resourceType: string,
        query: Record<string, string>,
        options: unknown
      ) => {
        if (resourceType === 'StructureDefinition') {
          const sd: StructureDefinition = {
            resourceType: 'StructureDefinition',
            url: query.url,
            name: 'Test',
            status: 'draft',
            kind: 'resource',
            abstract: false,
            type: 'Observation',
            snapshot: { element: [{ id: 'Observation', path: 'Observation' }] },
          };
          return [sd];
        }
        return searchResources(resourceType as 'Task', query, options as undefined);
      }) as never);
      validate = vi.spyOn(medplum, 'validateResource');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function openTasksFor(resource: Resource): Promise<Task[]> {
      const tasks = await medplum.searchResources(
        'Task',
        { identifier: `${TASK_RESOURCE_IDENTIFIER_SYSTEM}|${resource.resourceType}/${resource.id}` },
        { cache: 'no-cache' }
      );
      return tasks.filter((task) => task.status === 'requested');
    }

    function event(input: Resource): BotEvent<Resource> {
      return {
        bot: { reference: 'Bot/123' },
        contentType: 'application/fhir+json',
        input,
        secrets: secrets(handlerProfiles, 'task'),
      };
    }

    test('validates each applicable profile once and nothing else', async () => {
      validate.mockResolvedValue(allOk);
      const saved = await medplum.createResource(observation('vital-signs', '85354-9'));
      await handler(medplum, event(saved));
      const validated = validate.mock.calls.map((call: unknown[]) => (call[0] as Observation).meta?.profile?.[0]);
      expect(validated).toEqual([VITALS, BP]);
    });

    test('a resource matching no rule is not validated', async () => {
      const saved = await medplum.createResource(observation('exam', '0000-0'));
      await handler(medplum, event(saved));
      expect(validate).not.toHaveBeenCalled();
    });

    test('cancels the Task for a profile that no longer applies', async () => {
      const violation = new OperationOutcomeError({
        resourceType: 'OperationOutcome',
        issue: [
          {
            severity: 'error',
            code: 'structure',
            details: { text: 'Missing value' },
            expression: ['Observation.value[x]'],
          },
        ],
      });
      validate.mockRejectedValue(violation);
      const saved = await medplum.createResource(observation('laboratory', '2345-7'));
      await handler(medplum, event(saved));
      expect((await openTasksFor(saved)).map((t) => t.input?.[0]?.valueCanonical)).toEqual([LAB]);

      // Recategorized out of every rule: the lab Task is cancelled, nothing is validated.
      validate.mockClear();
      const recategorized = await medplum.updateResource({
        ...saved,
        category: [{ coding: [{ system: OBS_CATEGORY, code: 'exam' }] }],
      });
      await handler(medplum, event(recategorized));
      expect(validate).not.toHaveBeenCalled();
      expect(await openTasksFor(saved)).toEqual([]);
      const all = await medplum.searchResources(
        'Task',
        { identifier: `${TASK_RESOURCE_IDENTIFIER_SYSTEM}|Observation/${saved.id}` },
        { cache: 'no-cache' }
      );
      expect(all.map((t) => [t.status, t.statusReason?.text])).toEqual([
        ['cancelled', 'Profile no longer applies to this resource'],
      ]);
    });

    test('other resources are unaffected by a Patient-only config', async () => {
      const patient: Patient = await medplum.createResource({ resourceType: 'Patient' });
      await handler(medplum, event(patient));
      expect(validate).not.toHaveBeenCalled();
    });
  });
});

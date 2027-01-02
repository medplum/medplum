// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotEvent } from '@medplum/core';
import { allOk, forbidden, OperationOutcomeError, serverError } from '@medplum/core';
import type {
  OperationOutcome,
  Patient,
  ProjectSetting,
  Resource,
  StructureDefinition,
  Task,
} from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PROFILES_SECRET, REPORT_SECRET } from '../common/config';
import { TASK_IDENTIFIER_SYSTEM } from '../common/report';
import { handler } from './profile-validation-bot';

const PROFILE_URL = 'https://example.org/fhir/StructureDefinition/test-patient';

const profile: StructureDefinition = {
  resourceType: 'StructureDefinition',
  id: 'test-patient',
  url: PROFILE_URL,
  name: 'TestPatient',
  status: 'draft',
  kind: 'resource',
  abstract: false,
  type: 'Patient',
  snapshot: { element: [{ id: 'Patient', path: 'Patient' }] },
};

const violation: OperationOutcome = {
  resourceType: 'OperationOutcome',
  issue: [
    {
      severity: 'error',
      code: 'structure',
      details: { text: 'Missing required property' },
      expression: ['Patient.identifier'],
    },
  ],
};

function makeEvent(input: Resource, report?: string, profiles?: string): BotEvent<Resource> {
  const secrets: Record<string, ProjectSetting> = {
    [PROFILES_SECRET]: { name: PROFILES_SECRET, valueString: profiles ?? JSON.stringify({ Patient: [PROFILE_URL] }) },
  };
  if (report !== undefined) {
    secrets[REPORT_SECRET] = { name: REPORT_SECRET, valueString: report };
  }
  return { bot: { reference: 'Bot/123' }, contentType: 'application/fhir+json', input, secrets };
}

describe('profile-validation-bot', () => {
  let medplum: MockClient;
  let patient: Patient;
  let warn: ReturnType<typeof vi.spyOn>;
  let validate: ReturnType<typeof vi.spyOn>;
  let search: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    medplum = new MockClient();
    patient = await medplum.createResource<Patient>({ resourceType: 'Patient', name: [{ family: 'Test' }] });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    search = vi.spyOn(medplum, 'searchResources');
    search.mockImplementation(async (resourceType: string, ...rest: unknown[]) => {
      if (resourceType === 'StructureDefinition') {
        return [profile];
      }
      return MockClient.prototype.searchResources.call(medplum, resourceType as 'Task', ...(rest as []));
    });
    validate = vi.spyOn(medplum, 'validateResource');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function taskFor(resource: Resource): Promise<Task[]> {
    return medplum.searchResources(
      'Task',
      { identifier: `${TASK_IDENTIFIER_SYSTEM}|Patient/${resource.id}::${PROFILE_URL}` },
      { cache: 'no-cache' }
    );
  }

  describe('log mode (default)', () => {
    test('logs a JSON warning for a violation and writes nothing', async () => {
      validate.mockRejectedValue(new OperationOutcomeError(violation));
      const createSpy = vi.spyOn(medplum, 'upsertResource');

      await handler(medplum, makeEvent(patient));

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(warn.mock.calls[0][0] as string);
      expect(logged).toMatchObject({
        event: 'profile-validation-warning',
        resource: `Patient/${patient.id}`,
        profile: PROFILE_URL,
        issueCount: 1,
        omittedIssueCount: 0,
        issues: [{ code: 'structure', expression: ['Patient.identifier'], message: 'Missing required property' }],
      });
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('validates a copy with only the advisory profile in meta.profile', async () => {
      validate.mockResolvedValue(allOk);
      const stored = { ...patient, meta: { ...patient.meta, profile: ['https://example.org/enforced'] } };

      await handler(medplum, makeEvent(stored));

      const candidate = validate.mock.calls[0][0] as Patient;
      expect(candidate.meta?.profile).toEqual([PROFILE_URL]);
      expect(stored.meta.profile).toEqual(['https://example.org/enforced']);
      expect(warn).not.toHaveBeenCalled();
    });

    test('caps reported issues', async () => {
      const many: OperationOutcome = {
        resourceType: 'OperationOutcome',
        issue: Array.from({ length: 25 }, (_, i) => ({
          severity: 'error' as const,
          code: 'structure' as const,
          details: { text: `issue ${i}` },
          expression: [`Patient.extension[${i}]`],
        })),
      };
      validate.mockRejectedValue(new OperationOutcomeError(many));

      await handler(medplum, makeEvent(patient));

      const logged = JSON.parse(warn.mock.calls[0][0] as string);
      expect(logged.issueCount).toBe(25);
      expect(logged.omittedIssueCount).toBe(5);
      expect(logged.issues).toHaveLength(20);
    });
  });

  test('treats an OperationOutcomeError from another copy of @medplum/core as a violation', async () => {
    // vmcontext Bots get the server's ESM MedplumClient but require() the CommonJS build, so the
    // thrown error fails instanceof against the Bot's own OperationOutcomeError class.
    class ForeignOperationOutcomeError extends Error {
      readonly outcome: OperationOutcome;
      constructor(outcome: OperationOutcome) {
        super('foreign');
        this.outcome = outcome;
      }
    }
    validate.mockRejectedValue(new ForeignOperationOutcomeError(violation));

    await handler(medplum, makeEvent(patient));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toMatchObject({ profile: PROFILE_URL, issueCount: 1 });
  });

  describe('task mode', () => {
    test('opens, refreshes, completes and reopens one Task per resource and profile', async () => {
      const event = makeEvent(patient, 'task');

      validate.mockRejectedValueOnce(new OperationOutcomeError(violation));
      await handler(medplum, event);
      let tasks = await taskFor(patient);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        status: 'requested',
        focus: { reference: `Patient/${patient.id}` },
        for: { reference: `Patient/${patient.id}` },
        note: [{ text: 'Patient.identifier: Missing required property' }],
      });
      expect(warn).not.toHaveBeenCalled();

      validate.mockRejectedValueOnce(
        new OperationOutcomeError({
          resourceType: 'OperationOutcome',
          issue: [{ ...violation.issue[0], expression: ['Patient.birthDate'] }],
        })
      );
      await handler(medplum, event);
      tasks = await taskFor(patient);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].note).toEqual([{ text: 'Patient.birthDate: Missing required property' }]);

      validate.mockResolvedValueOnce(allOk);
      await handler(medplum, event);
      tasks = await taskFor(patient);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].status).toBe('completed');

      validate.mockRejectedValueOnce(new OperationOutcomeError(violation));
      await handler(medplum, event);
      tasks = await taskFor(patient);
      expect(tasks).toHaveLength(1);
      expect(tasks[0].status).toBe('requested');
    });

    test('a conforming resource without a Task creates none', async () => {
      validate.mockResolvedValue(allOk);
      await handler(medplum, makeEvent(patient, 'task'));
      expect(await taskFor(patient)).toHaveLength(0);
    });

    test('log,task does both', async () => {
      validate.mockRejectedValue(new OperationOutcomeError(violation));
      await handler(medplum, makeEvent(patient, 'log, task'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await taskFor(patient)).toHaveLength(1);
    });
  });

  describe('failures', () => {
    test.each([
      ['forbidden', new OperationOutcomeError(forbidden)],
      ['server error', new OperationOutcomeError(serverError(new Error('boom')))],
      ['network error', new Error('fetch failed')],
      ['error with a non-OperationOutcome outcome', Object.assign(new Error('odd'), { outcome: { status: 400 } })],
    ])('rethrows %s from $validate', async (_name, err) => {
      validate.mockRejectedValue(err);
      await expect(handler(medplum, makeEvent(patient))).rejects.toBe(err);
      expect(warn).not.toHaveBeenCalled();
    });

    test('a processing issue is not reported as a violation', async () => {
      validate.mockRejectedValue(
        new OperationOutcomeError({
          resourceType: 'OperationOutcome',
          issue: [{ severity: 'error', code: 'processing', details: { text: 'FHIRPath error' } }],
        })
      );
      await expect(handler(medplum, makeEvent(patient))).rejects.toThrow('FHIRPath error');
      expect(warn).not.toHaveBeenCalled();
    });

    test.each([
      ['no profile', []],
      ['two profiles', [profile, { ...profile, id: 'other' }]],
      ['wrong type', [{ ...profile, type: 'Observation' }]],
      ['no snapshot', [{ ...profile, snapshot: undefined }]],
    ])('fails when the profile resolves to %s', async (_name, found) => {
      search.mockResolvedValue(found);
      await expect(handler(medplum, makeEvent(patient))).rejects.toThrow(PROFILE_URL);
      expect(validate).not.toHaveBeenCalled();
    });

    test('rejects a version-qualified profile URL', async () => {
      const profiles = JSON.stringify({ Patient: [`${PROFILE_URL}|1.0.0`] });
      await expect(handler(medplum, makeEvent(patient, undefined, profiles))).rejects.toThrow('unversioned');
    });

    test('rejects input without an id', async () => {
      await expect(handler(medplum, makeEvent({ resourceType: 'Patient' }))).rejects.toThrow('saved resource');
    });
  });

  describe('configuration', () => {
    test('skips resource types with no configured profiles', async () => {
      const observation = { resourceType: 'Observation', id: 'obs-1' } as Resource;
      await handler(medplum, makeEvent(observation));
      expect(validate).not.toHaveBeenCalled();
    });

    test.each([
      ['missing', undefined, 'Missing Bot secret'],
      ['not JSON', 'nope', 'must be a JSON object'],
      ['an array', '[]', 'must be a JSON object'],
      ['a malformed type name', '{"patient": ["x"]}', 'invalid resource type name patient'],
      ['a non-array value', '{"Patient": "x"}', 'must map to an array of profiles'],
    ])('fails when %s is given for profiles', async (_name, value, message) => {
      const event = makeEvent(patient);
      const secrets = { ...event.secrets };
      if (value === undefined) {
        delete secrets[PROFILES_SECRET];
      } else {
        secrets[PROFILES_SECRET] = { name: PROFILES_SECRET, valueString: value };
      }
      await expect(handler(medplum, { ...event, secrets })).rejects.toThrow(message);
    });

    test('fails on an unknown report mode', async () => {
      await expect(handler(medplum, makeEvent(patient, 'log,email'))).rejects.toThrow('unknown mode email');
    });
  });
});

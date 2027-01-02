// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { getReferenceString } from '@medplum/core';
import type {
  Identifier,
  OperationOutcomeIssue,
  Reference,
  Resource,
  StructureDefinition,
  Task,
} from '@medplum/fhirtypes';

export const MAX_ISSUES_PER_REPORT = 20;

/**
 * Identifier system for worklist Tasks; the value is `<resource reference>::<profile URL>`.
 * The value avoids `|`, which token search reads as the system separator.
 */
export const TASK_IDENTIFIER_SYSTEM = 'https://medplum.com/profile-validation-task';

/**
 * Second Task identifier whose value is the resource reference, so one exact token search finds
 * every worklist Task for a resource (including Tasks for profiles that no longer apply to it).
 */
export const TASK_RESOURCE_IDENTIFIER_SYSTEM = 'https://medplum.com/profile-validation-task-resource';

/** Medplum-local code marking a Task as a profile validation worklist item. */
export const TASK_CODE = {
  coding: [{ system: 'https://medplum.com/profile-validation', code: 'profile-violation' }],
  text: 'Profile validation violation',
};

/**
 * Writes one JSON warning line. With `Bot.auditEventTrigger: on-output` the line lands in the
 * run's `AuditEvent.outcomeDesc`, and clean runs record nothing.
 * @param resource - The validated resource.
 * @param profile - The resolved profile.
 * @param issues - The violations.
 */
export function logViolation(resource: Resource, profile: StructureDefinition, issues: OperationOutcomeIssue[]): void {
  console.warn(
    JSON.stringify({
      event: 'profile-validation-warning',
      resource: getReferenceString(resource),
      resourceVersion: resource.meta?.versionId,
      profile: profile.url,
      profileVersion: profile.version,
      profileDefinitionVersion: profile.meta?.versionId,
      issueCount: issues.length,
      omittedIssueCount: Math.max(0, issues.length - MAX_ISSUES_PER_REPORT),
      issues: issues.slice(0, MAX_ISSUES_PER_REPORT).map((issue) => ({
        severity: issue.severity,
        code: issue.code,
        expression: issue.expression,
        message: issue.details?.text ?? issue.diagnostics ?? issue.code,
      })),
    })
  );
}

/**
 * Opens or refreshes the worklist Task for this resource and profile. A conditional update keyed
 * on the identifier keeps one Task per pair across retries and repeated writes, and reopens a
 * completed Task when the resource regresses.
 * @param medplum - The Medplum client.
 * @param resource - The validated resource.
 * @param profile - The resolved profile.
 * @param issues - The violations.
 */
export async function openViolationTask(
  medplum: MedplumClient,
  resource: Resource,
  profile: StructureDefinition,
  issues: OperationOutcomeIssue[]
): Promise<void> {
  const identifier = taskIdentifier(resource, profile.url);
  const task: Task = {
    resourceType: 'Task',
    status: 'requested',
    intent: 'order',
    code: TASK_CODE,
    identifier: [identifier, { system: TASK_RESOURCE_IDENTIFIER_SYSTEM, value: getReferenceString(resource) }],
    focus: { reference: getReferenceString(resource) },
    for: patientOf(resource),
    input: [{ type: { text: 'profile' }, valueCanonical: profile.url }],
    description: `${getReferenceString(resource)} does not conform to ${profile.url}`,
    note: issues.slice(0, MAX_ISSUES_PER_REPORT).map((issue) => ({
      text: `${issue.expression?.join(', ') ?? '(no path)'}: ${issue.details?.text ?? issue.diagnostics ?? issue.code}`,
    })),
  };
  await medplum.upsertResource(task, { identifier: `${identifier.system}|${identifier.value}` });
}

/**
 * Finds this resource's open worklist Tasks, keyed by profile URL.
 * @param medplum - The Medplum client.
 * @param resource - The validated resource.
 * @returns Open Tasks by profile URL.
 */
export async function findOpenViolationTasks(medplum: MedplumClient, resource: Resource): Promise<Map<string, Task>> {
  const tasks = await medplum.searchResources(
    'Task',
    { identifier: `${TASK_RESOURCE_IDENTIFIER_SYSTEM}|${getReferenceString(resource)}`, _count: '100' },
    { cache: 'no-cache' }
  );
  const open = new Map<string, Task>();
  for (const task of tasks) {
    const profileUrl = task.input?.find((input) => input.type?.text === 'profile')?.valueCanonical;
    if (profileUrl && task.status === 'requested') {
      open.set(profileUrl, task);
    }
  }
  return open;
}

/**
 * Completes an open Task because the resource now conforms to its profile.
 * @param medplum - The Medplum client.
 * @param task - The open Task.
 */
export async function completeViolationTask(medplum: MedplumClient, task: Task): Promise<void> {
  await medplum.updateResource({ ...task, status: 'completed' });
}

/**
 * Cancels an open Task because its profile no longer applies to the resource (for example, its
 * category changed) or the profile is no longer observed.
 * @param medplum - The Medplum client.
 * @param task - The open Task.
 */
export async function cancelViolationTask(medplum: MedplumClient, task: Task): Promise<void> {
  await medplum.updateResource({
    ...task,
    status: 'cancelled',
    statusReason: { text: 'Profile no longer applies to this resource' },
  });
}

function taskIdentifier(resource: Resource, profileUrl: string): Identifier & { system: string; value: string } {
  return { system: TASK_IDENTIFIER_SYSTEM, value: `${getReferenceString(resource)}::${profileUrl}` };
}

/**
 * Places the Task in the patient's compartment when the resource is about a patient, so
 * patient-scoped access policies treat it like the resource it describes.
 * @param resource - The validated resource.
 * @returns The patient reference, if any.
 */
export function patientOf(resource: Resource): Reference | undefined {
  if (resource.resourceType === 'Patient') {
    return { reference: getReferenceString(resource) };
  }
  const subject = (resource as { subject?: Reference }).subject;
  return subject?.reference?.startsWith('Patient/') ? subject : undefined;
}

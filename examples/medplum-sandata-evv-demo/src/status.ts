// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Task } from '@medplum/fhirtypes';

/** Labels and colors for the tracking Task's businessStatus. */
export const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  accepted: { label: 'Accepted', color: 'green' },
  'awaiting-sandata': { label: 'Waiting for Sandata', color: 'blue' },
  'retry-later': { label: 'Retry later', color: 'yellow' },
  invalid: { label: 'Missing data', color: 'orange' },
  'not-processed': { label: 'Not processed in 24h', color: 'red' },
  'check-failed': { label: "Couldn't check", color: 'red' },
};

/**
 * The color for a submission's status.
 * @param task - The tracking Task, or undefined if the visit wasn't submitted.
 * @returns A Mantine color name.
 */
export function statusColor(task: Task | undefined): string {
  const status = task?.businessStatus?.text ?? '';
  return STATUS_LABELS[status]?.color ?? (status.endsWith('-rejected') ? 'red' : 'gray');
}

/**
 * Describes a submission's status in words.
 * @param task - The tracking Task, or undefined if the visit wasn't submitted.
 * @returns The description.
 */
export function statusText(task: Task | undefined): string {
  const status = task?.businessStatus?.text ?? '';
  if (!task) {
    return 'not sent';
  }
  return (STATUS_LABELS[status]?.label ?? (status.endsWith('-rejected') ? 'Rejected' : status)).toLowerCase();
}

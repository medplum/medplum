// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Badge } from '@mantine/core';
import type { Task } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { STATUS_LABELS } from '../status';

/**
 * Shows a visit's Sandata submission status.
 * @param props - The component props.
 * @param props.task - The tracking Task, or undefined if the visit wasn't submitted.
 * @returns The badge.
 */
export function SubmissionBadge({ task }: { task: Task | undefined }): JSX.Element {
  if (!task) {
    return (
      <Badge color="gray" variant="light">
        Not sent
      </Badge>
    );
  }
  const status = task.businessStatus?.text ?? '';
  const known =
    STATUS_LABELS[status] ?? (status.endsWith('-rejected') ? { label: 'Rejected', color: 'red' } : undefined);
  return (
    <Badge color={known?.color ?? 'gray'} variant="light">
      {known?.label ?? status}
    </Badge>
  );
}

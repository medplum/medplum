// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Encounter } from '@medplum/fhirtypes';

/** The statuses an Upcoming visit can have: every status but finished. */
export const UPCOMING_VISIT_STATUSES: Encounter['status'][] = [
  'planned',
  'arrived',
  'triaged',
  'in-progress',
  'onleave',
  'cancelled',
  'entered-in-error',
  'unknown',
];

export const VISIT_STATUS_LABELS: Record<Encounter['status'], string> = {
  planned: 'Planned',
  arrived: 'Arrived',
  triaged: 'Triaged',
  'in-progress': 'In Progress',
  onleave: 'On Leave',
  finished: 'Finished',
  cancelled: 'Cancelled',
  'entered-in-error': 'Entered in Error',
  unknown: 'Unknown',
};

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter } from '@medplum/core';
import { Operator } from '@medplum/core';
import { toLocalCalendarDate } from '../../utils/candid';
import type { DotColor } from './BillingNavLink';
import type { ClaimIssueScan } from './claimIssues';
import type { ClaimIssueCode } from './preSubmitChecks';

/**
 * A claims worklist queue. A queue is a fixed set of search filters on Claim, so it reads and pages like any
 * other search. A queue without `filters` has no searchable data behind it yet and shows as coming soon.
 */
export interface ClaimQueue {
  readonly id: string;
  readonly label: string;
  readonly group?: 'Aging' | 'Pre-Submission' | 'Submitted to Payer' | 'After Payment';
  /** The queue's dot in the nav. */
  readonly color: DotColor;
  readonly filters?: (today: Date) => Filter[];
  /** Why a queue without filters can't be listed yet. */
  readonly missing?: string;
  /** Set when the queue's claims are found by checking each open claim in the browser, not by a search. */
  readonly scanned?: boolean;
  /** For a scanned queue, the one issue its claims have; without it, the queue has every claim with an issue. */
  readonly issueCode?: ClaimIssueCode;
}

/**
 * The claims in a scanned queue: every claim with an issue, or those with the queue's issue.
 * @param queue - The scanned queue.
 * @param scan - The open claims' issues.
 * @returns The claims' IDs, oldest first.
 */
export function getScannedQueueIds(queue: ClaimQueue, scan: ClaimIssueScan): string[] {
  const code = queue.issueCode;
  return code ? scan.ids.filter((id) => scan.byClaim[id]?.some((issue) => issue.code === code)) : scan.ids;
}

/** An accounts receivable aging bucket: open claims created between `minDays` and `maxDays` days ago. */
export interface AgingBucket {
  readonly id: string;
  readonly label: string;
  readonly minDays: number;
  readonly maxDays?: number;
}

export const AGING_BUCKETS: AgingBucket[] = [
  { id: 'aging-0-30', label: '0–30 Days', minDays: 0, maxDays: 30 },
  { id: 'aging-31-60', label: '31–60 Days', minDays: 31, maxDays: 60 },
  { id: 'aging-61-90', label: '61–90 Days', minDays: 61, maxDays: 90 },
  { id: 'aging-over-90', label: 'Over 90 Days', minDays: 91 },
];

const AGING_COLORS = ['gray.6', 'gray.5', 'gray.4', 'gray.3'];

const OPEN: Filter = { code: 'status', operator: Operator.EQUALS, value: 'draft,active' };
const ACTIVE: Filter = { code: 'status', operator: Operator.EQUALS, value: 'active' };

/**
 * Filters to claims with a ClaimResponse that has the given outcome.
 * @param outcome - The ClaimResponse outcome code.
 * @returns The reverse-chained filter.
 */
function withOutcome(outcome: string): Filter {
  return { code: '_has:ClaimResponse:request:outcome', operator: Operator.EQUALS, value: outcome };
}

const HAS_RESPONSE: Filter = { code: '_has:ClaimResponse:request:status', operator: Operator.EQUALS, value: 'active' };
const HAS_REMIT: Filter = {
  code: '_has:ClaimResponse:request:payment-date',
  operator: Operator.MISSING,
  value: 'false',
};
const NO_REMIT: Filter = {
  code: '_filter',
  operator: Operator.EQUALS,
  value: 'not (_has:ClaimResponse:request:payment-date pr true)',
};
const NOT_REJECTED: Filter = {
  code: '_filter',
  operator: Operator.EQUALS,
  value: 'not (_has:ClaimResponse:request:outcome eq error)',
};

/**
 * Whether two search filters are the same, e.g. to tell a queue's own filters from the user's.
 * @param a - A filter.
 * @param b - Another filter.
 * @returns True when the code, operator and value all match.
 */
export function sameFilter(a: Filter, b: Filter): boolean {
  return a.code === b.code && a.operator === b.operator && a.value === b.value;
}

export const ALL_OPEN_QUEUE_ID = 'all';
export const ALL_ISSUES_QUEUE_ID = 'issues';

/** Matches no claim, for a scanned queue with nothing in it. */
const NO_CLAIM_ID = '00000000-0000-0000-0000-000000000000';

/**
 * The filter that lists a scanned queue's claims by ID.
 * @param ids - The IDs of the claims in the queue.
 * @returns The `_id` filter.
 */
export function getClaimIdFilter(ids: string[]): Filter {
  return { code: '_id', operator: Operator.EQUALS, value: ids.length ? ids.join(',') : NO_CLAIM_ID };
}

export const CLAIM_QUEUES: ClaimQueue[] = [
  { id: ALL_OPEN_QUEUE_ID, label: 'All Open Claims', color: 'dark', filters: () => [OPEN] },
  { id: ALL_ISSUES_QUEUE_ID, label: 'All Issues', color: ['yellow', 'red'], scanned: true },
  ...AGING_BUCKETS.map((bucket, i): ClaimQueue => ({
    id: bucket.id,
    label: bucket.label,
    group: 'Aging',
    color: AGING_COLORS[i],
    filters: (today) => [ACTIVE, ...getAgingFilters(bucket, today)],
  })),
  {
    id: 'ready',
    label: 'Ready to Submit',
    group: 'Pre-Submission',
    color: 'blue',
    filters: () => [{ code: 'status', operator: Operator.EQUALS, value: 'draft' }],
  },
  {
    id: 'needs-fixing',
    label: 'Needs Fixing',
    group: 'Pre-Submission',
    color: 'orange',
    missing: 'Draft claims with failing pre-submit checks. This needs check results stored on the claim.',
  },
  {
    id: 'awaiting-payer',
    label: 'Awaiting Payer',
    group: 'Submitted to Payer',
    color: 'violet',
    filters: () => [ACTIVE, HAS_RESPONSE, NO_REMIT, NOT_REJECTED],
  },
  {
    id: 'rejected',
    label: 'Rejected',
    group: 'Submitted to Payer',
    color: 'red',
    filters: () => [
      { code: 'status', operator: Operator.NOT, value: 'draft,cancelled' },
      withOutcome('error'),
      NO_REMIT,
    ],
  },
  {
    id: 'denied',
    label: 'Denied',
    group: 'Submitted to Payer',
    color: 'red',
    missing: 'Claims the payer denied. This needs a search parameter for the payer status.',
  },
  {
    id: 'balance-remaining',
    label: 'Balance Remaining',
    group: 'After Payment',
    color: 'yellow',
    scanned: true,
    issueCode: 'patient-balance',
  },
  {
    id: 'paid-incorrectly',
    label: 'Paid Incorrectly',
    group: 'After Payment',
    color: 'yellow',
    missing: 'Claims paid off the contracted rate. This needs a search parameter for the payer status.',
  },
  {
    id: 'paid',
    label: 'Paid & Closed',
    group: 'After Payment',
    color: 'green',
    filters: () => [ACTIVE, HAS_REMIT],
  },
];

/**
 * Finds a queue by ID, falling back to All Open.
 * @param id - The queue ID from the URL.
 * @returns The queue.
 */
export function getClaimQueue(id: string | undefined): ClaimQueue {
  return (
    CLAIM_QUEUES.find((q) => q.id === id?.toLowerCase()) ??
    (CLAIM_QUEUES.find((q) => q.id === ALL_OPEN_QUEUE_ID) as ClaimQueue)
  );
}

/**
 * Whether a queue is one of the aging buckets.
 * @param queue - The queue.
 * @returns True for an aging queue.
 */
export function isAgingQueue(queue: ClaimQueue): boolean {
  return queue.group === 'Aging';
}

/**
 * The `created` filters that match an aging bucket, as calendar dates in the local time zone.
 * @param bucket - The aging bucket.
 * @param today - Today's date.
 * @returns The filters bounding the claim's created date.
 */
export function getAgingFilters(bucket: AgingBucket, today: Date): Filter[] {
  const filters: Filter[] = [];
  if (bucket.maxDays !== undefined) {
    filters.push({ code: 'created', operator: Operator.GREATER_THAN_OR_EQUALS, value: daysAgo(today, bucket.maxDays) });
  }
  if (bucket.minDays > 0) {
    filters.push({ code: 'created', operator: Operator.LESS_THAN_OR_EQUALS, value: daysAgo(today, bucket.minDays) });
  }
  return filters;
}

export function daysAgo(today: Date, days: number): string {
  const date = new Date(today);
  date.setDate(date.getDate() - days);
  return toLocalCalendarDate(date);
}

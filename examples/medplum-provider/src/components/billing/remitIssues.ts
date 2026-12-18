// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { PaymentReconciliation } from '@medplum/fhirtypes';
import { describeRemitDeposit, getRemitDeposit, isDepositOverdue } from './remitDeposit';
import { isUnmatched } from './remitViews';

/** Something on a remittance that needs someone, shown as a badge in All Issues. */
export interface RemitIssue {
  readonly code: 'partial' | 'posting-error' | 'deposit-issue' | 'deposit-overdue';
  readonly label: string;
  readonly color: string;
  /** More about it, for the badge's tooltip. */
  readonly detail?: string;
}

/**
 * What needs attention on a remittance: lines that didn't post, a posting error, a deposit issue, or a deposit
 * awaited for more than a week. A voided remittance has none.
 * @param remit - The remittance.
 * @returns Its issues, most urgent first.
 */
export function getRemitIssues(remit: PaymentReconciliation): RemitIssue[] {
  if (remit.status === 'cancelled') {
    return [];
  }
  const issues: RemitIssue[] = [];
  if (remit.outcome === 'error') {
    issues.push({ code: 'posting-error', label: 'Posting error', color: 'red', detail: remit.disposition });
  }
  if (getRemitDeposit(remit).status === 'issue') {
    issues.push({ code: 'deposit-issue', label: 'Deposit issue', color: 'red', detail: describeRemitDeposit(remit) });
  }
  if (remit.outcome === 'partial') {
    const unmatched = (remit.detail ?? []).filter(isUnmatched).length;
    issues.push({
      code: 'partial',
      label: 'Partially posted',
      color: 'orange',
      detail: unmatched ? `${unmatched} ${unmatched === 1 ? "line didn't" : "lines didn't"} match a claim` : undefined,
    });
  }
  if (isDepositOverdue(remit)) {
    issues.push({
      code: 'deposit-overdue',
      label: 'Deposit overdue',
      color: 'orange',
      detail: describeRemitDeposit(remit),
    });
  }
  return issues;
}

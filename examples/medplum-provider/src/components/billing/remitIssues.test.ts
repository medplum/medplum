// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { PaymentReconciliation } from '@medplum/fhirtypes';
import { describe, expect, test } from 'vitest';
import { withRemitDeposit } from './remitDeposit';
import { getRemitIssues } from './remitIssues';

const base: PaymentReconciliation = {
  resourceType: 'PaymentReconciliation',
  status: 'active',
  outcome: 'complete',
  created: new Date().toISOString(),
  paymentDate: '2026-12-01',
  paymentAmount: { value: 100, currency: 'USD' },
};

describe('getRemitIssues', () => {
  test('has none for a posted remit awaiting a recent deposit, or a voided one', () => {
    expect(getRemitIssues(base)).toEqual([]);
    expect(getRemitIssues({ ...base, status: 'cancelled', outcome: 'error' })).toEqual([]);
  });

  test('flags posting problems and deposit issues, most urgent first', () => {
    const remit = withRemitDeposit(
      { ...base, outcome: 'partial', detail: [{ type: { text: 'payment' } }, { type: { text: 'payment' } }] },
      { status: 'issue', note: 'Transfer rejected' }
    );
    expect(getRemitIssues(remit).map((i) => [i.label, i.detail])).toEqual([
      ['Deposit issue', 'Transfer rejected'],
      ['Partially posted', "2 lines didn't match a claim"],
    ]);
    expect(getRemitIssues({ ...base, outcome: 'error', disposition: 'Bad 835' })[0]).toMatchObject({
      label: 'Posting error',
      detail: 'Bad 835',
    });
  });

  test('flags a deposit awaited for more than a week', () => {
    const remit = { ...base, created: new Date(Date.now() - 10 * 86_400_000).toISOString() };
    expect(getRemitIssues(remit).map((i) => i.label)).toEqual(['Deposit overdue']);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { PaymentReconciliation } from '@medplum/fhirtypes';
import { describe, expect, test } from 'vitest';
import {
  describeRemitDeposit,
  getDaysSincePosted,
  getRemitDeposit,
  isDepositOverdue,
  REMIT_DEPOSIT_URL,
  withRemitDeposit,
} from './remitDeposit';

const remit = (amount: number, paymentId = 'EFT 123'): PaymentReconciliation => ({
  resourceType: 'PaymentReconciliation',
  status: 'active',
  created: '2026-10-01',
  paymentDate: '2026-10-01',
  paymentAmount: { value: amount, currency: 'USD' },
  paymentIdentifier: { value: paymentId },
});

describe('getRemitDeposit', () => {
  test('Defaults by amount and payment method', () => {
    expect(getRemitDeposit(remit(100))).toEqual({ status: 'awaiting' });
    expect(getRemitDeposit(remit(0))).toEqual({ status: 'none' });
    expect(getRemitDeposit(remit(100, 'NON 123'))).toEqual({ status: 'none' });
  });

  test('Reads back what was set, replacing the last status', () => {
    const deposited = withRemitDeposit(remit(100), { status: 'deposited', date: '2026-10-03', reference: 'DEP-9' });
    expect(getRemitDeposit(deposited)).toEqual({ status: 'deposited', date: '2026-10-03', reference: 'DEP-9' });

    const issue = withRemitDeposit(deposited, { status: 'issue', note: 'Wrong amount' });
    expect(issue.extension?.filter((e) => e.url === REMIT_DEPOSIT_URL)).toHaveLength(1);
    expect(getRemitDeposit(issue)).toEqual({ status: 'issue', note: 'Wrong amount' });
  });
});

describe('getDaysSincePosted', () => {
  test('Counts whole days from the posting date', () => {
    expect(getDaysSincePosted(remit(100), new Date('2026-10-09T15:00:00Z'))).toBe(8);
    expect(
      getDaysSincePosted({ ...remit(100), created: undefined } as unknown as PaymentReconciliation)
    ).toBeUndefined();
  });
});

describe('describeRemitDeposit', () => {
  test('Says how long a deposit has been awaited only after a week', () => {
    const now = Date.now();
    const daysAgo = (days: number): string => new Date(now - days * 86_400_000).toISOString().slice(0, 10);
    expect(describeRemitDeposit({ ...remit(100), created: daysAgo(3) })).toBeUndefined();
    expect(describeRemitDeposit({ ...remit(100), created: daysAgo(12) })).toBe(
      'Posted 12 days ago with no deposit yet'
    );
  });

  test("Gives a deposit's date and reference, or an issue's note", () => {
    const deposited = withRemitDeposit(remit(100), { status: 'deposited', date: '2026-10-03', reference: 'DEP-9' });
    expect(describeRemitDeposit(deposited)).toBe('Deposited 10/3/2026 · Ref DEP-9');
    expect(describeRemitDeposit(withRemitDeposit(remit(100), { status: 'issue', note: 'Check lost' }))).toBe(
      'Check lost'
    );
    expect(
      describeRemitDeposit(
        withRemitDeposit(remit(100), { status: 'issue', note: 'Amount differs from the 835', source: 'Stedi' })
      )
    ).toBe('Amount differs from the 835 · From Stedi');
    expect(describeRemitDeposit(withRemitDeposit(remit(100), { status: 'deposited', source: 'Candid' }))).toBe(
      'From Candid'
    );
    expect(describeRemitDeposit(remit(0))).toBeUndefined();
  });

  test('Flags a deposit awaited for more than a week as overdue', () => {
    const now = Date.now();
    const daysAgo = (n: number): string => new Date(now - n * 86_400_000).toISOString();
    expect(isDepositOverdue({ ...remit(100), created: daysAgo(12) })).toBe(true);
    expect(isDepositOverdue({ ...remit(100), created: daysAgo(3) })).toBe(false);
    expect(isDepositOverdue({ ...remit(0), created: daysAgo(12) })).toBe(false);
  });
});

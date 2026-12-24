// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { PaymentReconciliation } from '@medplum/fhirtypes';
import { describe, expect, test } from 'vitest';
import { getRemitPayment } from './remitViews';

const remit = (paymentIdentifier: PaymentReconciliation['paymentIdentifier']): PaymentReconciliation => ({
  resourceType: 'PaymentReconciliation',
  status: 'active',
  created: '2026-10-20',
  paymentDate: '2026-10-20',
  paymentAmount: { value: 100, currency: 'USD' },
  paymentIdentifier,
});

describe('getRemitPayment', () => {
  test('Reads the method from the front of the payment ID', () => {
    expect(getRemitPayment(remit({ value: 'EFT 1AET931207' }))).toEqual({ method: 'EFT', number: '1AET931207' });
    expect(getRemitPayment(remit({ value: 'chk 004512' }))).toEqual({ method: 'Check', number: '004512' });
  });

  test("Prefers the identifier's type, and keeps an unknown prefix in the number", () => {
    expect(getRemitPayment(remit({ type: { coding: [{ code: 'CHK' }] }, value: 'Trace 77' }))).toEqual({
      method: 'Check',
      number: 'Trace 77',
    });
    expect(getRemitPayment(remit({ type: { text: 'Virtual Card' }, value: '9001' }))).toEqual({
      method: 'Virtual Card',
      number: '9001',
    });
  });

  test('Has neither without a payment ID', () => {
    expect(getRemitPayment(remit(undefined))).toEqual({ method: undefined, number: undefined });
  });
});

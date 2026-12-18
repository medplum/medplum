// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter } from '@medplum/core';
import { Operator } from '@medplum/core';
import type { PaymentReconciliation, PaymentReconciliationDetail } from '@medplum/fhirtypes';
import type { DotColor } from './BillingNavLink';
import type { DepositStatusCode } from './remitDeposit';

/** A remittance view in the sidebar: a fixed set of filters on PaymentReconciliation. */
export interface RemitView {
  readonly id: string;
  readonly label: string;
  readonly color: DotColor;
  readonly group?: 'Posting' | 'Deposit';
  readonly filters: Filter[];
  /**
   * For a Deposit view, the deposit status it lists. That status is kept in an extension the server can't search, so
   * these views match it in the browser and then search the matches by ID.
   */
  readonly deposit?: DepositStatusCode;
  /** For All Issues: the remits with something that needs someone, matched in the browser like a Deposit view. */
  readonly issues?: true;
}

const NOT_VOIDED: Filter = { code: 'status', operator: Operator.EQUALS, value: 'active' };

export const REMIT_VIEWS: RemitView[] = [
  { id: 'all', label: 'All Open Remittances', color: 'dark', filters: [NOT_VOIDED] },
  { id: 'all-issues', label: 'All Issues', color: ['yellow', 'red'], filters: [NOT_VOIDED], issues: true },
  {
    id: 'posted',
    label: 'Posted',
    group: 'Posting',
    color: 'green',
    filters: [NOT_VOIDED, { code: 'outcome', operator: Operator.EQUALS, value: 'complete,queued' }],
  },
  {
    id: 'partial',
    label: 'Partially Posted',
    group: 'Posting',
    color: 'orange',
    filters: [NOT_VOIDED, { code: 'outcome', operator: Operator.EQUALS, value: 'partial' }],
  },
  {
    id: 'error',
    label: 'Posting Error',
    group: 'Posting',
    color: 'red',
    filters: [NOT_VOIDED, { code: 'outcome', operator: Operator.EQUALS, value: 'error' }],
  },
  {
    id: 'not-posted',
    label: 'Not Posted',
    group: 'Posting',
    color: 'gray',
    filters: [NOT_VOIDED, { code: 'outcome', operator: Operator.MISSING, value: 'true' }],
  },
  {
    id: 'voided',
    label: 'Voided',
    group: 'Posting',
    color: 'red',
    filters: [{ code: 'status', operator: Operator.EQUALS, value: 'cancelled' }],
  },
  {
    id: 'awaiting-deposit',
    label: 'Awaiting Deposit',
    group: 'Deposit',
    color: 'blue',
    filters: [NOT_VOIDED],
    deposit: 'awaiting',
  },
  {
    id: 'deposited',
    label: 'Deposited',
    group: 'Deposit',
    color: 'green',
    filters: [NOT_VOIDED],
    deposit: 'deposited',
  },
  {
    id: 'no-deposit',
    label: 'No Deposit Expected',
    group: 'Deposit',
    color: 'gray',
    filters: [NOT_VOIDED],
    deposit: 'none',
  },
  {
    id: 'deposit-issue',
    label: 'Deposit Issue',
    group: 'Deposit',
    color: 'red',
    filters: [NOT_VOIDED],
    deposit: 'issue',
  },
];

// The payment ID is a column of its own: SearchControl shows an identifier as "system: value", and these have no system.
export const REMIT_FIELDS = ['paymentDate', 'paymentIssuer', 'paymentAmount'];

export function getRemitView(id: string | undefined): RemitView {
  return REMIT_VIEWS.find((v) => v.id === (id?.toLowerCase() ?? 'all')) ?? REMIT_VIEWS[0];
}

/**
 * A remittance's posting status: whether every payment line landed on a claim.
 * @param remit - The remittance.
 * @returns The status label and Mantine color.
 */
export function getRemitStatus(remit: PaymentReconciliation): { label: string; color: string } {
  if (remit.status === 'cancelled') {
    return { label: 'Voided', color: 'red' };
  }
  switch (remit.outcome) {
    case 'queued':
      return { label: 'Posting', color: 'blue' };
    case 'partial':
      return { label: 'Partially posted', color: 'orange' };
    case 'error':
      return { label: 'Posting error', color: 'red' };
    case 'complete':
      return { label: 'Posted', color: 'green' };
    default:
      return { label: 'Not posted', color: 'gray' };
  }
}

/**
 * Whether a payment line didn't match a claim, e.g. an unknown patient or a provider-level adjustment.
 * @param detail - The payment line.
 * @returns True when the line has no claim.
 */
export function isUnmatched(detail: PaymentReconciliationDetail): boolean {
  return !detail.request?.reference;
}

/** The 835's BPR04 payment method codes, by what to call them. */
const PAYMENT_METHODS: Record<string, string> = {
  ACH: 'EFT',
  EFT: 'EFT',
  CHK: 'Check',
  CHECK: 'Check',
  VCP: 'Virtual Card',
  BOP: 'Financial Institution Option',
  FWT: 'Wire Transfer',
  NON: 'Non-Payment',
};

/**
 * How a remittance was paid and its check or EFT trace number (the 835's BPR04 and TRN02). The method comes from the
 * payment identifier's type when it has one, otherwise from the front of its value, e.g. "EFT 1AET931207".
 * @param remit - The remittance.
 * @returns The payment method and number, each undefined when the remittance doesn't say.
 */
export function getRemitPayment(remit: PaymentReconciliation): { method?: string; number?: string } {
  const value = remit.paymentIdentifier?.value?.trim();
  const type = remit.paymentIdentifier?.type;
  const code = type?.coding?.[0]?.code?.toUpperCase();
  const typed = type?.coding?.[0]?.display ?? type?.text ?? (code ? PAYMENT_METHODS[code] : undefined);
  const match = /^(\S+)\s+(.+)$/.exec(value ?? '');
  const prefixed = match ? PAYMENT_METHODS[match[1].toUpperCase()] : undefined;
  return {
    method: typed ?? prefixed,
    number: prefixed && match ? match[2] : value || undefined,
  };
}

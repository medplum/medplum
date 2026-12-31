// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { formatDate } from '@medplum/core';
import type { Extension, PaymentReconciliation } from '@medplum/fhirtypes';
import { getRemitPayment } from './remitViews';

/**
 * Where a remittance's deposit status is kept: one extension, its status and details as sub-extensions. A bank-side
 * integration sets it, such as Stedi Treasury (payments matched to the 835 by its TRN02 trace number) or Candid's
 * payment details export (its deposit_date); the app only reads it.
 */
export const REMIT_DEPOSIT_URL = 'https://medplum.com/fhir/StructureDefinition/remit-deposit';

export type DepositStatusCode = 'awaiting' | 'deposited' | 'none' | 'issue';

export interface DepositStatusOption {
  readonly code: DepositStatusCode;
  readonly label: string;
  readonly color: string;
}

export const DEPOSIT_STATUSES: readonly DepositStatusOption[] = [
  { code: 'awaiting', label: 'Awaiting deposit', color: 'blue' },
  { code: 'deposited', label: 'Deposited', color: 'green' },
  { code: 'none', label: 'No deposit expected', color: 'gray' },
  { code: 'issue', label: 'Deposit issue', color: 'red' },
];

/** How long a deposit can be awaited before the remittance says how long it's been. */
export const AWAITING_DEPOSIT_DAYS = 7;

export interface RemitDeposit {
  readonly status: DepositStatusCode;
  /** When the money arrived, for a deposit. */
  readonly date?: string;
  /** The bank's reference for the deposit. */
  readonly reference?: string;
  /** Why there's an issue. */
  readonly note?: string;
  /** What reported the status, e.g. Stedi or Candid. */
  readonly source?: string;
}

/**
 * A remittance's deposit status. One that hasn't been set is awaiting a deposit when it pays more than $0, and expects
 * none when it pays $0 or its 835 says no payment was sent.
 * @param remit - The remittance.
 * @returns The deposit status and its details.
 */
export function getRemitDeposit(remit: PaymentReconciliation): RemitDeposit {
  const extension = remit.extension?.find((e) => e.url === REMIT_DEPOSIT_URL);
  const part = (url: string): Extension | undefined => extension?.extension?.find((e) => e.url === url);
  const status = part('status')?.valueCode as DepositStatusCode | undefined;
  if (status && DEPOSIT_STATUSES.some((s) => s.code === status)) {
    return {
      status,
      date: part('date')?.valueDate,
      reference: part('reference')?.valueString,
      note: part('note')?.valueString,
      source: part('source')?.valueString,
    };
  }
  const paid = (remit.paymentAmount?.value ?? 0) > 0 && getRemitPayment(remit).method !== 'Non-Payment';
  return { status: paid ? 'awaiting' : 'none' };
}

/**
 * Sets a remittance's deposit status, replacing any details from its last one.
 * @param remit - The remittance.
 * @param deposit - The new status and its details.
 * @returns The remittance with the new status.
 */
export function withRemitDeposit<T extends PaymentReconciliation>(remit: T, deposit: RemitDeposit): T {
  const parts: Extension[] = [{ url: 'status', valueCode: deposit.status }];
  if (deposit.date) {
    parts.push({ url: 'date', valueDate: deposit.date });
  }
  if (deposit.reference) {
    parts.push({ url: 'reference', valueString: deposit.reference });
  }
  if (deposit.note) {
    parts.push({ url: 'note', valueString: deposit.note });
  }
  if (deposit.source) {
    parts.push({ url: 'source', valueString: deposit.source });
  }
  return {
    ...remit,
    extension: [
      ...(remit.extension ?? []).filter((e) => e.url !== REMIT_DEPOSIT_URL),
      { url: REMIT_DEPOSIT_URL, extension: parts },
    ],
  };
}

/**
 * Whole days since a remittance was posted.
 * @param remit - The remittance.
 * @param now - The time to count to; now by default.
 * @returns The days, or undefined when the remittance has no posting date.
 */
export function getDaysSincePosted(remit: PaymentReconciliation, now = new Date()): number | undefined {
  const posted = remit.created ?? remit.meta?.lastUpdated;
  if (!posted) {
    return undefined;
  }
  // A date with no time is midnight UTC, so count from the start of that day in UTC, as today is.
  const start = Date.parse(posted.length === 10 ? `${posted}T00:00:00Z` : posted);
  if (Number.isNaN(start)) {
    return undefined;
  }
  return Math.max(0, Math.floor((now.getTime() - start) / 86_400_000));
}

/**
 * The line under the remit Details title that explains the deposit status: when and where a deposit landed, why
 * there's an issue, or how long a deposit has been awaited once that's more than a week.
 * @param remit - The remittance.
 * @returns The line, or undefined when there's nothing to add.
 */
export function describeRemitDeposit(remit: PaymentReconciliation): string | undefined {
  const deposit = getRemitDeposit(remit);
  if (deposit.status === 'deposited') {
    const parts = [
      deposit.date && `Deposited ${formatDate(deposit.date)}`,
      deposit.reference && `Ref ${deposit.reference}`,
      deposit.source && `From ${deposit.source}`,
    ];
    return parts.filter(Boolean).join(' · ') || undefined;
  }
  if (deposit.status === 'issue') {
    return [deposit.note, deposit.source && `From ${deposit.source}`].filter(Boolean).join(' · ') || undefined;
  }
  if (deposit.status === 'awaiting') {
    const days = getDaysSincePosted(remit);
    if (days !== undefined && days > AWAITING_DEPOSIT_DAYS) {
      return `Posted ${days} days ago with no deposit yet`;
    }
  }
  return undefined;
}

/**
 * Whether a deposit has been awaited for more than a week.
 * @param remit - The remittance.
 * @returns True when it's overdue.
 */
export function isDepositOverdue(remit: PaymentReconciliation): boolean {
  const days = getDaysSincePosted(remit);
  return getRemitDeposit(remit).status === 'awaiting' && days !== undefined && days > AWAITING_DEPOSIT_DAYS;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, WithId } from '@medplum/core';
import { createReference, formatDate } from '@medplum/core';
import type { Claim, Invoice, Money, Organization, Reference } from '@medplum/fhirtypes';

/** An invoice's identifier in this system holds the ID of the claim whose patient balance it bills, so it can be searched. */
export const CLAIM_INVOICE_SYSTEM = 'https://medplum.com/fhir/patient-balance-claim';

/** How long a patient has to pay an invoice, by default. */
export const INVOICE_DUE_DAYS = 30;

/** The Stripe payment that paid an invoice, recorded on it when Stripe reports the patient paid. */
export const STRIPE_PAYMENT_SYSTEM = 'https://stripe.com/payment_intent';
/** When the patient paid an invoice, as Stripe reported it. */
export const INVOICE_PAID_DATE_URL = 'https://medplum.com/fhir/StructureDefinition/invoice-paid-date';

export interface InvoicePayment {
  /** When the patient paid, if known. */
  readonly date?: string;
  /** Whether Stripe took the payment. */
  readonly stripe: boolean;
}

/**
 * How a paid invoice was paid.
 * @param invoice - The invoice.
 * @returns When and how the patient paid, or undefined when the invoice isn't paid.
 */
export function getInvoicePayment(invoice: Invoice): InvoicePayment | undefined {
  if (invoice.status !== 'balanced') {
    return undefined;
  }
  return {
    date: invoice.extension?.find((e) => e.url === INVOICE_PAID_DATE_URL)?.valueDateTime,
    stripe: !!invoice.identifier?.some((id) => id.system === STRIPE_PAYMENT_SYSTEM),
  };
}

/** What to call an invoice's status. */
export const INVOICE_STATUS: Record<Invoice['status'], { label: string; color: string }> = {
  draft: { label: 'Draft', color: 'gray' },
  issued: { label: 'Invoiced', color: 'blue' },
  balanced: { label: 'Paid', color: 'green' },
  cancelled: { label: 'Cancelled', color: 'gray' },
  'entered-in-error': { label: 'Voided', color: 'gray' },
};

export interface PatientInvoiceOptions {
  /** When the patient has to pay by, as YYYY-MM-DD. */
  readonly dueDate?: string;
  /** A note for the patient. */
  readonly note?: string;
  /** When the invoice is issued; now by default. */
  readonly issued?: Date;
}

/**
 * The due date a new invoice gets: INVOICE_DUE_DAYS after it's issued.
 * @param from - When it's issued; now by default.
 * @returns The date, as YYYY-MM-DD.
 */
export function getDefaultDueDate(from = new Date()): string {
  return new Date(from.getTime() + INVOICE_DUE_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/**
 * An invoice for the patient's share of a claim, issued to the patient.
 * @param claim - The claim.
 * @param amount - What the patient owes.
 * @param options - The due date, a note, and when it's issued.
 * @returns The invoice, ready to create.
 */
export function buildPatientInvoice(
  claim: WithId<Claim>,
  amount: number,
  options: PatientInvoiceOptions = {}
): Invoice {
  const issued = options.issued ?? new Date();
  const dueDate = options.dueDate ?? getDefaultDueDate(issued);
  const serviceDate = claim.billablePeriod?.start ?? claim.item?.[0]?.servicedDate;
  const money: Money = { value: amount, currency: 'USD' };
  return {
    resourceType: 'Invoice',
    status: 'issued',
    identifier: [{ system: CLAIM_INVOICE_SYSTEM, value: claim.id }],
    type: { text: 'Patient balance' },
    subject: claim.patient,
    recipient: claim.patient,
    date: issued.toISOString(),
    issuer: claim.provider?.reference?.startsWith('Organization/')
      ? (claim.provider as Reference<Organization>)
      : undefined,
    lineItem: [
      {
        sequence: 1,
        chargeItemCodeableConcept: {
          text: serviceDate
            ? `Patient responsibility for services on ${formatDate(serviceDate)}`
            : 'Patient responsibility',
        },
        priceComponent: [{ type: 'base', amount: money }],
      },
    ],
    totalNet: money,
    totalGross: money,
    paymentTerms: `Due ${formatDate(dueDate)}`,
    note: options.note?.trim() ? [{ text: options.note.trim() }] : undefined,
    extension: [
      { url: 'https://medplum.com/fhir/StructureDefinition/invoice-claim', valueReference: createReference(claim) },
    ],
  };
}

/**
 * The claim an invoice bills the patient balance of.
 * @param invoice - The invoice.
 * @returns The claim's ID, if the invoice is for one.
 */
export function getInvoiceClaimId(invoice: Invoice): string | undefined {
  return invoice.identifier?.find((id) => id.system === CLAIM_INVOICE_SYSTEM)?.value;
}

/**
 * The current invoices for claims' patient balances: for each claim, its newest one that isn't cancelled or voided.
 * @param medplum - The Medplum client.
 * @param claimIds - The claims.
 * @returns The invoice per claim ID, for claims that have one.
 */
export async function loadClaimInvoices(
  medplum: MedplumClient,
  claimIds: readonly string[]
): Promise<Record<string, WithId<Invoice>>> {
  const byClaim: Record<string, WithId<Invoice>> = {};
  for (let i = 0; i < claimIds.length; i += 50) {
    const identifier = claimIds
      .slice(i, i + 50)
      .map((id) => `${CLAIM_INVOICE_SYSTEM}|${id}`)
      .join(',');
    const found = await medplum.searchResources(
      'Invoice',
      { identifier, _sort: '-_lastUpdated', _count: '1000' },
      { cache: 'no-cache' }
    );
    for (const invoice of found) {
      const claimId = getInvoiceClaimId(invoice);
      if (claimId && !byClaim[claimId] && invoice.status !== 'cancelled' && invoice.status !== 'entered-in-error') {
        byClaim[claimId] = invoice;
      }
    }
  }
  return byClaim;
}

/**
 * Marks an invoice paid in full.
 * @param medplum - The Medplum client.
 * @param invoice - The invoice.
 * @returns The saved invoice.
 */
export function markInvoicePaid(medplum: MedplumClient, invoice: WithId<Invoice>): Promise<WithId<Invoice>> {
  return medplum.updateResource({ ...invoice, status: 'balanced' });
}

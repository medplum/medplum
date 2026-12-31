// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Claim } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { describe, expect, test } from 'vitest';
import {
  buildPatientInvoice,
  CLAIM_INVOICE_SYSTEM,
  getDefaultDueDate,
  getInvoiceClaimId,
  loadClaimInvoices,
  markInvoicePaid,
} from './claimInvoices';
import { getClaimQueue, getScannedQueueIds } from './claimQueues';

const claim: WithId<Claim> = {
  resourceType: 'Claim',
  id: 'claim-1',
  status: 'active',
  use: 'claim',
  created: '2026-10-01',
  type: { text: 'professional' },
  patient: { reference: 'Patient/p1', display: 'Homer Simpson' },
  provider: { reference: 'Organization/o1' },
  priority: { text: 'normal' },
  insurance: [],
  billablePeriod: { start: '2026-09-20' },
};

describe('buildPatientInvoice', () => {
  test('Bills the patient their share, due 30 days out by default', () => {
    const invoice = buildPatientInvoice(claim, 42.5, { issued: new Date('2026-10-01T12:00:00Z'), note: ' Thanks ' });
    expect(invoice).toMatchObject({
      status: 'issued',
      subject: claim.patient,
      recipient: claim.patient,
      issuer: claim.provider,
      totalGross: { value: 42.5, currency: 'USD' },
      paymentTerms: 'Due 10/31/2026',
      note: [{ text: 'Thanks' }],
    });
    expect(invoice.lineItem?.[0].chargeItemCodeableConcept?.text).toBe(
      'Patient responsibility for services on 9/20/2026'
    );
    expect(getInvoiceClaimId(invoice)).toBe('claim-1');
    expect(getDefaultDueDate(new Date('2026-10-01T12:00:00Z'))).toBe('2026-10-31');
  });

  test('Leaves out an issuer that is not an organization', () => {
    const invoice = buildPatientInvoice({ ...claim, provider: { reference: 'Practitioner/pr1' } }, 10);
    expect(invoice.issuer).toBeUndefined();
    expect(invoice.note).toBeUndefined();
  });
});

describe('loadClaimInvoices', () => {
  test("Finds each claim's current invoice, skipping cancelled ones", async () => {
    const medplum = new MockClient();
    await medplum.createResource({ ...buildPatientInvoice(claim, 10), status: 'cancelled' });
    const current = await medplum.createResource(buildPatientInvoice(claim, 20));
    const found = await loadClaimInvoices(medplum, ['claim-1', 'claim-2']);
    expect(Object.keys(found)).toEqual(['claim-1']);
    expect(found['claim-1'].id).toBe(current.id);
    expect(found['claim-1'].identifier?.[0].system).toBe(CLAIM_INVOICE_SYSTEM);

    expect((await markInvoicePaid(medplum, current)).status).toBe('balanced');
    expect((await loadClaimInvoices(medplum, ['claim-1']))['claim-1'].status).toBe('balanced');
  });
});

describe('getScannedQueueIds', () => {
  test('Lists only the claims with the queue’s issue', () => {
    const scan = {
      ids: ['a', 'b'],
      byClaim: {
        a: [{ code: 'patient-balance' as const, label: 'Patient owes', color: 'yellow', detail: '', amount: 5 }],
        b: [{ code: 'denied' as const, label: 'Denied', color: 'red', detail: '' }],
      },
    };
    expect(getScannedQueueIds(getClaimQueue('balance-remaining'), scan)).toEqual(['a']);
    expect(getScannedQueueIds(getClaimQueue('issues'), scan)).toEqual(['a', 'b']);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Claim, ClaimResponse } from '@medplum/fhirtypes';
import { describe, expect, test } from 'vitest';
import { CLAIM_ACTIONS } from './claimActions';

const submit = CLAIM_ACTIONS.find((a) => a.id === 'submit');
const claim = (status: Claim['status']): Claim => ({
  resourceType: 'Claim',
  status,
  use: 'claim',
  type: { coding: [{ code: 'professional' }] },
  created: '2026-11-17',
  patient: { reference: 'Patient/123' },
  provider: { reference: 'Practitioner/123' },
  priority: { coding: [{ code: 'normal' }] },
  insurance: [{ sequence: 1, focal: true, coverage: { reference: 'Coverage/1' } }],
});
const response = (outcome: ClaimResponse['outcome']): ClaimResponse =>
  ({ resourceType: 'ClaimResponse', status: 'active', outcome }) as ClaimResponse;

describe('Submit', () => {
  test('sends draft claims and resubmits rejected ones, but not others already sent', () => {
    expect(submit?.check(claim('draft'), [])).toBeUndefined();
    expect(submit?.check(claim('active'), [response('error')])).toBeUndefined();
    expect(submit?.check(claim('active'), [response('queued')])).toBe('Already submitted');
  });
});

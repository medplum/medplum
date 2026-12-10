// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ClaimResponse } from '@medplum/fhirtypes';
import type { JSX } from 'react';

export interface PriorAuthStatusProps {
  readonly claimResponse?: ClaimResponse;
}

// ClaimResponse.outcome is processing status, not a decision. "complete" never means approved.
const OUTCOME_LABELS: Record<string, string> = {
  queued: 'Queued',
  complete: 'Processing complete',
  error: 'Error',
  partial: 'Partial',
};

const UNAVAILABLE = 'Status unavailable';

export function PriorAuthStatus(props: PriorAuthStatusProps): JSX.Element {
  const { claimResponse } = props;
  const outcome = claimResponse?.outcome;
  const label = (outcome && OUTCOME_LABELS[outcome]) || UNAVAILABLE;
  const preAuthRef = claimResponse?.preAuthRef;
  const periodEnd = claimResponse?.preAuthPeriod?.end;

  return (
    <div data-testid="prior-auth-status">
      <span data-testid="prior-auth-label">{label}</span>
      {preAuthRef && <div data-testid="prior-auth-ref">Reference: {preAuthRef}</div>}
      {periodEnd && <div data-testid="prior-auth-period-end">Valid until: {periodEnd}</div>}
    </div>
  );
}

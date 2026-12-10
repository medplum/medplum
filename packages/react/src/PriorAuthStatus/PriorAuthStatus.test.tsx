// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ClaimResponse } from '@medplum/fhirtypes';
import { render, screen } from '../test-utils/render';
import { PriorAuthStatus } from './PriorAuthStatus';

function makeClaimResponse(overrides: Partial<ClaimResponse> = {}): ClaimResponse {
  return {
    resourceType: 'ClaimResponse',
    id: 'SYN-CR-1',
    status: 'active',
    type: { text: 'institutional' },
    use: 'preauthorization',
    patient: { reference: 'Patient/SYN-PT-1' },
    created: '2026-01-01',
    insurer: { reference: 'Organization/SYN-ORG-1' },
    outcome: 'queued',
    ...overrides,
  } as ClaimResponse;
}

describe('PriorAuthStatus', () => {
  test.each([
    ['queued', 'Queued'],
    ['complete', 'Processing complete'],
    ['error', 'Error'],
    ['partial', 'Partial'],
  ])('Outcome %s renders %s', (outcome, label) => {
    render(<PriorAuthStatus claimResponse={makeClaimResponse({ outcome: outcome as ClaimResponse['outcome'] })} />);
    expect(screen.getByTestId('prior-auth-label')).toHaveTextContent(label);
  });

  test('Complete is never shown as approved or denied', () => {
    render(<PriorAuthStatus claimResponse={makeClaimResponse({ outcome: 'complete' })} />);
    expect(screen.queryByText(/approved/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/denied/i)).not.toBeInTheDocument();
  });

  test('Missing outcome', () => {
    render(<PriorAuthStatus claimResponse={makeClaimResponse({ outcome: undefined })} />);
    expect(screen.getByText('Status unavailable')).toBeInTheDocument();
  });

  test('Missing claim response', () => {
    render(<PriorAuthStatus />);
    expect(screen.getByText('Status unavailable')).toBeInTheDocument();
  });

  test('Unrecognized outcome', () => {
    render(
      <PriorAuthStatus claimResponse={makeClaimResponse({ outcome: 'bogus' as unknown as ClaimResponse['outcome'] })} />
    );
    expect(screen.getByText('Status unavailable')).toBeInTheDocument();
  });

  test('Shows reference and period end when present', () => {
    render(
      <PriorAuthStatus
        claimResponse={makeClaimResponse({ preAuthRef: 'SYN-AUTH-001', preAuthPeriod: { end: '2026-12-31' } })}
      />
    );
    expect(screen.getByTestId('prior-auth-ref')).toHaveTextContent('SYN-AUTH-001');
    expect(screen.getByTestId('prior-auth-period-end')).toHaveTextContent('2026-12-31');
  });

  test('Does not invent a date or reference', () => {
    render(<PriorAuthStatus claimResponse={makeClaimResponse()} />);
    expect(screen.queryByTestId('prior-auth-ref')).not.toBeInTheDocument();
    expect(screen.queryByTestId('prior-auth-period-end')).not.toBeInTheDocument();
  });

  test('Renders no patient identifiers', () => {
    const { container } = render(<PriorAuthStatus claimResponse={makeClaimResponse({ preAuthRef: 'SYN-AUTH-001' })} />);
    expect(container.textContent).not.toContain('SYN-PT-1');
    expect(container.textContent).not.toContain('Patient/');
  });
});

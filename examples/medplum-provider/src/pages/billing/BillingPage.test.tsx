// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Notifications, notifications } from '@mantine/notifications';
import type { WithId } from '@medplum/core';
import type { Claim, ClaimResponse, PaymentReconciliation } from '@medplum/fhirtypes';
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { withRemitDeposit } from '../../components/billing/remitDeposit';
import { render } from '../../test-utils/render';
import { CANDID_CLAIM_STATUS_SYSTEM, SOURCE_CLAIM_STATUS_EXTENSION_URL, toLocalCalendarDate } from '../../utils/candid';
import { STEDI_CLAIM_IDENTIFIER_SYSTEM, STEDI_PAYMENTS_URL } from '../../utils/stedi';
import { BillingPage } from './BillingPage';

function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return toLocalCalendarDate(date);
}

function newClaim(overrides: Partial<Claim>): Claim {
  return {
    resourceType: 'Claim',
    status: 'active',
    use: 'claim',
    created: daysAgo(1),
    type: { coding: [{ code: 'professional' }] },
    priority: { coding: [{ code: 'normal' }] },
    insurance: [],
    provider: { reference: 'Practitioner/123' },
    patient: { reference: `Patient/${HomerSimpson.id}`, display: 'Homer Simpson' },
    total: { value: 125.5, currency: 'USD' },
    ...overrides,
  };
}

describe('BillingPage', () => {
  let medplum: MockClient;
  let claim: WithId<Claim>;

  beforeEach(async () => {
    medplum = new MockClient();
    notifications.clean();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    claim = await medplum.createResource(newClaim({}));
  });

  const setup = (url: string): { router: ReturnType<typeof createMemoryRouter> } => {
    const router = createMemoryRouter(
      [
        { path: '/Billing/*', element: <BillingPage /> },
        { path: '*', element: <div>Elsewhere</div> },
      ],
      { initialEntries: [url] }
    );
    render(
      <MedplumProvider medplum={medplum} navigate={router.navigate}>
        <Notifications />
        <RouterProvider router={router} />
      </MedplumProvider>
    );
    return { router };
  };

  const nav = (): HTMLElement => screen.getByRole('navigation', { name: 'Claim queues' });

  test('puts the tabs, configuration gear, and queues in one left column', async () => {
    setup('/Billing/Claims/all');

    expect(screen.getByRole('tab', { name: 'Claims' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('link', { name: 'Remits' })).toHaveAttribute('href', '/Billing/Remits');
    expect(screen.getByRole('link', { name: 'Configuration' })).toHaveAttribute('href', '/settings/billing');
    for (const group of ['Pre-Submission', 'Submitted to Payer', 'After Payment']) {
      expect(within(nav()).getByText(group)).toBeInTheDocument();
    }
    expect(within(nav()).queryByText('Aging')).not.toBeInTheDocument();
    expect(within(nav()).queryByRole('link', { name: /0–30 Days/ })).not.toBeInTheDocument();
    const allOpen = within(nav()).getByRole('link', { name: /All Open/ });
    expect(allOpen).toHaveAttribute('aria-current', 'page');
    await waitFor(() => expect(allOpen).toHaveTextContent('All Open Claims1'));
    expect(await screen.findByText('Homer Simpson')).toBeInTheDocument();
  });

  test.each(['/Billing', '/Billing/unknown', '/Billing/Claims/nope'])('defaults to All Open for %s', async (url) => {
    setup(url);

    expect(screen.getByRole('tab', { name: 'Claims' })).toHaveAttribute('aria-selected', 'true');
    expect(within(nav()).getByRole('link', { name: /All Open/ })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText('Homer Simpson')).toBeInTheDocument();
  });

  test('opens the new claim modal from the Claims tab only', async () => {
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/all');

    await user.click(screen.getByRole('button', { name: 'New claim' }));
    expect(await screen.findByRole('dialog', { name: 'New claim' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Encounter' })).toBeDisabled();
    await act(async () => router.navigate('/Billing/Remits'));
    expect(screen.queryByRole('button', { name: 'New claim' })).not.toBeInTheDocument();
  });

  test('aging cards pick a bucket under All Open', async () => {
    await medplum.createResource(newClaim({ created: daysAgo(45), total: { value: 80, currency: 'USD' } }));
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/all');

    const card = await screen.findByRole('button', { name: /31–60 Days/ });
    await waitFor(() => expect(card).toHaveTextContent('$80.00'));
    expect(card).toHaveTextContent('1 Claim');
    await user.click(card);
    expect(router.state.location.pathname).toBe('/Billing/Claims/aging-31-60');
    expect(within(nav()).getByRole('link', { name: /All Open/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: /31–60 Days/ })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /31–60 Days/ }));
    expect(router.state.location.pathname).toBe('/Billing/Claims/all');
  });

  test('hides the aging cards outside All Open and the aging queues', async () => {
    setup('/Billing/Claims/ready');

    // Ready to Submit has no header: Submit All is the table's primary action.
    expect(await screen.findByRole('button', { name: 'Submit All' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Ready to Submit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /0–30 Days/ })).not.toBeInTheDocument();
  });

  test('shows queues without searchable data as coming soon', async () => {
    setup('/Billing/Claims/denied');

    expect(await screen.findByText('Denied is coming soon')).toBeInTheDocument();
    expect(screen.getByText(/needs a search parameter for the payer status/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  test('submits every draft claim from Ready to Submit', async () => {
    const draft = await medplum.createResource(
      newClaim({ status: 'draft', insurance: [{ sequence: 1, focal: true, coverage: { reference: 'Coverage/1' } }] })
    );
    await medplum.createResource(
      newClaim({ status: 'draft', patient: { reference: 'Patient/2', display: 'Bart Simpson' } })
    );
    const post = vi.spyOn(medplum, 'post').mockResolvedValue({});
    const user = userEvent.setup();
    setup('/Billing/Claims/ready');

    await user.click(await screen.findByRole('button', { name: 'Submit All' }));
    const dialog = await screen.findByRole('dialog', { name: 'Submit All Ready Claims' });
    expect(await within(dialog).findByText('No coverage on the claim')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Submit 1 Claim' }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(String(post.mock.calls[0][0])).toContain(`Claim/${draft.id}/$candid-submit-claim`);
    expect(await within(dialog).findByText('Submit: 1 of 1 claim done.')).toBeInTheDocument();
  });

  test('opens a claim in a drawer over the list and closes it', async () => {
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/all');

    await user.click(await within(await screen.findByRole('table')).findByText('$125.50'));
    expect(router.state.location.pathname).toBe(`/Billing/Claims/all/${claim.id}`);
    const drawer = await screen.findByRole('dialog', { name: 'Claim' });
    expect(within(drawer).getByText('Overview')).toBeInTheDocument();
    const activeRows = screen.getAllByTestId('search-control-row').filter((row) => row.hasAttribute('data-active'));
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]).toHaveTextContent('$125.50');
    expect(screen.getByText('Submitted', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
    expect(screen.getByText('Submitted', { selector: '.mantine-Button-label' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'With the payer' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit claim' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(router.state.location.pathname).toBe('/Billing/Claims/all');
  });

  test('closes the claim drawer on a click on its overlay', async () => {
    const user = userEvent.setup();
    const { router } = setup(`/Billing/Claims/all/${claim.id}`);

    await screen.findByRole('dialog', { name: 'Claim' });
    await user.click(document.querySelector('.mantine-Drawer-overlay') as HTMLElement);
    await waitFor(() => expect(router.state.location.pathname).toBe('/Billing/Claims/all'));
  });

  test('adds a note to a claim', async () => {
    const user = userEvent.setup();
    setup(`/Billing/Claims/all/${claim.id}`);

    await user.click(await screen.findByText('Notes & Activity'));
    expect(screen.getByRole('button', { name: 'Start voice mode' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Note' })).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Add a note...'), 'Called Aetna, ref 4471');
    await user.click(screen.getByRole('button', { name: 'Add Note' }));
    expect(screen.getByText('Called Aetna, ref 4471')).toBeInTheDocument();
    expect(screen.getByText(/^Note from /)).toBeInTheDocument();
  });

  test('shows the payer status from the claim response', async () => {
    await medplum.createResource<ClaimResponse>({
      resourceType: 'ClaimResponse',
      status: 'active',
      type: { coding: [{ code: 'professional' }] },
      use: 'claim',
      patient: claim.patient,
      created: daysAgo(1),
      insurer: { display: 'Aetna' },
      outcome: 'complete',
      request: { reference: `Claim/${claim.id}` },
      disposition: 'CO-50: not medically necessary',
      extension: [
        {
          url: SOURCE_CLAIM_STATUS_EXTENSION_URL,
          valueCodeableConcept: { coding: [{ system: CANDID_CLAIM_STATUS_SYSTEM, code: 'finalized_denied' }] },
        },
      ],
    });
    setup(`/Billing/Claims/all/${claim.id}`);

    expect(await screen.findByRole('region', { name: 'Denied' })).toHaveTextContent('CO-50: not medically necessary');
    expect(screen.getByRole('button', { name: 'Appeal' })).toBeDisabled();
  });

  test('runs each action on the checked claims from its own menu item and dialog', async () => {
    const user = userEvent.setup();
    setup('/Billing/Claims/all');

    await user.click(await screen.findByLabelText(`Checkbox for ${claim.id}`));
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Bulk Apply' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Refresh Status' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('menuitem', { name: 'Write Off' }));
    const dialog = await screen.findByRole('dialog', { name: 'Write Off 1 Claim' });
    expect(within(dialog).getByRole('button', { name: 'Write Off 1 Claim' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    await user.click(screen.getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Set Follow-Up' }));
    expect(await screen.findByRole('dialog', { name: 'Set Follow-Up' })).toBeInTheDocument();
  });

  test('loads the claims table once, not on every render', async () => {
    const search = vi.spyOn(medplum, 'search');
    setup('/Billing/Claims/all');

    expect(await within(await screen.findByRole('table')).findByText('Submitted')).toBeInTheDocument();
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    const tableLoads = search.mock.calls.filter(
      ([type, query]) => type === 'Claim' && typeof query === 'string' && query.includes('_sort=-created')
    );
    expect(tableLoads).toHaveLength(1);
  });

  test('switches sections from anywhere on the pill tabs', async () => {
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/ready');

    await user.click(screen.getByRole('tab', { name: 'Remits' }));
    expect(router.state.location.pathname).toBe('/Billing/Remits');
    expect(screen.getByRole('navigation', { name: 'Remittance views' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Claims' }));
    expect(router.state.location.pathname).toBe('/Billing/Claims');
    expect(within(nav()).getByRole('link', { name: /All Open/ })).toHaveAttribute('aria-current', 'page');
  });

  test('loads the selected queue from its link', async () => {
    await medplum.createResource(newClaim({ status: 'draft', total: { value: 77, currency: 'USD' } }));
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/all');

    const table = await screen.findByRole('table');
    await waitFor(() => expect(table.querySelectorAll('tbody tr')).toHaveLength(2));
    await user.click(within(nav()).getByRole('link', { name: /Ready to Submit/ }));
    expect(router.state.location.pathname).toBe('/Billing/Claims/ready');
    await waitFor(() => expect(screen.getByRole('table').querySelectorAll('tbody tr')).toHaveLength(1));
    expect(within(screen.getByRole('table')).getByText('$77.00')).toBeInTheDocument();
  });

  test('lists every claim that needs attention under All Issues, with the reason', async () => {
    await medplum.createResource(
      newClaim({ status: 'draft', patient: { reference: 'Patient/2', display: 'Bart Simpson' } })
    );
    const denied = await medplum.createResource(
      newClaim({ patient: { reference: 'Patient/3', display: 'Lisa Simpson' } })
    );
    await medplum.createResource<ClaimResponse>({
      resourceType: 'ClaimResponse',
      status: 'active',
      type: { coding: [{ code: 'professional' }] },
      use: 'claim',
      patient: denied.patient,
      created: daysAgo(1),
      insurer: { display: 'Aetna' },
      outcome: 'complete',
      request: { reference: `Claim/${denied.id}` },
      extension: [
        {
          url: SOURCE_CLAIM_STATUS_EXTENSION_URL,
          valueCodeableConcept: { coding: [{ system: CANDID_CLAIM_STATUS_SYSTEM, code: 'denied' }] },
        },
      ],
    });
    const user = userEvent.setup();
    setup('/Billing/Claims/all');

    const links = within(nav()).getAllByRole('link');
    expect(links[0]).toHaveTextContent('All Open');
    expect(links[1]).toHaveTextContent('All Issues');
    await waitFor(() => expect(links[1]).toHaveTextContent('All Issues2'));
    await user.click(links[1]);

    const table = await screen.findByRole('table');
    await waitFor(() => expect(table.querySelectorAll('tbody tr')).toHaveLength(2));
    expect(within(table).queryByText('Homer Simpson')).not.toBeInTheDocument();
    const bart = within(table).getByText('Bart Simpson').closest('tr') as HTMLElement;
    expect(within(bart).getByText('No diagnoses')).toBeInTheDocument();
    expect(within(bart).getByText('No coverage')).toBeInTheDocument();
    expect(within(bart).getByText('Needs fixing')).toBeInTheDocument();
    expect(within(bart).queryByText('Ready')).not.toBeInTheDocument();
    const lisa = within(table).getByText('Lisa Simpson').closest('tr') as HTMLElement;
    expect(within(lisa).getAllByText('Denied')).toHaveLength(2);

    await user.click(within(bart).getByText('$125.50'));
    expect(await screen.findByRole('region', { name: 'Needs fixing' })).toHaveTextContent(/Add at least one diagnosis/);
  });

  describe('Remits', () => {
    let remit: WithId<PaymentReconciliation>;

    beforeEach(async () => {
      remit = await medplum.createResource<PaymentReconciliation>({
        resourceType: 'PaymentReconciliation',
        status: 'active',
        created: daysAgo(2),
        paymentDate: daysAgo(2),
        outcome: 'partial',
        paymentIssuer: { display: 'Aetna' },
        paymentIdentifier: { value: 'EFT 1AET928451' },
        paymentAmount: { value: 1240.18, currency: 'USD' },
        detail: [
          {
            type: { coding: [{ code: 'payment' }] },
            request: { reference: `Claim/${claim.id}`, display: 'Homer Simpson' },
            amount: { value: 1282.18, currency: 'USD' },
          },
          {
            type: { coding: [{ code: 'adjustment', display: 'Overpayment recovery' }] },
            identifier: { value: '2026-0812-4471' },
            amount: { value: -42, currency: 'USD' },
          },
        ],
      });
      await medplum.createResource<PaymentReconciliation>({
        resourceType: 'PaymentReconciliation',
        status: 'active',
        created: daysAgo(3),
        paymentDate: daysAgo(3),
        outcome: 'error',
        disposition: 'Duplicate of the Aetna remit posted Oct 6',
        paymentIssuer: { display: 'Cigna' },
        paymentAmount: { value: 50, currency: 'USD' },
      });
    });

    test('lists remittances with their posting status', async () => {
      setup('/Billing/Remits');

      const remitNav = screen.getByRole('navigation', { name: 'Remittance views' });
      expect(within(remitNav).getByText('Posting')).toBeInTheDocument();
      expect(within(remitNav).getByText('Deposit')).toBeInTheDocument();
      expect(within(remitNav).getByRole('link', { name: /All Open Remittances/ })).toHaveAttribute(
        'aria-current',
        'page'
      );
      expect(await screen.findByText(/EFT 1AET928451/)).toBeInTheDocument();
      expect(screen.getByText('Partially posted', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
      expect(screen.getByText('Posting error', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
    });

    test('keeps voided remittances out of Posted', async () => {
      await medplum.createResource<PaymentReconciliation>({
        resourceType: 'PaymentReconciliation',
        status: 'cancelled',
        created: daysAgo(20),
        paymentDate: daysAgo(20),
        outcome: 'complete',
        paymentIssuer: { display: 'UnitedHealthcare' },
        paymentIdentifier: { value: 'EFT 1UHC329014' },
        paymentAmount: { value: 186.15, currency: 'USD' },
      });
      await medplum.createResource<PaymentReconciliation>({
        resourceType: 'PaymentReconciliation',
        status: 'active',
        created: daysAgo(9),
        paymentDate: daysAgo(9),
        outcome: 'complete',
        paymentIssuer: { display: 'Aetna' },
        paymentIdentifier: { value: 'EFT 1AET000001' },
        paymentAmount: { value: 300, currency: 'USD' },
      });
      setup('/Billing/Remits/posted');

      expect(await screen.findByText(/EFT 1AET000001/)).toBeInTheDocument();
      expect(screen.queryByText(/EFT 1UHC329014/)).not.toBeInTheDocument();
    });

    test('shows a remittance without a posting outcome as Not posted, under its own view', async () => {
      await medplum.createResource<PaymentReconciliation>({
        resourceType: 'PaymentReconciliation',
        status: 'active',
        created: daysAgo(1),
        paymentDate: daysAgo(1),
        paymentIssuer: { display: 'Humana' },
        paymentIdentifier: { value: 'EFT 1HUM555001' },
        paymentAmount: { value: 75, currency: 'USD' },
      });
      setup('/Billing/Remits/not-posted');

      expect(await screen.findByText(/EFT 1HUM555001/)).toBeInTheDocument();
      expect(screen.getByText('Not posted', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
      expect(screen.queryByText(/EFT 1AET928451/)).not.toBeInTheDocument();
    });

    test('lists remits that need someone under All Issues, with what needs doing', async () => {
      setup('/Billing/Remits/all-issues');

      const table = await screen.findByRole('table');
      expect(within(table).getByRole('columnheader', { name: /Issues/ })).toBeInTheDocument();
      expect(
        await within(table).findAllByText('Partially posted', { selector: '.mantine-Badge-label' })
      ).not.toHaveLength(0);
      const remitNav = screen.getByRole('navigation', { name: 'Remittance views' });
      expect(within(remitNav).getByRole('link', { name: /All Issues/ })).toBeInTheDocument();
    });

    test('lists remits by deposit status, with Posting and Deposit columns', async () => {
      await medplum.createResource<PaymentReconciliation>(
        withRemitDeposit(
          {
            resourceType: 'PaymentReconciliation',
            status: 'active',
            outcome: 'complete',
            created: daysAgo(2),
            paymentDate: daysAgo(2),
            paymentIssuer: { display: 'Cigna' },
            paymentIdentifier: { value: 'EFT 1CIG777001' },
            paymentAmount: { value: 120, currency: 'USD' },
          },
          { status: 'deposited', date: daysAgo(1), source: 'Stedi' }
        )
      );
      setup('/Billing/Remits/deposited');

      expect(await screen.findByText(/EFT 1CIG777001/)).toBeInTheDocument();
      expect(screen.queryByText(/EFT 1AET928451/)).not.toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: /Posting/ })).toBeInTheDocument();
      expect(screen.getByText('Deposited', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
      const remitNav = screen.getByRole('navigation', { name: 'Remittance views' });
      await waitFor(() => expect(within(remitNav).getByRole('link', { name: /Deposited/ })).toHaveTextContent('1'));
    });

    test('shows unmatched lines as callouts under Partially posted', async () => {
      setup('/Billing/Remits/partial');

      expect(
        await screen.findByText("-$42.00 overpayment recovery (2026-0812-4471) didn't match a claim.")
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Post as adjustment' })).toBeDisabled();
      expect(screen.queryByText('Cigna')).not.toBeInTheDocument();
    });

    test('shows the reason under Posting error', async () => {
      setup('/Billing/Remits/error');

      expect(await screen.findByText('Duplicate of the Aetna remit posted Oct 6')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    });

    test('opens a remittance in a drawer and follows a line to its claim', async () => {
      const user = userEvent.setup();
      const { router } = setup(`/Billing/Remits/all/${remit.id}`);

      const drawer = await screen.findByRole('dialog', { name: 'Remittance' });
      expect((await within(drawer).findAllByText('Aetna', { selector: 'p' }))[0]).toBeInTheDocument();
      expect(within(drawer).getByText('Unmatched', { selector: '.mantine-Badge-label' })).toBeInTheDocument();
      // The claims it paid are a search of those claims, and clicking one opens it.
      const claims = within(drawer).getByRole('region', { name: 'Payments & Adjustments' });
      await user.click(await within(claims).findByText('$1,282.18'));
      expect(router.state.location.pathname).toBe(`/Billing/Claims/all/${claim.id}`);
    });

    test('has Overview and Notes & Activity tabs, with notes in the timeline', async () => {
      const user = userEvent.setup();
      setup(`/Billing/Remits/all/${remit.id}`);

      expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
      await user.click(screen.getByRole('tab', { name: 'Notes & Activity' }));
      expect(await screen.findByText('Remit received')).toBeInTheDocument();
      expect(screen.queryByText('Details')).not.toBeInTheDocument();

      await user.type(screen.getByRole('textbox'), 'Called the payer{Enter}');
      expect(await screen.findByText('Called the payer')).toBeInTheDocument();
    });

    test('links to where its claims were submitted', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      await medplum.createResource<ClaimResponse>({
        resourceType: 'ClaimResponse',
        status: 'active',
        use: 'claim',
        type: { text: 'professional' },
        outcome: 'queued',
        created: daysAgo(5),
        insurer: { display: 'Aetna' },
        patient: claim.patient,
        request: { reference: `Claim/${claim.id}` },
        identifier: [{ system: STEDI_CLAIM_IDENTIFIER_SYSTEM, value: 'stedi-1' }],
      });
      const user = userEvent.setup();
      setup(`/Billing/Remits/all/${remit.id}`);

      await user.click(await screen.findByRole('button', { name: 'Open in Stedi' }));
      expect(open).toHaveBeenCalledWith(STEDI_PAYMENTS_URL, '_blank', 'noopener,noreferrer');
      open.mockRestore();
    });

    test('closes the remittance drawer back to the view it was opened from', async () => {
      const user = userEvent.setup();
      const { router } = setup(`/Billing/Remits/partial/${remit.id}`);

      const drawer = await screen.findByRole('dialog', { name: 'Remittance' });
      expect((await within(drawer).findAllByText('Aetna', { selector: 'p' }))[0]).toBeInTheDocument();
      await user.click(within(drawer).getByRole('button', { name: 'Close' }));
      expect(router.state.location.pathname).toBe('/Billing/Remits/partial');
    });
  });

  test('sends the configuration gear and old settings links to the app settings', async () => {
    const user = userEvent.setup();
    const { router } = setup('/Billing/Claims/all');

    await user.click(screen.getByRole('link', { name: 'Configuration' }));
    expect(router.state.location.pathname).toBe('/settings/billing');

    await act(async () => {
      await router.navigate('/Billing/Settings/ChargeItems');
    });
    expect(router.state.location.pathname).toBe('/settings/billing');
  });

  test("doesn't offer Submit on claims already sent to the payer", async () => {
    const user = userEvent.setup();
    setup('/Billing/Claims/awaiting-payer');

    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Set Follow-Up' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Submit' })).not.toBeInTheDocument();
  });

  test('offers Submit on rejected claims, to resubmit them', async () => {
    const user = userEvent.setup();
    setup('/Billing/Claims/rejected');

    await user.click(await screen.findByRole('button', { name: 'Actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Submit' })).toBeInTheDocument();
  });
});

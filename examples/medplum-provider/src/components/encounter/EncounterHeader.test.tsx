// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Encounter, Practitioner } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render } from '../../test-utils/render';
import { ChartNoteStatus } from '../../types/encounter';
import { EncounterHeader, EncounterTitle } from './EncounterHeader';

const mockEncounter: WithId<Encounter> = {
  resourceType: 'Encounter',
  id: 'encounter-123',
  status: 'in-progress',
  class: { code: 'AMB', system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode' },
  period: {
    start: '2024-01-01T10:00:00Z',
  },
  subject: { reference: 'Patient/patient-123' },
};

const mockPractitioner: Practitioner = {
  resourceType: 'Practitioner',
  id: 'practitioner-123',
  name: [{ given: ['Dr.'], family: 'Test' }],
};

describe('EncounterHeader', () => {
  let medplum: MockClient;

  beforeEach(async () => {
    medplum = new MockClient();
  });

  const setup = (props: Partial<Parameters<typeof EncounterHeader>[0]> = {}): ReturnType<typeof render> => {
    return render(
      <MemoryRouter>
        <MedplumProvider medplum={medplum}>
          <EncounterHeader encounter={mockEncounter} {...props} />
        </MedplumProvider>
      </MemoryRouter>
    );
  };

  test('leaves the title to the first tab, so the tabs sit right under the bar', () => {
    setup();

    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Notes & Tasks' })).toBeInTheDocument();
  });

  test('EncounterTitle shows the visit name, date and practitioner', () => {
    render(<EncounterTitle encounter={mockEncounter} practitioner={mockPractitioner} />);

    expect(screen.getByRole('heading', { name: 'Visit' })).toBeInTheDocument();
    expect(screen.getByText(/Dr\. Test/)).toBeInTheDocument();
  });

  test('EncounterTitle leaves out a missing date, and falls back to an unknown provider', () => {
    render(<EncounterTitle encounter={{ ...mockEncounter, period: undefined }} />);

    expect(screen.getByText('Unknown Provider')).toBeInTheDocument();
  });

  test('displays status button', () => {
    setup();

    expect(screen.getByText('In Progress')).toBeInTheDocument();
  });

  test('shows status menu for active encounters', async () => {
    const user = userEvent.setup();
    setup();

    const statusButton = screen.getByText('In Progress');
    await user.click(statusButton);

    await waitFor(() => {
      expect(screen.getByText('Finished')).toBeInTheDocument();
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
    });
  });

  test('calls onStatusChange when status is changed', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ onStatusChange });

    const statusButton = screen.getByText('In Progress');
    await user.click(statusButton);

    await waitFor(() => {
      expect(screen.getByText('Finished')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Finished'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('finished');
    });
  });

  test('shows confirmation modal when cancelling encounter', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ onStatusChange });

    const statusButton = screen.getByText('In Progress');
    await user.click(statusButton);

    await waitFor(() => {
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Cancelled'));

    await waitFor(() => {
      expect(screen.getByText('Are you sure you want to cancel this encounter?')).toBeInTheDocument();
    });
  });

  test('confirms cancellation when user clicks yes', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ onStatusChange });

    const statusButton = screen.getByText('In Progress');
    await user.click(statusButton);

    await waitFor(() => {
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Cancelled'));

    await waitFor(() => {
      expect(screen.getByText('Yes, cancel it')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Yes, cancel it'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('cancelled');
    });
  });

  test('cancels cancellation when user clicks no', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ onStatusChange });

    const statusButton = screen.getByText('In Progress');
    await user.click(statusButton);

    await waitFor(() => {
      expect(screen.getByText('Cancelled')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Cancelled'));

    await waitFor(() => {
      expect(screen.getByText('No, keep it')).toBeInTheDocument();
    });

    await user.click(screen.getByText('No, keep it'));

    await waitFor(() => {
      expect(screen.queryByText('Are you sure you want to cancel this encounter?')).not.toBeInTheDocument();
    });

    expect(onStatusChange).not.toHaveBeenCalled();
  });

  test('calls onTabChange when tab is changed', async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    setup({ onTabChange });

    const detailsTab = screen.getByText('Billing & Details');
    await user.click(detailsTab);

    await waitFor(() => {
      expect(onTabChange).toHaveBeenCalledWith('billing');
    });
  });

  test('shows sign button for finished unsigned encounters', () => {
    const finishedEncounter: Encounter = {
      ...mockEncounter,
      status: 'finished',
    };
    const { container } = setup({ encounter: finishedEncounter, chartNoteStatus: ChartNoteStatus.Unsigned });

    const signButtons = container.querySelectorAll('button');
    expect(signButtons.length).toBeGreaterThan(0);
  });

  test('opens sign dialog when sign button is clicked', async () => {
    const user = userEvent.setup();
    const finishedEncounter: Encounter = {
      ...mockEncounter,
      status: 'finished',
    };
    setup({ encounter: finishedEncounter, chartNoteStatus: ChartNoteStatus.Unsigned });

    const signButtons = screen.getAllByRole('button');
    const signButton = signButtons.find((btn) => (btn.getAttribute('aria-label') ?? '').startsWith('Sign'));
    if (signButton) {
      await user.click(signButton);
    }

    await waitFor(() => {
      expect(screen.getByText('Signing As')).toBeInTheDocument();
    });
  });

  test('calls onSign when signing', async () => {
    const user = userEvent.setup();
    const onSign = vi.fn();
    const finishedEncounter: Encounter = {
      ...mockEncounter,
      status: 'finished',
    };
    setup({ encounter: finishedEncounter, chartNoteStatus: ChartNoteStatus.Unsigned, onSign });

    const signButtons = screen.getAllByRole('button');
    const signButton = signButtons.find((btn) => (btn.getAttribute('aria-label') ?? '').startsWith('Sign'));
    if (signButton) {
      await user.click(signButton);
    }

    await waitFor(() => {
      expect(screen.getByText('Just Sign')).toBeInTheDocument();
    });

    await user.click(screen.getByText('Just Sign'));

    await waitFor(() => {
      expect(onSign).toHaveBeenCalled();
    });
  });

  test('does not show sign button for cancelled encounters', () => {
    const cancelledEncounter: Encounter = {
      ...mockEncounter,
      status: 'cancelled',
    };
    setup({ encounter: cancelledEncounter });

    const signButtons = screen.queryAllByRole('button');
    const hasSignIcon = signButtons.some((btn) => btn.querySelector('svg[data-icon="lock"]'));
    expect(hasSignIcon).toBe(false);
  });

  test('displays correct status for finished encounters', () => {
    setup({ encounter: { ...mockEncounter, status: 'finished' } });
    expect(screen.getByText('Finished')).toBeInTheDocument();
  });

  test('displays correct status for cancelled encounters', () => {
    setup({ encounter: { ...mockEncounter, status: 'cancelled' } });
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
  });

  const openStatusMenu = async (
    user: ReturnType<typeof userEvent.setup>,
    buttonText: string,
    itemText: string
  ): Promise<void> => {
    await user.click(screen.getByText(buttonText));
    await waitFor(() => {
      expect(screen.getByText(itemText)).toBeInTheDocument();
    });
  };

  test('shows all transitions for planned encounters and moves to arrived', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'planned' }, onStatusChange });

    await openStatusMenu(user, 'Planned', 'Arrived');

    expect(screen.getByText('Arrived')).toBeInTheDocument();
    expect(screen.getByText('In Progress')).toBeInTheDocument();
    expect(screen.getByText('Finished')).toBeInTheDocument();
    expect(screen.getByText('Cancelled')).toBeInTheDocument();

    await user.click(screen.getByText('Arrived'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('arrived');
    });
  });

  test('moves planned encounter to in-progress', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'planned' }, onStatusChange });

    await openStatusMenu(user, 'Planned', 'In Progress');
    await user.click(screen.getByText('In Progress'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('in-progress');
    });
  });

  test('moves planned encounter to finished', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'planned' }, onStatusChange });

    await openStatusMenu(user, 'Planned', 'Finished');
    await user.click(screen.getByText('Finished'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('finished');
    });
  });

  test('asks for confirmation when cancelling a planned encounter', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'planned' }, onStatusChange });

    await openStatusMenu(user, 'Planned', 'Cancelled');
    await user.click(screen.getByText('Cancelled'));

    await waitFor(() => {
      expect(screen.getByText('Are you sure you want to cancel this encounter?')).toBeInTheDocument();
    });
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  test('moves arrived encounter to in-progress', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'arrived' }, onStatusChange });

    await openStatusMenu(user, 'Arrived', 'In Progress');
    await user.click(screen.getByText('In Progress'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('in-progress');
    });
  });

  test('moves arrived encounter to finished', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'arrived' }, onStatusChange });

    await openStatusMenu(user, 'Arrived', 'In Progress');
    await user.click(screen.getByText('Finished'));

    await waitFor(() => {
      expect(onStatusChange).toHaveBeenCalledWith('finished');
    });
  });

  test('asks for confirmation when cancelling an arrived encounter', async () => {
    const user = userEvent.setup();
    const onStatusChange = vi.fn();
    setup({ encounter: { ...mockEncounter, status: 'arrived' }, onStatusChange });

    await openStatusMenu(user, 'Arrived', 'Cancelled');
    await user.click(screen.getByText('Cancelled'));

    await waitFor(() => {
      expect(screen.getByText('Are you sure you want to cancel this encounter?')).toBeInTheDocument();
    });
    expect(onStatusChange).not.toHaveBeenCalled();
  });

  test('renders empty menu and gray status for unsupported statuses', async () => {
    const user = userEvent.setup();
    setup({ encounter: { ...mockEncounter, status: 'triaged' } });

    const statusButton = screen.getByRole('button', { name: 'Triaged' });
    await user.click(statusButton);

    await waitFor(() => {
      expect(statusButton).toHaveAttribute('aria-expanded', 'true');
    });
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  test('opens sign dialog for finished signed encounters', async () => {
    const user = userEvent.setup();
    setup({ encounter: { ...mockEncounter, status: 'finished' }, chartNoteStatus: ChartNoteStatus.Signed });

    const signButtons = screen.getAllByRole('button');
    const signButton = signButtons.find((btn) => (btn.getAttribute('aria-label') ?? '').startsWith('Sign'));
    expect(signButton).toBeDefined();
    await user.click(signButton as HTMLElement);

    await waitFor(() => {
      expect(screen.getByText('Signing As')).toBeInTheDocument();
    });
  });

  test('does not open sign dialog when chart note is signed and locked', async () => {
    const user = userEvent.setup();
    setup({ encounter: { ...mockEncounter, status: 'finished' }, chartNoteStatus: ChartNoteStatus.SignedAndLocked });

    const signButtons = screen.getAllByRole('button');
    const signButton = signButtons.find((btn) => (btn.getAttribute('aria-label') ?? '').startsWith('Sign'));
    expect(signButton).toBeDefined();
    await user.click(signButton as HTMLElement);

    expect(screen.queryByText('Signing As')).not.toBeInTheDocument();
  });

  test('opens insurance eligibility modal', async () => {
    const user = userEvent.setup();
    setup();

    await user.click(screen.getByRole('button', { name: /Insurance Eligibility/ }));

    await waitFor(() => {
      expect(screen.getByText('Insurance')).toBeInTheDocument();
    });
  });

  test('shadows the tabs only once they scroll under the bar', () => {
    setup();
    // The bar, the sentinel, then the sticky tabs wrapper.
    const tabs = screen.getByRole('tablist').parentElement?.parentElement as HTMLElement;
    const sentinel = tabs.previousElementSibling as HTMLElement;
    const bar = sentinel.previousElementSibling as HTMLElement;
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Insurance Eligibility' }));
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ bottom: 57 } as DOMRect);
    const sentinelRect = vi.spyOn(sentinel, 'getBoundingClientRect').mockReturnValue({ top: 200 } as DOMRect);

    act(() => {
      fireEvent.scroll(document);
    });
    expect(tabs).not.toHaveAttribute('data-stuck');

    sentinelRect.mockReturnValue({ top: 20 } as DOMRect);
    act(() => {
      fireEvent.scroll(document);
    });
    expect(tabs).toHaveAttribute('data-stuck');
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { MemoryRouter } from 'react-router';
import { AppRoutes } from '../AppRoutes';
import { act, fireEvent, render, screen } from '../test-utils/render';

const medplum = new MockClient();

async function setup(url: string): Promise<void> {
  await act(async () => {
    render(
      <MedplumProvider medplum={medplum}>
        <MemoryRouter initialEntries={[url]} initialIndex={0}>
          <AppRoutes />
        </MemoryRouter>
      </MedplumProvider>
    );
  });
}

describe('CreateClientPage', () => {
  beforeAll(() => {
    medplum.setActiveLoginOverride({
      accessToken: '123',
      refreshToken: '456',
      profile: {
        reference: 'Practitioner/124',
      },
      project: {
        reference: 'Project/123',
      },
    });
  });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(async () => {
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    vi.useRealTimers();
  });

  test('Renders', async () => {
    await setup('/admin/clients/new');
    expect(await screen.findByText('Create Client')).toBeInTheDocument();
  });

  test('Submit success', async () => {
    await setup('/admin/clients/new');
    expect(await screen.findByText('Create Client')).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Name'), {
        target: { value: 'Test Client' },
      });
      fireEvent.change(screen.getByLabelText('Description'), {
        target: { value: 'Test Description' },
      });
      fireEvent.change(screen.getByLabelText('Redirect URI'), {
        target: { value: 'https://example.com/' },
      });
    });

    const postSpy = vi
      .spyOn(medplum, 'post')
      .mockResolvedValueOnce({ resourceType: 'ClientApplication', id: 'new-client', secret: 'shown-once' });
    await act(async () => {
      fireEvent.click(screen.getByText('Create Client'));
    });

    expect(screen.getByText('Client created')).toBeInTheDocument();
    expect(screen.getByLabelText('Client ID')).toHaveValue('new-client');
    expect(screen.getByLabelText('Client secret')).toHaveValue('shown-once');
    postSpy.mockRestore();
  });

  test('Submit with access policy', async () => {
    await setup('/admin/clients/new');
    expect(await screen.findByText('Create Client')).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Name'), {
        target: { value: 'Test Client' },
      });
      fireEvent.change(screen.getByLabelText('Description'), {
        target: { value: 'Test Description' },
      });
      fireEvent.change(screen.getByLabelText('Redirect URI'), {
        target: { value: 'https://example.com/' },
      });
    });

    const input = screen.getByPlaceholderText('Access Policy');

    // Enter "Example Access Policy"
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Example Access Policy' } });
    });

    // Wait for the drop down
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // Press the down arrow
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowDown', code: 'ArrowDown' });
    });

    // Press "Enter"
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Create Client'));
    });

    expect(screen.getByText('Client created')).toBeInTheDocument();
  });
});

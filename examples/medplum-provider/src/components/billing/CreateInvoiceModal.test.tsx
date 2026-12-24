// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Notifications } from '@mantine/notifications';
import type { WithId } from '@medplum/core';
import type { Claim, Resource } from '@medplum/fhirtypes';
import { HomerSimpson, MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { render, screen, userEvent, waitFor } from '../../test-utils/render';
import { CreateInvoiceModal } from './CreateInvoiceModal';

describe('CreateInvoiceModal', () => {
  test('reports the invoices made before one fails, so a retry skips them', async () => {
    const medplum = new MockClient();
    const claims: WithId<Claim>[] = [];
    for (const id of ['claim-1', 'claim-2']) {
      claims.push(
        await medplum.createResource<Claim>({
          resourceType: 'Claim',
          status: 'active',
          use: 'claim',
          type: { coding: [{ code: 'professional' }] },
          created: '2026-10-01',
          patient: { reference: `Patient/${HomerSimpson.id}` },
          provider: { display: 'Dr. Test' },
          priority: { coding: [{ code: 'normal' }] },
          insurance: [],
          identifier: [{ value: id }],
        })
      );
    }

    const create = medplum.createResource.bind(medplum);
    let invoices = 0;
    vi.spyOn(medplum, 'createResource').mockImplementation(async (resource: Resource) => {
      if (resource.resourceType === 'Invoice' && ++invoices === 2) {
        throw new Error('Server unavailable');
      }
      return create(resource as never);
    });
    const onCreated = vi.fn();

    render(
      <MemoryRouter>
        <MedplumProvider medplum={medplum}>
          <Notifications />
          <CreateInvoiceModal
            targets={claims.map((claim) => ({ claim, amount: 25 }))}
            onClose={vi.fn()}
            onCreated={onCreated}
          />
        </MedplumProvider>
      </MemoryRouter>
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Create 2 Invoices' }));

    expect(await screen.findByText('Server unavailable')).toBeInTheDocument();
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onCreated.mock.calls[0][0]).toHaveLength(1);
  });
});

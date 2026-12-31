// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ClientApplication } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { act, fireEvent, renderAppRoutes, screen } from '../test-utils/render';

const medplum = new MockClient();

describe('ClientSecretPage', () => {
  test('Resets and shows the new secret once', async () => {
    const client = await medplum.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      name: 'Test Client',
      secretHash: 'v1:old',
    });
    const postSpy = vi.spyOn(medplum, 'post').mockResolvedValueOnce({ ...client, secret: 'new-secret' });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Reset secret' }));
    });
    expect(screen.getByText(/The current secret stops working immediately/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Reset secret' }).at(-1) as HTMLElement);
    });

    expect(String(postSpy.mock.calls[0][0])).toContain(`ClientApplication/${client.id}/$rotate-secret`);
    expect(postSpy.mock.calls[0][1]).toMatchObject({ parameter: [{ name: 'reset', valueBoolean: true }] });
    expect(screen.getByLabelText('New client secret')).toHaveValue('new-secret');
    expect(screen.queryByRole('button', { name: 'Reset secret' })).not.toBeInTheDocument();
    postSpy.mockRestore();
  });

  test('Client without a secret', async () => {
    const client = await medplum.createResource<ClientApplication>({ resourceType: 'ClientApplication' });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    expect(await screen.findByText(/This client has no secret/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate secret' })).toBeInTheDocument();
  });
});

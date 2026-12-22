// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ClientApplication } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { act, fireEvent, renderAppRoutes, screen } from '../test-utils/render';

const medplum = new MockClient();

describe('ClientSecretPage', () => {
  test('Rotates and shows the new secret once', async () => {
    const client = await medplum.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      name: 'Test Client',
      secretHash: 'v1:old',
    });
    const postSpy = vi.spyOn(medplum, 'post').mockResolvedValueOnce({
      ...client,
      secret: 'new-secret',
      retiringSecretHash: 'v1:old',
      retiringSecretExpires: '2030-01-01T00:00:00.000Z',
    });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    expect(await screen.findByText('Client secret')).toBeInTheDocument();
    expect(screen.queryByText(/revokes the previous secret/)).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Rotate secret' }).at(-1) as HTMLElement);
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(String(postSpy.mock.calls[0][0])).toContain(`ClientApplication/${client.id}/$rotate-secret`);
    expect(screen.getByLabelText('New client secret')).toHaveValue('new-secret');
    expect(screen.getByText(/The previous secret keeps working until/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rotate secret' })).not.toBeInTheDocument();
    postSpy.mockRestore();
  });

  test('Warns and forces when the retiring secret still works', async () => {
    const client = await medplum.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secretHash: 'v1:new',
      retiringSecretHash: 'v1:old',
      retiringSecretExpires: '2099-01-01T00:00:00.000Z',
    });
    const postSpy = vi.spyOn(medplum, 'post').mockResolvedValueOnce({ ...client, secret: 'newer-secret' });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    expect(await screen.findByText('Rotating again revokes the previous secret')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Rotate secret' }).at(-1) as HTMLElement);
    });

    expect(postSpy.mock.calls[0][1]).toMatchObject({ parameter: [{ name: 'force', valueBoolean: true }] });
    postSpy.mockRestore();
  });

  test('Expired retiring secret and missing secret', async () => {
    const client = await medplum.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      retiringSecretHash: 'v1:old',
      retiringSecretExpires: '2000-01-01T00:00:00.000Z',
    });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    expect(await screen.findByText(/This client has no secret/)).toBeInTheDocument();
    expect(screen.queryByText(/revokes the previous secret/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate secret' })).toBeInTheDocument();
  });

  test('Revokes the previous secret', async () => {
    const client = await medplum.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      secretHash: 'v1:new',
      retiringSecretHash: 'v1:old',
      retiringSecretExpires: '2099-01-01T00:00:00.000Z',
    });
    const postSpy = vi.spyOn(medplum, 'post').mockResolvedValueOnce({ ...client, retiringSecretHash: undefined });

    await act(async () => {
      renderAppRoutes(medplum, `/ClientApplication/${client.id}/secret`);
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Revoke previous secret' }));
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Revoke previous secret' }).at(-1) as HTMLElement);
    });

    expect(postSpy.mock.calls[0][1]).toMatchObject({ parameter: [{ name: 'revokeRetiring', valueBoolean: true }] });
    expect(screen.queryByText(/revokes the previous secret/)).not.toBeInTheDocument();
    postSpy.mockRestore();
  });
});

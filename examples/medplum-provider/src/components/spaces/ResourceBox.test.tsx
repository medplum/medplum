// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Patient } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { render } from '../../test-utils/render';
import { ResourceBox } from './ResourceBox';

const onClick = vi.fn();

function setup(medplum: MockClient, resourceReference: string): void {
  render(
    <MedplumProvider medplum={medplum}>
      <ResourceBox resourceReference={resourceReference} onClick={onClick} />
    </MedplumProvider>
  );
}

test('shows a loading state, then the loaded resource, and reports clicks with the reference', async () => {
  setup(new MockClient(), 'Patient/123');
  expect(screen.getByText('Loading...')).toBeInTheDocument();
  const box = await screen.findByTestId('resource-box');
  expect(box).toHaveTextContent('Homer Simpson');
  await userEvent.click(box);
  expect(onClick).toHaveBeenCalledWith('Patient/123');
});

test('reports an invalid reference without fetching, and shows the message when the fetch rejects', async () => {
  const medplum = new MockClient();
  vi.spyOn(medplum, 'readReference').mockRejectedValue(new Error('Boom'));
  setup(medplum, 'Patient');
  expect(screen.getByText('Invalid resource reference')).toBeInTheDocument();
  expect(medplum.readReference).not.toHaveBeenCalled();
  setup(medplum, 'Patient/123');
  expect(await screen.findByText('Boom')).toBeInTheDocument();
});

test('renders a resource already in the client cache without reading it again', async () => {
  const medplum = new MockClient({ seedDefaultData: false });
  const patient = await medplum.createResource<Patient>({
    resourceType: 'Patient',
    name: [{ given: ['Ada'], family: 'Lovelace' }],
  });
  await medplum.readResource('Patient', patient.id);
  const readReference = vi.spyOn(medplum, 'readReference');
  setup(medplum, `Patient/${patient.id}`);
  expect(screen.getByTestId('resource-box')).toHaveTextContent('Ada Lovelace');
  expect(readReference).not.toHaveBeenCalled();
});

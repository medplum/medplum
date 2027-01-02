// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { showNotification } from '@mantine/notifications';
import type { SearchRequest } from '@medplum/core';
import { allOk, badRequest, OperationOutcomeError } from '@medplum/core';
import type { Patient, UserConfiguration } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { Loading, MedplumProvider } from '@medplum/react';
import { randomUUID } from 'crypto';
import { Suspense } from 'react';
import { MemoryRouter } from 'react-router';
import { AppRoutes } from './AppRoutes';
import {
  addSearchValues,
  getDefaultFields,
  getResourceTypeDefaultFields,
  RESOURCE_TYPE_CREATION_PATHS,
} from './HomePage.utils';
import { act, fireEvent, render, screen, waitFor } from './test-utils/render';

vi.mock('@mantine/notifications', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  showNotification: vi.fn(),
}));

async function setup(url = '/Patient', medplum = new MockClient()): Promise<void> {
  await act(async () => {
    render(
      <MedplumProvider medplum={medplum}>
        <MemoryRouter initialEntries={[url]} initialIndex={0}>
          <Suspense fallback={<Loading />}>
            <AppRoutes />
          </Suspense>
        </MemoryRouter>
      </MedplumProvider>
    );
  });
}

describe('HomePage', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(showNotification).mockClear();
  });

  test('Renders default page', async () => {
    await setup('/');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();
  });

  test('Renders with resourceType', async () => {
    await setup('/Patient');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();
  });

  test('Renders with resourceType and fields', async () => {
    await setup('/Patient?_fields=id,_lastUpdated,name,birthDate,gender');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();
  });

  test('Requests only the elements behind the fields', async () => {
    const medplum = new MockClient();
    const search = vi.spyOn(medplum, 'search');
    await setup('/Patient?_fields=id,_lastUpdated,name,birthDate,gender,email,address-country', medplum);
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();
    await waitFor(() => expect(search).toHaveBeenCalled());
    expect(search.mock.calls[0][1]).toContain('_fields=name,photo,birthDate,gender,telecom,address');
  });

  test('Renders resource type header', async () => {
    await setup('/Bot');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Bot' })).toBeInTheDocument();
  });

  test('Next page button', async () => {
    await setup();
    expect(await screen.findByLabelText('Next page')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Next page'));
    });
  });

  test('Prev page button', async () => {
    await setup();
    expect(await screen.findByLabelText('Previous page')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Previous page'));
    });
  });

  test('New button', async () => {
    await setup();
    expect(await screen.findByLabelText('New Patient')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('New Patient'));
    });
  });

  test('New button on Bot page', async () => {
    const medplum = new MockClient();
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

    // check that Bot is still included in RESOURCE_TYPE_CREATION_PATHS
    expect(typeof RESOURCE_TYPE_CREATION_PATHS['Bot']).toBe('string');

    await setup(`/Bot`, medplum);
    expect(await screen.findByLabelText('New Bot')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('New Bot'));
    });

    expect(screen.getByText('Create new Bot')).toBeInTheDocument();
  });

  test('Delete button, cancel', async () => {
    await setup();

    await act(async () => {
      fireEvent.click(await screen.findByTestId('all-checkbox'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Delete'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    });
  });

  test('Delete button, ok', async () => {
    const family = randomUUID();

    // Create a practitioner that we can delete
    const medplum = new MockClient();
    const patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ family }],
    });

    await setup('/Patient', medplum);

    // Make sure the patient is on the screen
    expect(await screen.findByText(family)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText(`Checkbox for ${patient.id}`));
    });

    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Delete'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    });

    // Make sure the patient is *not* on the screen
    await waitFor(() => screen.queryByText(family) === null);
  });

  test('Delete button, error keeps the dialog open and notifies', async () => {
    const family = randomUUID();
    const medplum = new MockClient();
    const patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ family }],
    });
    vi.spyOn(medplum, 'executeBatch').mockRejectedValue(new Error('Delete failed'));

    await setup('/Patient', medplum);
    expect(await screen.findByText(family)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText(`Checkbox for ${patient.id}`));
    });

    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Delete'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    });

    await waitFor(() => {
      expect(showNotification).toHaveBeenCalledWith(
        expect.objectContaining({ color: 'red', message: 'Delete failed' })
      );
    });
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.getByText(family)).toBeInTheDocument();
  });

  test('Bulk Apply button navigates to the bulk page', async () => {
    const family = randomUUID();
    const medplum = new MockClient();
    const patient = await medplum.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ family }],
    });

    await setup('/Patient', medplum);
    expect(await screen.findByText(family)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByLabelText(`Checkbox for ${patient.id}`));
    });

    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Bulk Apply'));
    });

    expect(await screen.findByText('Patient Registration')).toBeInTheDocument();
    expect(screen.queryByText(family)).not.toBeInTheDocument();
  });

  test('Export CSV button', async () => {
    window.URL.createObjectURL = vi.fn(() => 'blob:http://localhost/blob');
    window.open = vi.fn();

    // Mock the export operation
    const medplum = new MockClient();
    medplum.router.router.add('GET', ':resourceType/$csv', async () => [allOk]);

    await setup('/Patient', medplum);
    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export'));
    });

    const exportButton = await screen.findByText('Export as CSV');
    await act(async () => {
      fireEvent.click(exportButton);
    });

    expect(window.URL.createObjectURL).toHaveBeenCalled();
    expect(window.open).toHaveBeenCalled();
  });

  test('Export CSV button, error notifies', async () => {
    window.URL.createObjectURL = vi.fn(() => 'blob:http://localhost/blob');
    window.open = vi.fn();

    const medplum = new MockClient();
    vi.spyOn(medplum, 'download').mockRejectedValue(new Error('CSV failed'));

    await setup('/Patient', medplum);
    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export as CSV'));
    });

    await waitFor(() => {
      expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ color: 'red', message: 'CSV failed' }));
    });
    expect(window.URL.createObjectURL).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  test('Export Transaction Bundle button', async () => {
    const medplum = new MockClient();
    medplum.router.router.add('GET', ':resourceType/', async () => [allOk]);
    HTMLAnchorElement.prototype.click = vi.fn();

    await setup('/Patient', medplum);
    await act(async () => {
      fireEvent.click(await screen.findByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export'));
    });

    const exportButton = await screen.findByText('Export as Transaction Bundle');
    await act(async () => {
      fireEvent.click(exportButton);
    });
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled());
  });

  test('Export Transaction Bundle button, error notifies', async () => {
    const medplum = new MockClient();
    HTMLAnchorElement.prototype.click = vi.fn();

    await setup('/Patient', medplum);
    expect(await screen.findByLabelText('Actions')).toBeInTheDocument();

    // Fail only the export search, after the page itself has loaded
    vi.spyOn(medplum, 'search').mockRejectedValue(new OperationOutcomeError(badRequest('Bundle failed')));

    await act(async () => {
      fireEvent.click(screen.getByLabelText('Actions'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export'));
    });

    await act(async () => {
      fireEvent.click(await screen.findByText('Export as Transaction Bundle'));
    });

    await waitFor(() => {
      expect(showNotification).toHaveBeenCalledWith(
        expect.objectContaining({ color: 'red', message: 'Bundle failed' })
      );
    });
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  });

  test('Default resource type', () => {
    const config = (valueString: string): UserConfiguration => ({
      resourceType: 'UserConfiguration',
      option: [{ id: 'defaultResourceType', valueString }],
    });
    const search = {} as SearchRequest;
    expect(addSearchValues(search, config('Observation')).resourceType).toBe('Observation');
    expect(addSearchValues(search, config('smart?query=x&y=')).resourceType).toBe('Patient');
    window.localStorage.setItem('defaultResourceType', 'admin/project');
    expect(addSearchValues(search, config('Observation')).resourceType).toBe('Observation');
  });

  test('Default search fields', () => {
    expect(getDefaultFields('AccessPolicy')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('ClientApplication')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('CodeSystem')).toEqual(['id', '_lastUpdated', 'name', 'title', 'status']);
    expect(getDefaultFields('Condition')).toEqual(['id', '_lastUpdated', 'subject', 'code', 'clinicalStatus']);
    expect(getDefaultFields('Device')).toEqual(['id', '_lastUpdated', 'manufacturer', 'deviceName', 'patient']);
    expect(getDefaultFields('DeviceDefinition')).toEqual(['id', '_lastUpdated', 'manufacturer[x]', 'deviceName']);
    expect(getDefaultFields('DeviceRequest')).toEqual(['id', '_lastUpdated', 'code[x]', 'subject']);
    expect(getDefaultFields('DiagnosticReport')).toEqual(['id', '_lastUpdated', 'subject', 'code', 'status']);
    expect(getDefaultFields('Encounter')).toEqual(['id', '_lastUpdated', 'subject']);
    expect(getDefaultFields('Observation')).toEqual(['id', '_lastUpdated', 'subject', 'code', 'status']);
    expect(getDefaultFields('Organization')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('Patient')).toEqual(['id', '_lastUpdated', 'name', 'birthDate', 'gender']);
    expect(getDefaultFields('Practitioner')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('Project')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('Questionnaire')).toEqual(['id', '_lastUpdated', 'name']);
    expect(getDefaultFields('ServiceRequest')).toEqual([
      'id',
      '_lastUpdated',
      'subject',
      'code',
      'status',
      'orderDetail',
    ]);
    expect(getDefaultFields('Subscription')).toEqual(['id', '_lastUpdated', 'criteria']);
    expect(getDefaultFields('User')).toEqual(['id', '_lastUpdated', 'email']);
    expect(getDefaultFields('ValueSet')).toEqual(['id', '_lastUpdated', 'name', 'title', 'status']);
  });

  test('Resource type default fields ignore the saved search', () => {
    window.localStorage.setItem('Patient-defaultSearch', JSON.stringify({ resourceType: 'Patient', fields: ['name'] }));
    expect(getDefaultFields('Patient')).toEqual(['name']);
    expect(getResourceTypeDefaultFields('Patient')).toEqual(['id', '_lastUpdated', 'name', 'birthDate', 'gender']);
  });

  test('Left click on row', async () => {
    window.open = vi.fn();

    await setup('/Patient');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Homer Simpson'));
    });

    // Change the tab
    expect(screen.getByText('Timeline')).toBeInTheDocument();

    // Do not open a new browser tab
    expect(window.open).not.toHaveBeenCalled();
  });

  test('Middle click on row', async () => {
    window.open = vi.fn();

    await setup('/Patient');
    expect(await screen.findByTestId('search-control')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Homer Simpson'), { button: 1 });
    });

    // Should open a new browser tab
    expect(window.open).toHaveBeenCalledWith('/Patient/123', '_blank', 'noopener,noreferrer');

    // Should still be on the home page
    expect(screen.getByTestId('search-control')).toBeInTheDocument();
  });
});

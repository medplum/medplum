// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ReadablePromise } from '@medplum/core';
import type { DocumentReference, Project, ProjectMembership } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { renderAppRoutes, screen, userEvent, waitFor } from '../test-utils/render';

const REPORT_SYSTEM = 'https://medplum.com/fhir/security-health-check-report';
const OTHER_PROJECT_REPORT_SYSTEM = 'https://medplum.com/fhir/other-project-security-health-check-report';

async function setup(superAdmin: boolean): Promise<{ medplum: MockClient; customer: WithId<Project> }> {
  const medplum = new MockClient({ seedDefaultData: false });
  const current = await medplum.updateResource<Project>({
    resourceType: 'Project',
    id: 'super',
    setting: [{ name: 'allowedPractitionerEmailDomain', valueString: 'example.com' }],
  });
  const customer = await medplum.updateResource<Project>({ resourceType: 'Project', id: 'customer', name: 'Customer' });
  medplum.setActiveLoginOverride({
    accessToken: '123',
    refreshToken: '456',
    profile: { reference: 'Practitioner/123' },
    project: { reference: 'Project/super' },
  });
  const get = medplum.get.bind(medplum);
  vi.spyOn(medplum, 'get').mockImplementation((url, options) =>
    url.toString().startsWith('admin/projects/')
      ? new ReadablePromise(Promise.resolve({ project: current } as any))
      : get(url, options)
  );
  vi.spyOn(medplum, 'isSuperAdmin').mockReturnValue(superAdmin);
  return { medplum, customer };
}

function createMember(medplum: MockClient, project: string, name: string): Promise<WithId<ProjectMembership>> {
  return medplum.createResource<ProjectMembership>({
    resourceType: 'ProjectMembership',
    project: { reference: `Project/${project}` },
    user: { reference: `User/${name}` },
    profile: { reference: `Practitioner/${name}` },
    admin: true,
  });
}

describe('ProjectSecurityPage', () => {
  test('checks the project in the URL and links to its resource pages', async () => {
    const { medplum, customer } = await setup(true);
    await createMember(medplum, 'super', 'staff');
    const alice = await createMember(medplum, customer.id, 'alice');
    const bob = await createMember(medplum, customer.id, 'bob');
    await medplum.updateResource({
      resourceType: 'User',
      id: 'alice',
      firstName: 'Alice',
      lastName: 'A',
      email: 'alice@gmail.com',
    });
    await medplum.updateResource({
      resourceType: 'User',
      id: 'bob',
      firstName: 'Bob',
      lastName: 'B',
      email: 'bob@example.org',
    });

    renderAppRoutes(medplum, '/Project/customer/security');

    expect(await screen.findByText('Practitioner "Alice A" has no access policy')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Security Health Check (Alpha)' })).toHaveAttribute(
      'href',
      '/Project/customer/security'
    );
    const links = screen.getAllByRole('link', { name: 'View' }).map((link) => link.getAttribute('href'));
    expect(links).toEqual([
      `/ProjectMembership/${alice.id}`,
      `/ProjectMembership/${bob.id}`,
      '/ProjectMembership?project=Project/customer',
      '/Project/customer/edit',
    ]);

    await userEvent.click(screen.getByRole('tab', { name: 'Admins (2)' }));
    expect(await screen.findByRole('link', { name: 'Alice A' })).toHaveAttribute(
      'href',
      `/ProjectMembership/${alice.id}`
    );
  });

  test('saves the report under the checked project ID', async () => {
    const { medplum } = await setup(true);
    renderAppRoutes(medplum, '/Project/customer/security');
    expect(await screen.findByText('No issues found')).toBeInTheDocument();

    await waitFor(async () => {
      const doc = await medplum.searchOne('DocumentReference', undefined, { cache: 'no-cache' });
      expect(doc?.identifier).toEqual([{ system: OTHER_PROJECT_REPORT_SYSTEM, value: 'customer' }]);
    });
  });

  test('opens only the saved report for the project in the URL', async () => {
    const { medplum } = await setup(true);
    const saveDoc = (system: string, value: string, date: string): Promise<DocumentReference> =>
      medplum.createResource<DocumentReference>({
        resourceType: 'DocumentReference',
        meta: { project: 'super' },
        status: 'current',
        identifier: [{ system, value }],
        date,
        content: [{ attachment: { url: `https://example.com/${value}`, contentType: 'application/json' } }],
      });
    await saveDoc(OTHER_PROJECT_REPORT_SYSTEM, 'customer', '2026-11-01T00:00:00.000Z');
    await saveDoc(OTHER_PROJECT_REPORT_SYSTEM, 'another', '2026-11-02T00:00:00.000Z');
    await saveDoc(REPORT_SYSTEM, 'own', '2026-11-03T00:00:00.000Z');
    const report = {
      checkedAt: '2026-11-01T00:00:00.000Z',
      findings: [{ id: 'f1', severity: 'high', title: 'Saved finding', description: 'From the saved report' }],
      clients: [],
      admins: [],
    };
    const download = vi.spyOn(medplum, 'download').mockImplementation(async () => new Blob([JSON.stringify(report)]));

    renderAppRoutes(medplum, '/Project/customer/security');

    expect(await screen.findByText('Saved finding')).toBeInTheDocument();
    expect(download.mock.calls).toEqual([['https://example.com/customer']]);
  });

  test('is only available to super admins', async () => {
    const { medplum } = await setup(false);
    renderAppRoutes(medplum, '/Project/customer/security');
    expect(await screen.findByText('Forbidden')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Security/ })).not.toBeInTheDocument();
  });

  test('is only available on projects', async () => {
    const { medplum } = await setup(true);
    await medplum.updateResource({ resourceType: 'Patient', id: 'pt1' });
    renderAppRoutes(medplum, '/Patient/pt1/security');
    expect(await screen.findByText('Not found')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Security/ })).not.toBeInTheDocument();
  });
});

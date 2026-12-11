// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { notFound, OperationOutcomeError, ReadablePromise } from '@medplum/core';
import type { AsyncJob, Parameters, ParametersParameter, Project } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { renderAppRoutes, screen, userEvent } from '../test-utils/render';

const EMPTY_REPORT: Parameters = {
  resourceType: 'Parameters',
  parameter: [{ name: 'checkedAt', valueDateTime: '2026-11-01T00:00:00.000Z' }],
};

const CLIENT_ADMIN_TITLE = 'Client "Test Client" is a project admin with no access policy';

const REPORT: Parameters = {
  resourceType: 'Parameters',
  parameter: [
    { name: 'checkedAt', valueDateTime: '2026-11-01T00:00:00.000Z' },
    {
      name: 'finding',
      part: [
        { name: 'code', valueCode: 'client-admin' },
        { name: 'severity', valueCode: 'critical' },
        { name: 'title', valueString: CLIENT_ADMIN_TITLE },
        { name: 'description', valueString: 'Give the client an access policy.' },
        { name: 'membership', valueReference: { reference: 'ProjectMembership/m1' } },
        { name: 'target', valueReference: { reference: 'ClientApplication/c1' } },
      ],
    },
    {
      name: 'admin',
      part: [
        { name: 'membership', valueReference: { reference: 'ProjectMembership/m2' } },
        { name: 'profile', valueReference: { reference: 'Practitioner/pr1' } },
        { name: 'name', valueString: 'Olive Owner' },
        { name: 'active', valueBoolean: true },
        { name: 'owner', valueBoolean: true },
      ],
    },
    {
      name: 'admin',
      part: [
        { name: 'membership', valueReference: { reference: 'ProjectMembership/m1' } },
        { name: 'profile', valueReference: { reference: 'ClientApplication/c1' } },
        { name: 'name', valueString: 'Test Client' },
        { name: 'active', valueBoolean: false },
        { name: 'owner', valueBoolean: false },
      ],
    },
    {
      name: 'client',
      part: [
        { name: 'membership', valueReference: { reference: 'ProjectMembership/m1' } },
        { name: 'profile', valueReference: { reference: 'ClientApplication/c1' } },
        { name: 'name', valueString: 'Test Client' },
        { name: 'active', valueBoolean: true },
        { name: 'admin', valueBoolean: true },
        { name: 'hasPolicy', valueBoolean: false },
        { name: 'policiesResolved', valueBoolean: false },
        { name: 'ipRestricted', valueBoolean: false },
        { name: 'canWriteBots', valueBoolean: false },
        { name: 'secretAgeDays', valueInteger: 200 },
        { name: 'secretAgeIsLowerBound', valueBoolean: true },
      ] satisfies ParametersParameter[],
    },
  ],
};

/**
 * Serves the given saved reports, one per request, from `$security-health-check-report`, and the given job
 * statuses from `$security-health-check`. `undefined` serves a 404.
 * @param reports - The reports to return, in order.
 * @param jobStatuses - The final job statuses to return, in order.
 * @returns The client and the `startAsyncRequest` spy.
 */
async function setup(
  reports: (Parameters | undefined)[],
  jobStatuses: AsyncJob['status'][] = []
): Promise<{ medplum: MockClient; startAsyncRequest: ReturnType<typeof vi.spyOn> }> {
  const medplum = new MockClient({ seedDefaultData: false });
  await medplum.updateResource<Project>({ resourceType: 'Project', id: 'p123', name: 'Test Project' });
  medplum.setActiveLoginOverride({
    accessToken: '123',
    refreshToken: '456',
    profile: { reference: 'Practitioner/123' },
    project: { reference: 'Project/p123' },
  });
  const get = medplum.get.bind(medplum);
  vi.spyOn(medplum, 'get').mockImplementation(((url: string | URL, options) => {
    if (!url.toString().includes('$security-health-check-report')) {
      return get(url, options);
    }
    const report = reports.shift();
    return new ReadablePromise(
      report ? Promise.resolve(report) : Promise.reject(new OperationOutcomeError(notFound))
    );
  }));
  const startAsyncRequest = vi
    .spyOn(medplum, 'startAsyncRequest')
    .mockImplementation(async () => ({ resourceType: 'AsyncJob', status: jobStatuses.shift() ?? 'completed' }));
  return { medplum, startAsyncRequest };
}

describe('SecurityHealthCheckPage', () => {
  test('shows the saved report without running a check', async () => {
    const { medplum, startAsyncRequest } = await setup([REPORT]);
    renderAppRoutes(medplum, '/admin/security');

    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(/^Last checked/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View' })).toHaveAttribute('href', '/admin/clients/m1');
    expect(startAsyncRequest).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText('High (0)'));
    expect(screen.queryByText(CLIENT_ADMIN_TITLE)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Clients (1)' }));
    expect(await screen.findByText('At least 200 days')).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(2);

    await userEvent.click(screen.getByRole('tab', { name: 'Admins (2)' }));
    expect(await screen.findByRole('alert', { name: CLIENT_ADMIN_TITLE })).toBeInTheDocument();
    expect(screen.getByText('Owner')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Olive Owner' })).toHaveAttribute('href', '/admin/users/m2');
  });

  test('runs a check when the project has no saved report', async () => {
    const { medplum, startAsyncRequest } = await setup([undefined, EMPTY_REPORT]);
    renderAppRoutes(medplum, '/admin/security');

    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(startAsyncRequest).toHaveBeenCalledWith(expect.stringContaining('$security-health-check'), {
      pollStatusOnAccepted: true,
    });
    await userEvent.click(screen.getByRole('tab', { name: 'Clients (0)' }));
    expect(await screen.findByText('This project has no client applications.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Admins (0)' }));
    expect(await screen.findByText('No members have admin privileges.')).toBeInTheDocument();
  });

  test('runs a new check', async () => {
    const { medplum, startAsyncRequest } = await setup([REPORT, EMPTY_REPORT]);
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(startAsyncRequest).toHaveBeenCalledTimes(1);
  });

  test('shows an error when the check fails and runs again', async () => {
    const { medplum } = await setup([undefined, EMPTY_REPORT], ['error']);
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText('Security check failed', { selector: 'div' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(screen.queryByText('Security check failed', { selector: 'div' })).not.toBeInTheDocument();
  });
});

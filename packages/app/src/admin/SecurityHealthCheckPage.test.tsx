// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumRequestOptions } from '@medplum/core';
import { notFound, OperationOutcomeError, ReadablePromise } from '@medplum/core';
import type { Parameters, ParametersParameter, Project } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { renderAppRoutes, screen, userEvent } from '../test-utils/render';

const EMPTY_RESULT: Parameters = {
  resourceType: 'Parameters',
  parameter: [{ name: 'checkedAt', valueDateTime: '2026-11-23T00:00:00.000Z' }],
};

const CLIENT_ADMIN_TITLE = 'Client "Test Client" is a project admin with no access policy';

const FULL_RESULT: Parameters = {
  resourceType: 'Parameters',
  parameter: [
    ...(EMPTY_RESULT.parameter as ParametersParameter[]),
    {
      name: 'finding',
      part: [
        { name: 'code', valueCode: 'client-admin' },
        { name: 'severity', valueCode: 'critical' },
        { name: 'title', valueString: CLIENT_ADMIN_TITLE },
        { name: 'description', valueString: 'Admin clients can manage memberships.' },
        { name: 'membership', valueReference: { reference: 'ProjectMembership/m1' } },
        { name: 'target', valueReference: { reference: 'ClientApplication/c1' } },
      ],
    },
    {
      name: 'finding',
      part: [
        { name: 'code', valueCode: 'staff-public-email' },
        { name: 'severity', valueCode: 'medium' },
        { name: 'title', valueString: '1 staff user has a public email address' },
        { name: 'description', valueString: 'Use company email addresses.' },
      ],
    },
    {
      name: 'admin',
      part: [
        { name: 'membership', valueReference: { reference: 'ProjectMembership/s1' } },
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
        { name: 'hasPolicy', valueBoolean: true },
        { name: 'policiesResolved', valueBoolean: false },
        { name: 'accessPolicy', valueReference: { reference: 'AccessPolicy/other' } },
        { name: 'ipRestricted', valueBoolean: false },
        { name: 'canWriteBots', valueBoolean: false },
        { name: 'secretAgeDays', valueInteger: 200 },
        { name: 'secretAgeIsLowerBound', valueBoolean: true },
      ],
    },
  ],
};

async function setup(
  report: Parameters | Error,
  runs: (Parameters | Error)[] = [EMPTY_RESULT]
): Promise<{ medplum: MockClient; calls: string[] }> {
  const medplum = new MockClient({ seedDefaultData: false });
  const project = await medplum.updateResource<Project>({ resourceType: 'Project', id: 'p123', name: 'Test Project' });
  medplum.setActiveLoginOverride({
    accessToken: '123',
    refreshToken: '456',
    profile: { reference: 'Practitioner/123' },
    project: { reference: `Project/${project.id}` },
  });
  const calls: string[] = [];
  const get = medplum.get.bind(medplum);
  vi.spyOn(medplum, 'get').mockImplementation(<T,>(url: URL | string, options?: MedplumRequestOptions) => {
    if (url.toString().includes('$security-health-check-report')) {
      calls.push('GET $security-health-check-report');
      return new ReadablePromise(report instanceof Error ? Promise.reject(report) : Promise.resolve(report));
    }
    return get<T>(url, options);
  });
  const post = medplum.post.bind(medplum);
  vi.spyOn(medplum, 'post').mockImplementation((url: URL | string, ...rest: unknown[]) => {
    if (url.toString().endsWith('$security-health-check')) {
      calls.push('POST $security-health-check');
      const response = runs[Math.min(calls.filter((c) => c.startsWith('POST')).length, runs.length) - 1];
      return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
    }
    return post(url, ...(rest as []));
  });
  return { medplum, calls };
}

describe('SecurityHealthCheckPage', () => {
  test('passes a project with nothing to flag', async () => {
    const { medplum, calls } = await setup(EMPTY_RESULT);
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(calls).toEqual(['GET $security-health-check-report']);
    expect(screen.getByText(/^Last checked .+\. Run again to see changes\.$/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: /^Clients \(/ }));
    expect(await screen.findByText('This project has no client applications.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /^Admins \(/ }));
    expect(await screen.findByText('No members have admin privileges.')).toBeInTheDocument();
  });

  test('shows findings with links and filters by severity', async () => {
    const { medplum, calls } = await setup(new OperationOutcomeError(notFound), [FULL_RESULT]);
    renderAppRoutes(medplum, '/admin/security');

    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
    expect(calls).toEqual(['GET $security-health-check-report', 'POST $security-health-check']);
    expect(screen.getByText('Critical (1)')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'View' }).map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/admin/clients/m1', '/admin/users']);

    await userEvent.click(screen.getByText('High (0)'));
    expect(screen.queryByText(CLIENT_ADMIN_TITLE)).not.toBeInTheDocument();
  });

  test('lists clients and admins', async () => {
    const { medplum } = await setup(FULL_RESULT);
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: /^Clients \(/ }));
    expect(await screen.findByText('At least 200 days')).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(2);

    await userEvent.click(screen.getByRole('tab', { name: /^Admins \(/ }));
    expect(await screen.findByRole('alert', { name: CLIENT_ADMIN_TITLE })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Olive Owner' })).toHaveAttribute('href', '/admin/users/s1');
    expect(screen.getByText('Practitioner')).toBeInTheDocument();
    expect(screen.getByText('ClientApplication')).toBeInTheDocument();
    expect(screen.getByText('Owner')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });

  test('shows an error and runs again', async () => {
    const { medplum, calls } = await setup(new Error('Check failed'));
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText('Check failed')).toBeInTheDocument();
    expect(calls).toEqual(['GET $security-health-check-report']);

    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(screen.queryByText('Check failed')).not.toBeInTheDocument();
    expect(calls).toEqual(['GET $security-health-check-report', 'POST $security-health-check']);
  });
});

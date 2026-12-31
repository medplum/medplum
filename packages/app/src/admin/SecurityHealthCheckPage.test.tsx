// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest } from '@medplum/core';
import type { AsyncJob, DocumentReference, Project } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { renderAppRoutes, screen, userEvent } from '../test-utils/render';
import type { SecurityReport } from './security/useSecurityHealthCheck';
import { SECURITY_REPORT_TYPE } from './security/useSecurityHealthCheck';

const EMPTY_REPORT: SecurityReport = {
  checkedAt: '2026-11-01T00:00:00.000Z',
  secretMaxAgeDays: 180,
  findings: [],
  admins: [],
  clients: [],
};

const CLIENT_ADMIN_TITLE = 'Client "Test Client" is a project admin with no access policy';

const REPORT: SecurityReport = {
  checkedAt: '2026-11-01T00:00:00.000Z',
  secretMaxAgeDays: 90,
  findings: [
    {
      code: 'client-admin',
      severity: 'critical',
      title: CLIENT_ADMIN_TITLE,
      description: 'Give the client an access policy.',
      membership: { reference: 'ProjectMembership/m1' },
      target: { reference: 'ClientApplication/c1' },
    },
  ],
  admins: [
    {
      membership: { reference: 'ProjectMembership/m2' },
      profile: { reference: 'Practitioner/pr1' },
      name: 'Olive Owner',
      owner: true,
      active: true,
      accessPolicy: [],
    },
    {
      membership: { reference: 'ProjectMembership/m1' },
      profile: { reference: 'ClientApplication/c1' },
      name: 'Test Client',
      owner: false,
      active: false,
      accessPolicy: [],
    },
  ],
  clients: [
    {
      membership: { reference: 'ProjectMembership/m1' },
      profile: { reference: 'ClientApplication/c1' },
      name: 'Test Client',
      active: true,
      admin: true,
      hasPolicy: false,
      policiesResolved: false,
      accessPolicy: [],
      ipRestricted: false,
      canWriteBots: false,
      secretAgeDays: 200,
      secretAgeIsLowerBound: true,
    },
  ],
};

const JOB_ERROR = 'Project has too many memberships to check';

/**
 * Serves one check per `startAsyncRequest` call: a job with the next status and, when it completed, a saved
 * DocumentReference whose attachment downloads as the next report. A job that did not complete records `JOB_ERROR`
 * as its outcome.
 * Reports are written straight to the mock repository, as the server job writes them, so the client's cache does not
 * see the write.
 * @param reports - The reports to save, in order.
 * @param jobStatuses - The final job statuses, in order; `completed` when none is left.
 * @returns The client, the `startAsyncRequest` spy, and a helper that saves a report as if an earlier check had.
 */
async function setup(
  reports: SecurityReport[],
  jobStatuses: AsyncJob['status'][] = []
): Promise<{
  medplum: MockClient;
  startAsyncRequest: ReturnType<typeof vi.spyOn>;
  saveReport: (report: SecurityReport, author: string) => Promise<DocumentReference>;
}> {
  const medplum = new MockClient({ seedDefaultData: false });
  await medplum.updateResource<Project>({ resourceType: 'Project', id: 'p123', name: 'Test Project' });
  medplum.setActiveLoginOverride({
    accessToken: '123',
    refreshToken: '456',
    profile: { reference: 'Practitioner/123' },
    project: { reference: 'Project/p123' },
  });
  const saved = new Map<string, SecurityReport>();
  const download = medplum.download.bind(medplum);
  vi.spyOn(medplum, 'download').mockImplementation(async (url, options) => {
    const report = saved.get(url.toString());
    return report ? new Blob([JSON.stringify(report)]) : download(url, options);
  });
  const saveReport = async (report: SecurityReport, author: string): Promise<DocumentReference> => {
    const url = `Binary/report-${saved.size}`;
    saved.set(url, report);
    return medplum.repo.createResource<DocumentReference>({
      resourceType: 'DocumentReference',
      meta: { project: 'p123', author: { reference: author } },
      status: 'current',
      type: { coding: [SECURITY_REPORT_TYPE] },
      date: report.checkedAt,
      content: [{ attachment: { contentType: 'application/json', url } }],
    });
  };
  const startAsyncRequest = vi.spyOn(medplum, 'startAsyncRequest').mockImplementation(async () => {
    const status = jobStatuses.shift() ?? 'completed';
    if (status !== 'completed') {
      return {
        resourceType: 'AsyncJob',
        status,
        output: { resourceType: 'Parameters', parameter: [{ name: 'outcome', resource: badRequest(JOB_ERROR) }] },
      };
    }
    const doc = await saveReport(reports.shift() as SecurityReport, 'system');
    return {
      resourceType: 'AsyncJob',
      status,
      output: {
        resourceType: 'Parameters',
        parameter: [{ name: 'report', valueReference: { reference: `DocumentReference/${doc.id}` } }],
      },
    };
  });
  return { medplum, startAsyncRequest, saveReport };
}

describe('SecurityHealthCheckPage', () => {
  test('runs a check on click and shows its report', async () => {
    const { medplum, startAsyncRequest } = await setup([REPORT]);
    renderAppRoutes(medplum, '/admin/security');

    expect(await screen.findByText("Run a check to see this project's findings.")).toBeInTheDocument();
    expect(startAsyncRequest).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Run check' }));
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
    expect(startAsyncRequest).toHaveBeenCalledWith(expect.stringContaining('$security-health-check'), {
      pollStatusOnAccepted: true,
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByText(/^Last checked/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View' })).toHaveAttribute('href', '/admin/clients/m1');

    await userEvent.click(screen.getByText('High (0)'));
    expect(screen.queryByText(CLIENT_ADMIN_TITLE)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Clients (1)' }));
    expect(await screen.findByText('At least 200 days')).toBeInTheDocument();
    expect(screen.getByText(/rotate their secret at least every 90 days/)).toBeInTheDocument();
    expect(screen.getAllByText('Unknown')).toHaveLength(2);

    await userEvent.click(screen.getByRole('tab', { name: 'Admins (2)' }));
    expect(await screen.findByRole('alert', { name: CLIENT_ADMIN_TITLE })).toBeInTheDocument();
    expect(screen.getByText('Owner')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Olive Owner' })).toHaveAttribute('href', '/admin/users/m2');
  });

  test('shows the latest saved report when the page opens', async () => {
    const { medplum, startAsyncRequest, saveReport } = await setup([]);
    await saveReport(EMPTY_REPORT, 'system');
    await saveReport({ ...REPORT, checkedAt: '2026-11-02T00:00:00.000Z' }, 'system');
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument();
    expect(startAsyncRequest).not.toHaveBeenCalled();
  });

  test('asks for a new check when the saved report cannot be read', async () => {
    const { medplum, saveReport } = await setup([REPORT]);
    await saveReport(EMPTY_REPORT, 'system');
    vi.mocked(medplum.download).mockRejectedValueOnce(new Error('Not found'));
    renderAppRoutes(medplum, '/admin/security');
    expect(
      await screen.findByText(
        "The last saved report could not be read. Run a new check to see this project's findings."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText('Security check failed')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Run check' }));
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
  });

  test('shows the new report when the page opens again', async () => {
    const { medplum } = await setup([REPORT]);
    const { unmount } = renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
    unmount();

    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();
  });

  test('ignores a saved report the server did not write', async () => {
    const { medplum, saveReport } = await setup([]);
    await saveReport(REPORT, 'Practitioner/123');
    renderAppRoutes(medplum, '/admin/security');
    expect(await screen.findByText("Run a check to see this project's findings.")).toBeInTheDocument();
    expect(screen.queryByText(CLIENT_ADMIN_TITLE)).not.toBeInTheDocument();
  });

  test('shows patient admin warnings on the Admins tab', async () => {
    const title = 'Patient "Paula Patient" is a project admin';
    const { medplum } = await setup([
      {
        ...EMPTY_REPORT,
        findings: [
          {
            code: 'patient-admin',
            severity: 'critical',
            title,
            description: 'Remove admin from this membership.',
            membership: { reference: 'ProjectMembership/m3' },
            target: { reference: 'Patient/pa1' },
          },
        ],
        admins: [
          {
            membership: { reference: 'ProjectMembership/m3' },
            profile: { reference: 'Patient/pa1' },
            name: 'Paula Patient',
            owner: false,
            active: true,
            accessPolicy: [],
          },
        ],
      },
    ]);
    renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Admins (1)' }));
    expect(await screen.findByRole('alert', { name: title })).toBeInTheDocument();
  });

  test('warns when the check did not cover the whole project', async () => {
    const title = 'This check did not cover the whole project';
    const { medplum } = await setup([
      {
        ...EMPTY_REPORT,
        findings: [
          {
            code: 'partial-coverage',
            severity: 'low',
            title,
            description: 'Not fully checked: client applications.',
          },
        ],
      },
    ]);
    renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    expect(await screen.findByRole('alert', { name: title })).toHaveTextContent(
      'Not fully checked: client applications.'
    );
    expect(screen.queryByText('No issues found')).not.toBeInTheDocument();
  });

  test('cancels a running check when the page closes', async () => {
    const { medplum, startAsyncRequest } = await setup([]);
    let signal: AbortSignal | undefined;
    startAsyncRequest.mockImplementation(async (_url: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Promise(() => {});
    });
    const { unmount } = renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });

  test('runs a new check', async () => {
    const { medplum, startAsyncRequest } = await setup([REPORT, EMPTY_REPORT]);
    renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    expect(await screen.findByText(CLIENT_ADMIN_TITLE)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(startAsyncRequest).toHaveBeenCalledTimes(2);
    await userEvent.click(screen.getByRole('tab', { name: 'Clients (0)' }));
    expect(await screen.findByText('No client applications found.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Admins (0)' }));
    expect(await screen.findByText('No members with admin privileges found.')).toBeInTheDocument();
  });

  test('shows the job error when the check fails and runs again', async () => {
    const { medplum } = await setup([EMPTY_REPORT], ['error']);
    renderAppRoutes(medplum, '/admin/security');
    await userEvent.click(await screen.findByRole('button', { name: 'Run check' }));
    expect(await screen.findByText(JOB_ERROR)).toBeInTheDocument();
    expect(screen.getByText('Security check failed')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Run check' }));
    expect(await screen.findByText('No issues found')).toBeInTheDocument();
    expect(screen.queryByText('Security check failed')).not.toBeInTheDocument();
  });
});

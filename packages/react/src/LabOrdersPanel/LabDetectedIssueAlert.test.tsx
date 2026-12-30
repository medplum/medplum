// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DetectedIssue, DiagnosticReport } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test } from 'vitest';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { LabDetectedIssueAlert } from './LabDetectedIssueAlert';

const SYSTEM = 'https://www.medplum.com/integrations/health-gorilla/issue-type';

describe('LabDetectedIssueAlert', () => {
  let medplum: MockClient;
  let report: DiagnosticReport;

  beforeEach(async () => {
    medplum = new MockClient();
    const patient = await medplum.createResource({ resourceType: 'Patient', name: [{ family: 'Alert' }] });
    report = await medplum.createResource<DiagnosticReport>({
      resourceType: 'DiagnosticReport',
      status: 'final',
      code: { text: 'TSH' },
      subject: { reference: `Patient/${patient.id}` },
    });
  });

  function issue(code: string, implicated: string, system = SYSTEM): Promise<DetectedIssue> {
    return medplum.createResource<DetectedIssue>({
      resourceType: 'DetectedIssue',
      status: 'final',
      code: { coding: [{ system, code }] },
      implicated: [{ reference: implicated }],
    });
  }

  async function setup(): Promise<void> {
    await act(async () => {
      render(
        <MemoryRouter>
          <MedplumProvider medplum={medplum}>
            <LabDetectedIssueAlert report={report} />
          </MedplumProvider>
        </MemoryRouter>
      );
    });
  }

  test('Renders nothing without issues', async () => {
    await setup();
    expect(screen.queryByText(/Mark reviewed/)).not.toBeInTheDocument();
  });

  test('Shows unsolicited report and unknown patient warnings', async () => {
    await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await issue('unknown-patient', report.subject?.reference as string);
    await setup();
    expect(await screen.findByText(/could not be matched to an order/)).toBeInTheDocument();
    expect(screen.getByText(/patient was created from the lab result/)).toBeInTheDocument();
    expect(screen.getAllByText('Mark reviewed')).toHaveLength(2);
  });

  test('Ignores issues from other systems and patient-level issues other than unknown-patient', async () => {
    await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`, 'http://example.com/other');
    await issue('multiple-requisitions', report.subject?.reference as string);
    await setup();
    expect(screen.queryByText(/Mark reviewed/)).not.toBeInTheDocument();
  });

  test('Mark reviewed adds a mitigation and shows Reviewed', async () => {
    const created = await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await setup();
    await act(async () => {
      fireEvent.click(await screen.findByText('Mark reviewed'));
    });
    expect(await screen.findByText('Reviewed')).toBeInTheDocument();
    const updated = await medplum.readResource('DetectedIssue', created.id as string);
    expect(updated.mitigation?.[0]?.action.text).toBe('Reviewed');
  });

  test('Shows an already-reviewed issue as Reviewed', async () => {
    await medplum.createResource<DetectedIssue>({
      resourceType: 'DetectedIssue',
      status: 'final',
      code: { coding: [{ system: SYSTEM, code: 'multiple-requisitions' }] },
      implicated: [{ reference: `DiagnosticReport/${report.id}` }],
      mitigation: [{ action: { text: 'Reviewed' } }],
    });
    await setup();
    expect(await screen.findByText(/multiple lab requisitions/)).toBeInTheDocument();
    expect(screen.getByText('Reviewed')).toBeInTheDocument();
    expect(screen.queryByText('Mark reviewed')).not.toBeInTheDocument();
  });
});

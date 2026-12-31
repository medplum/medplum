// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { DetectedIssue, DiagnosticReport } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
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
    expect(screen.getByText(/patient record was created from a lab result/)).toBeInTheDocument();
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

  test('Finds the lab issue when the patient has many unrelated issues', async () => {
    await issue('unknown-patient', report.subject?.reference as string);
    for (let i = 0; i < 25; i++) {
      await issue('drug-interaction', report.subject?.reference as string, 'http://example.com/other');
    }
    const searchSpy = vi.spyOn(medplum, 'searchResources');
    await setup();
    expect(await screen.findByText('Mark reviewed')).toBeInTheDocument();
    expect(searchSpy).toHaveBeenCalledWith(
      'DetectedIssue',
      expect.objectContaining({ code: expect.stringContaining(`${SYSTEM}|unknown-patient`) })
    );
  });

  test('Hides entered-in-error issues', async () => {
    const created = await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await medplum.updateResource<DetectedIssue>({ ...created, status: 'entered-in-error' });
    await setup();
    expect(screen.queryByText(/could not be matched to an order/)).not.toBeInTheDocument();
  });

  test('Shows mitigated issues as Reviewed', async () => {
    const created = await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await medplum.updateResource<DetectedIssue>({ ...created, status: 'mitigated' });
    await setup();
    expect(await screen.findByText('Reviewed')).toBeInTheDocument();
    expect(screen.queryByText('Mark reviewed')).not.toBeInTheDocument();
  });

  test('Keeps an unrelated mitigation and does not treat it as reviewed', async () => {
    const created = await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await medplum.updateResource<DetectedIssue>({ ...created, mitigation: [{ action: { text: 'Called lab' } }] });
    await setup();
    await act(async () => {
      fireEvent.click(await screen.findByText('Mark reviewed'));
    });
    expect(await screen.findByText('Reviewed')).toBeInTheDocument();
    const updated = await medplum.readResource('DetectedIssue', created.id as string);
    expect(updated.mitigation?.map((m) => m.action.text)).toEqual(['Called lab', 'Reviewed']);
  });

  test('Disables the button while saving', async () => {
    await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await setup();
    const patchSpy = vi.spyOn(medplum, 'patchResource').mockReturnValue(new Promise(() => {}));
    const button = await screen.findByRole('button', { name: 'Mark reviewed' });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(patchSpy).toHaveBeenCalledTimes(1);
  });

  test('Does not overwrite an issue changed since it was loaded, and allows a retry', async () => {
    const created = await issue('unsolicited-diagnostic-report', `DiagnosticReport/${report.id}`);
    await setup();
    const button = await screen.findByRole('button', { name: 'Mark reviewed' });
    await medplum.updateResource<DetectedIssue>({ ...created, detail: 'Changed elsewhere' });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(await screen.findByRole('button', { name: 'Mark reviewed' })).toBeEnabled();
    const current = await medplum.readResource('DetectedIssue', created.id as string, { cache: 'reload' });
    expect(current.detail).toBe('Changed elsewhere');
    expect(current.mitigation).toBeUndefined();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    });
    expect(await screen.findByText('Reviewed')).toBeInTheDocument();
    const retried = await medplum.readResource('DetectedIssue', created.id as string, { cache: 'reload' });
    expect(retried.detail).toBe('Changed elsewhere');
    expect(retried.mitigation).toHaveLength(1);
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

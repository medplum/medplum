// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, getReferenceString, indexSearchParameter } from '@medplum/core';
import type { DetectedIssue, DiagnosticReport, Patient } from '@medplum/fhirtypes';
import { HomerDiagnosticReport } from '@medplum/mock';
import { useMedplum } from '@medplum/react-hooks';
import type { Meta } from '@storybook/react';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import { LabDetectedIssueAlert } from './LabDetectedIssueAlert';
import { LabReportContent } from './LabReportContent';

export default {
  title: 'Medplum/LabDetectedIssueAlert',
  component: LabDetectedIssueAlert,
} as Meta;

// MockClient doesn't index these by default, and the alert searches by them.
for (const [code, type] of [
  ['code', 'token'],
  ['implicated', 'reference'],
] as const) {
  indexSearchParameter({
    resourceType: 'SearchParameter',
    url: `http://hl7.org/fhir/SearchParameter/DetectedIssue-${code}`,
    name: code,
    status: 'draft',
    description: code,
    code,
    base: ['DetectedIssue'],
    type,
    expression: `DetectedIssue.${code}`,
  });
}

// A separate patient, so the patient-level issue doesn't show up in other stories.
const LabPatient: WithId<Patient> = {
  resourceType: 'Patient',
  id: 'lab-detected-issue-patient',
  name: [{ given: ['Marge'], family: 'Bouvier' }],
};

const LabReport: WithId<DiagnosticReport> = {
  ...HomerDiagnosticReport,
  id: 'lab-detected-issue-report',
  basedOn: undefined,
  subject: createReference(LabPatient),
};

function buildIssue(code: string, implicated: WithId<Patient> | WithId<DiagnosticReport>): WithId<DetectedIssue> {
  return {
    resourceType: 'DetectedIssue',
    id: `lab-detected-issue-${code}`,
    status: 'final',
    code: { coding: [{ system: 'https://www.medplum.com/integrations/health-gorilla/issue-type', code }] },
    implicated: [{ reference: getReferenceString(implicated) }],
  };
}

const LabIssues: WithId<DetectedIssue>[] = [
  buildIssue('unsolicited-diagnostic-report', LabReport),
  buildIssue('unknown-patient', LabPatient),
  { ...buildIssue('multiple-requisitions', LabReport), mitigation: [{ action: { text: 'Reviewed' } }] },
];

export const OnLabReport = (): JSX.Element => {
  const medplum = useMedplum();
  const [loaded, setLoaded] = useState(false);

  // Upsert by id so revisiting the story resets the reviewed state.
  useEffect(() => {
    Promise.all([LabPatient, LabReport, ...LabIssues].map((r) => medplum.updateResource(r)))
      .then(() => setLoaded(true))
      .catch(console.error);
  }, [medplum]);

  return loaded ? (
    <div style={{ padding: '1em' }}>
      <LabReportContent report={LabReport} />
    </div>
  ) : (
    <></>
  );
};

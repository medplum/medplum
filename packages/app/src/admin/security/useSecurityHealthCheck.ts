// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { normalizeErrorString } from '@medplum/core';
import type { AccessPolicy, AsyncJob, DocumentReference, ProjectMembership, Reference } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react';
import { useCallback, useState } from 'react';
import { getProjectId } from '../../utils';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

/**
 * The parts of the `$security-health-check` report that this page reads.
 * - `secretMaxAgeDays` is the age above which a client secret is reported as due for rotation.
 */
export interface SecurityReport {
  readonly checkedAt: string;
  readonly secretMaxAgeDays: number;
  readonly findings: SecurityFinding[];
  readonly admins: AdminEntry[];
  readonly clients: ClientEntry[];
}

/**
 * One finding. `membership` and `target` are set when it is about one member, and pick the page it links to.
 */
export interface SecurityFinding {
  readonly code: string;
  readonly severity: SecuritySeverity;
  readonly title: string;
  readonly description: string;
  readonly membership?: Reference<ProjectMembership>;
  readonly target?: Reference;
}

/**
 * Columns shared by the Admins and Clients tables.
 */
interface MembershipRow {
  readonly membership: Reference<ProjectMembership>;
  readonly profile: Reference;
  readonly name: string;
  readonly active: boolean;
  readonly accessPolicy: Reference<AccessPolicy>[];
}

export interface AdminEntry extends MembershipRow {
  readonly owner: boolean;
}

/**
 * A row of the Clients table.
 * - `ipRestricted` is unknown when `policiesResolved` is false, and `canWriteBots` is then only known when true.
 * - `secretAgeDays` is undefined when the client has no secret, and a minimum when `secretAgeIsLowerBound` is true.
 */
export interface ClientEntry extends MembershipRow {
  readonly admin: boolean;
  readonly hasPolicy: boolean;
  readonly policiesResolved: boolean;
  readonly ipRestricted: boolean;
  readonly canWriteBots: boolean;
  readonly secretAgeDays?: number;
  readonly secretAgeIsLowerBound: boolean;
}

export interface SecurityHealthCheckState {
  readonly loading: boolean;
  readonly result?: SecurityReport;
  readonly error?: string;
  readonly run: () => void;
}

/**
 * Runs the security health check on the server and shows the report it saved.
 * Nothing runs until `run` is called.
 * @returns The loading state, report, error and a callback to run the check.
 */
export function useSecurityHealthCheck(): SecurityHealthCheckState {
  const medplum = useMedplum();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SecurityReport>();
  const [error, setError] = useState<string>();

  const run = useCallback(() => {
    setLoading(true);
    setError(undefined);
    runCheck(medplum, getProjectId(medplum))
      .then(setResult)
      .catch((err) => setError(normalizeErrorString(err)))
      .finally(() => setLoading(false));
  }, [medplum]);

  return { loading, result, error, run };
}

async function runCheck(medplum: MedplumClient, projectId: string): Promise<SecurityReport> {
  const job = await medplum.startAsyncRequest<AsyncJob>(
    medplum.fhirUrl('Project', projectId, '$security-health-check').toString(),
    { pollStatusOnAccepted: true }
  );
  const report = job.output?.parameter?.find((p) => p.name === 'report')?.valueReference;
  if (job.status !== 'completed' || !report) {
    throw new Error('Security check failed');
  }
  return readReport(medplum, report as Reference<DocumentReference>);
}

/**
 * Reads a saved report: the DocumentReference, then its JSON attachment.
 * @param medplum - The Medplum client.
 * @param report - The saved report's DocumentReference.
 * @returns The report.
 */
async function readReport(medplum: MedplumClient, report: Reference<DocumentReference>): Promise<SecurityReport> {
  const doc = await medplum.readReference(report);
  const url = doc.content[0]?.attachment.url;
  if (!url) {
    throw new Error('Security check saved no report');
  }
  const blob = await medplum.download(url);
  return JSON.parse(await blob.text()) as SecurityReport;
}

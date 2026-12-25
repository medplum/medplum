// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { normalizeErrorString } from '@medplum/core';
import type {
  AccessPolicy,
  AsyncJob,
  DocumentReference,
  OperationOutcome,
  ProjectMembership,
  Reference,
} from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react';
import { useCallback, useEffect, useRef, useState } from 'react';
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

/**
 * - `savedReportUnreadable` is true when the project has a saved report that could not be read, for example because
 *   a super admin ran that check, or the admin who ran it has left the project.
 */
export interface SecurityHealthCheckState {
  readonly loading: boolean;
  readonly result?: SecurityReport;
  readonly error?: string;
  readonly savedReportUnreadable: boolean;
  readonly run: () => void;
}

/** The `DocumentReference.type` code the server gives a saved security report. */
export const SECURITY_REPORT_TYPE = {
  system: 'https://medplum.com/fhir/CodeSystem/document-type',
  code: 'security-health-check-report',
} as const;

/**
 * Shows the project's latest saved security report, and runs the security health check on the server to save a
 * new one.
 * The latest report is read when the component mounts. A read or run still in progress is cancelled when `run` is
 * called or the component unmounts.
 * @returns The loading state, report, error and a callback to run the check.
 */
export function useSecurityHealthCheck(): SecurityHealthCheckState {
  const medplum = useMedplum();
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<SecurityReport>();
  const [error, setError] = useState<string>();
  const [savedReportUnreadable, setSavedReportUnreadable] = useState(false);
  const controllerRef = useRef<AbortController>(undefined);

  const start = useCallback((task: (signal: AbortSignal) => Promise<SecurityReport | undefined>) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const { signal } = controller;
    task(signal)
      .then((report) => {
        if (!signal.aborted && report) {
          setResult(report);
        }
      })
      .catch((err) => {
        if (signal.aborted) {
          return;
        }
        if (err instanceof UnreadableReportError) {
          setSavedReportUnreadable(true);
        } else {
          setError(normalizeErrorString(err));
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    start((signal) => readLatestReport(medplum, getProjectId(medplum), signal));
    return () => controllerRef.current?.abort();
  }, [medplum, start]);

  const run = useCallback(() => {
    setLoading(true);
    setError(undefined);
    setSavedReportUnreadable(false);
    start((signal) => runCheck(medplum, getProjectId(medplum), signal));
  }, [medplum, start]);

  return { loading, result, error, savedReportUnreadable, run };
}

/** Thrown when the latest saved report exists but its attachment cannot be read. */
class UnreadableReportError extends Error {}

/**
 * Reads the project's most recent saved report, if the server wrote it.
 * `meta.author` is set by the server and never taken from a request, so a DocumentReference that a user created or
 * changed is not taken for a report. Its Binary can be changed only by those who can read it: the project's admins.
 * @param medplum - The Medplum client.
 * @param projectId - The project.
 * @param signal - Cancels the reads.
 * @returns The report, or undefined when the project has no saved report.
 * @throws UnreadableReportError when the report's attachment cannot be read.
 */
async function readLatestReport(
  medplum: MedplumClient,
  projectId: string,
  signal: AbortSignal
): Promise<SecurityReport | undefined> {
  const doc = await medplum.searchOne(
    'DocumentReference',
    {
      _project: projectId,
      type: `${SECURITY_REPORT_TYPE.system}|${SECURITY_REPORT_TYPE.code}`,
      _sort: '-date',
    },
    { signal, cache: 'no-cache' }
  );
  if (doc?.meta?.author?.reference !== 'system') {
    return undefined;
  }
  try {
    return await readAttachment(medplum, doc, signal);
  } catch (err) {
    if (signal.aborted) {
      throw err;
    }
    throw new UnreadableReportError('The last saved report could not be read', { cause: err });
  }
}

async function runCheck(medplum: MedplumClient, projectId: string, signal: AbortSignal): Promise<SecurityReport> {
  const job = await medplum.startAsyncRequest<AsyncJob>(
    medplum.fhirUrl('Project', projectId, '$security-health-check').toString(),
    { pollStatusOnAccepted: true, signal }
  );
  if (job.status !== 'completed') {
    throw new Error(getJobError(job));
  }
  const report = job.output?.parameter?.find((p) => p.name === 'report')?.valueReference;
  if (!report) {
    throw new Error('Security check saved no report');
  }
  const doc = await medplum.readReference(report as Reference<DocumentReference>, { signal });
  return readAttachment(medplum, doc, signal);
}

/**
 * Describes why a job did not complete, from the outcome or error message the server recorded on it.
 * @param job - The job that did not complete.
 * @returns The error message.
 */
function getJobError(job: AsyncJob): string {
  const parameters = job.output?.parameter;
  const outcome = parameters?.find((p) => p.name === 'outcome')?.resource as OperationOutcome | undefined;
  if (outcome) {
    return normalizeErrorString(outcome);
  }
  return parameters?.find((p) => p.name === 'error')?.valueString ?? 'Security check failed';
}

/**
 * Reads a saved report's JSON attachment.
 * @param medplum - The Medplum client.
 * @param doc - The saved report's DocumentReference.
 * @param signal - Cancels the read.
 * @returns The report.
 */
async function readAttachment(
  medplum: MedplumClient,
  doc: DocumentReference,
  signal: AbortSignal
): Promise<SecurityReport> {
  const url = doc.content[0]?.attachment.url;
  if (!url) {
    throw new Error('Security check saved no report');
  }
  const blob = await medplum.download(url, { signal });
  return JSON.parse(await blob.text()) as SecurityReport;
}

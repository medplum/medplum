// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { isNotFound, normalizeErrorString, normalizeOperationOutcome } from '@medplum/core';
import type { AsyncJob, Parameters } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react';
import { useCallback, useEffect, useState } from 'react';
import { getProjectId } from '../../utils';
import type { SecurityReport } from './report';
import { parseSecurityReport } from './report';

export interface SecurityHealthCheckState {
  readonly loading: boolean;
  readonly result?: SecurityReport;
  readonly error?: string;
  readonly reload: () => void;
}

/**
 * Shows the project's last saved security health check report, running a check first when there is none.
 * `reload` runs a new check on the server and shows its report.
 * @returns The loading state, report, error and a callback to run the check again.
 */
export function useSecurityHealthCheck(): SecurityHealthCheckState {
  const medplum = useMedplum();
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<SecurityReport>();
  const [error, setError] = useState<string>();
  const [runCount, setRunCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const projectId = getProjectId(medplum);
    const load = async (): Promise<Parameters> => {
      if (runCount === 0) {
        const saved = await readReport(medplum, projectId);
        if (saved) {
          return saved;
        }
      }
      await runCheck(medplum, projectId);
      return (await readReport(medplum, projectId)) ?? Promise.reject(new Error('Security check saved no report'));
    };
    load()
      .then((report) => {
        if (!cancelled) {
          setResult(parseSecurityReport(report));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(normalizeErrorString(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [medplum, runCount]);

  const reload = useCallback(() => {
    setLoading(true);
    setError(undefined);
    setRunCount((c) => c + 1);
  }, []);

  return { loading, result, error, reload };
}

async function readReport(medplum: MedplumClient, projectId: string): Promise<Parameters | undefined> {
  try {
    return await medplum.get<Parameters>(medplum.fhirUrl('Project', projectId, '$security-health-check-report'), {
      cache: 'no-cache',
    });
  } catch (err) {
    if (isNotFound(normalizeOperationOutcome(err))) {
      return undefined;
    }
    throw err;
  }
}

async function runCheck(medplum: MedplumClient, projectId: string): Promise<void> {
  const job = await medplum.startAsyncRequest<AsyncJob>(
    medplum.fhirUrl('Project', projectId, '$security-health-check').toString(),
    { pollStatusOnAccepted: true }
  );
  if (job.status !== 'completed') {
    throw new Error('Security check failed');
  }
}

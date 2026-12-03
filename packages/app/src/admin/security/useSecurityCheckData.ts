// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { isNotFound, normalizeErrorString, normalizeOperationOutcome } from '@medplum/core';
import type { AccessPolicy, Parameters, ParametersParameter, ProjectMembership, Reference } from '@medplum/fhirtypes';
import { useMedplum } from '@medplum/react';
import { useCallback, useEffect, useState } from 'react';
import { getProjectId } from '../../utils';
import type { AdminEntry, ClientEntry, SecurityFinding, SecuritySeverity } from './checks';

export interface SecurityCheckResult {
  readonly checkedAt: Date;
  readonly findings: SecurityFinding[];
  readonly admins: AdminEntry[];
  readonly clients: ClientEntry[];
}

export interface SecurityCheckState {
  readonly loading: boolean;
  readonly result?: SecurityCheckResult;
  readonly error?: string;
  readonly reload: () => void;
}

/**
 * Loads the project's last saved security report, running `$security-health-check` when there is none.
 * `reload` always runs a new check, which the server saves as the latest report.
 * @returns The loading state, findings, admin and client lists, and a reload callback.
 */
export function useSecurityCheckData(): SecurityCheckState {
  const medplum = useMedplum();
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<SecurityCheckResult>();
  const [error, setError] = useState<string>();
  const [runCount, setRunCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (runCount === 0 ? loadOrRunSecurityCheck(medplum) : runSecurityCheck(medplum))
      .then((params) => {
        if (!cancelled) {
          setResult(parseSecurityCheckResult(params));
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(normalizeErrorString(err));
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

/**
 * Returns the last saved report, or runs a new check when the project has none.
 * @param medplum - The Medplum client.
 * @returns The `$security-health-check` output.
 */
async function loadOrRunSecurityCheck(medplum: MedplumClient): Promise<Parameters> {
  const url = medplum.fhirUrl('Project', getProjectId(medplum), '$security-health-check-report');
  try {
    return await medplum.get<Parameters>(url, { cache: 'no-cache' });
  } catch (err) {
    if (isNotFound(normalizeOperationOutcome(err))) {
      return runSecurityCheck(medplum);
    }
    throw err;
  }
}

/**
 * Runs a new check. The server saves the result as the latest report.
 * @param medplum - The Medplum client.
 * @returns The `$security-health-check` output.
 */
async function runSecurityCheck(medplum: MedplumClient): Promise<Parameters> {
  const url = medplum.fhirUrl('Project', getProjectId(medplum), '$security-health-check');
  return medplum.post<Parameters>(url, { resourceType: 'Parameters' });
}

/**
 * Maps the operation's output Parameters to the page's result.
 * @param params - The `$security-health-check` output.
 * @returns The security check result.
 */
export function parseSecurityCheckResult(params: Parameters): SecurityCheckResult {
  const all = params.parameter ?? [];
  const named = (name: string): ParametersParameter[] => all.filter((p) => p.name === name);
  return {
    checkedAt: new Date(named('checkedAt')[0]?.valueDateTime ?? Date.now()),
    findings: named('finding').map((p) => {
      const part = parts(p);
      return {
        code: part.code('code'),
        severity: part.code('severity') as SecuritySeverity,
        title: part.string('title'),
        description: part.string('description'),
        membership: part.reference('membership') as Reference<ProjectMembership> | undefined,
        target: part.reference('target'),
      };
    }),
    admins: named('admin').map((p) => {
      const part = parts(p);
      return {
        membership: part.reference('membership') as Reference<ProjectMembership>,
        profile: part.reference('profile') as Reference,
        name: part.string('name'),
        owner: part.boolean('owner'),
        active: part.boolean('active'),
        accessPolicy: part.references('accessPolicy') as Reference<AccessPolicy>[],
      };
    }),
    clients: named('client').map((p) => {
      const part = parts(p);
      return {
        membership: part.reference('membership') as Reference<ProjectMembership>,
        profile: part.reference('profile') as Reference,
        name: part.string('name'),
        active: part.boolean('active'),
        admin: part.boolean('admin'),
        hasPolicy: part.boolean('hasPolicy'),
        policiesResolved: part.boolean('policiesResolved'),
        accessPolicy: part.references('accessPolicy') as Reference<AccessPolicy>[],
        ipRestricted: part.boolean('ipRestricted'),
        canWriteBots: part.boolean('canWriteBots'),
        secretAgeDays: part.find('secretAgeDays')?.valueInteger,
        secretAgeIsLowerBound: part.boolean('secretAgeIsLowerBound'),
      };
    }),
  };
}

function parts(param: ParametersParameter): {
  find: (name: string) => ParametersParameter | undefined;
  code: (name: string) => string;
  string: (name: string) => string;
  boolean: (name: string) => boolean;
  reference: (name: string) => Reference | undefined;
  references: (name: string) => Reference[];
} {
  const find = (name: string): ParametersParameter | undefined => param.part?.find((p) => p.name === name);
  return {
    find,
    code: (name) => find(name)?.valueCode ?? '',
    string: (name) => find(name)?.valueString ?? '',
    boolean: (name) => find(name)?.valueBoolean ?? false,
    reference: (name) => find(name)?.valueReference,
    references: (name) =>
      (param.part ?? []).filter((p) => p.name === name && p.valueReference).map((p) => p.valueReference as Reference),
  };
}

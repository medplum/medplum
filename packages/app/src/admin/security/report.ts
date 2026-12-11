// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy, Parameters, ParametersParameter, Reference } from '@medplum/fhirtypes';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

export const SEVERITY_ORDER: SecuritySeverity[] = ['critical', 'high', 'medium', 'low'];

export const SECRET_MAX_AGE_DAYS = 180;

/**
 * One finding from the server's security health check.
 * - `id` is unique within the report and used as the row key.
 * - `link` is the admin page to fix the finding on, when there is one.
 */
export interface SecurityFinding {
  readonly id: string;
  readonly code: string;
  readonly severity: SecuritySeverity;
  readonly title: string;
  readonly description: string;
  readonly link?: string;
}

/**
 * A membership with project admin privileges.
 */
export interface AdminEntry {
  readonly membershipId: string;
  readonly name: string;
  readonly profileType: string;
  readonly link: string;
  readonly isOwner: boolean;
  readonly active: boolean;
  readonly accessPolicies: Reference<AccessPolicy>[];
}

/**
 * Security posture of one client application membership.
 * - `policiesResolved` is false when an assigned policy could not be read.
 *   `ipRestricted` is then unknown, and `canWriteBots` is only known when true.
 * - `secretAgeDays` is undefined when the client has no secret.
 *   `secretAgeIsLowerBound` is true when history ended before the secret was set, so the age is a minimum.
 */
export interface ClientEntry {
  readonly membershipId: string;
  readonly name: string;
  readonly link: string;
  readonly active: boolean;
  readonly admin: boolean;
  readonly hasPolicy: boolean;
  readonly policiesResolved: boolean;
  readonly accessPolicies: Reference<AccessPolicy>[];
  readonly ipRestricted: boolean;
  readonly canWriteBots: boolean;
  readonly secretAgeDays?: number;
  readonly secretAgeIsLowerBound: boolean;
}

export interface SecurityReport {
  readonly checkedAt: string;
  readonly findings: SecurityFinding[];
  readonly admins: AdminEntry[];
  readonly clients: ClientEntry[];
}

const PAGE_LINKS: Record<string, string> = {
  'staff-admins': '/admin/users',
  'staff-public-email': '/admin/users',
  'email-domain-lock': '/admin/settings',
};

/**
 * Returns true for findings about admin privileges, which are also shown on the Admins tab.
 * @param finding - A security finding.
 * @returns True for the staff admin count and client admin findings.
 */
export function isAdminFinding(finding: SecurityFinding): boolean {
  return finding.code === 'staff-admins' || finding.code === 'client-admin';
}

/**
 * Converts the `$security-health-check-report` output to the rows shown on the page.
 * @param report - The saved report.
 * @returns The findings, admins and clients.
 */
export function parseSecurityReport(report: Parameters): SecurityReport {
  const params = report.parameter ?? [];
  const named = (name: string): ParametersParameter[] => params.filter((p) => p.name === name);
  return {
    checkedAt: params.find((p) => p.name === 'checkedAt')?.valueDateTime ?? '',
    findings: named('finding').map(parseFinding),
    admins: named('admin').map(parseAdmin),
    clients: named('client').map(parseClient),
  };
}

function parseFinding(param: ParametersParameter, index: number): SecurityFinding {
  const code = getPart(param, 'code')?.valueCode ?? '';
  const membership = getPart(param, 'membership')?.valueReference;
  const target = getPart(param, 'target')?.valueReference;
  let link = PAGE_LINKS[code];
  if (code === 'client-secret-age' && target?.reference) {
    link = `/${target.reference}`;
  } else if (membership && target) {
    link = getMembershipLink(membership, target);
  }
  return {
    id: String(index),
    code,
    severity: getPart(param, 'severity')?.valueCode as SecuritySeverity,
    title: getPart(param, 'title')?.valueString ?? '',
    description: getPart(param, 'description')?.valueString ?? '',
    link,
  };
}

function parseAdmin(param: ParametersParameter): AdminEntry {
  const membership = getPart(param, 'membership')?.valueReference as Reference;
  const profile = getPart(param, 'profile')?.valueReference as Reference;
  return {
    membershipId: membership.reference ?? '',
    name: getPart(param, 'name')?.valueString ?? '',
    profileType: profile.reference?.split('/')[0] ?? 'Unknown',
    link: getMembershipLink(membership, profile),
    isOwner: !!getPart(param, 'owner')?.valueBoolean,
    active: !!getPart(param, 'active')?.valueBoolean,
    accessPolicies: getPolicies(param),
  };
}

function parseClient(param: ParametersParameter): ClientEntry {
  const membership = getPart(param, 'membership')?.valueReference as Reference;
  const profile = getPart(param, 'profile')?.valueReference as Reference;
  return {
    membershipId: membership.reference ?? '',
    name: getPart(param, 'name')?.valueString ?? '',
    link: getMembershipLink(membership, profile),
    active: !!getPart(param, 'active')?.valueBoolean,
    admin: !!getPart(param, 'admin')?.valueBoolean,
    hasPolicy: !!getPart(param, 'hasPolicy')?.valueBoolean,
    policiesResolved: !!getPart(param, 'policiesResolved')?.valueBoolean,
    accessPolicies: getPolicies(param),
    ipRestricted: !!getPart(param, 'ipRestricted')?.valueBoolean,
    canWriteBots: !!getPart(param, 'canWriteBots')?.valueBoolean,
    secretAgeDays: getPart(param, 'secretAgeDays')?.valueInteger,
    secretAgeIsLowerBound: !!getPart(param, 'secretAgeIsLowerBound')?.valueBoolean,
  };
}

function getPart(param: ParametersParameter, name: string): ParametersParameter | undefined {
  return param.part?.find((p) => p.name === name);
}

function getPolicies(param: ParametersParameter): Reference<AccessPolicy>[] {
  return (param.part ?? [])
    .filter((p) => p.name === 'accessPolicy' && p.valueReference)
    .map((p) => p.valueReference as Reference<AccessPolicy>);
}

function getMembershipLink(membership: Reference, profile: Reference): string {
  const id = membership.reference?.split('/')[1];
  const profileType = profile.reference?.split('/')[0];
  if (profileType === 'ClientApplication') {
    return `/admin/clients/${id}`;
  }
  if (profileType === 'Bot') {
    return `/admin/bots/${id}`;
  }
  return `/admin/users/${id}`;
}

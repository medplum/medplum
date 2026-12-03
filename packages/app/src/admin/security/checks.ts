// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy, ProjectMembership, Reference } from '@medplum/fhirtypes';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

export const SEVERITY_ORDER: SecuritySeverity[] = ['critical', 'high', 'medium', 'low'];

export const SECRET_MAX_AGE_DAYS = 180;

/**
 * One finding from the `$security-health-check` operation.
 * - `code` names the check that produced it.
 * - `membership` is the membership the finding is about; summary findings have none.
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
 * A membership with project admin privileges.
 */
export interface AdminEntry {
  readonly membership: Reference<ProjectMembership>;
  readonly profile: Reference;
  readonly name: string;
  readonly owner: boolean;
  readonly active: boolean;
  readonly accessPolicy: Reference<AccessPolicy>[];
}

/**
 * Security posture of one client application membership.
 * - `policiesResolved` is false when an assigned policy could not be read.
 *   `ipRestricted` is then unknown, and `canWriteBots` is only known when true.
 * - `secretAgeDays` is undefined when the client has no secret.
 *   `secretAgeIsLowerBound` is true when history ended before the secret was set, so the age is a minimum.
 */
export interface ClientEntry {
  readonly membership: Reference<ProjectMembership>;
  readonly profile: Reference;
  readonly name: string;
  readonly active: boolean;
  readonly admin: boolean;
  readonly hasPolicy: boolean;
  readonly policiesResolved: boolean;
  readonly accessPolicy: Reference<AccessPolicy>[];
  readonly ipRestricted: boolean;
  readonly canWriteBots: boolean;
  readonly secretAgeDays?: number;
  readonly secretAgeIsLowerBound: boolean;
}

/**
 * Returns true for findings about admin privileges, which are also shown on the Admins tab.
 * @param finding - A security finding.
 * @returns True for the staff admin count and client admin findings.
 */
export function isAdminFinding(finding: SecurityFinding): boolean {
  return finding.code === 'staff-admins' || finding.code === 'client-admin';
}

/**
 * Returns a unique key for a finding: its check code plus the membership it is about.
 * @param finding - A security finding.
 * @returns The key.
 */
export function getFindingKey(finding: SecurityFinding): string {
  return `${finding.code}/${finding.membership?.reference ?? ''}`;
}

/**
 * Returns the admin page where a finding can be fixed.
 * @param finding - A security finding.
 * @returns The link, or undefined when there is no page to link to.
 */
export function getFindingLink(finding: SecurityFinding): string | undefined {
  switch (finding.code) {
    case 'staff-public-email':
      return '/admin/users';
    case 'email-domain-lock':
      return '/admin/settings';
    case 'client-secret-age':
      return finding.target?.reference ? `/${finding.target.reference}` : undefined;
  }
  if (!finding.membership?.reference) {
    return undefined;
  }
  return getMembershipLink(finding.membership, finding.target);
}

/**
 * Returns the admin page for a membership, based on its profile type.
 * @param membership - The membership reference.
 * @param profile - The membership's profile.
 * @returns The admin page link.
 */
export function getMembershipLink(membership: Reference<ProjectMembership>, profile: Reference | undefined): string {
  const membershipId = membership.reference?.split('/')[1];
  const profileType = profile?.reference?.split('/')[0];
  if (profileType === 'ClientApplication') {
    return `/admin/clients/${membershipId}`;
  }
  if (profileType === 'Bot') {
    return `/admin/bots/${membershipId}`;
  }
  return `/admin/users/${membershipId}`;
}

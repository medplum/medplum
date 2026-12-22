// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, accessPolicySupportsInteraction, createReference, resolveId } from '@medplum/core';
import type { AccessPolicy, Project, ProjectMembership, Reference, ResourceType, User } from '@medplum/fhirtypes';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

export const SEVERITY_ORDER: SecuritySeverity[] = ['critical', 'high', 'medium', 'low'];

export const MAX_STAFF_ADMINS = 3;
export const MAX_STAFF_ADMIN_RATIO = 0.25;
export const MIN_STAFF_FOR_ADMIN_RATIO = 8;
export const SECRET_MAX_AGE_DAYS = 180;
export const MAX_FINDINGS_PER_CHECK = 100;
export const MAX_FINDINGS = 1000;

const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
]);

/**
 * - `code` names the check that produced it, such as `client-no-policy`.
 * - `membership` is the membership the finding is about, when it is about one.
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
 * When a client's current secret was set.
 * - `atLeast` is true when history could not be read back far enough, so `setAt` is the latest possible time.
 * - `historyDenied` is true when that is because the caller cannot read the client's history.
 */
export interface SecretRotation {
  readonly setAt: Date;
  readonly atLeast: boolean;
  readonly historyDenied?: boolean;
}

/**
 * Patient memberships found by one targeted search.
 * - `memberships` holds at most `MAX_FINDINGS_PER_CHECK` results; `hasMore` is true when the search found more.
 * - `incomplete` is true when the search stopped before reading every patient membership.
 */
export interface PatientSearchResult {
  readonly memberships: ProjectMembership[];
  readonly hasMore: boolean;
  readonly incomplete?: boolean;
}

/** An area of the project the check can miss when the caller's access hides part of it. */
export type UncheckedArea = 'members' | 'access-policies' | 'clients' | 'client-secrets' | 'staff-emails';

const UNCHECKED_AREA_LABELS: Record<UncheckedArea, string> = {
  members: 'project members',
  'access-policies': 'access policies',
  clients: 'client applications',
  'client-secrets': 'client secret ages',
  'staff-emails': 'staff email addresses',
};

/** The fields that lead to false findings when they are missing, such as reporting that a member has no access policy. */
const REQUIRED_FIELDS: Partial<Record<ResourceType, string[]>> = {
  ProjectMembership: ['accessPolicy', 'access', 'active', 'admin', 'profile', 'user'],
  AccessPolicy: ['resource', 'ipAccessRule'],
};

/**
 * Finds the resource types on which an access policy hides a field that the checks cannot do without.
 * @param accessPolicy - The caller's effective access policy, if any.
 * @returns The resource types with a hidden required field.
 */
export function getTypesHidingRequiredFields(accessPolicy: AccessPolicy | undefined): string[] {
  const types = accessPolicy?.resource
    ?.filter((r) =>
      r.hiddenFields?.some((field) => REQUIRED_FIELDS[r.resourceType as ResourceType]?.includes(field.split('.')[0]))
    )
    .map((r) => r.resourceType);
  return [...new Set(types)];
}

/**
 * - `memberships` are the project's non-Patient memberships.
 * - `accessPolicies` are the policies that could be read, from the project and its linked projects.
 * - `secretRotations` maps a ClientApplication reference string to when its current secret was set.
 * - `names` maps membership profile references to the profile's current name.
 * - `patientAdmins` are the project's Patient memberships with admin privileges, active or not.
 * - `patientsWithoutPolicy`, `patientsWithWildcardPolicy` and `patientsWithUnresolvedPolicy` are active Patient
 *   memberships found by targeted searches.
 * - `uncheckedAreas` are the areas that the caller's access did not fully cover.
 */
export interface SecurityCheckInput {
  readonly project: Project;
  readonly memberships: ProjectMembership[];
  readonly accessPolicies: AccessPolicy[];
  readonly users: User[];
  readonly secretRotations: Map<string, SecretRotation>;
  readonly names: Map<string, string>;
  readonly patientAdmins: ProjectMembership[];
  readonly patientsWithoutPolicy: PatientSearchResult;
  readonly patientsWithWildcardPolicy: PatientSearchResult;
  readonly patientsWithUnresolvedPolicy: PatientSearchResult;
  readonly uncheckedAreas: UncheckedArea[];
  readonly now: Date;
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
 * - `hasPolicy` is false when the membership has no access policy.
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
 * The saved security health check report.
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
 * Lists every membership with project admin privileges, including users, bots and clients.
 * @param input - The project resources to analyze.
 * @returns Admin memberships, owner first, then by profile type and name.
 */
export function listAdmins(input: SecurityCheckInput): AdminEntry[] {
  const owner = input.project.owner?.reference;
  return [...input.memberships, ...input.patientAdmins]
    .filter((m) => m.admin)
    .map((membership) => ({
      membership: createReference(membership),
      profile: membership.profile,
      name: getMembershipName(membership, input.names),
      owner: !!owner && owner === membership.user.reference,
      active: membership.active !== false,
      accessPolicy: getPolicyReferences(membership),
    }))
    .sort(
      (a, b) =>
        Number(b.owner) - Number(a.owner) ||
        (getProfileType(a.profile) ?? '').localeCompare(getProfileType(b.profile) ?? '') ||
        a.name.localeCompare(b.name)
    );
}

/**
 * Lists every client application membership.
 * @param input - The project resources to analyze.
 * @returns Client entries, riskiest first: no policy, then no IP restriction, then by name.
 */
export function listClients(input: SecurityCheckInput): ClientEntry[] {
  const policiesByRef = getPoliciesByRef(input.accessPolicies);
  return input.memberships
    .filter((m) => getProfileType(m.profile) === 'ClientApplication')
    .map((membership) => {
      const resolved = resolvePolicies(membership, policiesByRef);
      const secretAge = getSecretAge(membership.profile, input);
      return {
        membership: createReference(membership),
        profile: membership.profile,
        name: getMembershipName(membership, input.names),
        active: membership.active !== false,
        admin: !!membership.admin,
        hasPolicy: !!resolved,
        policiesResolved: resolved?.complete ?? true,
        accessPolicy: getPolicyReferences(membership),
        ipRestricted: !!resolved?.complete && hasIpRestriction(resolved.policies),
        canWriteBots: !resolved || canWrite(resolved.policies, 'Bot'),
        secretAgeDays: secretAge?.days,
        secretAgeIsLowerBound: secretAge?.atLeast ?? false,
      };
    })
    .sort(
      (a, b) =>
        Number(a.hasPolicy) - Number(b.hasPolicy) ||
        Number(a.ipRestricted) - Number(b.ipRestricted) ||
        a.name.localeCompare(b.name)
    );
}

/**
 * Runs all deterministic security checks against a project's configuration.
 * Each check keeps at most `MAX_FINDINGS_PER_CHECK` findings and the total is capped at `MAX_FINDINGS`; findings
 * beyond a cap are replaced by a summary finding.
 * A `partial-coverage` finding is added last, past the cap, when the caller's access hid part of the project.
 * @param input - The project resources to analyze.
 * @returns Findings sorted by severity, most severe first.
 */
export function analyzeProjectSecurity(input: SecurityCheckInput): SecurityFinding[] {
  const policiesByRef = getPoliciesByRef(input.accessPolicies);
  const active = input.memberships.filter((m) => m.active !== false);
  const findings: SecurityFinding[] = [];

  for (const membership of active) {
    findings.push(...checkMembership(membership, policiesByRef, input));
  }
  findings.push(...checkAdmins(active));
  findings.push(...checkStaffEmails(input.project, active, input.users));
  findings.push(...checkPatients(input));

  const truncated = new Set<string>();
  if (input.patientsWithoutPolicy.hasMore) {
    truncated.add('patient-no-policy');
  }
  if (input.patientsWithWildcardPolicy.hasMore) {
    truncated.add('patient-wildcard-policy');
  }
  if (input.patientsWithUnresolvedPolicy.hasMore) {
    truncated.add('patient-policy-unresolved');
  }
  const capped = capPerCheck(sortFindings(findings), truncated);
  if (input.patientsWithUnresolvedPolicy.incomplete) {
    capped.push({
      code: 'patient-policy-unresolved',
      severity: 'medium',
      title: 'Not every patient access policy was evaluated',
      description:
        'This check stopped before reading every patient membership with an access policy, so it may have missed patients whose access policy could not be read. Fix any listed issues and run the check again.',
    });
  }
  return [...capTotal(sortFindings(capped)), ...getCoverageFindings(input.uncheckedAreas)];
}

function getCoverageFindings(areas: UncheckedArea[]): SecurityFinding[] {
  if (areas.length === 0) {
    return [];
  }
  return [
    {
      code: 'partial-coverage',
      severity: 'low',
      title: 'Your access does not cover the whole project',
      description: `This check only reads what your account can access, so there may be issues it did not find. Not fully checked: ${areas.map((area) => UNCHECKED_AREA_LABELS[area]).join(', ')}.`,
    },
  ];
}

/**
 * Returns the ids of policies that grant access to every resource type without criteria.
 * Patient memberships assigned one of these can read other patients' data.
 * @param accessPolicies - The access policies to inspect.
 * @returns The ids of the wildcard policies.
 */
export function getWildcardPolicyIds(accessPolicies: AccessPolicy[]): string[] {
  return accessPolicies.filter((p) => grantsWildcard([p])).map((p) => p.id as string);
}

function sortFindings(findings: SecurityFinding[]): SecurityFinding[] {
  return findings.sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.title.localeCompare(b.title)
  );
}

/**
 * Keeps the first `MAX_FINDINGS_PER_CHECK` findings of each check and summarizes the rest.
 * @param findings - Findings sorted by severity.
 * @param truncated - Checks whose findings were already limited by a search that found more.
 * @returns The kept findings plus one summary finding per check that overflowed.
 */
function capPerCheck(findings: SecurityFinding[], truncated: Set<string>): SecurityFinding[] {
  const byCheck = new Map<string, SecurityFinding[]>();
  for (const finding of findings) {
    const group = byCheck.get(finding.code);
    if (group) {
      group.push(finding);
    } else {
      byCheck.set(finding.code, [finding]);
    }
  }
  const result: SecurityFinding[] = [];
  for (const [code, group] of byCheck) {
    const kept = group.slice(0, MAX_FINDINGS_PER_CHECK);
    result.push(...kept);
    if (group.length > kept.length) {
      const example = group[kept.length];
      result.push({
        code,
        severity: example.severity,
        title: `…and ${group.length - kept.length} more findings like "${example.title}"`,
        description: `This check found ${group.length} issues. Only the first ${kept.length} are listed. Fix those and run the check again to see the rest.`,
      });
    } else if (truncated.has(code)) {
      result.push({
        code,
        severity: group[0].severity,
        title: `…and more findings like "${group[0].title}"`,
        description: `This check found more than ${kept.length} issues. Only the first ${kept.length} are listed. Fix those and run the check again to see the rest.`,
      });
    }
  }
  return result;
}

function capTotal(findings: SecurityFinding[]): SecurityFinding[] {
  if (findings.length <= MAX_FINDINGS) {
    return findings;
  }
  const dropped = findings.slice(MAX_FINDINGS);
  return [
    ...findings.slice(0, MAX_FINDINGS),
    {
      code: 'findings-truncated',
      severity: dropped[0].severity,
      title: `…and ${dropped.length} more findings`,
      description: `This check found ${findings.length} issues. Only the first ${MAX_FINDINGS} are listed. Fix those and run the check again to see the rest.`,
    },
  ];
}

function checkMembership(
  membership: ProjectMembership,
  policiesByRef: Map<string, AccessPolicy>,
  input: SecurityCheckInput
): SecurityFinding[] {
  const profileType = getProfileType(membership.profile);
  const name = getMembershipName(membership, input.names);
  const resolved = resolvePolicies(membership, policiesByRef);
  if (profileType === 'ClientApplication') {
    return [...checkClientPolicies(membership, name, resolved), ...checkClientSecret(membership, name, input)];
  }
  if (resolved) {
    return resolved.complete ? [] : [getUnresolvedPolicyFinding(membership, name)];
  }
  return [
    {
      membership: createReference(membership),
      target: membership.profile,
      code: 'no-policy',
      severity: 'high',
      title: `${profileType ?? 'Member'} "${name}" has no access policy`,
      description:
        'Members without an access policy can read and write every resource in the project. Assign an access policy that grants only what this member needs.',
    },
  ];
}

function checkClientPolicies(
  membership: ProjectMembership,
  name: string,
  resolved: ResolvedPolicies | undefined
): SecurityFinding[] {
  const base = { membership: createReference(membership), target: membership.profile };
  if (membership.admin) {
    const adminFinding = getClientAdminFinding(membership, name, resolved);
    return resolved && !resolved.complete
      ? [adminFinding, getUnresolvedPolicyFinding(membership, name)]
      : [adminFinding];
  }
  if (!resolved) {
    return [
      {
        ...base,
        code: 'client-no-policy',
        severity: 'critical',
        title: `Client "${name}" has no access policy or IP restriction`,
        description:
          'This client can read and write every resource in the project from any IP address. If its credentials leak, all project data is exposed. Assign an access policy with IP restrictions.',
      },
    ];
  }
  if (!resolved.complete) {
    return [getUnresolvedPolicyFinding(membership, name)];
  }
  const ipRestricted = hasIpRestriction(resolved.policies);
  if (canWrite(resolved.policies, 'Bot')) {
    return [
      {
        ...base,
        code: 'client-writes-bots',
        severity: ipRestricted ? 'medium' : 'high',
        title: ipRestricted
          ? `Client "${name}" can create or modify Bots`
          : `Client "${name}" can create or modify Bots from any IP address`,
        description:
          'Bots run code inside your project. A client that can write Bots can run arbitrary code with access to your data. Remove Bot write access from the client access policy unless it deploys Bots.',
      },
    ];
  }
  if (ipRestricted) {
    return [];
  }
  return [
    {
      ...base,
      code: 'client-no-ip',
      severity: 'medium',
      title: `Client "${name}" has no IP restriction`,
      description:
        'This client can authenticate from any IP address. If it runs on known infrastructure, add IP access rules to its access policy.',
    },
  ];
}

function checkClientSecret(membership: ProjectMembership, name: string, input: SecurityCheckInput): SecurityFinding[] {
  const secretAge = getSecretAge(membership.profile, input);
  if (!secretAge || secretAge.days <= SECRET_MAX_AGE_DAYS) {
    return [];
  }
  return [
    {
      membership: createReference(membership),
      target: membership.profile,
      code: 'client-secret-age',
      severity: 'medium',
      title: `Client "${name}" secret has not been rotated in ${secretAge.atLeast ? 'at least ' : ''}${secretAge.days} days`,
      description: `Rotate client secrets at least every ${SECRET_MAX_AGE_DAYS} days to limit the impact of a leaked credential.`,
    },
  ];
}

/**
 * Builds findings for active Patient memberships found by the targeted searches.
 * @param input - The project resources to analyze.
 * @returns One finding per active Patient admin, and per Patient membership without an access policy, with a
 * wildcard policy, or whose policies could not be read.
 */
function checkPatients(input: SecurityCheckInput): SecurityFinding[] {
  const description =
    'This patient can access resources belonging to other patients. Patient access policies should be limited to the patient compartment.';
  const toFinding = (membership: ProjectMembership, code: string, title: string): SecurityFinding => ({
    code,
    severity: 'high',
    title,
    description,
    membership: createReference(membership),
    target: membership.profile,
  });
  return [
    ...input.patientAdmins
      .filter((m) => m.admin && m.active !== false)
      .map((m) => ({
        code: 'patient-admin',
        severity: 'critical' as const,
        title: `Patient "${getMembershipName(m, input.names)}" is a project admin`,
        description:
          'Admins can manage memberships, access policies and project settings. Patient memberships should never be project admins. Remove admin from this membership.',
        membership: createReference(m),
        target: m.profile,
      })),
    ...input.patientsWithoutPolicy.memberships.map((m) =>
      toFinding(m, 'patient-no-policy', `Patient "${getMembershipName(m, input.names)}" has no access policy`)
    ),
    ...input.patientsWithWildcardPolicy.memberships.map((m) =>
      toFinding(
        m,
        'patient-wildcard-policy',
        `Patient "${getMembershipName(m, input.names)}" has a wildcard access policy`
      )
    ),
    ...input.patientsWithUnresolvedPolicy.memberships.map((m) =>
      getUnresolvedPolicyFinding(m, getMembershipName(m, input.names), 'patient-policy-unresolved')
    ),
  ];
}

function checkAdmins(memberships: ProjectMembership[]): SecurityFinding[] {
  const staff = memberships.filter((m) => getProfileType(m.profile) === 'Practitioner');
  const staffAdminCount = staff.filter((m) => m.admin).length;
  const tooMany =
    staffAdminCount > MAX_STAFF_ADMINS ||
    (staff.length >= MIN_STAFF_FOR_ADMIN_RATIO && staffAdminCount / staff.length > MAX_STAFF_ADMIN_RATIO);
  if (!tooMany) {
    return [];
  }
  return [
    {
      code: 'staff-admins',
      severity: 'medium',
      title: `${staffAdminCount} of ${staff.length} staff members are project admins`,
      description:
        'Admins can manage memberships, access policies and project settings. Review the Admins tab and remove admin from members who do not need it.',
    },
  ];
}

/**
 * Flags staff users on public email providers, even when the project has a domain lock, and suggests a domain lock
 * when staff company addresses share one or two domains and no lock is set.
 * @param project - The project, with its settings.
 * @param memberships - Active project memberships.
 * @param users - The project's staff users.
 * @returns Email findings.
 */
function checkStaffEmails(project: Project, memberships: ProjectMembership[], users: User[]): SecurityFinding[] {
  const staffUserIds = new Set(
    memberships.filter((m) => getProfileType(m.profile) === 'Practitioner').map((m) => resolveId(m.user))
  );
  const publicEmails: string[] = [];
  const domains = new Set<string>();
  for (const user of users) {
    if (!staffUserIds.has(user.id) || !user.email) {
      continue;
    }
    const domain = user.email.slice(user.email.lastIndexOf('@') + 1).toLowerCase();
    if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
      publicEmails.push(user.email);
    } else {
      domains.add(domain);
    }
  }

  const findings: SecurityFinding[] = [];
  if (publicEmails.length > 0) {
    publicEmails.sort((a, b) => a.localeCompare(b));
    findings.push({
      code: 'staff-public-email',
      severity: 'medium',
      title: `${publicEmails.length} staff ${publicEmails.length === 1 ? 'user has' : 'users have'} a public email address`,
      description: `Staff accounts on public email providers cannot be limited by an email domain lock. Use company email addresses for staff accounts: ${publicEmails.join(', ')}.`,
    });
  }

  const locked = project.setting?.some((s) => s.name === 'allowedPractitionerEmailDomain' && s.valueString);
  if (!locked && staffUserIds.size >= 2 && domains.size > 0 && domains.size <= 2) {
    const list = [...domains].sort((a, b) => a.localeCompare(b)).join(', ');
    findings.push({
      code: 'email-domain-lock',
      severity: 'medium',
      title: 'Staff email domains are not locked down',
      description: `Staff users have ${list} email addresses. Add an "allowedPractitionerEmailDomain" project setting for each so that only these domains can be invited.`,
    });
  }
  return findings;
}

function getPoliciesByRef(accessPolicies: AccessPolicy[]): Map<string, AccessPolicy> {
  return new Map(accessPolicies.map((p) => [`AccessPolicy/${p.id}`, p]));
}

/**
 * Returns the access policy references assigned to a membership, in the order the server applies them.
 * @param membership - The project membership.
 * @returns The `accessPolicy` reference followed by each `access` policy reference.
 */
export function getPolicyReferences(membership: ProjectMembership): Reference<AccessPolicy>[] {
  return [membership.accessPolicy, ...(membership.access?.map((a) => a.policy) ?? [])].filter(
    (r): r is Reference<AccessPolicy> => !!r?.reference
  );
}

function getSecretAge(client: Reference, input: SecurityCheckInput): { days: number; atLeast: boolean } | undefined {
  const rotation = input.secretRotations.get(client.reference ?? '');
  if (!rotation) {
    return undefined;
  }
  return {
    days: Math.floor((input.now.getTime() - rotation.setAt.getTime()) / 86_400_000),
    atLeast: rotation.atLeast,
  };
}

/**
 * The access policies assigned to a membership that could be read.
 * - `complete` is false when at least one assigned policy could not be loaded.
 */
interface ResolvedPolicies {
  readonly policies: AccessPolicy[];
  readonly complete: boolean;
}

/**
 * Looks up a membership's assigned access policies in membership order.
 * @param membership - The project membership.
 * @param policiesByRef - Readable access policies keyed by reference string.
 * @returns The resolved policies, or undefined when the membership has no access policy at all.
 */
function resolvePolicies(
  membership: ProjectMembership,
  policiesByRef: Map<string, AccessPolicy>
): ResolvedPolicies | undefined {
  const refs = getPolicyReferences(membership);
  if (refs.length === 0) {
    return undefined;
  }
  const policies = refs.map((r) => policiesByRef.get(r.reference as string)).filter((p): p is AccessPolicy => !!p);
  return { policies, complete: policies.length === refs.length };
}

/**
 * Builds the single finding for an admin client, ranked by what its access policy still allows.
 * - No access policy: critical, since the client can also read and write every resource from any IP address.
 * - Bot write access: high, or medium when IP restricted.
 * - No IP restriction: medium.
 * - Otherwise, or when a policy could not be loaded: low.
 * @param membership - The admin client's membership.
 * @param name - The client's current name.
 * @param resolved - The client's resolved access policies.
 * @returns The admin client finding.
 */
function getClientAdminFinding(
  membership: ProjectMembership,
  name: string,
  resolved: ResolvedPolicies | undefined
): SecurityFinding {
  const base = { code: 'client-admin', membership: createReference(membership), target: membership.profile };
  const adminRisk =
    'Admin clients can manage memberships, access policies and project settings. Remove admin unless this client needs to administer the project.';

  if (!resolved) {
    return {
      ...base,
      severity: 'critical',
      title: `Client "${name}" is a project admin with no access policy`,
      description: `${adminRisk} Without an access policy it can also read and write every resource, including Bots, from any IP address. Assign an access policy with IP restrictions.`,
    };
  }

  const ipRestricted = resolved.complete && hasIpRestriction(resolved.policies);
  if (resolved.complete && canWrite(resolved.policies, 'Bot')) {
    return {
      ...base,
      severity: ipRestricted ? 'medium' : 'high',
      title: ipRestricted
        ? `Client "${name}" is a project admin and can deploy Bots`
        : `Client "${name}" is a project admin and can deploy Bots from any IP address`,
      description: `${adminRisk} Bots run code with access to all project data, so remove Bot write access from its access policy unless it deploys Bots.`,
    };
  }
  if (resolved.complete && !ipRestricted) {
    return {
      ...base,
      severity: 'medium',
      title: `Client "${name}" is a project admin with no IP restriction`,
      description: `${adminRisk} If it runs on known infrastructure, add IP access rules to its access policy.`,
    };
  }
  return { ...base, severity: 'low', title: `Client "${name}" is a project admin`, description: adminRisk };
}

function getUnresolvedPolicyFinding(
  membership: ProjectMembership,
  name: string,
  code: 'policy-unresolved' | 'patient-policy-unresolved' = 'policy-unresolved'
): SecurityFinding {
  return {
    code,
    severity: 'medium',
    title: `Access policy for "${name}" could not be fully evaluated`,
    description:
      'At least one access policy assigned to this member could not be read, for example because it was deleted, belongs to another project, or is outside your access. Its IP restrictions and permissions were not checked.',
    membership: createReference(membership),
    target: membership.profile,
  };
}

/**
 * Returns true when the first wildcard IP access rule is a block rule.
 * Rules are evaluated across policies in membership order, first match wins, as in `checkIpAccessRules`.
 * Heuristic only: allow rules before the block are not weighed, and `matchesIpAccessRule` matches dotted prefixes,
 * so `allow 52` then `block *` counts as restricted while admitting 52.0.0.0/8. Flagging very short allow prefixes is
 * a candidate for a later iteration.
 * @param policies - The membership's access policies, in membership order.
 * @returns True if the first wildcard rule blocks.
 */
function hasIpRestriction(policies: AccessPolicy[]): boolean {
  const wildcard = policies.flatMap((p) => p.ipAccessRule ?? []).find((r) => r.value === '*');
  return wildcard?.action === 'block';
}

function canWrite(policies: AccessPolicy[], resourceType: ResourceType): boolean {
  return policies.some(
    (p) =>
      accessPolicySupportsInteraction(p, AccessPolicyInteraction.CREATE, resourceType) ||
      accessPolicySupportsInteraction(p, AccessPolicyInteraction.UPDATE, resourceType)
  );
}

function grantsWildcard(policies: AccessPolicy[]): boolean {
  return policies.some((p) => p.resource?.some((r) => r.resourceType === '*' && !r.criteria && !r.compartment));
}

function getProfileType(profile: Reference): string | undefined {
  return profile.reference?.split('/')[0];
}

/**
 * Returns the profile's current name, falling back to the reference.
 * @param membership - The project membership.
 * @param names - Current profile names keyed by reference string.
 * @returns The profile's name.
 */
function getMembershipName(membership: ProjectMembership, names: Map<string, string>): string {
  const reference = membership.profile.reference;
  return (reference && names.get(reference)) || reference || 'Unknown';
}

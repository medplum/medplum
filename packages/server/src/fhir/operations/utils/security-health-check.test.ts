// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy, AccessPolicyIpAccessRule, Project, ProjectMembership, User } from '@medplum/fhirtypes';
import type { SecretRotation, SecurityCheckInput } from './security-health-check';
import {
  analyzeProjectSecurity,
  getTypesHidingRequiredFields,
  getWildcardPolicyIds,
  listAdmins,
  listClients,
  MAX_FINDINGS_PER_CHECK,
} from './security-health-check';

const NOW = new Date('2026-11-23T00:00:00Z');
const DAY = 86_400_000;
const NO_PATIENTS = { memberships: [], hasMore: false };

function policy(id: string, rest: Partial<AccessPolicy> = {}): AccessPolicy {
  return { resourceType: 'AccessPolicy', id, resource: [{ resourceType: 'Patient' }], ...rest };
}

function clientMembership(rest: Partial<ProjectMembership> = {}): ProjectMembership {
  return {
    resourceType: 'ProjectMembership',
    id: 'm1',
    project: { reference: 'Project/p1' },
    user: { reference: 'ClientApplication/c1' },
    profile: { reference: 'ClientApplication/c1', display: 'Stale Name' },
    ...rest,
  };
}

function member(id: string, profile: string, rest: Partial<ProjectMembership> = {}): ProjectMembership {
  return {
    resourceType: 'ProjectMembership',
    id,
    project: { reference: 'Project/p1' },
    user: { reference: `User/${id}` },
    profile: { reference: profile },
    ...rest,
  };
}

function staffMembers(count: number, adminCount: number): ProjectMembership[] {
  return Array.from({ length: count }, (_, i) =>
    member(`s${i}`, `Practitioner/pr${i}`, { accessPolicy: { reference: 'AccessPolicy/a1' }, admin: i < adminCount })
  );
}

function projectInput(
  memberships: ProjectMembership[],
  users: User[] = [],
  project: Project = { resourceType: 'Project', id: 'p1' }
): SecurityCheckInput {
  return {
    project,
    memberships,
    accessPolicies: [policy('a1')],
    users,
    secretRotations: new Map(),
    names: new Map(),
    patientAdmins: [],
    patientsWithoutPolicy: NO_PATIENTS,
    patientsWithWildcardPolicy: NO_PATIENTS,
    patientsWithUnresolvedPolicy: NO_PATIENTS,
    uncheckedAreas: [],
    now: NOW,
  };
}

function makeInput(
  membership: ProjectMembership,
  accessPolicies: AccessPolicy[],
  secretRotations = new Map<string, SecretRotation>()
): SecurityCheckInput {
  return {
    ...projectInput([membership]),
    accessPolicies,
    secretRotations,
    names: new Map([['ClientApplication/c1', 'Client One']]),
  };
}

function findingCodes(input: SecurityCheckInput): string[] {
  return analyzeProjectSecurity(input)
    .map((f) => f.code)
    .sort((a, b) => a.localeCompare(b));
}

function findFinding(input: SecurityCheckInput, code: string): ReturnType<typeof analyzeProjectSecurity>[number] {
  return analyzeProjectSecurity(input).find((f) => f.code === code) as ReturnType<
    typeof analyzeProjectSecurity
  >[number];
}

describe('security health check', () => {
  test.each<[string, AccessPolicyIpAccessRule[], boolean]>([
    ['block rule without *', [{ value: '1.2.3.4', action: 'block' }], false],
    [
      'allow then block *',
      [
        { value: '10.0.0.1', action: 'allow' },
        { value: '*', action: 'block' },
      ],
      true,
    ],
    [
      'allow * before block *',
      [
        { value: '*', action: 'allow' },
        { value: '*', action: 'block' },
      ],
      false,
    ],
  ])('IP restriction: %s', (_name, ipAccessRule, restricted) => {
    const input = makeInput(clientMembership({ accessPolicy: { reference: 'AccessPolicy/a1' } }), [
      policy('a1', { ipAccessRule }),
    ]);
    expect(listClients(input)[0].ipRestricted).toBe(restricted);
    expect(findingCodes(input).includes('client-no-ip')).toBe(!restricted);
  });

  test('IP rules are evaluated across policies in membership order', () => {
    const input = makeInput(
      clientMembership({
        accessPolicy: { reference: 'AccessPolicy/a1' },
        access: [{ policy: { reference: 'AccessPolicy/a2' } }],
      }),
      [
        policy('a1', { ipAccessRule: [{ value: '*', action: 'allow' }] }),
        policy('a2', { ipAccessRule: [{ value: '*', action: 'block' }] }),
      ]
    );
    expect(listClients(input)[0].ipRestricted).toBe(false);
  });

  test.each<[string, AccessPolicy['resource'], boolean]>([
    ['readonly without interaction', [{ resourceType: 'Bot', readonly: true }], false],
    ['interaction list with readonly', [{ resourceType: 'Bot', readonly: true, interaction: ['update'] }], true],
    ['wildcard resource type', [{ resourceType: '*' }], true],
  ])('Bot write: %s', (_name, resource, canWriteBots) => {
    const input = makeInput(clientMembership({ accessPolicy: { reference: 'AccessPolicy/a1' } }), [
      policy('a1', { resource }),
    ]);
    expect(listClients(input)[0].canWriteBots).toBe(canWriteBots);
    expect(findingCodes(input).includes('client-writes-bots')).toBe(canWriteBots);
  });

  test('client with no access policy is critical', () => {
    const input = makeInput(clientMembership(), []);
    expect(analyzeProjectSecurity(input)[0]).toMatchObject({
      code: 'client-no-policy',
      severity: 'critical',
      membership: { reference: 'ProjectMembership/m1' },
    });
    expect(listClients(input)[0]).toMatchObject({
      hasPolicy: false,
      policiesResolved: true,
      ipRestricted: false,
      canWriteBots: true,
    });
  });

  test('names use the current profile name, then the reference, never the membership display', () => {
    const input = makeInput(clientMembership(), []);
    expect(listClients(input)[0].name).toBe('Client One');
    expect(listClients({ ...input, names: new Map() })[0].name).toBe('ClientApplication/c1');
    expect(listClients(makeInput(member('m2', 'ClientApplication/c2'), []))[0].name).toBe('ClientApplication/c2');
  });

  test('client admin', () => {
    const input = makeInput(clientMembership({ admin: true, accessPolicy: { reference: 'AccessPolicy/a1' } }), [
      policy('a1', { ipAccessRule: [{ value: '*', action: 'block' }] }),
    ]);
    expect(analyzeProjectSecurity(input)).toMatchObject([{ code: 'client-admin', severity: 'low' }]);
  });

  test('policy that cannot be loaded', () => {
    const input = makeInput(clientMembership({ accessPolicy: { reference: 'AccessPolicy/other' } }), []);
    expect(listClients(input)[0]).toMatchObject({ hasPolicy: true, policiesResolved: false, canWriteBots: false });
    expect(findingCodes(input)).toEqual(['policy-unresolved']);
  });

  test('Bot write with one policy that cannot be loaded', () => {
    const input = makeInput(
      clientMembership({
        accessPolicy: { reference: 'AccessPolicy/a1' },
        access: [{ policy: { reference: 'AccessPolicy/other' } }],
      }),
      [policy('a1', { resource: [{ resourceType: 'Bot' }] })]
    );
    expect(listClients(input)[0]).toMatchObject({ policiesResolved: false, canWriteBots: true });
  });

  test('secret age with partial history', () => {
    const rotations = new Map([
      ['ClientApplication/c1', { setAt: new Date(NOW.getTime() - 200 * DAY), atLeast: true }],
    ]);
    const input = makeInput(clientMembership(), [], rotations);
    expect(listClients(input)[0]).toMatchObject({ secretAgeDays: 200, secretAgeIsLowerBound: true });
    expect(findFinding(input, 'client-secret-age').title).toContain('at least 200 days');
  });

  test.each<[number, string | undefined]>([
    [180, undefined],
    [181, 'Client "Client One" secret has not been rotated in 181 days'],
  ])('secret age of %i days', (days, title) => {
    const rotations = new Map([
      ['ClientApplication/c1', { setAt: new Date(NOW.getTime() - days * DAY), atLeast: false }],
    ]);
    const input = makeInput(
      clientMembership({ accessPolicy: { reference: 'AccessPolicy/a1' } }),
      [policy('a1', { ipAccessRule: [{ value: '*', action: 'block' }] })],
      rotations
    );
    expect(findFinding(input, 'client-secret-age')?.title).toBe(title);
  });

  test.each<[string, AccessPolicyIpAccessRule[], boolean, string]>([
    ['without IP restriction', [], false, 'high'],
    ['with IP restriction', [{ value: '*', action: 'block' }], false, 'medium'],
    ['for an admin without IP restriction', [], true, 'high'],
    ['for an admin with IP restriction', [{ value: '*', action: 'block' }], true, 'medium'],
  ])('Bot write severity %s', (_name, ipAccessRule, admin, severity) => {
    const input = makeInput(clientMembership({ admin, accessPolicy: { reference: 'AccessPolicy/a1' } }), [
      policy('a1', { resource: [{ resourceType: 'Bot' }], ipAccessRule }),
    ]);
    expect(
      analyzeProjectSecurity(input).find((f) => f.code === 'client-writes-bots' || f.code === 'client-admin')?.severity
    ).toBe(severity);
  });

  test.each<[string, ProjectMembership['accessPolicy'], AccessPolicy[], string[], string]>([
    ['no access policy', undefined, [], ['client-admin'], 'critical'],
    ['no IP restriction', { reference: 'AccessPolicy/a1' }, [policy('a1')], ['client-admin'], 'medium'],
    [
      'a policy that cannot be loaded',
      { reference: 'AccessPolicy/other' },
      [],
      ['client-admin', 'policy-unresolved'],
      'low',
    ],
  ])('admin client with %s', (_name, accessPolicy, policies, expected, severity) => {
    const input = makeInput(clientMembership({ admin: true, accessPolicy }), policies);
    expect(findingCodes(input)).toEqual(expected);
    expect(findFinding(input, 'client-admin').severity).toBe(severity);
  });

  test.each(['Practitioner/pr1', 'Bot/b1'])('member without access policy: %s', (profile) => {
    expect(analyzeProjectSecurity(projectInput([member('x1', profile)]))).toMatchObject([
      { code: 'no-policy', severity: 'high', membership: { reference: 'ProjectMembership/x1' } },
    ]);
  });

  test.each(['Practitioner/pr1', 'RelatedPerson/rp1', 'Bot/b1'])(
    'member with a policy that cannot be loaded: %s',
    (profile) => {
      const membership = member('x1', profile, {
        accessPolicy: { reference: 'AccessPolicy/a1' },
        access: [{ policy: { reference: 'AccessPolicy/other' } }],
      });
      expect(analyzeProjectSecurity(projectInput([membership]))).toMatchObject([
        { code: 'policy-unresolved', severity: 'medium', membership: { reference: 'ProjectMembership/x1' } },
      ]);
    }
  );

  test('patients found by the targeted searches', () => {
    const input: SecurityCheckInput = {
      ...projectInput([]),
      patientsWithoutPolicy: { memberships: [member('pt1', 'Patient/pt1')], hasMore: false },
      patientsWithWildcardPolicy: {
        memberships: [member('pt2', 'Patient/pt2', { profile: { reference: 'Patient/pt2', display: 'Pat Two' } })],
        hasMore: false,
      },
      patientsWithUnresolvedPolicy: {
        memberships: [member('pt3', 'Patient/pt3', { accessPolicy: { reference: 'AccessPolicy/linked' } })],
        hasMore: false,
      },
    };
    expect(findFinding(input, 'patient-no-policy')).toMatchObject({
      severity: 'high',
      title: 'Patient "Patient/pt1" has no access policy',
    });
    expect(findFinding(input, 'patient-wildcard-policy')).toMatchObject({
      severity: 'high',
      title: 'Patient "Patient/pt2" has a wildcard access policy',
    });
    expect(findFinding(input, 'patient-policy-unresolved')).toMatchObject({
      severity: 'medium',
      title: 'Access policy for "Patient/pt3" could not be fully evaluated',
      membership: { reference: 'ProjectMembership/pt3' },
    });
  });

  test('patient admins', () => {
    const input: SecurityCheckInput = {
      ...projectInput([]),
      patientAdmins: [
        member('pt1', 'Patient/pt1', { admin: true }),
        member('pt2', 'Patient/pt2', { admin: true, active: false }),
      ],
    };
    expect(analyzeProjectSecurity(input)).toMatchObject([
      {
        code: 'patient-admin',
        severity: 'critical',
        title: 'Patient "Patient/pt1" is a project admin',
        membership: { reference: 'ProjectMembership/pt1' },
      },
    ]);
  });

  test('patient searches that found more get their own summary, apart from clients', () => {
    const withoutPolicy = Array.from({ length: MAX_FINDINGS_PER_CHECK }, (_, i) => member(`pt${i}`, `Patient/pt${i}`));
    const unresolved = Array.from({ length: MAX_FINDINGS_PER_CHECK }, (_, i) =>
      member(`pu${i}`, `Patient/pu${i}`, { accessPolicy: { reference: 'AccessPolicy/gone' } })
    );
    const findings = analyzeProjectSecurity({
      ...projectInput([clientMembership({ accessPolicy: { reference: 'AccessPolicy/gone' } })]),
      patientsWithoutPolicy: { memberships: withoutPolicy, hasMore: true },
      patientsWithUnresolvedPolicy: { memberships: unresolved, hasMore: true },
    });
    expect(findings.filter((f) => f.code === 'policy-unresolved')).toHaveLength(1);
    expect(findings.find((f) => f.code === 'patient-no-policy' && !f.membership)?.title).toMatch(
      /^…and more findings like "Patient ".+" has no access policy"$/
    );
    expect(findings.find((f) => f.code === 'patient-policy-unresolved' && !f.membership)?.title).toMatch(
      /^…and more findings like "Access policy for "Patient\/.+" could not be fully evaluated"$/
    );
  });

  test.each<[string, AccessPolicy['resource'], boolean]>([
    ['wildcard', [{ resourceType: '*' }], true],
    ['compartment criteria', [{ resourceType: '*', criteria: '*?_compartment=%patient' }], false],
    ['legacy compartment', [{ resourceType: '*', compartment: { reference: '%patient' } }], false],
  ])('wildcard policy detection: %s', (_name, resource, wildcard) => {
    expect(getWildcardPolicyIds([policy('a1', { resource })])).toEqual(wildcard ? ['a1'] : []);
  });

  test('caps findings per check', () => {
    const clients = Array.from({ length: MAX_FINDINGS_PER_CHECK + 50 }, (_, i) =>
      member(`c${i}`, `ClientApplication/c${i}`, { accessPolicy: { reference: 'AccessPolicy/a1' } })
    );
    const findings = analyzeProjectSecurity(projectInput(clients));
    expect(findings).toHaveLength(MAX_FINDINGS_PER_CHECK + 1);
    expect(findings.find((f) => f.code === 'client-no-ip' && !f.membership)).toMatchObject({
      severity: 'medium',
      title: expect.stringMatching(/^…and 50 more findings like "Client ".+" has no IP restriction"$/),
    });
  });

  test('inactive members', () => {
    const input = makeInput(clientMembership({ active: false, admin: true }), []);
    expect(findingCodes(input)).toEqual([]);
    expect(listClients(input)[0].active).toBe(false);
  });

  test.each<[number, number, boolean]>([
    [3, 3, false],
    [4, 4, true],
    [8, 2, false],
    [8, 3, true],
  ])('%i staff with %i admins', (count, adminCount, flagged) => {
    expect(findingCodes(projectInput(staffMembers(count, adminCount)))).toEqual(flagged ? ['staff-admins'] : []);
  });

  test('admin list', () => {
    const memberships = [
      member('b1', 'Bot/b1', { admin: true }),
      member('s1', 'Practitioner/pr1', { admin: true }),
      member('s2', 'Practitioner/pr2', { admin: true }),
      member('s3', 'Practitioner/pr3'),
    ];
    const input = {
      ...projectInput(memberships, [], { resourceType: 'Project', id: 'p1', owner: { reference: 'User/s2' } }),
      patientAdmins: [member('pt1', 'Patient/pt1', { admin: true })],
    };
    expect(listAdmins(input).map((a) => [a.membership.reference, a.owner])).toEqual([
      ['ProjectMembership/s2', true],
      ['ProjectMembership/b1', false],
      ['ProjectMembership/pt1', false],
      ['ProjectMembership/s1', false],
    ]);
  });

  const lock: Project['setting'] = [{ name: 'allowedPractitionerEmailDomain', valueString: 'example.org' }];

  test.each<[string, string[], Project['setting'], string[]]>([
    ['two domains', ['a@example.org', 'b@example.com'], undefined, ['email-domain-lock']],
    ['three domains', ['a@example.org', 'b@example.com', 'c@example.net'], undefined, []],
    ['one staff user', ['a@example.org'], undefined, []],
    ['setting present', ['a@example.org', 'b@example.org'], lock, []],
    [
      'company and public domains',
      ['a@example.org', 'b@gmail.com'],
      undefined,
      ['email-domain-lock', 'staff-public-email'],
    ],
    ['public domain with setting present', ['a@example.org', 'b@Gmail.com'], lock, ['staff-public-email']],
  ])('email domains: %s', (_name, emails, setting, expected) => {
    const users: User[] = emails.map((email, i) => ({
      resourceType: 'User',
      id: `s${i}`,
      firstName: 'A',
      lastName: 'B',
      email,
    }));
    const input = projectInput(staffMembers(emails.length, 0), users, { resourceType: 'Project', id: 'p1', setting });
    expect(findingCodes(input)).toEqual(expected);
  });

  test('public domains only: one finding that lists the addresses', () => {
    const users: User[] = ['b@gmail.com', 'a@yahoo.com'].map((email, i) => ({
      resourceType: 'User',
      id: `s${i}`,
      firstName: 'A',
      lastName: 'B',
      email,
    }));
    expect(analyzeProjectSecurity(projectInput(staffMembers(2, 0), users))).toMatchObject([
      {
        code: 'staff-public-email',
        title: '2 staff users have a public email address',
        description: expect.stringContaining('a@yahoo.com, b@gmail.com'),
      },
    ]);
  });

  test('partial coverage is reported last and names only the areas', () => {
    const input = projectInput([member('x1', 'Practitioner/pr1')]);
    expect(analyzeProjectSecurity({ ...input, uncheckedAreas: ['clients', 'staff-emails'] })).toMatchObject([
      { code: 'no-policy' },
      {
        code: 'partial-coverage',
        severity: 'low',
        description: expect.stringMatching(/Not fully checked: client applications, staff email addresses\.$/),
      },
    ]);
  });

  test.each<[string, AccessPolicy['resource'], string[]]>([
    ['required field', [{ resourceType: 'AccessPolicy', hiddenFields: ['ipAccessRule'] }], ['AccessPolicy']],
    [
      'part of a required field',
      [{ resourceType: 'ProjectMembership', hiddenFields: ['access.policy'] }],
      ['ProjectMembership'],
    ],
    ['optional field', [{ resourceType: 'ProjectMembership', hiddenFields: ['userName'] }], []],
    ['another resource type', [{ resourceType: 'Patient', hiddenFields: ['active'] }], []],
  ])('types hiding required fields: %s', (_name, resource, expected) => {
    expect(getTypesHidingRequiredFields(policy('a1', { resource }))).toEqual(expected);
  });
});

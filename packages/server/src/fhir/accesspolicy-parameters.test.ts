// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference, deepClone } from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyResource,
  Project,
  ProjectMembership,
  ProjectMembershipAccess,
  ProjectMembershipAccessParameter,
  Reference,
} from '@medplum/fhirtypes';
import { vi } from 'vitest';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { createTestProject, withTestContext } from '../test.setup';
import { buildAccessPolicy } from './accesspolicy';
import { Repository } from './repo';
import { PLACEHOLDER_SHARD_ID } from './sharding';

const PROFILE = 'Practitioner/prof1';
const URN = 'urn:uuid:5b9a5d36-6a4a-4f4e-9a59-1b6c8f0d3c11';
const CRITERIA_PREFIX = 'Patient?name=';

function str(name: string, valueString: string): ProjectMembershipAccessParameter {
  return { name, valueString };
}

function ref(name: string, reference: string): ProjectMembershipAccessParameter {
  return { name, valueReference: { reference } };
}

interface SubstitutionCase {
  name: string;
  parameter: ProjectMembershipAccessParameter[];
  templates: string[];
  expected: (string | undefined)[];
}

describe('Access policy parameters', () => {
  let project: WithId<Project>;
  let repo: Repository;

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
    project = (await createTestProject()).project;
    repo = new Repository({
      projects: [project],
      strictMode: true,
      extendedMode: true,
      author: { reference: 'Practitioner/author' },
      routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function membership(
    access: ProjectMembershipAccess[],
    profile: Reference = { reference: PROFILE }
  ): ProjectMembership {
    return {
      resourceType: 'ProjectMembership',
      project: createReference(project),
      user: { reference: 'User/user1' },
      profile: profile as ProjectMembership['profile'],
      access,
    };
  }

  function createPolicy(
    resource: AccessPolicyResource[],
    policy?: Partial<AccessPolicy>
  ): Promise<WithId<AccessPolicy>> {
    return repo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy', name: 'Parameters', resource, ...policy });
  }

  function criteriaPolicy(templates: string[]): Promise<WithId<AccessPolicy>> {
    const resource: AccessPolicyResource[] = [];
    for (const template of templates) {
      resource.push({ resourceType: 'Patient', criteria: CRITERIA_PREFIX + template });
    }
    return createPolicy(resource);
  }

  function criteriaOf(rules: AccessPolicyResource[]): (string | undefined)[] {
    const result: (string | undefined)[] = [];
    for (const rule of rules) {
      result.push(rule.criteria?.slice(CRITERIA_PREFIX.length));
    }
    return result;
  }

  async function substitute(
    templates: string[],
    parameter?: ProjectMembershipAccessParameter[],
    profile?: Reference,
    policies = 1
  ): Promise<(string | undefined)[]> {
    const policy = await criteriaPolicy(templates);
    const built = await buildAccessPolicy(membership([{ policy: createReference(policy), parameter }], profile));
    return criteriaOf(built.resource.slice(0, templates.length * policies));
  }

  async function readPolicies(spy: { mock: { results: { value: unknown }[] } }): Promise<AccessPolicy[]> {
    const result: AccessPolicy[] = [];
    for (const call of spy.mock.results) {
      const resource = (await call.value) as { resourceType?: string };
      if (resource.resourceType === 'AccessPolicy') {
        result.push(resource as AccessPolicy);
      }
    }
    return result;
  }

  const wholeNameCases: SubstitutionCase[] = [
    {
      name: 'a name is not matched inside a longer name',
      parameter: [ref('pat', 'Practitioner/1'), ref('patient', 'Patient/2')],
      templates: ['%pat', '%patient', '%pat.id', '%patient.id', '%pat,%patient'],
      expected: ['Practitioner/1', 'Patient/2', '1', '2', 'Practitioner/1,Patient/2'],
    },
    {
      name: 'a variable followed by a letter, digit or underscore is not matched',
      parameter: [str('org', 'O'), str('zation', 'Z')],
      templates: ['%organization', '%org_id', '%org2', '%orgX', '%org', '%zation'],
      expected: ['%organization', '%org_id', '%org2', '%orgX', 'O', 'Z'],
    },
    {
      name: 'names with digits and underscores',
      parameter: [str('p1', 'A'), str('p10', 'B'), str('my', 'C'), str('my_param', 'D')],
      templates: ['%p10', '%p1', '%p100', '%my_param', '%my', '%my_'],
      expected: ['B', 'A', '%p100', 'D', 'C', '%my_'],
    },
    {
      name: 'one character names',
      parameter: [str('a', 'A')],
      templates: ['%a', '%ab', '%a.id', '%A'],
      expected: ['A', '%ab', 'A.id', '%A'],
    },
    {
      name: 'a longer name continuing with punctuation wins',
      parameter: [str('a', 'A'), str('a-b', 'AB')],
      templates: ['%a-b', '%a', '%a-c'],
      expected: ['AB', 'A', 'A-c'],
    },
    {
      name: 'names containing %',
      parameter: [str('a', 'A'), str('b', 'B'), str('a%b', 'X'), str('%c', 'C')],
      templates: ['%a%b', '%a,%b', '%b%a', '%%c', '%c'],
      expected: ['X', 'A,B', 'BA', 'C', '%c'],
    },
  ];

  test.each(wholeNameCases)('Whole names: $name', ({ parameter, templates, expected }) =>
    withTestContext(async () => {
      expect(await substitute(templates, parameter)).toStrictEqual(expected);
    })
  );

  test.each([
    'x.y',
    'x|y',
    'x(y',
    'x)y',
    '(x)',
    'x$y',
    'x\\y',
    'x*y',
    'x+y',
    'x?y',
    'x[y',
    'x]y',
    '[xy]',
    'x}y',
    'x{2}',
    'x^y',
    'x"y',
    'é',
  ])('Name %s is matched literally', (name) =>
    withTestContext(async () => {
      const nearMisses = ['%x', '%y', '%xx', '%xy', '%xxy', '%xzy', '%x1', '% '];
      const results = await substitute([`%${name}`, `%${name}.id`, ...nearMisses], [ref(name, 'Patient/7')]);
      expect(results).toStrictEqual(['Patient/7', '7', ...nearMisses]);
    })
  );

  test('Long names', () =>
    withTestContext(async () => {
      const name = 'n'.repeat(1024);
      expect(await substitute([`%${name}`, `%${name}x`], [str(name, 'L')])).toStrictEqual(['L', `%${name}x`]);
      // Too long to compile into a regular expression, so the parameter is ignored
      const tooLong = 'n'.repeat(40_000);
      expect(await substitute([`%${tooLong}`], [str(tooLong, 'L')])).toStrictEqual([`%${tooLong}`]);
    }));

  test('Variable positions', () =>
    withTestContext(async () => {
      const cases: [string, string][] = [
        ['%%patient', '%Patient/123'],
        ['%%', '%%'],
        ['50%', '50%'],
        ['%', '%'],
        ['% a', '% a'],
        ['%patient.idx', 'Patient/123.idx'],
        ['%patient.id9', 'Patient/123.id9'],
        ['%patient.id_', 'Patient/123.id_'],
        ['%patient.id.id', '123.id'],
        ['%patient.id.', '123.'],
        ['%patient.ID', 'Patient/123.ID'],
        ['%patient.', 'Patient/123.'],
        ['%patient-x', 'Patient/123-x'],
        ['%patientx', '%patientx'],
        ['%patient_', '%patient_'],
        ['%patient0', '%patient0'],
        ['%patienté', 'Patient/123é'],
        ['%PATIENT', '%PATIENT'],
        ['%Profile', '%Profile'],
        ['%patient,%patient', 'Patient/123,Patient/123'],
        ['%a%b', 'APractitioner/9'],
        ['%b%a', 'Practitioner/9A'],
        ['%a.id%b.id', 'A.id9'],
        ['%b.id%b', '9Practitioner/9'],
        ['x%a.y%bz', 'xA.y%bz'],
        [' %a ', ' A '],
        ['%a\n%b', 'A\nPractitioner/9'],
        ['https://example.com/fhir/%b?subject=%patient.id#%a', 'https://example.com/fhir/Practitioner/9?subject=123#A'],
        ['%profile', PROFILE],
        ['%profile.id', 'prof1'],
      ];
      const templates: string[] = [];
      const expected: string[] = [];
      for (const [template, result] of cases) {
        templates.push(template);
        expected.push(result);
      }
      const parameter = [ref('patient', 'Patient/123'), str('a', 'A'), ref('b', 'Practitioner/9')];
      expect(await substitute(templates, parameter)).toStrictEqual(expected);
    }));

  test.each([
    '%v',
    '%patient.id',
    '50%',
    '$&',
    '$1',
    '$$',
    '.*+?^${}()|[]\\',
    '\\',
    'a","b":"c',
    'line1\nline2',
    'é😀',
    'Patient/1',
  ])('Value %j is inserted as literal text', (value) =>
    withTestContext(async () => {
      expect(await substitute(['%v', '%v.id', '<%v>'], [str('v', value)])).toStrictEqual([
        value,
        value + '.id',
        `<${value}>`,
      ]);
    })
  );

  test.each<[string, string, string]>([
    ['Patient/1', 'Patient/1', '1'],
    ['Patient/1/_history/2', 'Patient/1/_history/2', '1'],
    ['Patient/$&', 'Patient/$&', '$&'],
    ['#contained-1', '#contained-1', '%r.id'],
    [URN, URN, '%r.id'],
    ['Patient', 'Patient', '%r.id'],
    // resolveId takes the second path segment
    ['https://example.com/fhir/Patient/1', 'https://example.com/fhir/Patient/1', ''],
  ])('Reference %s', (reference, plain, id) =>
    withTestContext(async () => {
      expect(await substitute(['%r', '%r.id'], [ref('r', reference)])).toStrictEqual([plain, id]);
    })
  );

  test.each<[string, ProjectMembershipAccessParameter]>([
    ['no value', { name: 'r' }],
    ['an empty valueString', { name: 'r', valueString: '' }],
    ['a reference with only a display', { name: 'r', valueReference: { display: 'Someone' } }],
    ['an empty reference', { name: 'r', valueReference: { reference: '' } }],
  ])('A parameter with %s replaces nothing', (_, parameter) =>
    withTestContext(async () => {
      expect(await substitute(['%r', '%r.id'], [parameter])).toStrictEqual(['%r', '%r.id']);
    })
  );

  const repeatedNameCases: SubstitutionCase[] = [
    {
      name: 'an unusable reference replaces nothing, and a later reference still applies',
      parameter: [{ name: 'r', valueReference: { display: 'Someone' } }, ref('r', 'Patient/2')],
      templates: ['%r', '%r.id'],
      expected: ['%r', '%r.id', 'Patient/2', '2'],
    },
    {
      name: 'an empty reference replaces nothing, and a later valueString still applies',
      parameter: [{ name: 'r', valueReference: { reference: '' } }, str('r', 'S')],
      templates: ['%r', '%r.id'],
      expected: ['%r', '%r.id', 'S', 'S.id'],
    },
    {
      name: 'each value applies, in order',
      parameter: [ref('r', 'Patient/1'), ref('r', 'Patient/2'), str('r', 'S')],
      templates: ['%r', '%r.id'],
      expected: ['Patient/1', '1', 'Patient/2', '2', 'S', 'S.id'],
    },
    {
      name: 'a reference without an id leaves .id unreplaced for that value only',
      parameter: [ref('r', URN), ref('r', 'Patient/2')],
      templates: ['%r', '%r.id'],
      expected: [URN, '%r.id', 'Patient/2', '2'],
    },
    {
      name: 'valueString wins over valueReference on one parameter',
      parameter: [{ name: 'r', valueString: 'S', valueReference: { reference: 'Patient/1' } }],
      templates: ['%r', '%r.id'],
      expected: ['S', 'S.id'],
    },
    {
      name: 'an empty valueString falls back to valueReference on one parameter',
      parameter: [{ name: 'r', valueString: '', valueReference: { reference: 'Patient/1' } }],
      templates: ['%r', '%r.id'],
      expected: ['Patient/1', '1'],
    },
  ];

  // Each value of a repeated name builds the rules a separate entry with that value would
  test.each(repeatedNameCases)('Repeated names: $name', ({ parameter, templates, expected }) =>
    withTestContext(async () => {
      expect(await substitute(templates, parameter, undefined, parameter?.length)).toStrictEqual(expected);
    })
  );

  test.each<[string, ProjectMembershipAccessParameter[] | undefined, (string | undefined)[], Reference?]>([
    ['a patient reference', [ref('patient', 'Patient/2')], [PROFILE, 'prof1', 'Patient/2', '2']],
    [
      'an unusable patient, which does not fall back to the profile',
      [{ name: 'patient', valueReference: { display: 'Someone' } }],
      [PROFILE, 'prof1', '%patient', '%patient.id'],
    ],
    [
      'a profile override, while patient defaults to the login profile',
      [ref('profile', 'Practitioner/other')],
      ['Practitioner/other', 'other', PROFILE, 'prof1'],
    ],
    [
      'an unusable profile, which falls back to the login profile',
      [{ name: 'profile', valueReference: { display: 'Someone' } }],
      [PROFILE, 'prof1', PROFILE, 'prof1'],
    ],
    [
      'a login profile without a reference',
      undefined,
      ['%profile', '%profile.id', '%patient', '%patient.id'],
      { display: 'Someone' },
    ],
  ])('Default parameters with %s', (_, parameter, expected, profile) =>
    withTestContext(async () => {
      expect(
        await substitute(['%profile', '%profile.id', '%patient', '%patient.id'], parameter, profile)
      ).toStrictEqual(expected);
    })
  );

  test('Variables are replaced in every string of the policy, and other values are kept', () =>
    withTestContext(async () => {
      const policy = await createPolicy(
        [
          {
            resourceType: 'Observation',
            criteria: 'Observation?subject=%patient',
            readonly: true,
            hiddenFields: ['%a', 'note'],
            readonlyFields: ['%a.id', 'status'],
            writeConstraint: [
              {
                language: 'text/fhirpath',
                expression: "%after.subject.reference = '%patient' and %before.exists() and %resource.id != '%a'",
              },
            ],
          },
          { resourceType: 'Patient', compartment: { reference: '%patient', display: '%a' }, readonly: false },
          { resourceType: 'Practitioner', interaction: ['read', 'search'] },
        ],
        {
          compartment: { reference: '%patient.id' },
          ipAccessRule: [{ name: 'Rule %a', value: '%a', action: 'allow' }],
        }
      );
      const built = await buildAccessPolicy(
        membership([{ policy: createReference(policy), parameter: [ref('patient', 'Patient/2'), str('a', 'A')] }])
      );
      expect(built.compartment).toStrictEqual({ reference: '2' });
      expect(built.ipAccessRule).toStrictEqual([{ name: 'Rule A', value: 'A', action: 'allow' }]);
      expect(built.resource.slice(0, 3)).toStrictEqual([
        {
          resourceType: 'Observation',
          criteria: 'Observation?subject=Patient/2',
          readonly: true,
          hiddenFields: ['A', 'note'],
          readonlyFields: ['A.id', 'status'],
          writeConstraint: [
            {
              language: 'text/fhirpath',
              expression: "%after.subject.reference = 'Patient/2' and %before.exists() and %resource.id != 'A'",
            },
          ],
          interaction: ['search', 'read', 'history', 'vread'],
        },
        { resourceType: 'Patient', compartment: { reference: 'Patient/2', display: 'A' }, readonly: false },
        { resourceType: 'Practitioner', interaction: ['read', 'search'] },
      ]);
    }));

  test('JSON values that are not strings are copied as is', () =>
    withTestContext(async () => {
      const policy = await createPolicy([{ resourceType: 'Patient' }]);
      const rule = {
        resourceType: 'Patient',
        criteria: 'Patient?name=%a',
        hiddenFields: [],
        readonlyFields: [['%a', null, 0, 1.5, true, false, {}, []]],
        nested: { empty: {}, none: null, list: [[['%a.id']]], count: 2 },
      };
      vi.spyOn(Repository.prototype, 'readReference').mockResolvedValueOnce({
        ...policy,
        resource: [rule],
      } as unknown as WithId<AccessPolicy>);
      const built = await buildAccessPolicy(
        membership([{ policy: createReference(policy), parameter: [str('a', 'A')] }])
      );
      expect(built.resource[0]).toStrictEqual({
        resourceType: 'Patient',
        criteria: 'Patient?name=A',
        hiddenFields: [],
        readonlyFields: [['A', null, 0, 1.5, true, false, {}, []]],
        nested: { empty: {}, none: null, list: [[['A.id']]], count: 2 },
      });
    }));

  test('A policy without rules or variables', () =>
    withTestContext(async () => {
      const noRules = await createPolicy([], { resource: undefined, compartment: { reference: '%patient' } });
      const noVariables = await createPolicy([{ resourceType: 'Patient', criteria: 'Patient?name=plain' }]);
      const built = await buildAccessPolicy(
        membership([{ policy: createReference(noRules) }, { policy: createReference(noVariables) }])
      );
      expect(built.compartment).toStrictEqual({ reference: PROFILE });
      expect(built.resource[0]).toStrictEqual({ resourceType: 'Patient', criteria: 'Patient?name=plain' });
    }));

  test('Entries sharing a policy with different parameter names each get their own values', () =>
    withTestContext(async () => {
      const policy = await criteriaPolicy(['%a', '%b', '%a.id,%b.id']);
      const other = await criteriaPolicy(['%a.id']);
      const entries: [ProjectMembershipAccess, (string | undefined)[]][] = [
        [{ policy: createReference(policy), parameter: [str('a', 'A1')] }, ['A1', '%b', 'A1.id,%b.id']],
        [
          { policy: createReference(policy), parameter: [str('a', 'A2'), ref('b', 'Patient/b2')] },
          ['A2', 'Patient/b2', 'A2.id,b2'],
        ],
        [
          { policy: createReference(policy), parameter: [ref('b', 'Patient/b3'), str('a', 'A3')] },
          ['A3', 'Patient/b3', 'A3.id,b3'],
        ],
        [{ policy: createReference(other), parameter: [str('a', 'O1')] }, ['O1.id']],
        [{ policy: createReference(policy), parameter: [str('a', 'A4')] }, ['A4', '%b', 'A4.id,%b.id']],
        [{ policy: createReference(policy) }, ['%a', '%b', '%a.id,%b.id']],
        [{ policy: createReference(policy), parameter: [ref('b', 'Patient/b6')] }, ['%a', 'Patient/b6', '%a.id,b6']],
        [
          { policy: { reference: 'AccessPolicy/' + policy.id }, parameter: [str('a', 'A7'), ref('b', 'Patient/b7')] },
          ['A7', 'Patient/b7', 'A7.id,b7'],
        ],
        [
          {
            policy: createReference(policy),
            parameter: [{ name: 'a', valueReference: { display: 'Someone' } }, ref('b', URN)],
          },
          ['%a', URN, '%a.id,%b.id'],
        ],
        [{ policy: createReference(other), parameter: [str('a', 'O2')] }, ['O2.id']],
      ];
      const access: ProjectMembershipAccess[] = [];
      const expected: (string | undefined)[] = [];
      for (const [entry, criteria] of entries) {
        access.push(entry);
        expected.push(...criteria);
      }
      const built = await buildAccessPolicy(membership(access));
      expect(criteriaOf(built.resource.slice(0, expected.length))).toStrictEqual(expected);
      expect(await buildAccessPolicy(membership(access))).toStrictEqual(built);
    }));

  test.each<[string, Reference, string]>([
    ['with', { reference: PROFILE }, PROFILE],
    // The legacy entry then has no usable parameters
    ['without', { display: 'Someone' }, '%patient'],
  ])(
    'Built policies share no rule objects with each other or the fetched policy, %s a profile reference',
    (_, profile, patient) =>
      withTestContext(async () => {
        const policy = await createPolicy([
          { resourceType: 'Patient', readonly: true, hiddenFields: ['name'] },
          { resourceType: 'Observation', criteria: 'Observation?subject=%patient', readonlyFields: ['status'] },
        ]);
        const parameter = [ref('patient', 'Patient/1')];
        const input: ProjectMembership = {
          ...membership(
            [
              { policy: createReference(policy), parameter },
              { policy: createReference(policy), parameter: [ref('patient', 'Patient/2')] },
            ],
            profile
          ),
          accessPolicy: createReference(policy),
        };
        const snapshot = deepClone(input);
        const spy = vi.spyOn(Repository.prototype, 'readReference');

        const built = await buildAccessPolicy(input);
        const rules = built.resource.slice(0, 6);
        const criteria: (string | undefined)[] = [];
        for (const rule of rules) {
          criteria.push(rule.criteria);
        }
        expect(criteria).toStrictEqual([
          undefined,
          `Observation?subject=${patient}`,
          undefined,
          'Observation?subject=Patient/1',
          undefined,
          'Observation?subject=Patient/2',
        ]);
        const [fetched] = await readPolicies(spy);
        expect(new Set([...rules, ...(fetched.resource ?? [])]).size).toBe(8);
        for (const index of [0, 2, 4]) {
          expect(rules[index].interaction).toStrictEqual(['search', 'read', 'history', 'vread']);
        }
        expect(fetched.resource).toStrictEqual(policy.resource);
        expect(input).toStrictEqual(snapshot);

        // Each build reads the policy again, so changes to a built policy never carry over
        rules[0].hiddenFields?.push('birthDate');
        rules[1].readonlyFields?.push('code');
        const rebuilt = await buildAccessPolicy(input);
        expect(rebuilt.resource[0].hiddenFields).toStrictEqual(['name']);
        expect(rebuilt.resource[1].readonlyFields).toStrictEqual(['status']);
      })
  );
});

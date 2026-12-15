// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import { getDefinitionResource } from '@medplum/definitions';
import type { CodeSystem, Parameters, ParametersParameter, ValueSet } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { createTestProject, getSuperAdminAccessToken } from '../../test.setup';
import { expandValueSet } from './expand';
import { validateCodingInValueSet } from './valuesetvalidatecode';

const app = express();
const system = 'http://terminology.hl7.org/CodeSystem/v3-RoleCode';

const testValueSet: ValueSet = {
  resourceType: 'ValueSet',
  url: 'http://example.com/test-valueset-' + randomUUID(),
  name: 'testValueSet',
  title: 'Test Value Set',
  status: 'active',
  compose: {
    include: [
      {
        system,
        concept: [{ code: 'WARD' }],
      },
      {
        system,
        filter: [{ property: 'concept', op: 'descendent-of', value: '_PersonalRelationshipRoleType' }],
      },
      {
        system,
        filter: [{ property: 'status', op: '=', value: 'deprecated' }],
      },
      {
        system,
        filter: [{ property: 'child', op: 'in', value: 'PEDICU,PEDE' }],
      },
    ],
  },
};

describe('ValueSet validate-code', () => {
  let valueSet: ValueSet;
  let accessToken: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);

    accessToken = await getSuperAdminAccessToken();
    expect(accessToken).toBeDefined();

    const res = await request(app)
      .post('/fhir/R4/ValueSet')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(testValueSet);
    expect(res).toHaveStatus(201);
    valueSet = res.body as ValueSet;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('AI kinds accept a specific code without a system and exclude the generic type and groups', async () => {
    const { repo } = await createTestProject({ withRepo: true });
    const file = 'fhir/r4/valuesets-aitransparency.json';
    const system = 'http://terminology.hl7.org/CodeSystem/AIdeviceTypeCS';
    const devices = getDefinitionResource<CodeSystem>(file, 'CodeSystem', system);
    await repo.createResource({ ...devices, id: undefined });
    const kinds = getDefinitionResource<ValueSet>(
      file,
      'ValueSet',
      'http://hl7.org/fhir/uv/aitransparency/ValueSet/AIdeviceTypeVS'
    );
    const code = 'Large-Language-Models';
    expect(await validateCodingInValueSet(repo, kinds, [{ code }])).toMatchObject({ system, code });
    expect(await validateCodingInValueSet(repo, kinds, [{ system: 'http://example.com/other', code }])).toBeUndefined();
    expect(await validateCodingInValueSet(repo, kinds, [{ system, code: 'Artificial-Intelligence' }])).toBeUndefined();
    const allCodes = kinds.expansion?.contains?.map((c) => c.code);
    const selectable = kinds.expansion?.contains?.filter((c) => !c.abstract);
    const expanded = await expandValueSet(repo, kinds, { excludeNotForUI: true, offset: 1, count: 2 });
    expect(expanded.expansion).toMatchObject({ total: 26, offset: 1, contains: selectable?.slice(1, 3) });

    // A page of results is not a complete expansion. Both operations must honor compose.exclude.
    const root = { system, code: 'Artificial-Intelligence' };
    expect(await validateCodingInValueSet(repo, expanded, [root])).toBeUndefined();
    expect(await validateCodingInValueSet(repo, expanded, [root, { code }])).toMatchObject({ system, code });
    const full = await expandValueSet(repo, expanded, {});
    expect(full.expansion?.contains?.map((c) => c.code)).toContainExactly(allCodes ?? []);
    expect(full.expansion?.contains).not.toContainEqual(expect.objectContaining(root));
  });

  test.each([undefined, 'group'])('Validates children of an abstract group with code %s', async (code) => {
    const { repo } = await createTestProject({ withRepo: true });
    const system = 'http://example.com/group';
    const child = { system, code: 'child', display: 'Child' };
    const group: ValueSet = {
      resourceType: 'ValueSet',
      status: 'active',
      expansion: {
        timestamp: new Date().toISOString(),
        contains: [{ ...(code && { system, code }), abstract: true, display: 'Group', contains: [child] }],
      },
    };
    expect(await validateCodingInValueSet(repo, group, [{ system }])).toBeUndefined();
    expect(await validateCodingInValueSet(repo, group, [child], false)).toMatchObject(child);
    expect((await expandValueSet(repo, group, { excludeNotForUI: true })).expansion?.contains).toEqual([child]);
  });

  test('Explicit exclusions only remove concepts in the matching system', async () => {
    const { repo } = await createTestProject({ withRepo: true });
    const entry = { system, concept: [{ code: 'WARD' }, { code: 'PEDICU' }] };
    const valueSet: ValueSet = {
      resourceType: 'ValueSet',
      status: 'active',
      compose: {
        include: [entry],
        exclude: [
          { system, concept: [{ code: 'WARD' }] },
          { system: 'https://example.com/other', concept: [{ code: 'PEDICU' }] },
        ],
      },
    };
    expect(await validateCodingInValueSet(repo, valueSet, entry.concept)).toMatchObject({ system, code: 'PEDICU' });
    const result = await expandValueSet(repo, valueSet, {});
    expect(result.expansion?.contains?.map((c) => c.code)).toEqual(['PEDICU']);
  });

  test('Partial expansions fall back to the composition for codes outside the page', async () => {
    const { repo } = await createTestProject({ withRepo: true });
    const page = { timestamp: new Date().toISOString(), contains: [{ system, code: 'PEDICU' }] };
    for (const expansion of [
      { ...page, offset: 1 },
      { ...page, total: 2 },
    ]) {
      const coding = { system, code: 'WARD' };
      expect(await validateCodingInValueSet(repo, { ...testValueSet, expansion }, [coding])).toMatchObject(coding);
    }
  });

  const groupCode = '_PersonalRelationshipRoleType';
  const leafCode = 'ITWINBRO';
  const members = [
    { system, code: groupCode, abstract: true },
    { system, code: leafCode },
  ];
  const include = [{ system, filter: [{ property: 'concept', op: 'is-a' as const, value: groupCode }] }];

  test.each<[string, Pick<ValueSet, 'compose' | 'expansion'>]>([
    ['stored expansion', { expansion: { timestamp: new Date().toISOString(), contains: members } }],
    ['hierarchy filter', { compose: { include } }],
    ['explicit concepts', { compose: { include: [{ system, concept: [{ code: groupCode }, { code: leafCode }] }] } }],
    ['whole system', { compose: { include: [{ system }] } }],
    [
      'partial expansion',
      {
        expansion: { timestamp: new Date().toISOString(), offset: 1, contains: members.slice(1) },
        compose: { include },
      },
    ],
  ])('Abstract codes are permitted unless explicitly excluded (%s)', async (_source, definition) => {
    const saved = await request(app)
      .post('/fhir/R4/ValueSet')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ resourceType: 'ValueSet', status: 'active', ...definition } satisfies ValueSet);
    expect(saved).toHaveStatus(201);
    const url = `/fhir/R4/ValueSet/${saved.body.id}/$validate-code`;
    for (const allowAbstract of [undefined, true, false]) {
      const res = await request(app)
        .get(url)
        .query({ system, code: groupCode, abstract: allowAbstract })
        .set('Authorization', 'Bearer ' + accessToken);
      expect(res).toHaveStatus(200);
      expect((res.body as Parameters).parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(
        allowAbstract !== false
      );
    }

    // An abstract coding must not hide a later, selectable coding in the same CodeableConcept.
    const res = await request(app)
      .post(url)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'abstract', valueBoolean: false },
          {
            name: 'codeableConcept',
            valueCodeableConcept: {
              coding: [
                { system, code: groupCode },
                { system, code: leafCode },
              ],
            },
          },
        ],
      } satisfies Parameters);
    expect(res).toHaveStatus(200);
    expect((res.body as Parameters).parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect((res.body as Parameters).parameter?.find((p) => p.name === 'display')?.valueString).toBe(
      'identical twin brother'
    );
  });

  test('Explicitly included code succeeds', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system, code: 'WARD' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('ward');
  });

  test.each<ParametersParameter[]>([
    [
      { name: 'system', valueUri: system },
      { name: 'code', valueCode: 'ITWINBRO' },
    ],
    [{ name: 'coding', valueCoding: { system, code: 'ITWINBRO' } }],
    [
      {
        name: 'codeableConcept',
        valueCodeableConcept: {
          coding: [
            { system, code: 'VET' },
            { system, code: 'ITWINBRO' },
          ],
        },
      },
    ],
  ])('Filter included code succeeds: %j', async (...params: ParametersParameter[]) => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'url', valueUri: valueSet.url }, ...params],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('identical twin brother');
  });

  test('Filter excluded code fails', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system, code: 'RETIREE' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(false);
  });

  test('Returns negative result on display mismatch', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system, code: 'AUNT' } },
          { name: 'display', valueString: 'ant' },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(false);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('aunt');
  });

  test('Returns negative result when no coding matches', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system: 'http://example.com/other', code: 'foo' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(false);
    expect(output.parameter?.find((p) => p.name === 'display')).toBeUndefined();
  });

  test('Returns error when no coding specified', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'code', valueCode: 'RETIREE' },
        ],
      });
    expect(res2).toHaveStatus(400);
    expect(res2.body.resourceType).toStrictEqual('OperationOutcome');
  });

  test('Validates coding via property filter', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system, code: 'NOK' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('next of kin');
  });

  test('Validates coding via property filter with multiple values', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: valueSet.url },
          { name: 'coding', valueCoding: { system, code: 'PEDC' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('Pediatrics clinic');
  });

  test.each([true, false])('Validates a code against an example CodeSystem (abstract=%s)', async (abstract) => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'abstract', valueBoolean: abstract },
          { name: 'url', valueUri: 'http://hl7.org/fhir/ValueSet/observation-codes' },
          { name: 'coding', valueCoding: { system: 'http://loinc.org', code: '10727-6' } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')).toBeUndefined();
  });

  test('Does not validate display without authoritative CodeSystem', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: 'http://hl7.org/fhir/ValueSet/observation-codes' },
          { name: 'coding', valueCoding: { system: 'http://loinc.org', code: '10727-6' } },
          { name: 'display', valueString: 'Cat parasites' },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(false);
    expect(output.parameter?.find((p) => p.name === 'display')).toBeUndefined();
  });

  test('GET endpoint', async () => {
    const res2 = await request(app)
      .get(`/fhir/R4/ValueSet/$validate-code?url=${valueSet.url}&system=${system}&code=WARD`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON);
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('ward');
  });

  test('GET instance endpoint', async () => {
    const res2 = await request(app)
      .get(`/fhir/R4/ValueSet/${valueSet.id}/$validate-code?system=${system}&code=WARD`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON);
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('ward');
  });

  test('Instance endpoint with coding', async () => {
    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/${valueSet.id}/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [{ name: 'coding', valueCoding: { system, code: 'WARD' } }],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toStrictEqual('ward');
  });

  test('Validates code against an include with multiple filters', async () => {
    const multiSystem = 'http://example.com/multi-filter-' + randomUUID();
    const codeSystem = {
      resourceType: 'CodeSystem',
      url: multiSystem,
      status: 'active',
      content: 'complete',
      hierarchyMeaning: 'is-a',
      property: [{ code: 'kind', type: 'code' }],
      concept: [
        {
          code: 'ROOT',
          display: 'Root',
          concept: [
            { code: 'CHILD1', display: 'Child One', property: [{ code: 'kind', valueCode: 'primary' }] },
            { code: 'CHILD2', display: 'Child Two', property: [{ code: 'kind', valueCode: 'secondary' }] },
          ],
        },
      ],
    } satisfies CodeSystem;
    const csRes = await request(app)
      .post('/fhir/R4/CodeSystem')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(codeSystem);
    expect(csRes).toHaveStatus(201);

    const vsRes = await request(app)
      .post('/fhir/R4/ValueSet')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'ValueSet',
        url: 'http://example.com/multi-filter-vs-' + randomUUID(),
        status: 'active',
        compose: {
          include: [
            {
              system: multiSystem,
              filter: [
                { property: 'concept', op: 'descendent-of', value: 'ROOT' },
                { property: 'kind', op: '=', value: 'primary' },
              ],
            },
          ],
        },
      } satisfies ValueSet);
    expect(vsRes).toHaveStatus(201);
    const vs = vsRes.body as ValueSet;

    const validateRes = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: vs.url },
          {
            name: 'codeableConcept',
            valueCodeableConcept: {
              coding: [
                { system: multiSystem, code: 'ROOT' },
                { system: multiSystem, code: 'CHILD2' },
                { system: multiSystem, code: 'CHILD1' },
              ],
            },
          },
        ],
      });
    expect(validateRes).toHaveStatus(200);
    const output = validateRes.body as Parameters;
    expect(output.parameter).toContainExactly([
      { name: 'result', valueBoolean: true },
      { name: 'display', valueString: 'Child One' },
    ]);
  });

  test('Validates system-less coding matched by a later include', async () => {
    // Create two different CodeSystems, each containing one code
    const systemA = 'http://example.com/system-a-' + randomUUID();
    const systemB = 'http://example.com/system-b-' + randomUUID();
    const candidateCodes = [
      [systemA, 'ALPHA', 'Alpha from A'],
      [systemB, 'TARGET', 'Target from B'],
    ];
    for (const [url, code, display] of candidateCodes) {
      const csRes = await request(app)
        .post('/fhir/R4/CodeSystem')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'CodeSystem',
          url,
          status: 'active',
          content: 'complete',
          concept: [{ code, display }],
        } satisfies CodeSystem);
      expect(csRes).toHaveStatus(201);
    }

    const vsRes = await request(app)
      .post('/fhir/R4/ValueSet')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'ValueSet',
        url: 'http://example.com/two-system-vs-' + randomUUID(),
        status: 'active',
        compose: {
          // Two includes with different systems; the target code exists only in the second.
          include: [
            { system: systemA, concept: [{ code: 'ALPHA' }] },
            { system: systemB, concept: [{ code: 'TARGET' }] },
          ],
        },
      } satisfies ValueSet);
    expect(vsRes).toHaveStatus(201);
    const vs = vsRes.body as ValueSet;

    const validateRes = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: vs.url },
          // Look up bare code without system
          { name: 'coding', valueCoding: { code: 'TARGET' } },
        ],
      });
    expect(validateRes).toHaveStatus(200);
    // Display string should correctly be resolved from the second CodeSystem include
    expect(validateRes.body.parameter).toContainExactly([
      { name: 'result', valueBoolean: true },
      { name: 'display', valueString: 'Target from B' },
    ]);
  });

  test('Falls back to validating system URL when CodeSystem unavailable', async () => {
    const system = 'http://example.com/other-codes-' + randomUUID();
    const res = await request(app)
      .post('/fhir/R4/ValueSet')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'ValueSet',
        url: 'http://example.com/test-valueset-' + randomUUID(),
        status: 'active',
        compose: { include: [{ system }] },
      } satisfies ValueSet);
    expect(res).toHaveStatus(201);
    const vs = res.body as ValueSet;

    const res2 = await request(app)
      .post(`/fhir/R4/ValueSet/$validate-code`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'url', valueUri: vs.url },
          { name: 'coding', valueCoding: { system, code: randomUUID() } },
        ],
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toStrictEqual('Parameters');
    const output = res2.body as Parameters;
    expect(output.parameter?.find((p) => p.name === 'result')?.valueBoolean).toBe(true);
    expect(output.parameter?.find((p) => p.name === 'display')?.valueString).toBeUndefined();
  });
});

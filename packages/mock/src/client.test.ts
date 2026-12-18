// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { LoginState, NewPatientRequest, NewProjectRequest, NewUserRequest } from '@medplum/core';
import {
  allOk,
  badRequest,
  ClientStorage,
  ContentType,
  getReferenceString,
  getWebSocketUrl,
  indexSearchParameterBundle,
  indexStructureDefinitionBundle,
  MemoryStorage,
  MockAsyncClientStorage,
  OperationOutcomeError,
  sleep,
  SubscriptionEmitter,
} from '@medplum/core';
import { readJson, SEARCH_PARAMETER_BUNDLE_FILES } from '@medplum/definitions';
import { FhirRouter, MemoryRepository } from '@medplum/fhir-router';
import type {
  Agent,
  Bot,
  Bundle,
  CodeableConcept,
  Patient,
  ProjectMembership,
  SearchParameter,
  ServiceRequest,
  Task,
} from '@medplum/fhirtypes';
import { randomUUID, webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { MockClient, MockFetchClient } from './client';
import { MOCK_ALICE_PRACTITIONER_ID } from './constants';
import { DrAliceSmith, DrAliceSmithSchedule, HomerSimpson } from './mocks';
import { MockSubscriptionManager } from './subscription-manager';

describe('MockClient', () => {
  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
    for (const filename of SEARCH_PARAMETER_BUNDLE_FILES) {
      indexSearchParameterBundle(readJson(filename) as Bundle<SearchParameter>);
    }

    Object.defineProperty(global, 'TextEncoder', {
      value: TextEncoder,
    });

    Object.defineProperty(global, 'crypto', {
      value: webcrypto,
    });
  });

  afterEach(() => {
    // MockClient defaults to the shared jsdom `globalThis.localStorage`, so an
    // `activeLogin` persisted by a login-flow test (e.g. `processCode`) bleeds
    // into later tests. A subsequent `new MockClient()` would then resume that
    // login and fire a background `auth/me` request, emitting stray debug logs
    // after the test has finished. Clearing storage between tests isolates them.
    localStorage.clear();
    vi.restoreAllMocks();
  });

  test('Simple route', async () => {
    const client = new MockClient();
    const result = await client.get('fhir/R4/Patient/123');
    expect(result).toMatchObject(HomerSimpson);
  });

  test('Handles options', async () => {
    const client = new MockClient();
    const result = await client.get('fhir/R4/Patient/123', { cache: 'reload' });
    expect(result).toMatchObject(HomerSimpson);
  });

  test('Profile', () => {
    const client = new MockClient();
    expect(client.getProfile()).toMatchObject({ resourceType: 'Practitioner' });
  });

  test('Login', async () => {
    const client = new MockClient();
    expect(await client.post('auth/login', '{"password":"password"}')).toBeDefined();
    try {
      await client.post('auth/login', '{"password":"wrong"}');
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('Login override', () => {
    const client = new MockClient();
    expect(client.getActiveLogin()).toBeUndefined();

    client.setActiveLoginOverride({} as LoginState);
    expect(client.getActiveLogin()).toBeDefined();
  });

  test('Change password', async () => {
    const client = new MockClient();
    expect(await client.post('auth/changepassword', '{"oldPassword":"orange"}')).toMatchObject(allOk);
    try {
      await client.post('auth/changepassword', '{"oldPassword":"banana"}');
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('Set password', async () => {
    const client = new MockClient();
    expect(await client.post('auth/setpassword', '{"password":"orange"}')).toMatchObject(allOk);
    try {
      await client.post('auth/setpassword', '{"password":"banana"}');
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('Reset password', async () => {
    const client = new MockClient();
    expect(await client.post('auth/resetpassword', '{"email":"admin@example.com"}')).toMatchObject(allOk);
    try {
      await client.post('auth/resetpassword', '{"email":"other@example.com"}');
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('New project success', async () => {
    const client = new MockClient();

    const newUserRequest: NewUserRequest = {
      firstName: 'Sally',
      lastName: 'Foo',
      email: `george@example.com`,
      password: 'password',
      recaptchaToken: 'xyz',
    };

    const response1 = await client.startNewUser(newUserRequest);
    expect(response1).toBeDefined();

    const newProjectRequest: NewProjectRequest = {
      login: response1.login,
      projectName: 'Sally World',
    };

    const response2 = await client.startNewProject(newProjectRequest);
    expect(response2).toBeDefined();

    const response3 = await client.processCode(response2.code as string);
    expect(response3).toBeDefined();
  });

  test('New patient success', async () => {
    const client = new MockClient();

    const newUserRequest: NewUserRequest = {
      firstName: 'Sally',
      lastName: 'Foo',
      email: `george@example.com`,
      password: 'password',
      recaptchaToken: 'xyz',
    };

    const response1 = await client.startNewUser(newUserRequest);
    expect(response1).toBeDefined();

    const newPatientRequest: NewPatientRequest = {
      login: response1.login,
      projectId: '123',
    };

    const response2 = await client.startNewPatient(newPatientRequest);
    expect(response2).toBeDefined();

    const response3 = await client.processCode(response2.code as string);
    expect(response3).toBeDefined();
  });

  test('Register error', async () => {
    const client = new MockClient();

    try {
      await client.post('auth/newuser', JSON.stringify({ email: 'other@example.com', password: 'password' }));
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }

    try {
      await client.post('auth/newuser', JSON.stringify({ email: 'george@example.com', password: 'wrong' }));
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('Who am i', async () => {
    const client = new MockClient();
    expect(await client.get('auth/me', { cache: 'no-cache' })).toMatchObject({ profile: DrAliceSmith });
  });

  test('MFA status', async () => {
    const client = new MockClient();
    expect(await client.get('auth/mfa/status')).toMatchObject({ enrolled: false });
  });

  test('MFA enroll', async () => {
    const client = new MockClient();
    expect(await client.post('auth/mfa/enroll', { token: 'foo' })).toMatchObject(allOk);
  });

  test('MFA verify', async () => {
    const client = new MockClient();
    expect(await client.post('auth/mfa/verify', { token: 'foo' })).toMatchObject({ login: '123', code: 'xyz' });
  });

  test('MFA disable -- success', async () => {
    const client = new MockClient();
    expect(await client.post('auth/mfa/disable', { token: 'foo' })).toMatchObject(allOk);
  });

  test('MFA disable -- invalid token', async () => {
    const client = new MockClient();
    await expect(client.post('auth/mfa/disable', { token: 'INVALID_TOKEN' })).rejects.toThrow(
      new OperationOutcomeError(badRequest('Invalid token'))
    );
  });

  test('Batch request', async () => {
    const client = new MockClient();
    await expect(
      client.post(
        'fhir/R4',
        JSON.stringify({
          resourceType: 'Bundle',
          type: 'batch',
          entry: [
            {
              request: {
                method: 'GET',
                url: 'Patient/123',
              },
            },
            {
              request: {
                method: 'GET',
                url: 'Questionnaire/not-found',
              },
            },
            {
              request: {
                method: 'POST',
                url: 'Patient',
              },
              resource: {
                resourceType: 'Patient',
                name: [{ given: ['John'], family: 'Doe' }],
              },
            },
          ],
        })
      )
    ).resolves.toMatchObject({
      resourceType: 'Bundle',
      type: 'batch-response',
      entry: [
        {
          resource: HomerSimpson,
          response: {
            status: '200',
          },
        },
        {
          response: {
            status: '404',
          },
        },
        {
          resource: {
            resourceType: 'Patient',
            name: [{ given: ['John'], family: 'Doe' }],
          },
          response: {
            status: '201',
          },
        },
      ],
    });
  });

  test('Debug mode', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const client = new MockClient({ debug: true });
    await client.get('not-found');
    expect(consoleLog).toHaveBeenCalled();
  });

  test('mockFetchOverride -- Missing one of router, repo, or client throws', () => {
    const router = new FhirRouter();
    const repo = new MemoryRepository();
    const client = new MockFetchClient(router, repo, 'https://example.com/');
    expect(
      () =>
        new MockClient({
          // @ts-expect-error Missing router
          mockFetchOverride: { repo, client },
        })
    ).toThrow('mockFetchOverride must specify all fields: client, repo, router');
    expect(
      () =>
        new MockClient({
          // @ts-expect-error Missing repo
          mockFetchOverride: { repo, client },
        })
    ).toThrow('mockFetchOverride must specify all fields: client, repo, router');
    expect(
      () =>
        new MockClient({
          // @ts-expect-error Missing client
          mockFetchOverride: { router, repo },
        })
    ).toThrow('mockFetchOverride must specify all fields: client, repo, router');
  });

  test('mockFetchOverride -- Can spy on passed-in fetch', async () => {
    const baseUrl = 'https://example.com/';

    const router = new FhirRouter();
    const repo = new MemoryRepository();
    const client = new MockFetchClient(router, repo, baseUrl);
    const fetchClientSpy = vi.spyOn(client, 'mockFetch');

    const storage = new ClientStorage(new MemoryStorage());
    storage.setObject('activeLogin', {
      accessToken:
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiaWF0IjoxNTE2MjM5MDIyLCJsb2dpbl9pZCI6InRlc3RpbmcxMjMifQ.lJGCbp2taTarRbamxaKFsTR_VRVgzvttKMmI5uFQSM0',
      refreshToken: '456',
      profile: {
        reference: `Practitioner/${MOCK_ALICE_PRACTITIONER_ID}`,
      },
      project: {
        reference: 'Project/123',
      },
    });

    const mockClient = new MockClient({
      storage,
      mockFetchOverride: { router, repo, client },
    });

    await sleep(0);
    expect(mockClient).toBeDefined();
    expect(fetchClientSpy).toHaveBeenCalledWith(`${baseUrl}auth/me`, expect.objectContaining({ method: 'GET' }));
  });

  test('mockFhirHandler receives headers', async () => {
    const baseUrl = 'https://example.com/';

    const router = new FhirRouter();
    const repo = new MemoryRepository();
    const client = new MockFetchClient(router, repo, baseUrl);
    const mockClient = new MockClient({
      mockFetchOverride: { router, repo, client },
    });

    const handleRequestSpy = vi.spyOn(router, 'handleRequest');
    await mockClient.search('Patient', 'name=Simpson', { headers: { 'X-Hello-World': 'hAi' } });
    expect(handleRequestSpy).toHaveBeenCalledTimes(1);
    expect(handleRequestSpy).toHaveBeenCalledWith(
      expect.objectContaining({ headers: expect.objectContaining({ 'x-hello-world': 'hAi' }) }),
      repo
    );
  });

  test('Search', async () => {
    const client = new MockClient();
    const result = await client.search('Patient', 'name=Simpson');
    expect(result.entry).toHaveLength(2);
  });

  test('Search returning no results', async () => {
    const client = new MockClient();
    const result = await client.search('Patient', 'name=Simperson');
    expect(result.entry).toBeUndefined();
  });

  test('Create binary success', async () => {
    const client = new MockClient();
    const result = await client.createBinary({ data: 'test', filename: 'test.txt', contentType: ContentType.TEXT });
    expect(result).toMatchObject({
      resourceType: 'Binary',
      contentType: ContentType.TEXT,
    });
  });

  test('Create binary with security context', async () => {
    const client = new MockClient();
    const result = await client.createBinary({
      data: 'test',
      filename: 'test.txt',
      contentType: ContentType.TEXT,
      securityContext: { reference: 'Patient/123' },
    });
    expect(result).toMatchObject({
      resourceType: 'Binary',
      contentType: ContentType.TEXT,
      securityContext: { reference: 'Patient/123' },
    });
  });

  test('Create binary with progress listener', async () => {
    const client = new MockClient();
    const onProgress = vi.fn();
    const result = await client.createBinary({
      data: 'test',
      filename: 'test.txt',
      contentType: ContentType.TEXT,
      onProgress,
    });
    expect(result).toMatchObject({
      resourceType: 'Binary',
      contentType: ContentType.TEXT,
    });
    expect(onProgress).toHaveBeenCalled();
  });

  test('Create binary with error', async () => {
    const client = new MockClient();
    try {
      await client.createBinary({ data: 'test', filename: 'test.exe', contentType: 'application/exe' });
      fail('Should have failed');
    } catch (err) {
      expect(err).toBeDefined();
    }
  });

  test('Create PDF', async () => {
    const client = new MockClient();
    const result = await client.createPdf({ docDefinition: { content: ['Hello World'] } });
    expect(result).toBeDefined();

    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const client2 = new MockClient({ debug: true });
    const result2 = await client2.createPdf({ docDefinition: { content: ['Hello World'] } });
    expect(result2).toBeDefined();
    expect(consoleLog).toHaveBeenCalled();
  });

  test('Read resource', async () => {
    const client = new MockClient();
    const resource1 = await client.createResource<Patient>({ resourceType: 'Patient' });
    expect(resource1).toBeDefined();
    const resource2 = await client.readResource('Patient', resource1.id);
    expect(resource2).toBeDefined();
    expect(resource2).toStrictEqual(resource1);
    expect(resource2).not.toBe(resource1);
  });

  test('Read resource not found', async () => {
    const client = new MockClient();
    try {
      await client.readResource('Patient', randomUUID());
      fail('Expected error');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toStrictEqual('not-found');
    }
  });

  test('Read resource after delete', async () => {
    const client = new MockClient();
    const patient = await client.createResource<Patient>({ resourceType: 'Patient' });
    await client.deleteResource('Patient', patient.id);
    try {
      await client.readResource('Patient', randomUUID());
      fail('Expected error');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toStrictEqual('not-found');
    }
  });

  test('Read history', async () => {
    const client = new MockClient();
    const resource1 = await client.createResource<Patient>({ resourceType: 'Patient' });
    expect(resource1).toBeDefined();
    const resource2 = await client.readHistory('Patient', resource1.id);
    expect(resource2).toBeDefined();
    expect(resource2.resourceType).toStrictEqual('Bundle');
  });

  test('Read history not found', async () => {
    const client = new MockClient();
    try {
      await client.readHistory('Patient', randomUUID());
      fail('Expected error');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toStrictEqual('not-found');
    }
  });

  test('Read version', async () => {
    const client = new MockClient();
    const resource1 = await client.createResource<Patient>({ resourceType: 'Patient' });
    expect(resource1).toBeDefined();
    const resource2 = await client.readVersion('Patient', resource1.id, resource1.meta?.versionId as string);
    expect(resource2).toBeDefined();
    expect(resource2).toStrictEqual(resource1);
    expect(resource2).not.toBe(resource1);
  });

  test('Read version not found', async () => {
    const client = new MockClient();
    const resource1 = await client.createResource<Patient>({ resourceType: 'Patient' });
    expect(resource1).toBeDefined();
    try {
      await client.readVersion('Patient', resource1.id, randomUUID());
      fail('Expected error');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toStrictEqual('not-found');
    }
  });

  test('Update resource', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource<Patient>({
      resourceType: 'Patient',
    });
    expect(resource1).toBeDefined();

    const resource2 = await client.updateResource({ ...resource1, active: true });
    expect(resource2).toBeDefined();
    expect(resource2.id).toStrictEqual(resource1.id);
    expect(resource2.meta?.versionId).not.toStrictEqual(resource1.meta?.versionId);
  });

  test('Patch resource', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource<Patient>({
      resourceType: 'Patient',
    });
    expect(resource1).toBeDefined();

    const resource2 = await client.patchResource('Patient', resource1.id, [
      {
        op: 'add',
        path: '/active',
        value: true,
      },
    ]);
    expect(resource2).toBeDefined();
    expect(resource2.id).toStrictEqual(resource1.id);
    expect(resource2.meta?.versionId).not.toStrictEqual(resource1.meta?.versionId);
  });

  test('Patch resource preserves original', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Homer'], family: 'Simpson' }],
    });
    expect(resource1).toBeDefined();

    const resource2 = await client.patchResource('Patient', resource1.id, [
      {
        op: 'replace',
        path: '/name/0/given/0',
        value: 'Marge',
      },
    ]);
    expect(resource2).toBeDefined();
    expect(resource2.name?.[0].given?.[0]).toStrictEqual('Marge');
    expect(resource1.name?.[0].given?.[0]).toStrictEqual('Homer');
    expect(resource2.meta?.versionId).not.toStrictEqual(resource1.meta?.versionId);
  });

  test('Patch resource errors', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Bart'], family: 'Simpson' }],
    });
    expect(resource1).toBeDefined();

    try {
      await client.patchResource('Patient', resource1.id, [
        {
          op: 'test',
          path: '/name/0/given/0',
          value: 'Homer',
        },
        {
          op: 'replace',
          path: '/name/0/given/0',
          value: 'Marge',
        },
      ]);
      fail('Expected error');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.issue?.[0].details?.text).toStrictEqual('Test failed: Bart != Homer');
    }
  });

  test('Preserve history', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource({
      resourceType: 'ServiceRequest',
      orderDetail: [{ text: 'foo' }],
    } as ServiceRequest);
    expect(resource1).toBeDefined();

    // Explicitly edit the resource in place
    // While this is not recommended, it is supported
    (resource1.orderDetail as CodeableConcept[])[0].text = 'bar';

    const resource2 = await client.updateResource(resource1);
    expect(resource2).toBeDefined();
    expect(resource2.id).toStrictEqual(resource1.id);
    expect(resource2.meta?.versionId).not.toStrictEqual(resource1.meta?.versionId);

    const history = await client.readHistory('ServiceRequest', resource1.id);
    expect(history).toBeDefined();
    expect(history.entry).toHaveLength(2);
    expect((history.entry?.[0]?.resource as ServiceRequest).orderDetail?.[0]?.text).toStrictEqual('bar');
    expect((history.entry?.[1]?.resource as ServiceRequest).orderDetail?.[0]?.text).toStrictEqual('foo');
  });

  test('Delete resource', async () => {
    const client = new MockClient();

    const resource1 = await client.createResource<Patient>({
      resourceType: 'Patient',
    });
    expect(resource1).toBeDefined();

    const resource2 = await client.readResource('Patient', resource1.id);
    expect(resource2).toBeDefined();
    expect(resource2.id).toStrictEqual(resource1.id);

    await client.deleteResource('Patient', resource1.id);

    try {
      await client.readResource('Patient', resource1.id);
      fail('Should have thrown');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(outcome.id).toStrictEqual('not-found');
    }
  });

  test('Slot search', async () => {
    const client = new MockClient();

    const startDate = new Date();
    startDate.setDate(1);

    const endDate = new Date();
    endDate.setMonth(endDate.getMonth() + 1);
    endDate.setDate(1);

    const slots = await client.searchResources(
      'Slot',
      new URLSearchParams([
        ['_count', (30 * 24).toString()],
        ['schedule', getReferenceString(DrAliceSmithSchedule)],
        ['start', 'gt' + startDate.toISOString()],
        ['start', 'lt' + endDate.toISOString()],
      ])
    );
    expect(slots.length).toBeGreaterThan(0);
  });

  test('Task search by due-date', async () => {
    const now = new Date();
    const dueDate = new Date(now.getTime() + 1000 * 60 * 60 * 12); // 12 hours from now
    const endDate = new Date(now.getTime() + 1000 * 60 * 60 * 24); // 24 hours from now

    const client = new MockClient();

    const task = await client.createResource<Task>({
      resourceType: 'Task',
      status: 'requested',
      intent: 'order',
      code: { text: 'test' },
      restriction: { period: { end: dueDate.toISOString() } },
    });

    const result = await client.searchResources('Task', [
      ['due-date', `ge${now.toISOString()}`],
      ['due-date', `le${endDate.toISOString()}`],
    ]);
    expect(result.find((t) => t.id === task.id)).toBeDefined();
  });

  test('Identifier search', async () => {
    const medplum = new MockClient();
    // Create an original Patient with several identifiers
    const patient1: Patient = await medplum.createResource({
      resourceType: 'Patient',
      identifier: [
        {
          type: {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                code: 'SS',
                display: 'Social Security Number',
              },
            ],
            text: 'Social Security Number',
          },
          system: 'http://hl7.org/fhir/sid/us-ssn',
          value: '999-47-5984',
        },
        {
          type: {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                code: 'DL',
                display: "Driver's License",
              },
            ],
            text: "Driver's License",
          },
          system: 'urn:oid:2.16.840.1.113883.4.3.25',
          value: 'S99985931',
        },
      ],
      birthDate: '1948-07-01',
      name: [
        {
          family: 'Smith',
          given: ['John'],
        },
      ],
    });

    expect(patient1).toBeDefined();

    const existingPatients = await medplum.search('Patient', 'identifier=999-47-5984');
    expect(existingPatients.total).toStrictEqual(1);
  });

  test('Search one', async () => {
    const medplum = new MockClient();
    // Create an original Patient with several identifiers
    const patient1: Patient = await medplum.createResource({
      resourceType: 'Patient',
      identifier: [
        {
          type: {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                code: 'SS',
                display: 'Social Security Number',
              },
            ],
            text: 'Social Security Number',
          },
          system: 'http://hl7.org/fhir/sid/us-ssn',
          value: '999-47-5984',
        },
        {
          type: {
            coding: [
              {
                system: 'http://terminology.hl7.org/CodeSystem/v2-0203',
                code: 'DL',
                display: "Driver's License",
              },
            ],
            text: "Driver's License",
          },
          system: 'urn:oid:2.16.840.1.113883.4.3.25',
          value: 'S99985931',
        },
      ],
      birthDate: '1948-07-01',
      name: [
        {
          family: 'Smith',
          given: ['John'],
        },
      ],
    });

    expect(patient1).toBeDefined();

    const existingPatient = await medplum.searchOne('Patient', 'identifier=999-47-5984');
    expect(existingPatient).toBeDefined();
  });

  test('Project admin', async () => {
    const medplum = new MockClient();

    const { project } = await medplum.get('admin/projects/123');
    expect(project).toMatchObject({
      id: '123',
      name: 'Project 123',
    });

    const membership = await medplum.get('admin/projects/123/members/456');
    expect(membership).toMatchObject<ProjectMembership>({
      resourceType: 'ProjectMembership',
      id: '456',
      user: { reference: 'User/123' },
      project: { reference: 'Project/123', display: 'Project 123' },
      profile: { reference: `Practitioner/${MOCK_ALICE_PRACTITIONER_ID}`, display: 'Alice Smith' },
    });

    const createdBot = await medplum.post(
      'admin/projects/123/bot',
      { name: 'Test Bot', description: 'This is a test bot' },
      ContentType.JSON
    );
    expect(createdBot).toMatchObject<Bot>({
      meta: {
        project: '123',
      },
      id: expect.any(String),
      resourceType: 'Bot',
      name: 'Test Bot',
      description: 'This is a test bot',
      runtimeVersion: 'awslambda',
      sourceCode: {
        contentType: ContentType.TYPESCRIPT,
        title: 'index.ts',
        url: expect.stringMatching(/^Binary\/*/),
      },
    });
  });

  test('GraphQL', async () => {
    const medplum = new MockClient();

    const result = await medplum.graphql(`
      query {
        PatientList {
          resourceType
          id
          name {
            given
            family
          }
        }
      }
    `);
    expect(result).toBeDefined();

    const homer = result.data.PatientList.find((p: any) => p.id === HomerSimpson.id);
    expect(homer).toBeDefined();
    expect(homer.name[0].given[0]).toStrictEqual('Homer');
    expect(homer.name[0].family).toStrictEqual('Simpson');
  });

  test('.mock.setProfile()', async () => {
    const medplum = new MockClient({ profile: null });
    expect(medplum.getProfile()).toBeUndefined();
    const callback = vi.fn();
    medplum.addEventListener('change', callback);
    medplum.mock.setProfile(DrAliceSmith);
    expect(medplum.getProfile()).toStrictEqual(DrAliceSmith);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test('pushToAgent() -- Valid IP', async () => {
    const medplum = new MockClient();
    const agent = await medplum.createResource<Agent>({ resourceType: 'Agent', status: 'active', name: 'Agente' });
    await expect(medplum.pushToAgent(agent, '8.8.8.8', 'PING', ContentType.PING, true)).resolves.toMatch(
      /8.8.8.8 ping statistics/
    );
  });

  test('pushToAgent() - Valid IP other than 8.8.8.8', async () => {
    const medplum = new MockClient();
    const agent = await medplum.createResource<Agent>({ resourceType: 'Agent', status: 'active', name: 'Agente' });
    const oldWarn = console.warn;
    console.warn = vi.fn();
    await expect(medplum.pushToAgent(agent, '127.0.0.1', 'PING', ContentType.PING, true)).rejects.toThrow(
      OperationOutcomeError
    );
    expect(console.warn).toHaveBeenCalled();
    console.warn = oldWarn;
  });

  test('pushToAgent() -- Invalid IP', async () => {
    const medplum = new MockClient();
    const agent = await medplum.createResource<Agent>({ resourceType: 'Agent', status: 'active', name: 'Agente' });
    await expect(medplum.pushToAgent(agent, 'abc123', 'PING', ContentType.PING, true)).rejects.toThrow(
      OperationOutcomeError
    );
  });

  test('pushToAgent() -- Agent Timeout', async () => {
    const medplum = new MockClient();
    const agent = await medplum.createResource<Agent>({ resourceType: 'Agent', status: 'active', name: 'Agente' });
    await expect(medplum.pushToAgent(agent, '8.8.8.8', 'PING', ContentType.PING, true)).resolves.toBeDefined();
    medplum.mock.setAgentAvailable(false);
    await expect(medplum.pushToAgent(agent, '8.8.8.8', 'PING', ContentType.PING, true)).rejects.toThrow(
      OperationOutcomeError
    );
    medplum.mock.setAgentAvailable(true);
    await expect(medplum.pushToAgent(agent, '8.8.8.8', 'PING', ContentType.PING, true)).resolves.toBeDefined();
  });

  test('getSubscriptionManager()', () => {
    const medplum = new MockClient();
    expect(medplum.getSubscriptionManager()).toBeInstanceOf(MockSubscriptionManager);
  });

  test('getMasterSubscriptionEmitter()', () => {
    const medplum = new MockClient();
    expect(medplum.getMasterSubscriptionEmitter()).toBeInstanceOf(SubscriptionEmitter);
  });

  test('subscribeToCriteria()', () => {
    const medplum = new MockClient();
    const emitter1 = medplum.subscribeToCriteria('Communication');
    expect(emitter1).toBeInstanceOf(SubscriptionEmitter);
    const emitter2 = medplum.subscribeToCriteria('Communication');
    expect(emitter1).toStrictEqual(emitter2);
  });

  test('unsubscribeFromCriteria()', () => {
    const medplum = new MockClient();

    medplum.subscribeToCriteria('Communication');
    medplum.subscribeToCriteria('Communication');
    expect(medplum.getSubscriptionManager().getCriteriaCount()).toStrictEqual(1);

    medplum.unsubscribeFromCriteria('Communication');
    medplum.unsubscribeFromCriteria('Communication');
    expect(medplum.getSubscriptionManager().getCriteriaCount()).toStrictEqual(0);
  });

  test('createAttachment', async () => {
    const medplum = new MockClient();
    const attachment = await medplum.createAttachment({
      contentType: ContentType.TEXT,
      data: 'Hello World',
    });
    expect(attachment).toBeDefined();
    expect(attachment.url).toBeDefined();
  });

  test('mock.withSeeding()', async () => {
    const medplum = new MockClient();
    const lastUpdated = '2020-01-01T14:00:00Z';
    const result = await medplum.mock.withSeeding(() =>
      medplum.createResource({
        resourceType: 'Patient',
        meta: { lastUpdated },
      })
    );
    expect(result.meta).toHaveProperty('lastUpdated', lastUpdated);
  });

  test('mock.setSubscriptionManager()', async () => {
    const medplum = new MockClient();
    const manager = new MockSubscriptionManager(medplum, getWebSocketUrl(medplum.getBaseUrl(), '/ws/subscriptions-r4'));
    medplum.mock.setSubscriptionManager(manager);
    expect(medplum.getSubscriptionManager()).toBe(manager);
  });

  test('mock.setProfile()', () => {
    const medplum = new MockClient();
    const profile = { resourceType: 'Practitioner' } as const;
    medplum.mock.setProfile(profile);
    expect(medplum.getProfile()).toBe(profile);
  });

  test('mock.setProject()', () => {
    const medplum = new MockClient();
    const project = { resourceType: 'Project' } as const;
    medplum.mock.setProject(project);
    expect(medplum.getProject()).toBe(project);
  });

  test('mock.setAgentAvailable()', () => {
    const medplum = new MockClient();
    expect(() => medplum.mock.setAgentAvailable(true)).not.toThrow();
    expect(() => medplum.mock.setAgentAvailable(false)).not.toThrow();
  });

  // To be removed in Medlpum v6; https://github.com/medplum/medplum/issues/9945
  describe('deprecated methods', () => {
    test('withSeeding()', async () => {
      const medplum = new MockClient();
      const lastUpdated = '2020-01-01T14:00:00Z';
      const result = await medplum.withSeeding(() =>
        medplum.createResource({
          resourceType: 'Patient',
          meta: { lastUpdated },
        })
      );
      expect(result.meta).toHaveProperty('lastUpdated', lastUpdated);
    });

    test('setSubscriptionManager()', () => {
      const medplum = new MockClient();
      const manager = new MockSubscriptionManager(
        medplum,
        getWebSocketUrl(medplum.getBaseUrl(), '/ws/subscriptions-r4')
      );
      medplum.setSubscriptionManager(manager);
      expect(medplum.getSubscriptionManager()).toBe(manager);
    });

    test('setProfile()', () => {
      const medplum = new MockClient();
      const profile = { resourceType: 'Practitioner' } as const;
      medplum.setProfile(profile);
      expect(medplum.getProfile()).toBe(profile);
    });

    test('setAgentAvailable()', () => {
      const medplum = new MockClient();
      expect(() => medplum.setAgentAvailable(true)).not.toThrow();
      expect(() => medplum.setAgentAvailable(false)).not.toThrow();
    });
  });
});

describe('MockAsyncClientStorage', () => {
  let clientStorage: MockAsyncClientStorage;

  test('Constructor creates instance of ClientStorage', () => {
    clientStorage = new MockAsyncClientStorage();
    expect(clientStorage).toBeInstanceOf(ClientStorage);
  });

  test('.getInitPromise() returns a promise', () => {
    expect(clientStorage.getInitPromise()).toBeInstanceOf(Promise);
  });

  test('Calling .setInitialized() resolves initPromise', async () => {
    expect(clientStorage.isInitialized).toStrictEqual(false);
    const initPromise = clientStorage.getInitPromise();
    clientStorage.setInitialized();
    await expect(initPromise).resolves.toBeUndefined();
    expect(clientStorage.isInitialized).toStrictEqual(true);
  });

  test('Not calling .setInitialized() causes promise not to resolve', async () => {
    const anotherStorage = new MockAsyncClientStorage();
    const initPromise = anotherStorage.getInitPromise();
    initPromise
      .then(() => {
        throw new Error('Failed!');
      })
      .catch((err) => {
        throw err;
      });
    await new Promise(process.nextTick);
  });
});

function fail(reason: string): never {
  throw new Error(reason);
}

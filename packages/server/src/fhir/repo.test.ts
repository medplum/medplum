// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  allOk,
  badRequest,
  created,
  createReference,
  forbidden,
  getReferenceString,
  isGone,
  isOk,
  normalizeErrorString,
  notFound,
  OperationOutcomeError,
  Operator,
  parseSearchRequest,
  preconditionFailed,
} from '@medplum/core';
import { RepositoryMode } from '@medplum/fhir-router';
import type {
  AuditEvent,
  Binary,
  BundleEntry,
  DomainConfiguration,
  Login,
  OperationOutcome,
  Organization,
  Patient,
  Practitioner,
  Project,
  ProjectMembership,
  Questionnaire,
  Reference,
  ResearchDefinition,
  Resource,
  ResourceType,
  ServiceRequest,
  Subscription,
  Task,
  User,
  UserConfiguration,
} from '@medplum/fhirtypes';
import { randomBytes, randomUUID } from 'node:crypto';
import type { MockInstance } from 'vitest';
import { vi } from 'vitest';
import { initAppServices, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import { r4ProjectId, systemResourceProjectId } from '../constants';
import { DatabaseMode, getDatabasePool } from '../database';
import { getLogger, globalLogger } from '../logger';
import * as otelModule from '../otel/otel';
import { getBinaryStorageKey } from '../storage/base';
import { getBinaryStorage } from '../storage/loader';
import {
  bundleContains,
  createTestProject,
  getSuperAdminTestProject,
  mockStdoutWrite,
  spyOnQuery,
  withTestContext,
} from '../test.setup';
import { AuditEventOutcome, createAuditEvent, ReadInteraction, RestfulOperationType } from '../util/auditevent';
import * as workersModule from '../workers';
import { getRepoForLogin } from './accesspolicy';
import type { SystemRepository } from './repo';
import { getPermittedProjectIds, getShardSystemRepo, Repository } from './repo';
import { repoAccess } from './repository/access-tracker';
import { buildResourceCacheDelete, getResourceCacheEntry, writeResourceCache } from './repository/resource-cache';
import { ExpungedHistoryTag } from './repository/row-builder';
import { PLACEHOLDER_SHARD_ID } from './sharding';
import { SelectQuery } from './sql';
import * as tokenColumnModule from './token-column';

describe('FHIR Repo', () => {
  let testProject: WithId<Project>;
  let testProjectRepo: Repository;
  let systemRepo: SystemRepository;
  let stdoutSpy: MockInstance<typeof process.stdout.write>;

  beforeAll(async () => {
    stdoutSpy = mockStdoutWrite();

    const config = await loadTestConfig();
    await initAppServices(config);

    ({ project: testProject, repo: testProjectRepo } = await createTestProject({ withRepo: true }));
    systemRepo = testProjectRepo.getSystemRepo();
  });

  afterAll(async () => {
    await shutdownApp();
    stdoutSpy.mockRestore();
  });

  test('Reject non-UUID meta.project', () =>
    withTestContext(async () => {
      await expect(
        systemRepo.createResource<Patient>({ resourceType: 'Patient', meta: { project: 'new' } })
      ).rejects.toThrow('Invalid meta.project');
    }));

  test('AuditEvent gets v7 id and versionId; other types keep v4', () =>
    withTestContext(async () => {
      const uuidVersion = (uuid: string | undefined): string | undefined => uuid?.[14];
      const auditEvent = await systemRepo.createResource<AuditEvent>({
        resourceType: 'AuditEvent',
        type: { code: 'rest' },
        recorded: new Date().toISOString(),
        agent: [{ requestor: true }],
        source: { observer: { display: 'test' } },
      });
      expect(uuidVersion(auditEvent.id)).toBe('7');
      expect(uuidVersion(auditEvent.meta?.versionId)).toBe('7');

      const updated = await systemRepo.updateResource<AuditEvent>({ ...auditEvent, outcome: '0' });
      expect(updated.meta?.versionId).not.toBe(auditEvent.meta?.versionId);
      expect(uuidVersion(updated.meta?.versionId)).toBe('7');

      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      expect(uuidVersion(patient.id)).toBe('4');
      expect(uuidVersion(patient.meta?.versionId)).toBe('4');
    }));

  test('Login with membership and Project/new placeholder', () =>
    withTestContext(async () => {
      const login = await systemRepo.createResource<Login>({
        resourceType: 'Login',
        authMethod: 'password',
        authTime: new Date().toISOString(),
        user: { reference: 'User/' + randomUUID() },
        project: { reference: 'Project/new' },
        membership: { reference: 'ProjectMembership/' + randomUUID() },
      });
      expect(login.meta?.project).toBeUndefined();
    }));

  test('getRepoForLogin', async () => {
    await expect(
      getRepoForLogin({
        login: { resourceType: 'Login' } as Login,
        membership: {
          resourceType: 'ProjectMembership',
          project: createReference(testProject),
          profile: { display: 'Fake profile' },
        } as WithId<ProjectMembership>,
        project: testProject,
        userConfig: {} as UserConfiguration,
      })
    ).rejects.toThrow('Invalid reference');
  });

  test('Enterprise access is limited to super admins', () => {
    expect(testProjectRepo.supportsInteraction(AccessPolicyInteraction.READ, 'Enterprise')).toBe(false);
    expect(testProjectRepo.getSystemRepo().supportsInteraction(AccessPolicyInteraction.READ, 'Enterprise')).toBe(true);
  });

  describe('setMode routes reads to reader until writer promotion', () => {
    type PoolQuerySpy = MockInstance<ReturnType<typeof getDatabasePool>['query']>;
    let readerPoolQuerySpy: PoolQuerySpy;
    let writerPoolQuerySpy: PoolQuerySpy;

    function resetSpies(): void {
      readerPoolQuerySpy.mockClear();
      writerPoolQuerySpy.mockClear();
    }

    beforeAll(() => {
      readerPoolQuerySpy = vi.spyOn(getDatabasePool(DatabaseMode.READER, testProjectRepo.shardId), 'query');
      writerPoolQuerySpy = vi.spyOn(getDatabasePool(DatabaseMode.WRITER, testProjectRepo.shardId), 'query');
    });

    beforeEach(() => {
      resetSpies();
    });

    afterAll(() => {
      readerPoolQuerySpy.mockRestore();
      writerPoolQuerySpy.mockRestore();
    });

    test('on creates', () =>
      withTestContext(async () => {
        const repo = testProjectRepo.clone();

        repo.setMode(RepositoryMode.READER);
        await expect(repo.readResource('Patient', randomUUID())).rejects.toThrow('Not found');
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(repo.mode).toBe(RepositoryMode.READER);
        resetSpies();

        await repo.createResource<Patient>({ resourceType: 'Patient' });
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(repo.mode).toBe(RepositoryMode.WRITER);
        resetSpies();

        await expect(repo.readResource('Patient', randomUUID())).rejects.toThrow('Not found'); // randomUUID to ensure cache miss
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(repo.mode).toBe(RepositoryMode.WRITER);
        resetSpies();

        repo.setMode(RepositoryMode.READER);
        await expect(repo.readResource('Patient', randomUUID())).rejects.toThrow('Not found');
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(repo.mode).toBe(RepositoryMode.READER);
      }));

    test('on updates', () =>
      withTestContext(async () => {
        // AuditEvent since it does not get cached on writes
        const auditEvent = await testProjectRepo
          .clone()
          .createResource(
            createAuditEvent(
              RestfulOperationType,
              ReadInteraction,
              { resourceType: 'Project', id: randomUUID() },
              { reference: 'Practitioner/user-123' },
              undefined,
              AuditEventOutcome.Success
            )
          );

        const repo = testProjectRepo.clone();

        repo.setMode(RepositoryMode.READER);
        await expect(repo.readResource('AuditEvent', randomUUID())).rejects.toThrow('Not found');
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(0);
        resetSpies();

        // in reader mode, no reader pool query is made for updateResource
        await repo.updateResource({ ...auditEvent, outcomeDesc: 'updated' });
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(repo.mode).toBe(RepositoryMode.WRITER);
        resetSpies();

        await expect(repo.readResource('AuditEvent', randomUUID())).rejects.toThrow('Not found');
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(repo.mode).toBe(RepositoryMode.WRITER);
        resetSpies();

        await repo.updateResource({ ...auditEvent, outcomeDesc: 'something new' });
        expect(readerPoolQuerySpy).toHaveBeenCalledTimes(0);
        expect(writerPoolQuerySpy).toHaveBeenCalledTimes(1);
        expect(repo.mode).toBe(RepositoryMode.WRITER);
      }));
  });

  test('getSearchProjectIds', () => {
    expect(testProjectRepo.getSearchProjectIds('Patient')).toStrictEqual([testProject.id]);
    expect(new Repository({ ...testProjectRepo.getConfig(), superAdmin: true }).getSearchProjectIds('Patient')).toBe(
      undefined
    );
    expect(getShardSystemRepo(PLACEHOLDER_SHARD_ID).getSearchProjectIds('Patient')).toBe(undefined);
  });

  test('Read resource with undefined id', async () => {
    try {
      await systemRepo.readResource('Patient', undefined as unknown as string);
      expect.fail('Should have thrown');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(isOk(outcome)).toBe(false);
    }
  });

  test('Read resource with blank id', async () => {
    try {
      await systemRepo.readResource('Patient', '');
      expect.fail('Should have thrown');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(isOk(outcome)).toBe(false);
    }
  });

  test('Read resource with invalid id', async () => {
    try {
      await systemRepo.readResource('Patient', 'x');
      expect.fail('Should have thrown');
    } catch (err) {
      const outcome = (err as OperationOutcomeError).outcome;
      expect(isOk(outcome)).toBe(false);
    }
  });

  test('Read Binary requires access to securityContext', async () => {
    const patient = await withTestContext(() => testProjectRepo.createResource<Patient>({ resourceType: 'Patient' }));
    const binary = await withTestContext(() =>
      testProjectRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'text/plain',
        securityContext: createReference(patient),
      })
    );
    const versionId = binary.meta?.versionId as string;

    const repoWithoutPatientAccess = new Repository({
      ...testProjectRepo.getConfig(),
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Binary', interaction: ['read', 'vread'] }],
      },
    });

    await expect(repoWithoutPatientAccess.readResource<Binary>('Binary', binary.id)).rejects.toThrow();
    await expect(repoWithoutPatientAccess.readReference<Binary>(createReference(binary))).rejects.toThrow();
    await expect(repoWithoutPatientAccess.readVersion<Binary>('Binary', binary.id, versionId)).rejects.toThrow();
    await expect(repoWithoutPatientAccess.readReferences<Binary>([createReference(binary)])).rejects.toThrow(
      new OperationOutcomeError(forbidden)
    );

    const repoWithPatientAccess = new Repository({
      ...testProjectRepo.getConfig(),
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: 'Binary' }, { resourceType: 'Patient' }],
      },
    });

    await expect(repoWithPatientAccess.readResource<Binary>('Binary', binary.id)).resolves.toMatchObject({
      id: binary.id,
    });
    await expect(repoWithPatientAccess.readReference<Binary>(createReference(binary))).resolves.toMatchObject({
      id: binary.id,
    });
  });

  test('Write Binary rejects Binary securityContext', async () => {
    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'text/plain',
        data: Buffer.from('recursive security context').toString('base64'),
      })
    );

    await expect(
      systemRepo.updateResource<Binary>({ ...binary, securityContext: createReference(binary) })
    ).rejects.toThrow('Binary.securityContext cannot reference another Binary');
  });

  test('Read invalid resource with `checkCacheOnly` set', async () => {
    await expect(systemRepo.readResource('Subscription', randomUUID(), { checkCacheOnly: true })).rejects.toThrow(
      new OperationOutcomeError(notFound)
    );
  });

  test('Read AuditEvent after update', async () => {
    const projectId = testProject.id;
    const resource = await systemRepo.createResource({ resourceType: 'Patient', meta: { project: projectId } });
    const data = createAuditEvent(
      RestfulOperationType,
      ReadInteraction,
      testProject,
      undefined,
      undefined,
      AuditEventOutcome.Success,
      { resources: [resource] }
    );

    let auditEvent = await systemRepo.createResource(data);
    // Read resource to load into cache
    auditEvent = await systemRepo.readResource('AuditEvent', auditEvent.id);

    const updatedEvent = await systemRepo.updateResource({ ...auditEvent, outcomeDesc: 'foo' });
    expect(updatedEvent.outcomeDesc).not.toStrictEqual(auditEvent.outcomeDesc);

    // Re-read resource; should get the updated data
    auditEvent = await systemRepo.readResource('AuditEvent', auditEvent.id);
    expect(updatedEvent.outcomeDesc).toStrictEqual(auditEvent.outcomeDesc);
  });

  test('Does not cache reads from the reader', () =>
    withTestContext(async () => {
      const patient = await testProjectRepo.createResource<Patient>({ resourceType: 'Patient' });
      await writeResourceCache([buildResourceCacheDelete('Patient', [patient.id])]);

      const repo = testProjectRepo.clone();
      repo.setMode(RepositoryMode.READER);
      await repo.readResource('Patient', patient.id);
      await expect(getResourceCacheEntry('Patient', patient.id)).resolves.toBeUndefined();

      await testProjectRepo.readResource('Patient', patient.id);
      await expect(getResourceCacheEntry('Patient', patient.id)).resolves.toBeDefined();
    }));

  test('Only caches on read when cacheResourcesOnWrite is disabled', async () => {
    const prevCacheResourcesOnWrite = getConfig().cacheResourcesOnWrite;
    getConfig().cacheResourcesOnWrite = false;
    try {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: testProject.id },
      });
      await expect(getResourceCacheEntry('Patient', patient.id)).resolves.toBeUndefined();

      await systemRepo.readResource('Patient', patient.id);
      await expect(getResourceCacheEntry('Patient', patient.id)).resolves.toBeDefined();

      const updated = await systemRepo.updateResource<Patient>({ ...patient, active: true });
      const cacheEntry = await getResourceCacheEntry<Patient>('Patient', patient.id);
      expect(cacheEntry?.resource.meta?.versionId).toStrictEqual(updated.meta?.versionId);

      // Cache-only resources must still be written to the cache
      const login = await systemRepo.createResource<Login>({
        resourceType: 'Login',
        authMethod: 'client',
        user: { reference: 'ClientApplication/' + randomUUID() },
        authTime: new Date().toISOString(),
      });
      await expect(getResourceCacheEntry('Login', login.id)).resolves.toBeDefined();
    } finally {
      getConfig().cacheResourcesOnWrite = prevCacheResourcesOnWrite;
    }
  });

  test('Repo read malformed reference', async () => {
    try {
      await systemRepo.readReference({ reference: undefined });
      expect.fail('Should have thrown');
    } catch (err) {
      expect((err as OperationOutcome).id).not.toBe('ok');
    }

    try {
      await systemRepo.readReference({ reference: '' });
      expect.fail('Should have thrown');
    } catch (err) {
      expect((err as OperationOutcome).id).not.toBe('ok');
    }

    try {
      await systemRepo.readReference({ reference: '////' });
      expect.fail('Should have thrown');
    } catch (err) {
      expect((err as OperationOutcome).id).not.toBe('ok');
    }

    try {
      await systemRepo.readReference({ reference: 'Patient/123/foo' });
      expect.fail('Should have thrown');
    } catch (err) {
      expect((err as OperationOutcome).id).not.toBe('ok');
    }
  });

  test('Read references with various reference shapes', async () => {
    const patient = await systemRepo.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['ReadReferences'], family: 'ReadReferences' }],
    });
    const references = [
      { reference: undefined },
      { reference: '' },
      { reference: 'Patient/' + patient.id },
      { display: 'test' },
      { reference: 'Patient/' + patient.id },
      { resource: patient },
    ];
    const results = await systemRepo.readReferences(references);
    if (!Array.isArray(results)) {
      throw new Error('Should have returned an array');
    }

    expect(results).toHaveLength(6);
    expect((results[0] as OperationOutcomeError).outcome.id).toBe('not-found');
    expect((results[1] as OperationOutcomeError).outcome.id).toBe('not-found');
    expect((results[2] as WithId<Patient>).id).toBe(patient.id);
    expect((results[3] as OperationOutcomeError).outcome.id).toBe('not-found');
    expect((results[4] as WithId<Patient>).id).toBe(patient.id);
    expect((results[5] as OperationOutcomeError).outcome.id).toBe('not-found');
  });

  test('Logs mixed cache access for readReferences across split resource types', async () => {
    const infoSpy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Split Cache Project' });
    const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

    await systemRepo.readReferences([{ reference: `Project/${project.id}` }, { reference: `Patient/${patient.id}` }]);

    expect(infoSpy).toHaveBeenCalledWith(
      '[RepoSplit] Mixed resource access',
      expect.objectContaining({
        scope: 'statement',
        layer: 'cache',
        operation: 'read',
        source: 'repo.getCacheEntries',
        globalResourceTypes: expect.toContainExactly(['Project']),
        projectResourceTypes: expect.toContainExactly(['Patient']),
      })
    );
  });

  test('Logs mixed SQL access for multi-type search across split resource types', async () => {
    const infoSpy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Split Search Project' });
    await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

    await systemRepo.search({
      resourceType: 'Patient',
      types: ['Project', 'Patient'],
      count: 10,
      offset: 0,
    });

    expect(infoSpy).toHaveBeenCalledWith(
      '[RepoSplit] Mixed resource access',
      expect.objectContaining({
        scope: 'statement',
        layer: 'sql',
        operation: 'read',
        source: 'search.getSearchEntries',
        globalResourceTypes: expect.toContainExactly(['Project']),
        projectResourceTypes: expect.toContainExactly(['Patient']),
      })
    );
  });

  test('Logs search and read AuditEvents for references checked on write', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true, project: { checkReferencesOnWrite: true } });
      const prevLogAuditEvents = getConfig().logAuditEvents;
      const prevSaveAuditEvents = getConfig().saveAuditEvents;
      getConfig().logAuditEvents = true;
      getConfig().saveAuditEvents = true;
      const logger = globalLogger as unknown as { write: (msg: string) => void };
      const writeSpy = vi.spyOn(logger, 'write').mockImplementation(() => undefined);
      const counterSpy = vi.spyOn(otelModule, 'incrementCounter');
      const histogramSpy = vi.spyOn(otelModule, 'recordHistogramValue');
      const saveSpy = vi.spyOn(
        Repository.prototype as unknown as { updateResourceImpl: (r: Resource) => Promise<Resource> },
        'updateResourceImpl'
      );
      const entityRefs = (e: AuditEvent): (string | undefined)[] | undefined =>
        e.entity?.map((entity) => entity.what?.reference);
      const parseAuditEvents = (subtype: string): AuditEvent[] =>
        writeSpy.mock.calls
          .map((call) => call[0])
          .filter((s) => s.includes('"resourceType":"AuditEvent"'))
          .map((s) => JSON.parse(s) as AuditEvent)
          .filter((e) => e.subtype?.[0]?.code === subtype);
      const savedEntities = (): (string | undefined)[][] =>
        saveSpy.mock.calls
          .map((call) => call[0])
          .filter((r): r is AuditEvent => r.resourceType === 'AuditEvent')
          .map((e) => e.entity?.map((entity) => entity.what?.reference) ?? []);
      // Task.input[].valueReference accepts a reference to any resource type
      const taskReferencing = (refs: Reference[]): Task => ({
        resourceType: 'Task',
        status: 'requested',
        intent: 'order',
        input: refs.map((valueReference) => ({ type: { text: 'ref' }, valueReference })),
      });

      try {
        const practitionerId = randomUUID();
        const p1 = await repo.createResource<Patient>({ resourceType: 'Patient' });
        const p2 = await repo.createResource<Patient>({ resourceType: 'Patient' });
        const p3 = await repo.createResource<Patient>({ resourceType: 'Patient' });
        const pr = await repo.createResource<Practitioner>({
          resourceType: 'Practitioner',
          identifier: [{ value: practitionerId }],
        });
        const auditEvent = await repo.createResource<AuditEvent>({
          resourceType: 'AuditEvent',
          type: RestfulOperationType,
          recorded: new Date().toISOString(),
          agent: [{ requestor: true }],
          source: { observer: createReference(p1) },
        });
        const deleted = await repo.createResource<Patient>({ resourceType: 'Patient' });
        await repo.deleteResource('Patient', deleted.id);

        // More than MAX_AUDIT_EVENT_ENTITIES missing references, so failures span two AuditEvents
        const failures = Array.from({ length: 1001 }, () => ({ reference: `Patient/${randomUUID()}` }));
        writeSpy.mockClear();
        counterSpy.mockClear();
        histogramSpy.mockClear();
        saveSpy.mockClear();
        // The conditional reference is resolved by a search, then every reference is read to check it exists
        const refs = [p1, deleted, auditEvent, p2].map((r) => createReference(r));
        await expect(
          repo.createResource(
            taskReferencing([{ reference: `Practitioner?identifier=${practitionerId}` }, ...refs, ...failures])
          )
        ).rejects.toThrow('Invalid reference');

        // Duration is sampled once per successfully-read resource type, not once per audit chunk
        const readDurations = histogramSpy.mock.calls
          .filter((call) => call[0] === 'medplum.fhir.interaction.read' && call[2]?.attributes?.system === false)
          .map((call) => call[2]?.attributes?.resourceType);
        expect(readDurations).toContainExactly(['Patient', 'Practitioner', 'AuditEvent']);

        // Search AuditEvents include the matches as entity detail
        expect(parseAuditEvents('search').map((e) => e.entity?.[0].detail)).toStrictEqual([
          [{ type: 'result', valueString: getReferenceString(pr) }],
        ]);

        // AuditEvent reads are logged apart from other successes
        const events = parseAuditEvents('read');
        const successes = events.filter((e) => e.outcome === AuditEventOutcome.Success);
        expect(successes.map(entityRefs)).toContainExactly([
          [getReferenceString(auditEvent)],
          [getReferenceString(pr), getReferenceString(p1), getReferenceString(p2)],
        ]);

        // Failures are logged per distinct error, with entities per AuditEvent capped
        const failed = events.filter((e) => e.outcome === AuditEventOutcome.MinorFailure);
        const notFound = failed.filter((e) => e.outcomeDesc === 'Not found');
        expect(notFound.map((e) => e.entity?.length)).toContainExactly([1000, 1]);
        expect(notFound.flatMap((e) => entityRefs(e) ?? [])).toContainExactly(failures.map((f) => f.reference));
        expect(failed.filter((e) => e.outcomeDesc === 'Gone').map(entityRefs)).toStrictEqual([
          [getReferenceString(deleted)],
        ]);
        expect(failed).toHaveLength(notFound.length + 1);

        // Reads are counted per resource type (ignoring background system reads, e.g. after the delete above)
        const readCounts = counterSpy.mock.calls
          .filter((call) => call[0] === 'medplum.fhir.interaction.read.count' && call[1]?.attributes?.system === false)
          .map((call) => ({ ...call[1]?.attributes, n: call[2] }));
        expect(readCounts).toContainExactly([
          { system: false, resourceType: 'Patient', result: 'success', n: 2 },
          { system: false, resourceType: 'Practitioner', result: 'success', n: 1 },
          { system: false, resourceType: 'AuditEvent', result: 'success', n: 1 },
          { system: false, resourceType: undefined, result: 'failure', n: 1000 },
          { system: false, resourceType: undefined, result: 'failure', n: 1 },
          { system: false, resourceType: undefined, result: 'failure', n: 1 },
        ]);

        await vi.waitFor(() =>
          expect(savedEntities()).toContainEqual([
            getReferenceString(pr),
            getReferenceString(p1),
            getReferenceString(p2),
          ])
        );
        // AuditEvents about AuditEvent reads are never saved
        expect(savedEntities().flat()).not.toContain(getReferenceString(auditEvent));

        // An error while processing an entry still logs the failed read
        writeSpy.mockClear();
        await expect(
          repo.createResource(taskReferencing([createReference(p1), { reference: 'Invalid/1' }, createReference(p3)]))
        ).rejects.toThrow('Unknown resource type');
        expect(parseAuditEvents('read').map((e) => [e.outcomeDesc, entityRefs(e)])).toContainExactly([
          [undefined, [getReferenceString(p1)]],
          ['Unknown resource type', ['Invalid/1']],
        ]);
      } finally {
        getConfig().logAuditEvents = prevLogAuditEvents;
        getConfig().saveAuditEvents = prevSaveAuditEvents;
        writeSpy.mockRestore();
        counterSpy.mockRestore();
        histogramSpy.mockRestore();
        saveSpy.mockRestore();
      }
    }));

  test('Logs mixed transaction access across repo and system repo', async () => {
    const infoSpy = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const project = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Split Tx Project' });
    const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

    await systemRepo.withTransaction(
      async (txRepo) => {
        await txRepo.readResource('Patient', patient.id);
        await txRepo.getSystemRepo().readResource('Project', project.id);
      },
      {
        resourceTypes: ['Patient', 'Project'],
        source: 'repo.test.mixedTransactionAccess',
      }
    );

    expect(infoSpy).toHaveBeenCalledWith(
      '[RepoSplit] Mixed transaction access',
      expect.objectContaining({
        scope: 'transaction',
        status: 'committed',
        globalResourceTypes: expect.toContainExactly(['Project']),
        projectResourceTypes: expect.toContainExactly(['Patient']),
        readResourceTypes: expect.toContainExactly(['Patient', 'Project']),
        writeResourceTypes: expect.toContainExactly([]),
      })
    );
  });

  describe('Read history', () => {
    const versions: Record<string, WithId<Patient>> = {};

    beforeAll(async () =>
      withTestContext(async () => {
        versions.v1 = await systemRepo.createResource<Patient>({
          resourceType: 'Patient',
          meta: {
            lastUpdated: new Date(Date.now() - 1000 * 60).toISOString(),
          },
        });
        expect(versions.v1.id).toBeDefined();

        versions.v2 = await systemRepo.updateResource<Patient>({
          resourceType: 'Patient',
          id: versions.v1.id,
          active: true,
          meta: {
            lastUpdated: new Date().toISOString(),
          },
        });

        expect(versions.v2.id).toStrictEqual(versions.v1.id);
        expect(versions.v2.meta?.versionId).not.toStrictEqual(versions.v1.meta?.versionId);
      })
    );

    test.each([
      ['no options', {}, ['v2', 'v1']],
      ['limit', { limit: 1 }, ['v2']],
      ['offset', { offset: 1 }, ['v1']],
      ['limit and offset', { limit: 1, offset: 1 }, ['v1']],
      ['negative offset', { offset: -1 }, ['v2', 'v1']],
      ['large offset', { offset: 10000 }, []],
      ['negative limit', { limit: -1 }, ['v2', 'v1']],
      ['large limit', { limit: 100000 }, ['v2', 'v1']],
    ])('options: %s', async (_, options, expected) => {
      const history = await systemRepo.readHistory('Patient', versions.v1.id, options);
      if (expected.length === 0) {
        expect(history).toBeDefined();
        expect(history.entry?.length).toBe(0);
      } else {
        expect(history).toBeDefined();
        expect(history.entry?.length).toBe(expected.length);
        for (let i = 0; i < expected.length; i++) {
          expect(history.entry?.[i]?.resource?.id).toBe(versions[expected[i]].id);
        }
      }
    });

    test('with config.maxSearchOffset', async () => {
      const prevMax = getConfig().maxSearchOffset;
      getConfig().maxSearchOffset = 200;
      try {
        await systemRepo.readHistory('Patient', versions.v1.id, { offset: 300 });
        throw new Error('Expected to throw');
      } catch (err) {
        expect(normalizeErrorString(err)).toStrictEqual('Search offset exceeds maximum (got 300, max 200)');
      } finally {
        getConfig().maxSearchOffset = prevMax;
      }
    });
  });

  test('Update patient', () =>
    withTestContext(async () => {
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Update1'], family: 'Update1' }],
      });
      const upperId = patient1.id.toUpperCase();
      await systemRepo.updateResource<Patient>({ ...patient1, id: upperId, gender: 'unknown' });

      const patient2 = await systemRepo.updateResource<Patient>({
        ...(patient1 as Patient),
        active: true,
      });

      expect(patient2.id).toStrictEqual(patient1.id);
      expect(patient2.meta?.versionId).not.toStrictEqual(patient1.meta?.versionId);
      await expect(systemRepo.readResource<Patient>('Patient', upperId)).resolves.toMatchObject({
        meta: { versionId: patient2.meta?.versionId },
      });
    }));

  test('Update patient remove meta.profile', () =>
    withTestContext(async () => {
      const profileUrl = 'http://example.com/patient-profile';
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { profile: [profileUrl] },
        name: [{ given: ['Update1'], family: 'Update1' }],
      });
      expect(patient1.meta?.profile).toContainExactly([profileUrl]);

      const patientWithoutProfile = { ...patient1 };
      delete (patientWithoutProfile.meta as any).profile;
      const patient2 = await systemRepo.updateResource<Patient>(patientWithoutProfile);
      expect('profile' in (patient2.meta as any)).toBe(false);
    }));

  test('meta.project preserved after attempting to remove it', () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ withClient: true, withRepo: true });

      const patient1 = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Update1'], family: 'Update1' }],
      });
      expect(patient1.meta?.project).toBeDefined();
      expect(patient1.meta?.project).toStrictEqual(project.id);

      const patientWithoutProject = { ...patient1 };
      delete (patientWithoutProject.meta as any).project;
      const patient2 = await systemRepo.updateResource<Patient>(patientWithoutProject);
      expect(patient2.meta?.project).toBeDefined();
      expect(patient2.meta?.project).toStrictEqual(project.id);
    }));

  test('Update patient no changes', () =>
    withTestContext(async () => {
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Update1'], family: 'Update1' }],
      });

      const patient2 = await systemRepo.updateResource({
        ...(patient1 as Patient),
      });

      expect(patient2.id).toStrictEqual(patient1.id);
      expect(patient2.meta?.versionId).toStrictEqual(patient1.meta?.versionId);
    }));

  test('Update patient multiple names', () =>
    withTestContext(async () => {
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Suzy'], family: 'Smith' }],
      });

      const patient2 = await systemRepo.updateResource<Patient>({
        ...(patient1 as Patient),
        name: [
          { given: ['Suzy'], family: 'Smith' },
          { given: ['Suzy'], family: 'Jones' },
        ],
      });

      expect(patient2.id).toStrictEqual(patient1.id);
      expect(patient2.meta?.versionId).not.toStrictEqual(patient1.meta?.versionId);
      expect(patient2.name?.length).toStrictEqual(2);
      expect(patient2.name?.[0]?.family).toStrictEqual('Smith');
      expect(patient2.name?.[1]?.family).toStrictEqual('Jones');
    }));

  test('Create Patient with custom ID', async () => {
    const { repo } = await createTestProject({ withRepo: true });

    await withTestContext(async () => {
      // Try to "update" a resource, which does not exist.
      // Some FHIR systems allow users to set ID's.
      // We do not.
      try {
        await repo.updateResource<Patient>({
          resourceType: 'Patient',
          id: randomUUID(),
          name: [{ given: ['Alice'], family: 'Smith' }],
        });
      } catch (err) {
        const outcome = (err as OperationOutcomeError).outcome;
        expect(outcome.id).toStrictEqual('not-found');
      }
    });
  });

  test('Create Patient with no author', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      expect(patient.meta?.author?.reference).toStrictEqual('system');
    }));

  test('Create Patient as system ignores submitted meta.author', () =>
    withTestContext(async () => {
      const author = 'Practitioner/' + randomUUID();
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        meta: {
          author: {
            reference: author,
          },
        },
      });

      expect(patient.meta?.author?.reference).toStrictEqual('system');
    }));

  test('Super Admin update ignores submitted meta.author', () =>
    withTestContext(async () => {
      const { client, repo } = await getSuperAdminTestProject();
      const fakeAuthor = 'Practitioner/' + randomUUID();

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      expect(patient.meta?.author?.reference).toStrictEqual(getReferenceString(client));

      const updated = await repo.updateResource<Patient>({
        ...patient,
        name: [{ given: ['Alice'], family: 'Jones' }],
        meta: {
          ...patient.meta,
          author: { reference: fakeAuthor },
        },
      });

      expect(updated.meta?.author?.reference).toStrictEqual(getReferenceString(client));
    }));

  test('Create Patient ignores submitted meta.deleted', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        meta: {
          deleted: true,
        },
      });

      expect(patient.meta?.deleted).toBeUndefined();

      const searchResult = await systemRepo.search({
        resourceType: 'Patient',
        filters: [{ code: '_id', operator: Operator.EQUALS, value: patient.id }],
      });
      expect(searchResult.entry?.length).toBe(1);
      expect((searchResult.entry?.[0]?.resource as Patient)?.name?.[0]?.family).toStrictEqual('Smith');
    }));

  test('Update Patient ignores submitted meta.deleted', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const updated = await systemRepo.updateResource<Patient>({
        ...patient,
        name: [{ given: ['Alice'], family: 'Jones' }],
        meta: {
          ...patient.meta,
          deleted: true,
        },
      });

      expect(updated.meta?.deleted).toBeUndefined();

      const searchResult = await systemRepo.search({
        resourceType: 'Patient',
        filters: [{ code: '_id', operator: Operator.EQUALS, value: patient.id }],
      });
      expect(searchResult.entry?.length).toBe(1);
      expect((searchResult.entry?.[0]?.resource as Patient)?.name?.[0]?.family).toStrictEqual('Jones');
    }));

  test('Write ignores submitted primitive extensions on server-assigned meta', () =>
    withTestContext(async () => {
      const extension = [{ url: 'https://example.com/ext', valueString: 'client' }];
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: {
          _versionId: { id: 'client-version', extension },
          _lastUpdated: { extension },
          _deleted: { extension },
        },
      } as Patient);

      const stored = await systemRepo.readResource<Patient>('Patient', patient.id);
      expect(stored.meta).not.toHaveProperty('_versionId');
      expect(stored.meta).not.toHaveProperty('_lastUpdated');
      expect(stored.meta).not.toHaveProperty('_deleted');
    }));

  test('Write keeps submitted project and its primitive extension when server assigns none', () =>
    withTestContext(async () => {
      const projectId = randomUUID();
      const _project = { extension: [{ url: 'https://example.com/ext', valueString: 'x' }] };
      const domainConfig = await systemRepo.createResource<DomainConfiguration>({
        resourceType: 'DomainConfiguration',
        domain: randomUUID() + '.example.com',
        meta: { project: projectId, _project },
      } as DomainConfiguration);

      const stored = await systemRepo.readResource<DomainConfiguration>('DomainConfiguration', domainConfig.id);
      expect(stored.meta).toMatchObject({ project: projectId, _project });
    }));

  test('Create Patient as ClientApplication with no author', () =>
    withTestContext(async () => {
      const { client, repo } = await createTestProject({ withClient: true, withRepo: true });
      const addBackgroundJobsSpy = vi.spyOn(workersModule, 'addBackgroundJobs').mockResolvedValue(undefined);
      try {
        const patient = await repo.createResource<Patient>({
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
          identifier: [],
        });

        expect(patient.meta?.author?.reference).toStrictEqual(getReferenceString(client));

        expect(addBackgroundJobsSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            resourceType: 'Patient',
            id: patient.id,
          }),
          undefined,
          expect.objectContaining({
            interaction: 'create',
            project: expect.objectContaining({
              id: patient.meta?.project,
            }),
          })
        );

        // empty identifier array should removed when read from cache
        const readPatient = await repo.readResource<Patient>('Patient', patient.id, { checkCacheOnly: true });
        expect(readPatient.identifier).toBeUndefined();
      } finally {
        addBackgroundJobsSpy.mockRestore();
      }
    }));

  test('Create Patient as Practitioner with no author', () =>
    withTestContext(async () => {
      const author = 'Practitioner/' + randomUUID();

      const repo = new Repository({
        routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
        extendedMode: true,
        author: {
          reference: author,
        },
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      expect(patient.meta?.author?.reference).toStrictEqual(author);
    }));

  test('Create Patient as Practitioner on behalf of author', () =>
    withTestContext(async () => {
      const author = 'Practitioner/' + randomUUID();
      const fakeAuthor = 'Practitioner/' + randomUUID();

      const repo = new Repository({
        routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
        extendedMode: true,
        author: {
          reference: author,
        },
      });

      // We are acting as a Practitioner
      // Practitioner does *not* have the right to set the author
      // So even though we pass in an author,
      // We expect the Practitioner to be in the result.
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        meta: {
          author: {
            reference: fakeAuthor,
          },
        },
      });

      expect(patient.meta?.author?.reference).toStrictEqual(author);
    }));

  test('Security filters fail closed when no entry grants the interactions', () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({
        withRepo: true,
        accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: 'Patient', interaction: ['read'] }] },
      });
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
      });

      const countVisible = async (interactions: AccessPolicyInteraction[]): Promise<number> => {
        const builder = new SelectQuery('Patient').column('id').where('id', '=', patient.id);
        repo.addSecurityFilters(builder, 'Patient', interactions);
        return (await repo.sqlRead(builder, 'Patient', { mode: DatabaseMode.WRITER })).length;
      };

      expect(await countVisible([AccessPolicyInteraction.READ])).toBe(1);
      expect(await countVisible([AccessPolicyInteraction.SEARCH])).toBe(0);
      expect(await countVisible([])).toBe(0);
    }));

  test('Security filters do not let a readonly entry grant write interactions', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: project.id },
      });
      // Bypasses getUserConfiguration, which expands readonly into an interaction list for membership entries
      const repo = new Repository({
        routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
        projects: [project],
        author: { reference: 'Practitioner/' + randomUUID() },
        accessPolicy: { resourceType: 'AccessPolicy', resource: [{ resourceType: 'Patient', readonly: true }] },
      });

      const countVisible = async (interactions: AccessPolicyInteraction[]): Promise<number> => {
        const builder = new SelectQuery('Patient').column('id').where('id', '=', patient.id);
        repo.addSecurityFilters(builder, 'Patient', interactions);
        return (await repo.sqlRead(builder, 'Patient', { mode: DatabaseMode.WRITER })).length;
      };

      expect(await countVisible([AccessPolicyInteraction.READ])).toBe(1);
      expect(await countVisible([AccessPolicyInteraction.UPDATE])).toBe(0);
      expect(await countVisible([AccessPolicyInteraction.DELETE])).toBe(0);
    }));

  test('Skip background jobs when configured', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();

      const repo = new Repository({
        routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
        projects: [project],
        extendedMode: true,
        skipBackgroundJobs: true,
        author: {
          reference: 'Practitioner/' + randomUUID(),
        },
      });

      expect(repo.getSystemRepo().getConfig().skipBackgroundJobs).toBe(true);
      expect(
        getShardSystemRepo(PLACEHOLDER_SHARD_ID, undefined, { skipBackgroundJobs: true }).getConfig().skipBackgroundJobs
      ).toBe(true);

      const addBackgroundJobsSpy = vi.spyOn(workersModule, 'addBackgroundJobs').mockResolvedValue(undefined);
      // Check that createResource, updateResource, and deleteResource all skip addBackgroundJobs.
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await repo.updateResource<Patient>({
        ...patient,
        active: true,
      });

      await repo.deleteResource('Patient', patient.id);

      expect(addBackgroundJobsSpy).not.toHaveBeenCalled();
      addBackgroundJobsSpy.mockRestore();
    }));

  test('Create resource with lastUpdated', () =>
    withTestContext(async () => {
      const lastUpdated = '2020-01-01T12:00:00Z';

      // System systemRepo has the ability to write custom timestamps
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        meta: {
          lastUpdated,
        },
      });

      expect(patient.meta?.lastUpdated).toStrictEqual(lastUpdated);
    }));

  const fourByteChars = '𓃒𓃔𓃕𓃖𓃗𓃘𓃙𓃚𓃛𓃜𓃝𓃞𓃟𓃠𓃡𓃢𓃥𓃦𓃧𓃩𓃪𓃭𓃮𓃯𓃰𓃱𓃲𓄁𓅂𓅃𓅠𓅚';
  test.each([
    ['2736 chars, 2736 random bytes', randomBytes(2050).toString('base64')],
    ['6668 chars, 6668 random bytes', randomBytes(5000).toString('base64')],
    ['6400 chars, 12800 bytes', shuffleString(fourByteChars.repeat(100))],
  ])('Create ResearchDefinition with long description (%s)', (_testTitle, description) =>
    withTestContext(async () => {
      const author = 'Practitioner/' + randomUUID();

      const repo = new Repository({
        routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
        extendedMode: true,
        author: {
          reference: author,
        },
      });

      await repo.createResource<ResearchDefinition>({
        resourceType: 'ResearchDefinition',
        status: 'active',
        population: { reference: '123' },
        description,
      });
    })
  );

  test('Update resource with lastUpdated', () =>
    withTestContext(async () => {
      const lastUpdated = '2020-01-01T12:00:00Z';

      // System systemRepo has the ability to write custom timestamps
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
        meta: {
          lastUpdated,
        },
      });
      expect(patient1.meta?.lastUpdated).toStrictEqual(lastUpdated);

      // But system cannot update the timestamp
      const patient2 = await systemRepo.updateResource<Patient>({
        ...(patient1 as Patient),
        active: true,
        meta: {
          lastUpdated,
        },
      });
      expect(patient2.meta?.lastUpdated).not.toStrictEqual(lastUpdated);
    }));

  test('Update resource with missing id', () =>
    withTestContext(async () => {
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const { id, ...rest } = patient1;
      expect(id).toBeDefined();
      expect((rest as Patient).id).toBeUndefined();

      try {
        await systemRepo.updateResource(rest);
        expect.fail('Should have thrown');
      } catch (err) {
        expect((err as OperationOutcomeError).outcome).toMatchObject(badRequest('Missing id'));
      }
    }));

  test('Update resource with matching versionId', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      patient.name = [{ family: 'TestUpdated' }];
      await systemRepo.updateResource<Patient>(patient, { ifMatch: patient.meta?.versionId });
      expect(patient.name?.at(0)?.family).toStrictEqual('TestUpdated');
    }));

  test('Update resource with different versionId', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      await expect(systemRepo.updateResource(patient, { ifMatch: 'bad-id' })).rejects.toThrow(
        new OperationOutcomeError(preconditionFailed)
      );
    }));

  test('Update deleted or missing resource with ifMatch', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      await systemRepo.deleteResource('Patient', patient.id);

      // With no previous version, no version can match
      await expect(systemRepo.updateResource(patient, { ifMatch: patient.meta?.versionId })).rejects.toThrow(
        new OperationOutcomeError(preconditionFailed)
      );
      await expect(
        systemRepo.updateResource({ ...patient, id: randomUUID() }, { ifMatch: patient.meta?.versionId })
      ).rejects.toThrow(new OperationOutcomeError(preconditionFailed));
      await expect(systemRepo.readResource('Patient', patient.id)).rejects.toThrow('Gone');
    }));

  test('Patch resource with matching versionId', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const patched = await systemRepo.patchResource<Patient>(
        patient.resourceType,
        patient.id,
        [{ op: 'replace', path: '/name/0/family', value: 'TestUpdated' }],
        {
          ifMatch: patient.meta?.versionId,
        }
      );
      expect(patched.name?.at(0)?.family).toStrictEqual('TestUpdated');
    }));

  test('Patch resource with different versionId', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      await expect(
        systemRepo.patchResource<Patient>(
          patient.resourceType,
          patient.id,
          [{ op: 'add', path: '/birthDate', value: '1993-09-14' }],
          { ifMatch: 'bad-id' }
        )
      ).rejects.toThrow(new OperationOutcomeError(preconditionFailed));
    }));

  test('Delete resource with ifMatch', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      const updated = await systemRepo.updateResource<Patient>({ ...patient, active: true });

      // A stale version leaves the resource in place
      await expect(
        systemRepo.deleteResource('Patient', patient.id, { ifMatch: patient.meta?.versionId })
      ).rejects.toThrow(new OperationOutcomeError(preconditionFailed));
      await expect(systemRepo.readResource<Patient>('Patient', patient.id)).resolves.toMatchObject({ active: true });

      await systemRepo.deleteResource('Patient', patient.id, { ifMatch: updated.meta?.versionId });

      // Once deleted, every version is stale, but a plain delete stays idempotent
      await expect(
        systemRepo.deleteResource('Patient', patient.id, { ifMatch: updated.meta?.versionId })
      ).rejects.toThrow(new OperationOutcomeError(preconditionFailed));
      await systemRepo.deleteResource('Patient', patient.id);

      // Cache-only resources have no database row to re-check
      const subscription = await testProjectRepo.createResource<Subscription>({
        resourceType: 'Subscription',
        reason: 'test',
        status: 'active',
        criteria: 'Patient',
        channel: { type: 'websocket' },
      });
      await testProjectRepo.deleteResource('Subscription', subscription.id, { ifMatch: subscription.meta?.versionId });
      await expect(testProjectRepo.readResource('Subscription', subscription.id)).rejects.toThrow('Not found');
    }));

  test('Patch resource with implicit array creation', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const patched = await systemRepo.patchResource<Patient>(patient.resourceType, patient.id, [
        { op: 'add', path: '/identifier/-', value: { system: 'https://example.com', value: '123' } },
      ]);
      expect(patched.identifier?.at(0)?.system).toStrictEqual('https://example.com');
      expect(patched.identifier?.at(0)?.value).toStrictEqual('123');
    }));

  test('Patch resource with FHIRPath Patch body', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const patched = await systemRepo.patchResource<Patient>(patient.resourceType, patient.id, {
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'operation',
            part: [
              { name: 'type', valueCode: 'add' },
              { name: 'path', valueString: `Patient.name.where(family = 'Test')` },
              { name: 'name', valueString: 'given' },
              { name: 'value', valueString: 'Jan' },
            ],
          },
        ],
      });
      expect(patched.name?.[0]?.given).toStrictEqual(['Jan']);
    }));

  test('Patch resource with empty FHIRPath Patch body', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const patched = await systemRepo.patchResource<Patient>(patient.resourceType, patient.id, {
        resourceType: 'Parameters',
        // Invalid patch body: patch operation with unknown type
        parameter: [
          {
            name: 'operation',
            part: [
              { name: 'type', valueCode: 'unsupported' },
              { name: 'path', valueString: 'Patient' },
            ],
          },
        ],
      });
      // Resource should be returned unaltered, since invalid operation was ignored
      expect(patched.meta?.versionId).toStrictEqual(patient.meta?.versionId);
    }));

  test('Patch resource with invalid FHIRPath Patch body', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ family: 'Test' }],
      });

      const patched = await systemRepo.patchResource<Patient>(patient.resourceType, patient.id, {
        resourceType: 'Parameters',
      });
      // Resource should be returned unaltered
      expect(patched.meta?.versionId).toStrictEqual(patient.meta?.versionId);
    }));

  test('Patch preserves resource type and ID', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });

      await expect(
        systemRepo.patchResource('Patient', patient.id, [{ op: 'replace', path: '/resourceType', value: ['Patient'] }])
      ).rejects.toThrow('Patch cannot change resource type');
      await expect(
        systemRepo.patchResource('Patient', patient.id, [{ op: 'replace', path: '/id', value: randomUUID() }])
      ).rejects.toThrow('Patch cannot change resource ID');
      await expect(
        systemRepo.updateResource({ ...patient, resourceType: ['Patient'] } as unknown as Patient)
      ).rejects.toThrow('Invalid resource type');

      const check = await systemRepo.readResource<Patient>('Patient', patient.id);
      expect(check.meta?.versionId).toStrictEqual(patient.meta?.versionId);
    }));

  test('Compartment permissions', () =>
    withTestContext(async () => {
      const { repo: repo1 } = await createTestProject({ withRepo: true });
      const patient1 = await repo1.createResource<Patient>({
        resourceType: 'Patient',
      });

      expect(patient1).toBeDefined();
      expect(patient1.id).toBeDefined();

      const patient2 = await repo1.readResource('Patient', patient1.id);
      expect(patient2).toBeDefined();
      expect(patient2.id).toStrictEqual(patient1.id);

      const { repo: repo2 } = await createTestProject({ withRepo: true });
      try {
        await repo2.readResource('Patient', patient1.id);
        expect.fail('Should have thrown');
      } catch (err) {
        expect((err as OperationOutcomeError).outcome).toMatchObject(notFound);
      }
    }));

  test('Read history after delete', () =>
    withTestContext(async () => {
      // Create the patient
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const history1 = await systemRepo.readHistory('Patient', patient.id);
      expect(history1.entry?.length).toBe(1);

      // Delete the patient
      await systemRepo.deleteResource('Patient', patient.id);

      const history2 = await systemRepo.readHistory('Patient', patient.id);
      expect(history2.entry?.length).toBe(2);
      expect(history2.entry?.[0]?.request?.method).toStrictEqual('DELETE');
      expect(history2.entry?.[0]?.request?.url).toStrictEqual(`Patient/${patient.id}`);

      const tombstoneRows = await systemRepo.sqlRead(
        new SelectQuery('Patient_History')
          .column('versionId')
          .column('content')
          .where('id', '=', patient.id)
          .orderBy('lastUpdated', true)
          .limit(1),
        'Patient'
      );
      expect(tombstoneRows).toHaveLength(1);
      const deleteVersionId = tombstoneRows[0].versionId as string;
      const tombstone = JSON.parse(tombstoneRows[0].content as string);
      expect(tombstone).toMatchObject({
        resourceType: 'Patient',
        id: patient.id,
        meta: {
          versionId: deleteVersionId,
          deleted: true,
        },
      });
      expect(tombstone.meta?.author?.reference).toBeDefined();

      try {
        await systemRepo.readVersion('Patient', patient.id, deleteVersionId);
        expect.fail('Expected error');
      } catch (err) {
        expect(isGone((err as OperationOutcomeError).outcome)).toBe(true);
      }

      // Restore the patient
      await systemRepo.updateResource({ ...patient, meta: undefined });

      const history3 = await systemRepo.readHistory('Patient', patient.id);
      expect(history3.entry?.length).toBe(3);

      const entries = history3.entry as BundleEntry[];
      expect(entries[0].response?.status).toStrictEqual('200');
      expect(entries[0].resource).toBeDefined();
      expect(entries[1].request?.method).toStrictEqual('DELETE');
      expect(entries[1].request?.url).toStrictEqual(`Patient/${patient.id}`);
      expect(entries[1].response?.status).toStrictEqual('410');
      expect((entries[1].response?.outcome as OperationOutcome).issue?.[0]?.details?.text).toMatch(/Deleted on /);
      expect(entries[1].resource).toBeUndefined();
      expect(entries[2].response?.status).toStrictEqual('200');
      expect(entries[2].resource).toBeDefined();
    }));

  test('readVersion returns an unshared resource', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });
      const versionId = patient.meta?.versionId as string;

      // Callers mutate the result of readVersion in place rather than cloning it first,
      // so each read must return structure that is not shared with any cache or other reader.
      const first = await systemRepo.readVersion<Patient>('Patient', patient.id, versionId);
      const second = await systemRepo.readVersion<Patient>('Patient', patient.id, versionId);
      expect(first).not.toBe(second);
      expect(first.name).not.toBe(second.name);
      expect(first.name?.[0]).not.toBe(second.name?.[0]);

      (first.name as object[])[0] = { family: 'Mutated' };
      expect(second.name?.[0]?.family).toStrictEqual('Smith');
    }));

  test('Restore deleted resource', () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      await systemRepo.deleteResource('Patient', patient.id);

      const history = await systemRepo.readHistory<Patient>('Patient', patient.id);
      expect(
        history.entry?.some(
          (entry) =>
            entry.response?.status === '410' &&
            entry.response?.outcome?.issue?.some((issue) => issue.code === 'deleted') === true
        ) ?? false
      ).toBe(true);

      const latestVersion = history.entry?.find((e) => e.response?.status === '200' && e.resource)?.resource as
        WithId<Patient> | undefined;
      expect(latestVersion).toBeDefined();
      if (!latestVersion) {
        throw new Error('Expected latest version');
      }

      let resourceToRestore: WithId<Patient> = latestVersion;
      if (latestVersion.meta?.deleted) {
        const { deleted: _deleted, ...meta } = latestVersion.meta;
        resourceToRestore = { ...latestVersion, meta };
      }
      const restored = await systemRepo.updateResource(resourceToRestore);

      expect(restored.name?.[0]?.family).toStrictEqual('Smith');
      expect(restored.meta?.deleted).toBeUndefined();

      const readResult = await systemRepo.readResource('Patient', patient.id);
      expect(readResult.id).toStrictEqual(patient.id);

      const searchResult = await systemRepo.search({
        resourceType: 'Patient',
        filters: [{ code: '_id', operator: Operator.EQUALS, value: patient.id }],
      });
      expect(searchResult.entry?.length).toBe(1);

      const historyAfterRestore = await systemRepo.readHistory('Patient', patient.id);
      expect(historyAfterRestore.entry?.length).toBe(3);
    }));

  test('Delete Binary', () =>
    withTestContext(async () => {
      // Create the resource
      const binary = await systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: 'text/plain',
      });

      // Delete the resource
      await systemRepo.deleteResource('Binary', binary.id);

      const history2 = await systemRepo.readHistory('Binary', binary.id);
      expect(history2.entry?.length).toBe(2);
    }));

  test('Reindex resource as non-admin', async () => {
    const { repo } = await createTestProject({ withRepo: true });

    try {
      await repo.reindexResource('Practitioner', randomUUID());
      expect.fail('Expected error');
    } catch (err) {
      expect(isOk(err as OperationOutcome)).toBe(false);
    }

    const patient = await repo.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Alice'], family: 'Smith' }],
    });

    try {
      await repo.reindexResources([patient]);
      expect.fail('Expected error');
    } catch (err) {
      expect(isOk(err as OperationOutcome)).toBe(false);
    }
  });

  test('Reindex resource not found', async () => {
    try {
      await systemRepo.reindexResource('Practitioner', randomUUID());
      expect.fail('Expected error');
    } catch (err) {
      expect(isOk(err as OperationOutcome)).toBe(false);
    }
  });

  test('Reindex mixed resource types not allowed', async () => {
    await expect(() =>
      systemRepo.reindexResources([
        { resourceType: 'Patient', id: randomUUID() },
        { resourceType: 'Practitioner', id: randomUUID() },
      ])
    ).rejects.toThrow('All resources must be of the same type');
  });

  test('Reindex resource errors logged', async () => {
    const patient1 = await systemRepo.createResource<Patient>({
      resourceType: 'Patient',
      name: [{ given: ['Identifier'], family: 'Test' }],
      identifier: [{ system: 'https://example.com/', value: 'some-value' }],
    });

    // rely on Patient having a search parameter with token-column strategy
    const buildTokenColumnsSpy = vi.spyOn(tokenColumnModule, 'buildTokenColumns').mockImplementation(() => {
      throw new Error('test error');
    });
    const logger = getLogger();
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    await expect(systemRepo.reindexResources([patient1])).rejects.toThrow('test error');
    expect(errorSpy).toHaveBeenCalledWith('Error building row for resource', {
      resource: 'Patient/' + patient1.id,
      err: expect.any(Error),
    });

    buildTokenColumnsSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('Remove property', () =>
    withTestContext(async () => {
      const value = randomUUID();

      // Create a patient with an identifier
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Identifier'], family: 'Test' }],
        identifier: [{ system: 'https://example.com/', value }],
      });

      // Search for patient by identifier
      // This should succeed
      const bundle1 = await systemRepo.search<Patient>({
        resourceType: 'Patient',
        filters: [
          {
            code: 'identifier',
            operator: Operator.EQUALS,
            value,
          },
        ],
      });
      expect(bundle1.entry?.length).toStrictEqual(1);

      const { identifier, ...rest } = patient1;
      expect(identifier).toBeDefined();
      expect((rest as Patient).identifier).toBeUndefined();

      const patient2 = await systemRepo.updateResource<Patient>(rest);
      expect(patient2.identifier).toBeUndefined();

      // Try to search for the identifier
      // This should return empty result
      const bundle2 = await systemRepo.search<Patient>({
        resourceType: 'Patient',
        filters: [
          {
            code: 'identifier',
            operator: Operator.EQUALS,
            value,
          },
        ],
      });
      expect(bundle2.entry?.length).toStrictEqual(0);
    }));

  test('Delete Questionnaire.subjectType', () =>
    withTestContext(async () => {
      const nonce = randomUUID();

      const resource1 = await systemRepo.createResource<Questionnaire>({
        resourceType: 'Questionnaire',
        status: 'active',
        subjectType: [nonce as ResourceType],
      });

      const resource2 = await systemRepo.search({
        resourceType: 'Questionnaire',
        filters: [
          {
            code: 'subject-type',
            operator: Operator.EQUALS,
            value: nonce,
          },
        ],
      });
      expect(resource2.entry?.length).toStrictEqual(1);

      delete resource1.subjectType;
      await systemRepo.updateResource<Questionnaire>(resource1);

      const resource4 = await systemRepo.search({
        resourceType: 'Questionnaire',
        filters: [
          {
            code: 'subject-type',
            operator: Operator.EQUALS,
            value: nonce,
          },
        ],
      });
      expect(resource4.entry?.length).toStrictEqual(0);
    }));

  test('Empty objects', () =>
    withTestContext(async () => {
      const patient1 = await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        contact: [
          {
            name: {
              given: ['Test'],
            },
          },
        ],
      });

      const patient2 = await systemRepo.updateResource<Patient>({
        resourceType: 'Patient',
        id: patient1.id,
        contact: [
          {
            name: {
              given: ['Test'],
            },
          },
        ],
      });
      expect(patient2.id).toStrictEqual(patient1.id);
    }));

  describe('expungeResource and expungeResources', () => {
    async function createPatient(repo: Repository): Promise<WithId<Patient>> {
      return repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Expunge'], family: randomUUID() }],
      });
    }

    async function createPatients(repo: Repository, count: number): Promise<WithId<Patient>[]> {
      const patients: WithId<Patient>[] = [];
      for (let i = 0; i < count; i++) {
        patients.push(await createPatient(repo));
      }
      return patients;
    }

    async function countRows(tableName: string, id: string): Promise<number> {
      const query = new SelectQuery(tableName).column('id').where('id', '=', id);
      return (await systemRepo.sqlRead(query, 'Patient')).length;
    }

    async function expectPatientExpunged(patient: WithId<Patient>, author: Reference): Promise<void> {
      await expect(systemRepo.readResource('Patient', patient.id)).rejects.toThrow();
      expect(await countRows('Patient', patient.id)).toStrictEqual(0);
      const rows = await systemRepo.sqlRead<{ content: string; versionId: string }>(
        new SelectQuery('Patient_History').column('content').column('versionId').where('id', '=', patient.id),
        'Patient'
      );
      expect(rows).toHaveLength(1);
      const tombstone = JSON.parse(rows[0].content);
      expect(tombstone).toMatchObject({
        resourceType: 'Patient',
        id: patient.id,
        meta: {
          author,
          project: patient.meta?.project,
          deleted: true,
          tag: [ExpungedHistoryTag],
        },
      });
    }

    async function expectPatientPresent(patient: WithId<Patient>): Promise<void> {
      expect((await systemRepo.readResource('Patient', patient.id)).id).toStrictEqual(patient.id);
      expect(await countRows('Patient', patient.id)).toStrictEqual(1);
      expect(await countRows('Patient_History', patient.id)).toBeGreaterThan(0);
    }

    async function expectPatientsExpunged(author: Reference, ...patients: WithId<Patient>[]): Promise<void> {
      for (const patient of patients) {
        await expectPatientExpunged(patient, author);
      }
    }

    async function expectPatientsPresent(...patients: WithId<Patient>[]): Promise<void> {
      for (const patient of patients) {
        await expectPatientPresent(patient);
      }
    }

    async function expectExpungeResult(
      expunge: () => Promise<void>,
      forbidden: boolean,
      author: Reference,
      expunged: WithId<Patient>[],
      present: WithId<Patient>[] = []
    ): Promise<void> {
      if (forbidden) {
        await expect(expunge()).rejects.toThrow();
        await expectPatientsPresent(...expunged, ...present);
      } else {
        await expunge();
        await expectPatientsExpunged(author, ...expunged);
        await expectPatientsPresent(...present);
      }
    }

    type ExpungeAccessCase = {
      name: string;
      createRepo: () => Promise<Repository>;
      forbidden?: boolean;
      canExpungeOtherProject?: boolean;
    };

    const expungeAccessCases: ExpungeAccessCase[] = [
      {
        name: 'Super Admin',
        createRepo: async () => (await getSuperAdminTestProject()).repo,
        canExpungeOtherProject: true,
      },
      {
        name: 'Project Admin',
        createRepo: async () => (await createTestProject({ withRepo: true, membership: { admin: true } })).repo,
        canExpungeOtherProject: false,
      },
      {
        name: 'Non-admin user',
        createRepo: async () => (await createTestProject({ withRepo: true })).repo,
        forbidden: true,
      },
    ];

    describe.each(expungeAccessCases)('$name', ({ createRepo, forbidden, canExpungeOtherProject }) => {
      test('expungeResource in own project', async () =>
        withTestContext(async () => {
          const repo = await createRepo();
          const [patient, untouchedPatient] = await createPatients(repo, 2);

          await expectExpungeResult(
            () => repo.expungeResource('Patient', patient.id),
            Boolean(forbidden),
            repo.getAuthor(),
            [patient],
            [untouchedPatient]
          );
        }));

      test('expungeResources in own project', async () =>
        withTestContext(async () => {
          const repo = await createRepo();
          const [patient1, patient2, untouchedPatient] = await createPatients(repo, 3);

          await expectExpungeResult(
            () => repo.expungeResources('Patient', [patient1.id, patient2.id]),
            Boolean(forbidden),
            repo.getAuthor(),
            [patient1, patient2],
            [untouchedPatient]
          );
        }));

      test('expungeResource in another project', async () =>
        withTestContext(async () => {
          const repo = await createRepo();
          const { repo: otherProjectRepo } = await createTestProject({ withRepo: true });
          const [ownPatient] = await createPatients(repo, 1);
          const [otherProjectPatient] = await createPatients(otherProjectRepo, 1);

          let expungedPatients: WithId<Patient>[];
          let presentPatients: WithId<Patient>[];
          if (canExpungeOtherProject) {
            expungedPatients = [otherProjectPatient];
            presentPatients = [ownPatient];
          } else {
            expungedPatients = [];
            presentPatients = [ownPatient, otherProjectPatient];
          }
          await expectExpungeResult(
            () => repo.expungeResource('Patient', otherProjectPatient.id),
            Boolean(forbidden),
            repo.getAuthor(),
            expungedPatients,
            presentPatients
          );
        }));

      test('expungeResources with own-project and other-project IDs', async () =>
        withTestContext(async () => {
          const repo = await createRepo();
          const { repo: otherProjectRepo } = await createTestProject({ withRepo: true });
          const [ownPatient, untouchedPatient] = await createPatients(repo, 2);
          const [otherProjectPatient] = await createPatients(otherProjectRepo, 1);

          let expungedPatients: WithId<Patient>[];
          let presentPatients: WithId<Patient>[];
          if (canExpungeOtherProject) {
            expungedPatients = [ownPatient, otherProjectPatient];
            presentPatients = [untouchedPatient];
          } else {
            expungedPatients = [ownPatient];
            presentPatients = [untouchedPatient, otherProjectPatient];
          }
          await expectExpungeResult(
            () => repo.expungeResources('Patient', [ownPatient.id, otherProjectPatient.id]),
            Boolean(forbidden),
            repo.getAuthor(),
            expungedPatients,
            presentPatients
          );
        }));
    });

    test('Logs an AuditEvent listing the expunged resources', () =>
      withTestContext(async () => {
        const [p1, p2] = await createPatients(systemRepo, 2);
        const prevLogAuditEvents = getConfig().logAuditEvents;
        getConfig().logAuditEvents = true;
        const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);
        try {
          await systemRepo.expungeResources('Patient', [p1.id, p2.id]);
          const log = writeSpy.mock.calls.map((call) => call[0] as string).find((s) => s.includes('expunged'));
          const auditEvent = JSON.parse(log as string) as AuditEvent;
          expect(auditEvent.subtype?.[0].code).toBe('delete');
          expect(auditEvent.entity?.[0].detail).toContainExactly([
            { type: 'expunged', valueString: `Patient/${p1.id}` },
            { type: 'expunged', valueString: `Patient/${p2.id}` },
          ]);
        } finally {
          getConfig().logAuditEvents = prevLogAuditEvents;
          writeSpy.mockRestore();
        }
      }));

    test('Expunged tombstone has gone semantics after the resource ID is recreated', () =>
      withTestContext(async () => {
        const patient = await createPatient(systemRepo);
        await systemRepo.expungeResource('Patient', patient.id);
        const rows = await systemRepo.sqlRead<{ versionId: string }>(
          new SelectQuery('Patient_History').column('versionId').where('id', '=', patient.id),
          'Patient'
        );

        await systemRepo.createResource<Patient>({ resourceType: 'Patient', id: patient.id }, { assignedId: true });

        const history = await systemRepo.readHistory('Patient', patient.id);
        const tombstoneEntry = history.entry?.find((entry) => entry.request?.method === 'DELETE');
        expect(tombstoneEntry).toMatchObject({
          request: { method: 'DELETE', url: `Patient/${patient.id}` },
          response: {
            status: '410',
            outcome: { issue: [{ details: { text: expect.stringMatching(/^Deleted on /) } }] },
          },
        });
        expect(tombstoneEntry?.resource).toBeUndefined();

        try {
          await systemRepo.readVersion('Patient', patient.id, rows[0].versionId);
          expect.fail('Expected error');
        } catch (err) {
          expect(isGone((err as OperationOutcomeError).outcome)).toBe(true);
        }
      }));

    test('Expunge Binary deletes the stored object for every version', () =>
      withTestContext(async () => {
        const storage = getBinaryStorage();
        const deleteFile = vi.spyOn(storage, 'deleteFile');

        try {
          // Each write stores its own object, so a two-version Binary has two stored objects.
          const created = await systemRepo.createResource<Binary>({
            resourceType: 'Binary',
            contentType: 'text/plain',
            data: Buffer.from('expunge me').toString('base64'),
          });
          const updated = await systemRepo.updateResource<Binary>({
            ...created,
            data: Buffer.from('expunge me too').toString('base64'),
          });

          const firstKey = getBinaryStorageKey(created.id, created.meta?.versionId);
          const secondKey = getBinaryStorageKey(updated.id, updated.meta?.versionId);
          expect(firstKey).not.toStrictEqual(secondKey);
          await expect(storage.readFile(firstKey)).resolves.toBeDefined();
          await expect(storage.readFile(secondKey)).resolves.toBeDefined();

          await systemRepo.expungeResource('Binary', created.id);

          const deletedKeys = deleteFile.mock.calls.map(([key]) => key);
          expect(deletedKeys).toContain(firstKey);
          expect(deletedKeys).toContain(secondKey);
          await expect(storage.readFile(firstKey)).rejects.toThrow();
          await expect(storage.readFile(secondKey)).rejects.toThrow();
        } finally {
          deleteFile.mockRestore();
        }
      }));

    test('Expunge non-Binary does not touch binary storage', () =>
      withTestContext(async () => {
        const deleteFile = vi.spyOn(getBinaryStorage(), 'deleteFile');
        try {
          const patient = await createPatient(systemRepo);
          await systemRepo.expungeResource('Patient', patient.id);
          expect(deleteFile).not.toHaveBeenCalled();
        } finally {
          deleteFile.mockRestore();
        }
      }));

    test('Super admin can expunge AuditEvent', () =>
      withTestContext(async () => {
        const target = await systemRepo.createResource<AuditEvent>({
          resourceType: 'AuditEvent',
          type: { system: 'http://terminology.hl7.org/CodeSystem/audit-event-type', code: 'rest' },
          recorded: new Date().toISOString(),
          agent: [{ requestor: true, who: { reference: 'Practitioner/' + randomUUID() } }],
          source: { observer: { identifier: { value: 'test' } } },
        });
        await systemRepo.expungeResource('AuditEvent', target.id);
        await expect(systemRepo.readResource('AuditEvent', target.id)).rejects.toThrow();
      }));

    test('Project admin can expunge AuditEvent', () =>
      withTestContext(async () => {
        const { repo } = await createTestProject({ withRepo: true, membership: { admin: true } });
        const target = await repo.createResource<AuditEvent>({
          resourceType: 'AuditEvent',
          type: { system: 'http://terminology.hl7.org/CodeSystem/audit-event-type', code: 'rest' },
          recorded: new Date().toISOString(),
          agent: [{ requestor: true, who: { reference: 'Practitioner/' + randomUUID() } }],
          source: { observer: { identifier: { value: 'test' } } },
        });
        await repo.expungeResource('AuditEvent', target.id);
        await expect(repo.readResource('AuditEvent', target.id)).rejects.toThrow();
      }));
  });

  test('Expunge too many IDs', async () => {
    await expect(
      systemRepo.expungeResources(
        'Patient',
        Array.from({ length: 10000 }, () => randomUUID())
      )
    ).resolves.toBeUndefined();
    await expect(
      systemRepo.expungeResources(
        'Patient',
        Array.from({ length: 10001 }, () => randomUUID())
      )
    ).rejects.toThrow('Expunge request contains too many IDs');
  });

  test('Purge forbidden', async () => {
    // Try to purge as a regular user
    await expect(testProjectRepo.purgeResources('Patient', new Date().toISOString())).rejects.toThrow('Forbidden');
  });

  test('Purge Login', () =>
    withTestContext(async () => {
      const oldDate = '2000-01-01T00:00:00.000Z';

      // Create a login using super admin with a date in the distant past
      // This takes advantage of the fact that super admins can set meta.lastUpdated
      const login = await systemRepo.createResource<Login>({
        resourceType: 'Login',
        meta: {
          lastUpdated: oldDate,
        },
        user: { reference: 'system' },
        authMethod: 'password',
        authTime: oldDate,
      });

      const bundle1 = await systemRepo.search({
        resourceType: 'Login',
        filters: [{ code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: oldDate }],
      });
      expect(bundleContains(bundle1, login)).toBeTruthy();

      // Purge logins before the cutoff date
      await systemRepo.purgeResources('Login', oldDate);

      // Make sure the login is truly gone
      const bundle = await systemRepo.search({
        resourceType: 'Login',
        filters: [{ code: '_lastUpdated', operator: Operator.ENDS_BEFORE, value: oldDate }],
        total: 'accurate',
        count: 0,
      });
      expect(bundle.total).toStrictEqual(0);
    }));

  test('Malformed client assigned ID', async () => {
    await expect(systemRepo.updateResource({ resourceType: 'Patient', id: '123' })).rejects.toThrow('Invalid id');
  });

  test('Conditional update', () =>
    withTestContext(async () => {
      const mrn = randomUUID();
      const patient: Patient = {
        resourceType: 'Patient',
        identifier: [{ system: 'http://example.com/mrn', value: mrn }],
      };

      // Invalid search resource type mismatch
      await expect(
        systemRepo.conditionalUpdate(patient, {
          resourceType: 'Observation',
          filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
        })
      ).rejects.toThrow('Search type must match resource type for conditional update');

      // Invalid create with preassigned ID
      await expect(
        systemRepo.conditionalUpdate(
          { ...patient, id: randomUUID() },
          {
            resourceType: 'Patient',
            filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
          }
        )
      ).rejects.toThrow('Cannot perform create as update with client-assigned ID (Patient.id)');

      // Create new resource
      const create = await systemRepo.conditionalUpdate(patient, {
        resourceType: 'Patient',
        filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
      });
      expect(create.resource.id).toBeDefined();
      const existing = create.resource;
      expect(create.outcome.id).toStrictEqual(created.id);

      // Update existing resource
      patient.gender = 'unknown';
      const update = await systemRepo.conditionalUpdate(patient, {
        resourceType: 'Patient',
        filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
      });
      expect(update.resource.id).toStrictEqual(existing.id);
      expect(update.resource.gender).toStrictEqual('unknown');
      expect(update.outcome.id).toStrictEqual(allOk.id);

      // Update with incorrect ID
      patient.id = randomUUID();
      await expect(
        systemRepo.conditionalUpdate(patient, {
          resourceType: 'Patient',
          filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
        })
      ).rejects.toThrow('Resource ID did not match resolved ID (Patient.id)');

      // Create duplicate resource
      const duplicate = await systemRepo.createResource(patient);
      expect(duplicate.id).not.toStrictEqual(existing.id);

      // Invalid update with ambiguous target
      await expect(
        systemRepo.conditionalUpdate(patient, {
          resourceType: 'Patient',
          filters: [{ code: 'identifier', operator: Operator.EQUALS, value: 'http://example.com/mrn|' + mrn }],
        })
      ).rejects.toThrow('Multiple resources found matching condition');
    }));

  test('Double DELETE', async () =>
    withTestContext(async () => {
      const patient = await systemRepo.createResource<Patient>({ resourceType: 'Patient' });
      await systemRepo.deleteResource(patient.resourceType, patient.id);
      await expect(systemRepo.deleteResource(patient.resourceType, patient.id)).resolves.toBeUndefined();
    }));

  test('Conditional reference resolution', async () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true, membership: { admin: true } });
      const practitionerIdentifier = randomUUID();
      const practitioner = await repo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });
      const conditionalReference = {
        reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier,
      };

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { account: conditionalReference },
        generalPractitioner: [conditionalReference],
      });
      const expectedPractitioner = getReferenceString(practitioner);
      expect(patient.generalPractitioner?.[0]?.reference).toStrictEqual(expectedPractitioner);
      expect(patient.meta?.account?.reference).toStrictEqual(expectedPractitioner);
      expect(patient.meta?.accounts).toHaveLength(1);
      expect(patient.meta?.accounts).toContainEqual({ reference: expectedPractitioner });
    }));

  test('Conditional reference resolution failure', async () =>
    withTestContext(async () => {
      const practitionerIdentifier = randomUUID();
      const patient: Patient = {
        resourceType: 'Patient',
        generalPractitioner: [
          { reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier },
        ],
      };
      await expect(testProjectRepo.createResource(patient)).rejects.toThrow(/did not match any resources/);
    }));

  test('Conditional reference resolution multiple matches', async () =>
    withTestContext(async () => {
      const practitionerIdentifier = randomUUID();
      await testProjectRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });
      await testProjectRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });

      const patient: Patient = {
        resourceType: 'Patient',
        generalPractitioner: [
          { reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier },
        ],
      };
      await expect(testProjectRepo.createResource(patient)).rejects.toThrow(/matched multiple resources/);
    }));

  test('Conditional reference resolution requires a project', async () =>
    withTestContext(async () => {
      const practitionerIdentifier = randomUUID();
      await testProjectRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        identifier: [{ system: 'http://hl7.org.fhir/sid/us-npi', value: practitionerIdentifier }],
      });

      const patient: Patient = {
        resourceType: 'Patient',
        meta: { project: testProject.id },
        generalPractitioner: [
          { reference: 'Practitioner?identifier=http://hl7.org.fhir/sid/us-npi|' + practitionerIdentifier },
        ],
      };
      await expect(systemRepo.createResource(patient)).rejects.toThrow(/is not allowed/);
      await expect(testProjectRepo.createResource(patient)).resolves.toBeDefined();
    }));

  test('Conditional reference replaced before validation', async () =>
    withTestContext(async () => {
      const mrn = randomUUID();
      const patient: Patient = {
        resourceType: 'Patient',
        identifier: [{ value: mrn }],
      };
      await testProjectRepo.createResource(patient);

      const serviceRequest = {
        resourceType: 'ServiceRequest',
        status: 'active',
        intent: 'order',
        code: {
          coding: [
            {
              system: 'http://snomed.info/sct',
              code: '308471005',
              display: 'Referral to cardiologist',
            },
          ],
        },
        // Reference should be replaced and NOT cause a validation error
        subject: {
          reference: 'Patient?identifier=' + mrn,
        },
        // The performerType field should be a CodeableConcept, not an array
        performerType: [
          {
            coding: [
              {
                system: 'http://snomed.info/sct',
                code: '17561000',
                display: 'Cardiologist',
              },
            ],
          },
        ],
      } as unknown as ServiceRequest;
      await expect(testProjectRepo.createResource(serviceRequest)).rejects.toThrow(
        /^Expected single .*?performerType\)$/
      );
    }));

  test('Prevents setting Project compartments', async () =>
    withTestContext(async () => {
      const { repo, project } = await createTestProject({ withRepo: true });
      const { project: otherProject, repo: otherRepo } = await createTestProject({ withRepo: true });
      const projectReference = createReference(otherProject);
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { compartment: [projectReference], account: projectReference },
      });
      expect(patient.meta?.compartment).toContainEqual({ reference: getReferenceString(project) });
      expect(patient.meta?.compartment).toContainEqual({ reference: getReferenceString(patient) });
      expect(patient.meta?.compartment).not.toContainEqual({ reference: getReferenceString(otherProject) });

      const results = await otherRepo.searchResources(parseSearchRequest('Patient'));
      expect(results).toHaveLength(0);
    }));

  async function getProjectIdColumn(resourceType: ResourceType, id: string): Promise<string | null> {
    const projectIdQuery = new SelectQuery(resourceType).column('projectId').where('id', '=', id);
    return (await systemRepo.sqlRead(projectIdQuery, resourceType, { mode: DatabaseMode.WRITER }))[0].projectId;
  }

  test('Super admin can edit User.meta.project', async () =>
    withTestContext(async () => {
      const { project, repo } = await createTestProject({ withRepo: true, membership: { admin: true } });

      // Create a user in the project
      const user1 = await systemRepo.createResource<User>({
        resourceType: 'User',
        email: randomUUID() + '@example.com',
        firstName: randomUUID(),
        lastName: randomUUID(),
        meta: { project: project.id },
      });
      expect(user1.meta?.project).toStrictEqual(project.id);
      expect(await getProjectIdColumn('User', user1.id)).toStrictEqual(project.id);

      // Try to change the project as the normal user
      // Should silently fail, and preserve the meta.project
      const user2 = await repo.updateResource<User>({
        ...user1,
        meta: { project: undefined },
      });
      expect(user2.meta?.project).toStrictEqual(project.id);
      expect(await getProjectIdColumn('User', user2.id)).toStrictEqual(project.id);

      // Now try to change the project as the super admin
      // Should succeed
      const user3 = await systemRepo.updateResource<User>({
        ...user2,
        meta: { project: undefined },
      });
      expect(user3.meta?.project).toBeUndefined();
      expect(await getProjectIdColumn('User', user3.id)).toStrictEqual(systemResourceProjectId);
    }));

  test('Super admin can edit Subscription.meta.project', async () => {
    const sub1 = await testProjectRepo.createResource<Subscription>({
      resourceType: 'Subscription',
      status: 'active',
      reason: 'testing',
      criteria: `NutritionOrder?identifier=${randomUUID()}`,
      channel: { type: 'rest-hook', endpoint: 'https://example.com/hook' },
    });
    expect(sub1.meta?.project).toStrictEqual(testProject.id);
    expect(await getProjectIdColumn('Subscription', sub1.id)).toStrictEqual(testProject.id);

    const sub2 = await testProjectRepo.updateResource<Subscription>({
      ...sub1,
      meta: { project: undefined },
    });
    expect(sub2.meta?.project).toStrictEqual(testProject.id);
    expect(await getProjectIdColumn('Subscription', sub2.id)).toStrictEqual(testProject.id);

    const sub3 = await systemRepo.updateResource<Subscription>({
      ...sub2,
      meta: { project: undefined },
    });
    expect(sub3.meta?.project).toBeUndefined();
    expect(await getProjectIdColumn('Subscription', sub3.id)).toStrictEqual(systemResourceProjectId);
  });

  test('Handles resources with many entries stored in lookup table', async () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true });

      const patient: Patient = {
        resourceType: 'Patient',
        link: [],
      };

      // Postgres uses a 16-bit counter for placeholder formats internally,
      // so (2^16 + 1) / 3 = (64k + 1) / 3 will definitely overflow it if not sent in smaller batches
      // the division by three since there are 3 column placeholders per inserted row
      for (let i = 0; i < Math.ceil((64 * 1024 + 1) / 3); i++) {
        patient.link?.push({ type: 'seealso', other: { reference: 'Patient/' + randomUUID() } });
      }

      let finishedTransaction = false;
      await repo.withTransaction(
        async (txRepo) => {
          const client = txRepo.getDatabaseClient(repoAccess.sqlWrite('Patient'));
          const querySpy = spyOnQuery(client);
          await txRepo.createResource(patient);
          const calls = querySpy.mock.calls;
          expect(calls.filter((c) => c[0].includes('INSERT INTO "Patient"'))).toHaveLength(1);
          expect(calls.filter((c) => c[0].includes('INSERT INTO "Patient_History"'))).toHaveLength(1);
          expect(calls.filter((c) => c[0].includes('INSERT INTO "Patient_References"')).length).toBeGreaterThanOrEqual(
            2
          );
          querySpy.mockRestore();
          finishedTransaction = true;
        },
        {
          resourceTypes: ['Patient'],
          source: 'repo.test.insertReferenceBatching',
        }
      );
      expect(finishedTransaction).toBe(true);
    }));

  test('__version column', async () => {
    const { repo } = await getSuperAdminTestProject();

    await withTestContext(async () => {
      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Alice'], family: 'Smith' }],
      });

      const versionQuery = new SelectQuery('Patient').column('__version').where('id', '=', patient.id);
      const readVersion = async (): Promise<number> =>
        (await repo.sqlRead(versionQuery, 'Patient', { mode: DatabaseMode.WRITER }))[0].__version;
      const setVersion = async (version: number): Promise<void> => {
        await repo.executeRawSql(
          'UPDATE "Patient" SET __version = $1 WHERE id = $2',
          [version, patient.id],
          repoAccess.sqlWrite('Patient')
        );
      };

      expect(await readVersion()).toStrictEqual(Repository.VERSION);

      // Simulate the resource being at an older version
      const OLDER_VERSION = Repository.VERSION - 1;
      await setVersion(OLDER_VERSION);
      expect(await readVersion()).toStrictEqual(OLDER_VERSION);

      // noop update should not change the version
      await repo.updateResource<Patient>(patient);
      expect(await readVersion()).toStrictEqual(OLDER_VERSION);

      // meaningful update should change the version
      await repo.updateResource<Patient>({
        ...patient,
        name: [{ given: ['Bob'], family: 'Smith' }],
      });
      expect(await readVersion()).toStrictEqual(Repository.VERSION);

      // Simulate the resource being at an older version
      await setVersion(OLDER_VERSION);
      expect(await readVersion()).toStrictEqual(OLDER_VERSION);

      // reindex SHOULD change the version
      await repo.reindexResource('Patient', patient.id);
      expect(await readVersion()).toStrictEqual(Repository.VERSION);
    });
  });

  test('Legacy UUID support -- non-conformant IDs that match UUID form are accepted', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true });
      // Random invalid UUID that is invalid based on RFC9562 for the following reasons:
      // 1. The version field (the first digit in the third group) should be 4 to indicate UUID version 4, but here it's e
      // 2. The variant field (the first digit in the fourth group) should be 8, 9, a, or b, but here it's c
      // This is invalid in a similar way to some of the legacy UUIDs imported from other systems which we must continue to support
      // This test fails using the version of the validator.js isUUID (13.15.0) that caused the regression this PR fixed: https://github.com/medplum/medplum/pull/6289
      const nonconformantUuid = '03a8d57b-91c2-e45f-c312-a7fe09c2d8e4';

      // cleanup if it exists so the test can run again successfully
      await systemRepo.expungeResource('Patient', nonconformantUuid);

      const patient = await repo.createResource<Patient>(
        {
          id: nonconformantUuid,
          resourceType: 'Patient',
          name: [{ given: ['Alice'], family: 'Smith' }],
        },
        { assignedId: true }
      );
      expect(patient.id).toStrictEqual(nonconformantUuid);
    }));

  test('Project.exportedResourceType', () =>
    withTestContext(async () => {
      const { project: linkedProject, repo: linkedRepo } = await createTestProject({
        project: { exportedResourceType: ['Organization'] },
        withRepo: true,
      });

      const { project, repo } = await createTestProject({
        project: { link: [{ project: createReference(linkedProject) }] },
        membership: { admin: true },
        withRepo: true,
      });

      // Creating via linkedRepo warms the Redis cache for this resource.
      const linkedOrg = await linkedRepo.createResource<Organization>({
        resourceType: 'Organization',
        name: 'Linked Organization',
      });
      const linkedPatient = await linkedRepo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Linked'], family: 'Patient' }],
        managingOrganization: createReference(linkedOrg),
      });

      const org = await repo.createResource<Organization>({
        resourceType: 'Organization',
        name: 'Non-linked Organization',
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Non-linked'], family: 'Patient' }],
        managingOrganization: createReference(org),
      });

      const projects = await repo.searchResources({ resourceType: 'Project' });
      expect(projects.map((p) => p.id)).toContainExactly([project.id, linkedProject.id, r4ProjectId]);

      const patients = await repo.searchResources({ resourceType: 'Patient' });
      expect(patients.length).toStrictEqual(1);
      expect(patients.map((p) => p.id)).toContain(patient.id);
      expect(patients.map((p) => p.id)).not.toContain(linkedPatient.id);

      const orgs = await repo.searchResources({ resourceType: 'Organization' });
      expect(orgs.map((p) => p.id)).toContainExactly([org.id, linkedOrg.id]);

      // Regression: a non-exported resource in a linked project should not be
      // readable even when it is present in the Redis cache. Previously,
      // canPerformInteraction only checked project-compartment membership and
      // ignored the linked project's `exportedResourceType`, so the cache path
      // bypassed the filter enforced by addProjectFilters in SQL.

      // Exported type: should still be readable from the linked project.
      const readOrg = await repo.readResource<Organization>('Organization', linkedOrg.id);
      expect(readOrg.id).toStrictEqual(linkedOrg.id);

      // Non-exported type: must not be readable even with a cache hit.
      await expect(repo.readResource<Patient>('Patient', linkedPatient.id)).rejects.toThrow(
        new OperationOutcomeError(notFound)
      );
    }));

  test('Warns once per window when a linked project relies on the pre-v6 exportedResourceType default', () => {
    const message =
      'Linked project does not set exportedResourceType; Medplum v6 will export no resource types from it';
    const project: WithId<Project> = { resourceType: 'Project', id: randomUUID() };
    const unscoped: WithId<Project> = { resourceType: 'Project', id: randomUUID() };
    const scoped: WithId<Project> = { resourceType: 'Project', id: randomUUID(), exportedResourceType: ['ValueSet'] };
    const warnSpy = vi.spyOn(globalLogger, 'warn');
    try {
      expect(getPermittedProjectIds([project, unscoped, scoped], 'ValueSet')).toStrictEqual([
        project.id,
        unscoped.id,
        scoped.id,
      ]);
      expect(getPermittedProjectIds([project, unscoped, scoped], 'Patient')).toStrictEqual([project.id, unscoped.id]);
      expect(getPermittedProjectIds([project, unscoped, scoped], 'Project')).toHaveLength(3);
      expect(warnSpy.mock.calls.filter(([msg]) => msg === message)).toStrictEqual([
        [message, { projectId: project.id, linkedProjectId: unscoped.id, suppressed: 0 }],
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('Project.exportedResourceType allows resources in primary project', () =>
    withTestContext(async () => {
      // Sanity check: exportedResourceType on the *primary* project is not
      // used to filter access to the owner's own resources.
      const { repo } = await createTestProject({
        project: { exportedResourceType: ['Organization'] },
        withRepo: true,
      });

      const patient = await repo.createResource<Patient>({
        resourceType: 'Patient',
        name: [{ given: ['Primary'], family: 'Patient' }],
      });

      const readPatient = await repo.readResource<Patient>('Patient', patient.id);
      expect(readPatient.id).toStrictEqual(patient.id);
    }));

  test('constructor and clone add the synthetic R4 project only once to shared context', () => {
    const project: WithId<Project> = {
      resourceType: 'Project',
      id: randomUUID(),
    };
    const repo = new Repository({
      routing: { kind: 'project-shard', shardId: PLACEHOLDER_SHARD_ID },
      projects: [project],
      author: {
        reference: 'Practitioner/' + randomUUID(),
      },
    });
    const clonedRepo = repo.clone();

    // Repository construction mutates the shared context in place, but repeated
    // construction from that context must not append duplicate synthetic projects.
    expect(repo.getConfig().projects?.map((p) => p.id)).toStrictEqual([project.id, r4ProjectId]);
    expect(clonedRepo.getConfig().projects?.map((p) => p.id)).toStrictEqual([project.id, r4ProjectId]);
  });
});

function shuffleString(s: string): string {
  const arr = Array.from(s);
  const len = arr.length;
  for (let i = 0; i < len - 1; ++i) {
    const j = Math.floor(Math.random() * len);
    const temp = arr[i];
    arr[i] = arr[j];
    arr[j] = temp;
  }
  return arr.join('');
}

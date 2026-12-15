// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { OperationOutcomeError, preconditionFailed } from '@medplum/core';
import type { AccessPolicy, AsyncJob, Project, Reference } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getDefaultPatientAccessPolicy } from '../../fhir/default-access-policies';
import { getShardSystemRepo, Repository } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { DeleteQuery } from '../../fhir/sql';
import { globalLogger } from '../../logger';
import { withTestContext } from '../../test.setup';
import { migration } from './v59';

describe('Post-deploy migration v59', () => {
  const systemRepo = getShardSystemRepo(GLOBAL_SHARD_ID);

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  function policyRef(): Reference<AccessPolicy> {
    return { reference: `AccessPolicy/${randomUUID()}` };
  }

  async function runMigration(): Promise<AsyncJob> {
    const asyncJob = await systemRepo.createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'accepted',
      dataVersion: 59,
      requestTime: new Date().toISOString(),
      request: '/admin/super/migrate',
    });
    const jobData = migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob });
    expect(await migration.run(systemRepo, undefined, jobData)).toBe('finished');
    return systemRepo.readResource<AsyncJob>('AsyncJob', asyncJob.id);
  }

  test('Moves defaultPatientAccessPolicy into defaultAccessPolicies', () =>
    withTestContext(async () => {
      const legacy = policyRef();
      const practitionerPolicy = policyRef();
      const legacyOnly = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Legacy only',
        defaultPatientAccessPolicy: legacy,
        defaultAccessPolicies: [{ profileType: 'Practitioner', accessPolicy: practitionerPolicy }],
      });
      const ignoredLegacy = policyRef();
      const patientPolicy = policyRef();
      const conflicting = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Conflicting',
        defaultPatientAccessPolicy: ignoredLegacy,
        defaultAccessPolicies: [{ profileType: 'Patient', accessPolicy: patientPolicy }],
      });
      const untouched = await systemRepo.createResource<Project>({ resourceType: 'Project', name: 'Untouched' });
      const warnSpy = vi.spyOn(globalLogger, 'warn');

      expect((await runMigration()).status).toBe('completed');

      const migrated = await systemRepo.readResource<Project>('Project', legacyOnly.id);
      expect(migrated).not.toHaveProperty('defaultPatientAccessPolicy');
      expect(migrated.defaultAccessPolicies).toStrictEqual([
        { profileType: 'Practitioner', accessPolicy: practitionerPolicy },
        { profileType: 'Patient', accessPolicy: legacy },
      ]);
      const kept = await systemRepo.readResource<Project>('Project', conflicting.id);
      expect(kept).not.toHaveProperty('defaultPatientAccessPolicy');
      expect(kept.defaultAccessPolicies).toStrictEqual([{ profileType: 'Patient', accessPolicy: patientPolicy }]);
      expect(warnSpy).toHaveBeenCalledWith('Removing unused Project.defaultPatientAccessPolicy', {
        projectId: conflicting.id,
        defaultPatientAccessPolicy: ignoredLegacy.reference,
        patientDefaultAccessPolicy: patientPolicy.reference,
      });
      expect((await systemRepo.readResource<Project>('Project', untouched.id)).meta?.versionId).toBe(
        untouched.meta?.versionId
      );

      // Rerunning changes nothing
      expect((await runMigration()).status).toBe('completed');
      for (const project of [migrated, kept]) {
        expect((await systemRepo.readResource<Project>('Project', project.id)).meta?.versionId).toBe(
          project.meta?.versionId
        );
      }
      warnSpy.mockRestore();
    }));

  test('Retries version conflicts and fails the job after migrating the other projects', () =>
    withTestContext(async () => {
      const createLegacyProject = (name: string): Promise<WithId<Project>> =>
        systemRepo.createResource<Project>({ resourceType: 'Project', name, defaultPatientAccessPolicy: policyRef() });
      const retried = await createLegacyProject('Retried');
      const failing = await createLegacyProject('Failing');
      const other = await createLegacyProject('Other');

      const updateResource = Repository.prototype.updateResource;
      let retriedConflicts = 0;
      let failingAttempts = 0;
      const updateSpy = vi.spyOn(Repository.prototype, 'updateResource').mockImplementation(function (
        this: Repository,
        resource,
        options
      ) {
        if (resource.id === failing.id) {
          failingAttempts++;
          throw new OperationOutcomeError(preconditionFailed);
        }
        if (resource.id === retried.id && retriedConflicts++ === 0) {
          throw new OperationOutcomeError(preconditionFailed);
        }
        return Reflect.apply(updateResource, this, [resource, options]);
      });
      const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);

      try {
        expect((await runMigration()).status).toBe('error');
      } finally {
        updateSpy.mockRestore();
      }

      expect(failingAttempts).toBe(3);
      expect(errorSpy).toHaveBeenCalledWith('Failed to migrate Project.defaultPatientAccessPolicy', {
        projectId: failing.id,
        error: 'Precondition Failed',
      });
      errorSpy.mockRestore();
      expect(await systemRepo.readResource<Project>('Project', failing.id)).toHaveProperty(
        'defaultPatientAccessPolicy'
      );
      for (const project of [retried, other]) {
        expect(await systemRepo.readResource<Project>('Project', project.id)).not.toHaveProperty(
          'defaultPatientAccessPolicy'
        );
      }

      // Rerunning after the failure is resolved finishes the job
      expect((await runMigration()).status).toBe('completed');
      expect(await systemRepo.readResource<Project>('Project', failing.id)).not.toHaveProperty(
        'defaultPatientAccessPolicy'
      );
    }));

  // Deleted projects are not migrated, so restoring one brings back defaultPatientAccessPolicy.
  // 6.0.0 removes the field and its fallback (#11362), which breaks this test on purpose: decide then whether
  // restores should convert the field, reject it, or drop it.
  test('Restored projects keep using defaultPatientAccessPolicy', () =>
    withTestContext(async () => {
      const legacy = policyRef();
      const softDeleted = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Soft deleted',
        defaultPatientAccessPolicy: legacy,
      });
      await systemRepo.deleteResource('Project', softDeleted.id);

      // An archive taken before 5.3.0, restored onto a server that never had the project
      const archived = await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Archived',
        defaultPatientAccessPolicy: legacy,
      });
      for (const table of ['Project', 'Project_History']) {
        await systemRepo.sqlWrite(new DeleteQuery(table).where('id', '=', archived.id), 'Project');
      }

      expect((await runMigration()).status).toBe('completed');

      // A PUT to a deleted resource restores it
      const putRestored = await systemRepo.updateResource<Project>(softDeleted);
      await systemRepo.restoreResourceVersions('Project', archived.id, [archived]);
      const archiveRestored = await systemRepo.readResource<Project>('Project', archived.id);

      for (const project of [putRestored, archiveRestored]) {
        expect(project.defaultPatientAccessPolicy).toStrictEqual(legacy);
        expect(getDefaultPatientAccessPolicy(project)).toStrictEqual(legacy);
      }
    }));
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AccessPolicy, AsyncJob, Project, Reference } from '@medplum/fhirtypes';
import { randomUUID } from 'node:crypto';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { getShardSystemRepo, Repository } from '../../fhir/repo';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { globalLogger } from '../../logger';
import { withTestContext } from '../../test.setup';
import type { LegacyProject } from './project-test-utils';
import { writeLegacyDefaultPatientAccessPolicy } from './project-test-utils';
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
      const legacyOnly = await writeLegacyDefaultPatientAccessPolicy(
        await systemRepo.createResource<Project>({
          resourceType: 'Project',
          name: 'Legacy only',
          defaultAccessPolicies: [{ profileType: 'Practitioner', accessPolicy: practitionerPolicy }],
        }),
        legacy
      );
      const ignoredLegacy = policyRef();
      const patientPolicy = policyRef();
      const conflicting = await writeLegacyDefaultPatientAccessPolicy(
        await systemRepo.createResource<Project>({
          resourceType: 'Project',
          name: 'Conflicting',
          defaultAccessPolicies: [{ profileType: 'Patient', accessPolicy: patientPolicy }],
        }),
        ignoredLegacy
      );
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
      const createLegacyProject = async (name: string): Promise<LegacyProject> =>
        writeLegacyDefaultPatientAccessPolicy(
          await systemRepo.createResource<Project>({ resourceType: 'Project', name }),
          policyRef()
        );
      const retried = await createLegacyProject('Retried');
      const failing = await createLegacyProject('Failing');
      const other = await createLegacyProject('Other');
      const deletedMidRun = await createLegacyProject('Deleted mid-run');

      // Another writer saves the project just before the migration's update, so the update's ifMatch fails inside
      // its transaction and rolls it back
      const updateResource = Repository.prototype.updateResource;
      const editConcurrently = async (id: string): Promise<void> => {
        const { defaultPatientAccessPolicy, ...current } = (await systemRepo.readResource(
          'Project',
          id
        )) as LegacyProject;
        const edited = await Reflect.apply(updateResource, systemRepo, [
          { ...current, name: `Concurrent edit ${randomUUID()}` },
        ]);
        // Validation rejects the legacy field, so store it again after the edit
        await writeLegacyDefaultPatientAccessPolicy(edited, defaultPatientAccessPolicy);
      };
      let retriedConflicts = 0;
      let failingAttempts = 0;
      const updateSpy = vi.spyOn(Repository.prototype, 'updateResource').mockImplementation(async function (
        this: Repository,
        resource,
        options
      ) {
        if (resource.id === failing.id) {
          failingAttempts++;
          await editConcurrently(failing.id);
        } else if (resource.id === retried.id && retriedConflicts++ === 0) {
          await editConcurrently(retried.id);
        } else if (resource.id === deletedMidRun.id) {
          await systemRepo.deleteResource('Project', deletedMidRun.id);
        }
        return Reflect.apply(updateResource, this, [resource, options]);
      });
      const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);

      let job: AsyncJob;
      try {
        job = await runMigration();
      } finally {
        updateSpy.mockRestore();
      }

      expect(job.status).toBe('error');
      expect(job.output?.parameter?.find((p) => p.name === 'migrateDefaultPatientAccessPolicy')?.part).toContainEqual({
        name: 'failed',
        valueInteger: 1,
      });
      expect(failingAttempts).toBe(3);
      expect(errorSpy).toHaveBeenCalledWith('Failed to migrate Project.defaultPatientAccessPolicy', {
        projectId: failing.id,
        error: 'Precondition Failed',
      });
      errorSpy.mockRestore();
      expect(await systemRepo.readResource<Project>('Project', failing.id)).toHaveProperty(
        'defaultPatientAccessPolicy'
      );
      // The retry applies to the concurrently edited version
      expect(await systemRepo.readResource<Project>('Project', retried.id)).toMatchObject({
        name: expect.stringMatching(/^Concurrent edit /),
        defaultAccessPolicies: [{ profileType: 'Patient', accessPolicy: retried.defaultPatientAccessPolicy }],
      });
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
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type { AccessPolicy, Bot, ClientApplication, Practitioner, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { createTestProject, withTestContext } from '../test.setup';
import { membershipProfileTypes, readMembershipReference, readMembershipReferences } from './projectmembership';
import type { SystemRepository } from './repo';
import { getProjectSystemRepo } from './repo';

describe('readMembershipReference', () => {
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
    systemRepo = await getProjectSystemRepo(randomUUID());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Reads resources by project', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const { project: otherProject } = await createTestProject();
      const { project: linkedProject } = await createTestProject({
        project: { exportedResourceType: ['Practitioner', 'AccessPolicy'] },
      });
      const linkingProject = await systemRepo.updateResource({
        ...project,
        link: [{ project: createReference(linkedProject) }],
      });
      const membership = {
        resourceType: 'ProjectMembership',
        project: createReference(linkingProject),
      } as ProjectMembership;

      const ownProfile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: project.id },
      });
      const otherProfile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: otherProject.id },
      });
      const linkedProfile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: linkedProject.id },
      });
      const linkedPolicy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: linkedProject.id },
      });
      const projectlessPolicy = await systemRepo.createResource<AccessPolicy>({ resourceType: 'AccessPolicy' });
      const projectlessClient = await systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        secret: randomUUID(),
      });

      const read = (resource: Practitioner | AccessPolicy | ClientApplication, allowLinkedProjects?: boolean): any =>
        readMembershipReference(
          systemRepo,
          membership.project,
          createReference(resource),
          [...membershipProfileTypes, 'AccessPolicy'],
          { allowLinkedProjects }
        );

      const readSpy = vi.spyOn(systemRepo, 'readReference');
      await expect(read(ownProfile)).resolves.toMatchObject({ id: ownProfile.id });
      expect(readSpy).not.toHaveBeenCalled(); // Same-project reads skip loading projects
      readSpy.mockRestore();
      await expect(read(otherProfile, true)).rejects.toThrow('Not found');
      await expect(read(linkedProfile)).rejects.toThrow('Not found');
      await expect(read(linkedProfile, true)).resolves.toMatchObject({ id: linkedProfile.id });
      await expect(read(linkedPolicy)).rejects.toThrow('Not found');
      await expect(read(linkedPolicy, true)).resolves.toMatchObject({ id: linkedPolicy.id });
      await expect(read(projectlessPolicy, true)).rejects.toThrow('Not found');
      await expect(read(projectlessClient, true)).rejects.toThrow('Not found');

      // A deleted row is gone inside the membership's projects, and not found outside them
      await systemRepo.deleteResource('Practitioner', ownProfile.id);
      await systemRepo.deleteResource('Practitioner', otherProfile.id);
      await systemRepo.deleteResource('Practitioner', linkedProfile.id);
      await expect(read(ownProfile)).rejects.toThrow('Gone');
      await expect(read(otherProfile, true)).rejects.toThrow('Not found');
      await expect(read(linkedProfile, true)).rejects.toThrow('Gone');
      await expect(read(linkedProfile)).rejects.toThrow('Not found');
    }));

  test('Reads references in one batch, loading projects at most once', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const { project: otherProject } = await createTestProject();
      const { project: linkedProject } = await createTestProject({
        project: { exportedResourceType: ['Practitioner', 'AccessPolicy'] },
      });
      const { project: unexportedProject } = await createTestProject({
        project: { exportedResourceType: ['Bot'] },
      });
      const linkingProject = await systemRepo.updateResource({
        ...project,
        link: [{ project: createReference(linkedProject) }, { project: createReference(unexportedProject) }],
      });

      const createPolicy = async (projectId: string, deleted?: boolean): Promise<WithId<AccessPolicy>> => {
        const policy = await systemRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: projectId },
        });
        if (deleted) {
          await systemRepo.deleteResource('AccessPolicy', policy.id);
        }
        return policy;
      };
      const ownPolicy = await createPolicy(project.id);
      const ownDeleted = await createPolicy(project.id, true);
      const otherPolicy = await createPolicy(otherProject.id);
      const otherDeleted = await createPolicy(otherProject.id, true);
      const linkedPolicy = await createPolicy(linkedProject.id);
      const linkedDeleted = await createPolicy(linkedProject.id, true);
      const unexportedPolicy = await createPolicy(unexportedProject.id);
      const unexportedDeleted = await createPolicy(unexportedProject.id, true);
      const linkedProfile = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: linkedProject.id },
      });

      const readSpy = vi.spyOn(systemRepo, 'readReference');
      let results: (WithId<AccessPolicy | Practitioner> | Error)[];
      try {
        results = await readMembershipReferences<AccessPolicy | Practitioner>(
          systemRepo,
          createReference(linkingProject),
          [
            createReference(ownPolicy),
            createReference(otherPolicy),
            createReference(linkedPolicy),
            createReference(unexportedPolicy),
            createReference(ownDeleted),
            createReference(otherDeleted),
            createReference(linkedDeleted),
            createReference(unexportedDeleted),
            createReference(linkedProfile),
            { reference: 'invalid' },
          ],
          ['AccessPolicy'],
          { allowLinkedProjects: true }
        );
        expect(readSpy).toHaveBeenCalledTimes(1); // Projects load once for every target that needs them
      } finally {
        readSpy.mockRestore();
      }

      const outcomes: string[] = [];
      for (const result of results) {
        outcomes.push(result instanceof Error ? result.message : result.id);
      }
      expect(outcomes).toStrictEqual([
        ownPolicy.id,
        'Not found',
        linkedPolicy.id,
        'Not found',
        'Gone',
        'Not found',
        'Gone',
        'Not found',
        'Not found',
        'Invalid reference',
      ]);
    }));

  test('Rejects unexpected resource types', () =>
    withTestContext(async () => {
      const { project, membership } = await createTestProject({ withClient: true });
      await expect(
        readMembershipReference(systemRepo, membership.project, createReference(project), membershipProfileTypes)
      ).rejects.toThrow('Not found');
    }));

  test('Respects exported resource types of linked projects', () =>
    withTestContext(async () => {
      const { project } = await createTestProject();
      const { project: linkedProject } = await createTestProject({
        project: { exportedResourceType: ['Bot'] },
      });
      const linkingProject = await systemRepo.updateResource({
        ...project,
        link: [{ project: createReference(linkedProject) }],
      });
      const membership = {
        resourceType: 'ProjectMembership',
        project: createReference(linkingProject),
      } as ProjectMembership;

      const bot = await systemRepo.createResource<Bot>({ resourceType: 'Bot', meta: { project: linkedProject.id } });
      const practitioner = await systemRepo.createResource<Practitioner>({
        resourceType: 'Practitioner',
        meta: { project: linkedProject.id },
      });
      const policy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: linkedProject.id },
      });

      await expect(
        readMembershipReference(systemRepo, membership.project, createReference(bot), membershipProfileTypes, {
          allowLinkedProjects: true,
        })
      ).resolves.toMatchObject({ id: bot.id });
      await expect(
        readMembershipReference(systemRepo, membership.project, createReference(practitioner), membershipProfileTypes, {
          allowLinkedProjects: true,
        })
      ).rejects.toThrow('Not found');
      await expect(
        readMembershipReference(systemRepo, membership.project, createReference(policy), ['AccessPolicy'], {
          allowLinkedProjects: true,
        })
      ).rejects.toThrow('Not found');
    }));
});

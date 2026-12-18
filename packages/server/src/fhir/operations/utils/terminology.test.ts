// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { createReference } from '@medplum/core';
import type { CodeSystem, CodeSystemProperty, Project } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import { initAppServices, shutdownApp } from '../../../app';
import { loadTestConfig } from '../../../config/loader';
import { r4ProjectId } from '../../../constants';
import { createTestProject, withTestContext } from '../../../test.setup';
import type { Repository } from '../../repo';
import { getTestProjectSystemRepo } from '../../repository/test-utils';
import { SelectQuery, SqlBuilder } from '../../sql';
import { addDescendants, findTerminologyResource, parentProperty } from './terminology';

describe('Terminology query builders', () => {
  const codeSystem = {
    resourceType: 'CodeSystem',
    id: '11111111-1111-1111-1111-111111111111',
    url: 'http://example.com/cs',
    hierarchyMeaning: 'is-a',
  } as WithId<CodeSystem>;
  const property = {
    id: '22222222-2222-2222-2222-222222222222',
    code: 'parent',
    uri: parentProperty,
    type: 'code',
  } as WithId<CodeSystemProperty>;

  test('addDescendants emits a literal `target > 0` predicate to use the partial reverse index', () => {
    const query = new SelectQuery('Coding').column('id').column('code').where('system', '=', codeSystem.id);
    const descendantQuery = addDescendants(query, codeSystem, property, 'ROOT');

    const sql = new SqlBuilder();
    descendantQuery.buildSql(sql);
    const text = sql.toString();

    // The recursive join must carry a `target > 0` bound, emitted as a SQL literal so the query planner can prove
    // the partial `Coding_Property_reverse_rel_lookup_idx` (target > 0) predicate at plan time.
    expect(text).toMatch(/"[^"]+"\."target" > 0/);
    // The `0` must be a literal, not a bound parameter (a generic plan couldn't prove the predicate otherwise).
    expect(sql.getValues()).not.toContain(0);
  });
});

describe('findTerminologyResource', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  function createCodeSystem(repo: Repository, codeSystem: Partial<CodeSystem>): Promise<WithId<CodeSystem>> {
    return repo.createResource<CodeSystem>({
      resourceType: 'CodeSystem',
      status: 'active',
      content: 'complete',
      ...codeSystem,
    });
  }

  function linkTo(...projects: WithId<Project>[]): Partial<Project> {
    return { link: projects.map((project) => ({ project: createReference(project) })) };
  }

  test('Prefers current Project over linked Project with newer version and date', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project: linked, repo: linkedRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      await createCodeSystem(linkedRepo, { url, version: '9.9.9', date: '2030-01-01' });

      const { repo } = await createTestProject({ withRepo: true, project: linkTo(linked) });
      const own = await createCodeSystem(repo, { url, version: '1.0.0', date: '2020-01-01' });

      await expect(findTerminologyResource(repo, 'CodeSystem', url)).resolves.toMatchObject({ id: own.id });
    }));

  test('Prefers linked Projects in link order', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project: p1, repo: repo1 } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      const { project: p2, repo: repo2 } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      const { project: p3, repo: repo3 } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      const cs1 = await createCodeSystem(repo1, { url });
      const cs2 = await createCodeSystem(repo2, { url });
      const cs3 = await createCodeSystem(repo3, { url });

      const { repo: firstRepo } = await createTestProject({ withRepo: true, project: linkTo(p1, p2, p3) });
      await expect(findTerminologyResource(firstRepo, 'CodeSystem', url)).resolves.toMatchObject({ id: cs1.id });

      const { repo: secondRepo } = await createTestProject({ withRepo: true, project: linkTo(p3, p1, p2) });
      await expect(findTerminologyResource(secondRepo, 'CodeSystem', url)).resolves.toMatchObject({ id: cs3.id });

      expect(cs2.id).toBeDefined();
    }));

  test('Falls back to base FHIR resource when no Project-local resource exists', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const base = await createCodeSystem(getTestProjectSystemRepo(), { meta: { project: r4ProjectId }, url });
      const { project: linked, repo: linkedRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      const linkedCodeSystem = await createCodeSystem(linkedRepo, { url });

      const { repo: unlinkedRepo } = await createTestProject({ withRepo: true });
      await expect(findTerminologyResource(unlinkedRepo, 'CodeSystem', url)).resolves.toMatchObject({ id: base.id });

      // A linked Project's resource outranks the base FHIR one
      const { repo } = await createTestProject({ withRepo: true, project: linkTo(linked) });
      await expect(findTerminologyResource(repo, 'CodeSystem', url)).resolves.toMatchObject({
        id: linkedCodeSystem.id,
      });
    }));

  test('ownProjectOnly selects the current Project resource ranked below a linked one', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project: linked, repo: linkedRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      await createCodeSystem(linkedRepo, { url, content: 'complete' });

      const { repo } = await createTestProject({ withRepo: true, project: linkTo(linked) });
      const own = await createCodeSystem(repo, { url, content: 'fragment' });

      await expect(findTerminologyResource(repo, 'CodeSystem', url, { ownProjectOnly: true })).resolves.toMatchObject({
        id: own.id,
      });
    }));

  test('Project preference holds however many resources share the URL', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project: other, repo: otherRepo } = await createTestProject({
        withRepo: true,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      for (let i = 0; i < 30; i++) {
        await createCodeSystem(otherRepo, { url });
      }

      // Super Admin searches span all Projects, but unrelated ones must not displace base FHIR resources
      const { repo: superAdminRepo } = await createTestProject({ withRepo: true, superAdmin: true });
      const base = await createCodeSystem(getTestProjectSystemRepo(), { meta: { project: r4ProjectId }, url });
      await expect(findTerminologyResource(superAdminRepo, 'CodeSystem', url)).resolves.toMatchObject({ id: base.id });

      // Must not display resources from the Super Admin's own Project
      const superAdminOwn = await createCodeSystem(superAdminRepo, { url, content: 'not-present' });
      await expect(findTerminologyResource(superAdminRepo, 'CodeSystem', url)).resolves.toMatchObject({
        id: superAdminOwn.id,
      });

      const { repo } = await createTestProject({ withRepo: true, project: linkTo(other) });
      const own = await createCodeSystem(repo, { url, content: 'not-present' });
      await expect(findTerminologyResource(repo, 'CodeSystem', url)).resolves.toMatchObject({ id: own.id });
      await expect(findTerminologyResource(repo, 'CodeSystem', url, { ownProjectOnly: true })).resolves.toMatchObject({
        id: own.id,
      });
    }));

  test('Super Admin can resolve resources from unrelated Projects', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project: other, repo: otherRepo } = await createTestProject({ withRepo: true });
      for (let i = 0; i < 30; i++) {
        await createCodeSystem(otherRepo, { url });
      }

      const { repo: superAdminRepo } = await createTestProject({ withRepo: true, superAdmin: true });
      await expect(findTerminologyResource(superAdminRepo, 'CodeSystem', url)).resolves.toMatchObject({
        meta: { project: other.id },
      });
    }));

  test('Selects the version given in a versioned canonical URL', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { repo } = await createTestProject({ withRepo: true });
      const v1 = await createCodeSystem(repo, { url, version: '1.0.0' });
      await createCodeSystem(repo, { url, version: '2.0.0' });

      await expect(findTerminologyResource(repo, 'CodeSystem', `${url}|1.0.0`)).resolves.toMatchObject({ id: v1.id });
    }));

  test('Removes extended metadata from the resolved resource', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { project, repo } = await createTestProject({
        withRepo: true,
        extendedMode: false,
        project: { exportedResourceType: ['CodeSystem'] },
      });
      await createCodeSystem(repo, { url });

      const resolved = await findTerminologyResource(repo, 'CodeSystem', url);
      expect(resolved.meta?.project).toBeUndefined();
      expect(resolved.meta?.author).toBeUndefined();
      expect(resolved.meta?.compartment).toBeUndefined();

      const { repo: extendedRepo } = await createTestProject({ withRepo: true, project: linkTo(project) });
      const extended = await findTerminologyResource(extendedRepo, 'CodeSystem', url);
      expect(extended.meta?.project).toStrictEqual(project.id);
    }));

  test('Excludes retired resources', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { repo } = await createTestProject({ withRepo: true });
      await createCodeSystem(repo, { url, status: 'retired' });

      await expect(findTerminologyResource(repo, 'CodeSystem', url)).rejects.toThrow(`CodeSystem ${url} not found`);
    }));

  test('Throws when the resource does not exist', () =>
    withTestContext(async () => {
      const url = 'http://example.com/cs-' + randomUUID();
      const { repo } = await createTestProject({ withRepo: true });

      await expect(findTerminologyResource(repo, 'CodeSystem', url)).rejects.toThrow(`CodeSystem ${url} not found`);
    }));
});

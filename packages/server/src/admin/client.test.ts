// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { createReference, getReferenceString, Operator, resolveId } from '@medplum/core';
import type { AccessPolicy, BundleEntry, ClientApplication, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { registerNew } from '../auth/register';
import { loadTestConfig } from '../config/loader';
import { getProjectSystemRepo } from '../fhir/repo';
import { createTestProject, getSuperAdminAccessToken, withTestContext } from '../test.setup';

const app = express();

describe('Client admin', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await withTestContext(() => initApp(app, config));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Create new client', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Next, Alice creates a client
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal client',
        description: 'Alice client description',
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toBe('ClientApplication');
    expect(res2.body.id).toBeDefined();
    expect(res2.body.secret).toHaveLength(64);

    // Read the client
    const res3 = await request(app)
      .get('/fhir/R4/ClientApplication/' + res2.body.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.body.resourceType).toBe('ClientApplication');
    expect(res3.body.id).toBe(res2.body.id);

    // Create client with invalid name (should fail)
    const res4 = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ foo: 'bar' });
    expect(res4).toHaveStatus(400);
  });

  test('Create client as superadmin - verify projectID', async () => {
    const { project } = await createTestProject();

    // As a superadmin, create a new client
    const superAdminAccessToken = await getSuperAdminAccessToken();
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + superAdminAccessToken)
      .send({
        name: "Super Admin's test client",
        description: 'A client for testing creating a client with superadmin privileges.',
      });

    expect(res).toHaveStatus(201);
    expect((res.body as ClientApplication).resourceType).toBe('ClientApplication');
    expect((res.body as ClientApplication).id).toBeDefined();

    // Get the client membership
    const res2 = await request(app)
      .get('/fhir/R4/ProjectMembership?profile=' + getReferenceString(res.body as ClientApplication))
      .set('Authorization', 'Bearer ' + superAdminAccessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.resourceType).toBe('Bundle');

    // Find the membership
    const clientMembership = res2.body.entry.find(
      (e: BundleEntry<ProjectMembership>) =>
        e.resource?.profile?.reference === getReferenceString(res.body as ClientApplication)
    )?.resource;
    expect(clientMembership).toBeDefined();
    expect(clientMembership.resourceType).toBe('ProjectMembership');

    // Get the id of the project attached to this membership
    const projectId = resolveId(clientMembership.project);

    expect(projectId).toBe(project.id);
  });

  test('Cannot override server-controlled fields', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Bob',
        lastName: 'Jones',
        projectName: 'Bob Project',
        email: `bob${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Attempt to override "meta" and "resourceType" via the request body
    const otherProjectId = randomUUID();
    const res = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Bob client',
        resourceType: 'Patient',
        meta: {
          project: otherProjectId,
          tag: [{ system: 'http://example.com', code: 'test' }],
        },
      });
    expect(res).toHaveStatus(201);
    expect(res.body.resourceType).toBe('ClientApplication');
    expect(res.body.secret).toHaveLength(64);

    // The client stays in the caller's project, and the caller-supplied tag is preserved
    expect(res.body.meta.project).toBe(project.id);
    expect(res.body.meta.tag).toStrictEqual([{ system: 'http://example.com', code: 'test' }]);

    // The project admin can still read the client
    const res2 = await request(app)
      .get('/fhir/R4/ClientApplication/' + res.body.id)
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res2).toHaveStatus(200);
    expect(res2.body.id).toBe(res.body.id);

    // ...and still find it by search
    const res3 = await request(app)
      .get('/fhir/R4/ClientApplication?name=Bob client')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res3).toHaveStatus(200);
    expect(res3.body.entry?.map((e: BundleEntry<ClientApplication>) => e.resource?.id)).toContain(res.body.id);
  });

  test('Create client with caller-supplied secret', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Dave',
        lastName: 'Jones',
        projectName: 'Dave Project',
        email: `dave${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    const res = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Dave client', secret: 'dave-client-secret' });
    expect(res).toHaveStatus(201);
    expect(res.body.secret).toBe('dave-client-secret');
    expect(res.body.meta.project).toBe(project.id);
  });

  test('Applies ClientApplication defaultAccessPolicies when no access policy is provided', async () => {
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Erin',
        lastName: 'Jones',
        projectName: 'Erin Project',
        email: `erin${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    const defaultPolicy = project.defaultAccessPolicies?.find((p) => p.profileType === 'ClientApplication');
    expect(defaultPolicy).toBeDefined();

    const systemRepo = await getProjectSystemRepo(project);
    const customPolicy = await systemRepo.createResource<AccessPolicy>({
      resourceType: 'AccessPolicy',
      meta: { project: project.id },
      name: 'Custom Client Policy',
      resource: [{ resourceType: 'Patient' }],
    });

    const res1 = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Default policy client' });
    expect(res1).toHaveStatus(201);
    const membership1 = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: 'ClientApplication/' + res1.body.id }],
    });
    expect(membership1?.accessPolicy?.reference).toBe(defaultPolicy?.accessPolicy.reference);

    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Custom policy client', accessPolicy: createReference(customPolicy) });
    expect(res2).toHaveStatus(201);
    const membership2 = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: 'ClientApplication/' + res2.body.id }],
    });
    expect(membership2?.accessPolicy?.reference).toBe(getReferenceString(customPolicy));

    // Super admins creating a client in another project also get that project's default
    const superAdminAccessToken = await getSuperAdminAccessToken();
    const res3 = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + superAdminAccessToken)
      .type('json')
      .send({ name: 'Super admin client' });
    expect(res3).toHaveStatus(201);
    const membership3 = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: 'ClientApplication/' + res3.body.id }],
    });
    expect(membership3?.accessPolicy?.reference).toBe(defaultPolicy?.accessPolicy.reference);
  });

  test('Rejects a client without an access policy when the project has no ClientApplication default', async () => {
    const { project, accessToken } = await createTestProject({
      project: { defaultAccessPolicies: undefined },
      membership: { admin: true },
      withAccessToken: true,
    });
    const name = 'No policy client ' + randomUUID();

    const res = await request(app)
      .post('/admin/projects/' + project.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('ProjectMembership must have an access policy');

    // The ClientApplication is not created without its membership
    const systemRepo = await getProjectSystemRepo(project);
    await expect(
      systemRepo.searchOne<ClientApplication>({
        resourceType: 'ClientApplication',
        filters: [{ code: 'name', operator: Operator.EXACT, value: name }],
      })
    ).resolves.toBeUndefined();
  });

  test('Project admin cannot create client in another project', async () => {
    const { project: otherProject } = await createTestProject();
    const { accessToken } = await createTestProject({ membership: { admin: true }, withAccessToken: true });

    const res = await request(app)
      .post('/admin/projects/' + otherProject.id + '/client')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({ name: 'Cross project client' });
    expect(res).toHaveStatus(403);
  });
});

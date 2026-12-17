// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource } from '@medplum/core';
import { ContentType, getReferenceString } from '@medplum/core';
import type { Binary, Login, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { getGlobalSystemRepo } from '../fhir/repo';
import { createTestProject, withTestContext } from '../test.setup';
import { registerNew } from './register';

const app = express();
const email = `multi${randomUUID()}@example.com`;
const password = randomUUID();
let profile1: ProfileResource;
let profile2: ProfileResource;
let membership1: ProjectMembership;
let membership2: ProjectMembership;

describe('Profile', () => {
  const systemRepo = getGlobalSystemRepo();

  beforeAll(async () => {
    const config = await loadTestConfig();
    await withTestContext(async () => {
      await initApp(app, config);

      // Create a user with multiple profiles
      // Use the same user/email
      const registerResult = await registerNew({
        firstName: 'Multi1',
        lastName: 'Multi1',
        projectName: 'Multi Project',
        email,
        password,
      });

      profile1 = registerResult.profile;
      membership1 = registerResult.membership;

      const registerResult2 = await registerNew({
        firstName: 'Multi12',
        lastName: 'Multi12',
        projectName: 'Multi Project 2',
        email,
        password,
      });

      profile2 = registerResult2.profile;
      membership2 = registerResult2.membership;
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Missing login', async () => {
    const res = await request(app).post('/auth/profile').type('json').send({
      profile: 'Practitioner/123',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Missing login');
  });

  test('Missing profile', async () => {
    const res = await request(app).post('/auth/profile').type('json').send({
      login: '123',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Missing profile');
  });

  test('Login not found', async () => {
    const res = await request(app)
      .post('/auth/profile')
      .type('json')
      .send({
        login: randomUUID(),
        profile: getReferenceString(profile1),
      });
    expect(res).toHaveStatus(404);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Not found');
  });

  test('Login revoked', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();

    const login = await systemRepo.readResource<Login>('Login', res1.body.login);
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        revoked: true,
      })
    );

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership1.id,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Login revoked');
  });

  test('Login granted', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();

    const login = await systemRepo.readResource<Login>('Login', res1.body.login);
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        granted: true,
      })
    );

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership1.id,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Login granted');
  });

  test('Login profile already set', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();

    const login = await systemRepo.readResource<Login>('Login', res1.body.login);
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        membership: {
          reference: `ProjectMembership/${randomUUID()}`,
        },
      })
    );

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership1.id,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Login profile already set');
  });

  test('Concurrent requests set the login profile only once', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();

    const memberships = [membership1, membership2];
    const results = await Promise.all(
      memberships.map((membership) =>
        request(app).post('/auth/profile').type('json').send({
          login: res1.body.login,
          profile: membership.id,
        })
      )
    );

    const winner = results.findIndex((res) => res.status === 200);
    expect(winner).not.toBe(-1);
    const loser = results[1 - winner];
    expect(results[winner].body.code).toBeDefined();
    expect(loser).toHaveStatus(400);
    expect(loser.body.issue[0].details.text).toBe('Login profile already set');

    // The code that was handed out must be for the membership that was stored
    const login = await systemRepo.readResource<Login>('Login', res1.body.login);
    expect(login.membership?.reference).toBe(getReferenceString(memberships[winner]));
  });

  test('Membership not found', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();
    expect(res1.body.code).toBeUndefined();
    expect(res1.body.memberships).toBeDefined();
    expect(res1.body.memberships.map((m: any) => m.profile.reference)).toContainExactly([
      getReferenceString(profile1),
      getReferenceString(profile2),
    ]);

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: randomUUID(),
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Profile not found');
  });

  test('Membership for different user', async () => {
    // Create a dummy ProjectMembership
    const membership = await withTestContext(() =>
      systemRepo.createResource<ProjectMembership>({
        resourceType: 'ProjectMembership',
        project: { reference: randomUUID() },
        profile: { reference: randomUUID() },
        user: { reference: randomUUID() },
      })
    );

    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();
    expect(res1.body.code).toBeUndefined();
    expect(res1.body.memberships).toBeDefined();
    expect(res1.body.memberships.length).toBe(2);

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership.id,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Profile not found');
  });

  test('Membership for different project', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();
    expect(res1.body.code).toBeUndefined();

    // Simulate a login that was started for the first project
    const login = await systemRepo.readResource<Login>('Login', res1.body.login);
    await withTestContext(() =>
      systemRepo.updateResource({
        ...login,
        project: membership1.project,
      })
    );

    // Same user, but the membership is in a different project
    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership2.id,
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue).toBeDefined();
    expect(res2.body.issue[0].details.text).toBe('Invalid profile');

    const res3 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: membership1.id,
    });
    expect(res3).toHaveStatus(200);
    expect(res3.body.code).toBeDefined();
  });

  test("Other users' memberships are not found in any login state", async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({ scope: 'openid', email, password });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();

    const { membership: liveForeign } = await createTestProject({ withClient: true });
    const { membership: deletedForeign } = await createTestProject({ withClient: true });
    await withTestContext(() => systemRepo.deleteResource('ProjectMembership', deletedForeign.id));

    const expectNotFound = async (): Promise<void> => {
      for (const target of [liveForeign.id, deletedForeign.id, randomUUID()]) {
        const res = await request(app)
          .post('/auth/profile')
          .type('json')
          .send({ login: res1.body.login, profile: target });
        expect(res).toHaveStatus(400);
        expect(res.body.issue[0].details.text).toBe('Profile not found');
      }
    };
    await expectNotFound();

    const own = await request(app)
      .post('/auth/profile')
      .type('json')
      .send({ login: res1.body.login, profile: membership1.id });
    expect(own).toHaveStatus(200);

    // The login already has a profile, which must not change the answer for a foreign membership
    await expectNotFound();
  });

  test('Success', async () => {
    const res1 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();
    expect(res1.body.code).toBeUndefined();
    expect(res1.body.memberships).toBeDefined();
    expect(res1.body.memberships.map((m: any) => m.profile.reference)).toContainExactly([
      getReferenceString(profile1),
      getReferenceString(profile2),
    ]);

    const res2 = await request(app).post('/auth/profile').type('json').send({
      login: res1.body.login,
      profile: res1.body.memberships[0].id,
    });
    expect(res2).toHaveStatus(200);
    expect(res2.body.code).toBeDefined();
  });

  test('Memberships with identifiers can be differentiated in the login response', async () => {
    //Update the membership1 to contain an identifier
    await withTestContext(() =>
      systemRepo.updateResource({
        ...membership1,
        identifier: [
          {
            system: 'https://medplum.com/identifier/label',
            value: 'Label-1',
          },
        ],
      })
    );
    const res2 = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });

    expect(res2).toHaveStatus(200);
    expect(res2.body.memberships).toBeDefined();
    const updatedMembership = res2.body.memberships.find((p: any) => p.id === membership1.id);
    expect(updatedMembership).toBeDefined();
    expect(updatedMembership.identifier).toBeDefined();
    expect(updatedMembership.identifier[0].value).toBe('Label-1');
  });

  test('Memberships in the login response do not sign attachments', async () => {
    const { repo: otherRepo } = await createTestProject({ withRepo: true });
    const binary = await withTestContext(async () => {
      const binary = await otherRepo.createResource<Binary>({ resourceType: 'Binary', contentType: ContentType.TEXT });
      await systemRepo.updateResource({
        ...membership1,
        identifier: [
          {
            system: 'https://medplum.com/identifier/label',
            value: 'Label-1',
            extension: [{ url: `Binary/${binary.id}`, valueBoolean: true }],
          },
        ],
      });
      return binary;
    });

    const res = await request(app).post('/auth/login').type('json').send({
      scope: 'openid',
      email,
      password,
    });
    expect(res).toHaveStatus(200);
    const updatedMembership = res.body.memberships.find((p: any) => p.id === membership1.id);
    expect(updatedMembership.identifier[0].extension[0].url).toBe(`Binary/${binary.id}`);
  });
});

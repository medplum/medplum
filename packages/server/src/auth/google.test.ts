// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Practitioner, User } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import type * as Jose from 'jose';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import type { SystemRepository } from '../fhir/repo';
import { getShardSystemRepo } from '../fhir/repo';
import { PLACEHOLDER_SHARD_ID } from '../fhir/sharding';
import { getUserByEmail } from '../oauth/utils';
import { withTestContext } from '../test.setup';
import { registerNew } from './register';

vi.mock('jose', async () => {
  const original = await vi.importActual<typeof Jose>('jose');
  return {
    ...original,
    jwtVerify: vi.fn((credential: string) => {
      if (credential === 'invalid') {
        throw new Error('Verification failed');
      }
      return {
        // By convention for tests, return the credential as the email
        // Obviously in the real world the credential would be a JWT
        // And the Google Auth service returns the corresponding email
        payload: JSON.parse(credential),
      };
    }),
  };
});

const app = express();

describe('Google Auth', () => {
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    systemRepo = await getShardSystemRepo(PLACEHOLDER_SHARD_ID); // eventually use default shardId from server config
  });

  beforeEach(() => {
    getConfig().registerEnabled = undefined;
    getConfig().newProjectRegistrationEnabled = undefined;
    getConfig().requireVerifiedEmailForProjectCreation = undefined;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Missing client ID', async () => {
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: '',
        googleCredential: createCredential('Admin', 'Admin', 'admin@example.com'),
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Missing googleClientId');
  });

  test('Invalid client ID', async () => {
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: '123',
        googleCredential: createCredential('Admin', 'Admin', 'admin@example.com'),
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Invalid googleClientId');
  });

  test('Missing googleCredential', async () => {
    const res = await request(app).post('/auth/google').type('json').send({
      googleClientId: getConfig().googleClientId,
      googleCredential: '',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Missing googleCredential');
  });

  test('Verification failed', async () => {
    const res = await request(app).post('/auth/google').type('json').send({
      googleClientId: getConfig().googleClientId,
      googleCredential: 'invalid',
    });
    expect(res).toHaveStatus(400);
    expect(res.body.issue).toBeDefined();
    expect(res.body.issue[0].details.text).toBe('Verification failed');
  });

  test('Success', async () => {
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Admin', 'Admin', 'admin@example.com'),
      });
    expect(res).toHaveStatus(200);
    expect(res.body.code).toBeDefined();
  });

  test('Do not create user', async () => {
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res).toHaveStatus(400);

    const user = await getUserByEmail(email, undefined);
    expect(user).toBeUndefined();
  });

  test('Register disabled', async () => {
    getConfig().registerEnabled = false;
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
        projectId: 'new',
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Registration is disabled');

    const user = await getUserByEmail(email, undefined);
    expect(user).toBeUndefined();
  });

  test('New project registration disabled', async () => {
    getConfig().newProjectRegistrationEnabled = false;
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('New project registration is disabled');
    expect(await getUserByEmail(email, undefined)).toBeUndefined();
  });

  test('Create new user account', async () => {
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();

    const user = await getUserByEmail(email, undefined);
    expect(user).toBeDefined();
  });

  test('Create new user for new project', async () => {
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
    expect(res.body.emailVerificationRequired).toBeUndefined();

    const user = await getUserByEmail(email, undefined);
    expect(user).toBeDefined();
  });

  test('Existing user for new project', async () => {
    const email = 'new-google-' + randomUUID() + '@example.com';
    await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Google',
      lastName: 'Google',
      email,
    });

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();

    const user = await getUserByEmail(email, undefined);
    expect(user).toBeDefined();
  });

  test('Require email verification when Google has not verified email', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email, undefined, false),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
    expect(res.body.emailVerificationRequired).toBe(true);

    const user = await getUserByEmail(email, undefined);
    expect(user?.emailVerified).toBe(false);
  });

  test('Skip email verification when Google verified email', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email, undefined, true),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.emailVerificationRequired).toBeUndefined();

    // Google's assertion is accepted, so the user can create a project immediately
    const user = await getUserByEmail(email, undefined);
    expect(user?.emailVerified).toBe(true);
  });

  test('Skip email verification for verified user', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Google',
      lastName: 'Google',
      email,
      emailVerified: true,
    });

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.emailVerificationRequired).toBeUndefined();
  });

  test('Verify existing user when Google verified email', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Google',
      lastName: 'Google',
      email,
    });

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email, undefined, true),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.emailVerificationRequired).toBeUndefined();

    // An account that predates the claim is upgraded rather than left unverified
    const user = await getUserByEmail(email, undefined);
    expect(user?.emailVerified).toBe(true);
  });

  test('Do not un-verify a user when Google reports unverified', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Google',
      lastName: 'Google',
      email,
      emailVerified: true,
    });

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email, undefined, false),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.emailVerificationRequired).toBeUndefined();

    // A Medplum verification outranks a false claim and is never downgraded
    const user = await getUserByEmail(email, undefined);
    expect(user?.emailVerified).toBe(true);
  });

  test('Skip email verification on sign in', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const email = 'new-google-' + randomUUID() + '@example.com';
    await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: 'Google',
      lastName: 'Google',
      email,
    });

    // Signing in is not registering, so an unverified user is not re-sent the link
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: 'new',
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.emailVerificationRequired).toBeUndefined();
  });

  test('Skip email verification for existing project', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const project = await withTestContext(
      async () =>
        (
          await registerNew({
            firstName: 'Google',
            lastName: 'Google',
            projectName: 'Google Email Verification',
            email: `google-owner${randomUUID()}@example.com`,
            password: 'password!@#',
          })
        ).project
    );

    // Verification only gates new project creation, so joining an existing project
    // does not send a link
    const email = 'new-google-' + randomUUID() + '@example.com';
    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: project.id,
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
        createUser: true,
      });
    expect(res).toHaveStatus(200);
    expect(res.body.emailVerificationRequired).toBeUndefined();
  });

  test('Require Google auth', async () => {
    const email = `google${randomUUID()}@example.com`;
    const password = 'password!@#';

    // Register and create a project
    await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });

      // As a super admin, update the project to require Google auth
      await systemRepo.updateResource({
        ...project,
        features: ['google-auth-required'],
      });
    });

    // Then try to login with Google auth
    // This should succeed
    const res2 = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.code).toBeDefined();
  });

  test('Google auth profile picture', async () => {
    const email = `google${randomUUID()}@example.com`;
    const password = 'password!@#';
    const state = {
      profile: undefined as Practitioner | undefined,
    };

    // Register and create a project
    await withTestContext(async () => {
      const { project, profile } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Profile Picture Test',
        email,
        password,
      });
      state.profile = profile as Practitioner;

      // As a super admin, update the project to require Google auth
      await systemRepo.updateResource({
        ...project,
        setting: [{ name: 'googleAuthProfilePictures', valueBoolean: true }],
      });
    });

    // Then try to login with Google auth
    // This should succeed
    const res2 = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Test', 'Test', email, 'https://example.com/picture.jpg'),
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.code).toBeDefined();

    // Now re-fetch the profile
    const updatedProfile = await systemRepo.readResource<Practitioner>('Practitioner', state.profile?.id as string);
    expect(updatedProfile.photo).toBeDefined();
    expect(updatedProfile.photo?.[0].url).toBe('https://example.com/picture.jpg');
  });

  test('Custom Google client success', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const googleClientId = 'google-client-id-' + randomUUID();

    await withTestContext(async () => {
      // Register and create a project
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });

      // As a super admin, set the google client ID
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            googleClientId,
          },
        ],
      });
    });

    // Try to login with the custom Google client
    // This should succeed
    const res2 = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        googleClientId: googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.code).toBeDefined();
  });

  test('Multiple projects same Google client requires project', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const googleClientId = 'google-client-id-' + randomUUID();

    const { project, client } = await withTestContext(async () => {
      const registrations = [];
      for (let i = 0; i < 2; i++) {
        // Register and create a project
        const registration = await registerNew({
          firstName: 'Google',
          lastName: 'Google',
          projectName: 'Shared Google Client',
          email,
          password,
        });
        registrations.push(registration);

        // As a super admin, set the google client ID
        await systemRepo.updateResource({
          ...registration.project,
          site: [
            {
              name: 'Test Site',
              domain: ['example.com'],
              googleClientId,
            },
          ],
        });
      }
      return registrations[0];
    });

    const body = { googleClientId, googleCredential: createCredential('Test', 'Test', email) };

    const res1 = await request(app).post('/auth/google').type('json').send(body);
    expect(res1).toHaveStatus(400);
    expect(res1.body.issue[0].details.text).toBe('projectId or clientId is required');

    // Either one selects the project, so the login has a single membership
    for (const params of [{ projectId: project.id }, { clientId: client.id }]) {
      const res2 = await request(app)
        .post('/auth/google')
        .type('json')
        .send({ ...body, ...params });
      expect(res2).toHaveStatus(200);
      expect(res2.body.code).toBeDefined();
    }
  });

  test('Custom Google client with project success', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const googleClientId = 'google-client-id-' + randomUUID();

    // Register and create a project
    const project = await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });

      // As a super admin, set the google client ID
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            googleClientId,
          },
        ],
      });
      return project;
    });

    // Try to login with the custom Google client
    // This should succeed
    const res2 = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: project.id,
        googleClientId: googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res2).toHaveStatus(200);
  });

  test('Custom Google client wrong projectId', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const googleClientId = 'google-client-id-' + randomUUID();

    // Register and create a project
    await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });

      // As a super admin, set the google client ID
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            googleClientId,
          },
        ],
      });
    });

    // Try to login with the custom Google client
    // This should fail
    const res2 = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: randomUUID(),
        googleClientId: googleClientId,
        googleCredential: createCredential('Test', 'Test', email),
      });
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0].details.text).toStrictEqual('Invalid googleClientId');
  });

  test('Custom OAuth client success', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { project, client } = await withTestContext(() =>
      registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      })
    );

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: project.id,
        clientId: client.id,
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Text', 'User', email),
      });
    expect(res).toHaveStatus(200);
    expect(res.body.code).toBeDefined();
  });

  test('ClientId with incorrect projectId', async () => {
    const email = `google-client${randomUUID()}@example.com`;
    const password = 'password!@#';

    const { client } = await withTestContext(() =>
      registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      })
    );

    const res = await request(app)
      .post('/auth/google')
      .type('json')
      .send({
        projectId: randomUUID(),
        clientId: client.id,
        googleClientId: getConfig().googleClientId,
        googleCredential: createCredential('Text', 'User', email),
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('Invalid projectId');
  });
});

function createCredential(
  firstName: string,
  lastName: string,
  email: string,
  picture?: string,
  emailVerified?: boolean
): string {
  return JSON.stringify({
    given_name: firstName,
    family_name: lastName,
    email,
    picture,
    email_verified: emailVerified,
  });
}

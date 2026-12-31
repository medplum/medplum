// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { badRequest, Operator } from '@medplum/core';
import type { Login, Project, Reference, User } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import * as emailModule from '../email/email';
import { getGlobalSystemRepo } from '../fhir/repo';
import { setupRecaptchaMock } from '../test.setup';
import { WELCOME_EMAIL_SUBJECT } from './welcomeemail';

const fetchMock = vi.spyOn(globalThis, 'fetch');
const app = express();

describe('New project', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(async () => {
    getConfig().requireVerifiedEmailForProjectCreation = undefined;
    getConfig().registerEnabled = undefined;
    getConfig().newProjectRegistrationEnabled = undefined;
    getConfig().newProjectsActiveByDefault = undefined;
    fetchMock.mockClear();
    setupRecaptchaMock(true);
  });

  test('Success', async () => {
    const res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(res1).toHaveStatus(200);

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(200);

    const res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: res2.body.code,
      code_verifier: 'xyz',
    });
    expect(res3).toHaveStatus(200);

    const res4 = await request(app)
      .get(`/fhir/R4/${res3.body.profile.reference}`)
      .set('Authorization', 'Bearer ' + res3.body.access_token);
    expect(res4).toHaveStatus(200);

    // Try to reuse the login (this should fail)
    const res5 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res5).toHaveStatus(400);

    // Try without a login (this should fail)
    const res6 = await request(app).post('/auth/newproject').type('json').send({
      projectName: 'Hamilton Project',
    });
    expect(res6).toHaveStatus(400);
  });

  test('Sends welcome email to the new project owner', async () => {
    const sendEmailSpy = vi.spyOn(emailModule, 'sendEmail').mockResolvedValue(undefined);
    try {
      const email = `alex${randomUUID()}@example.com`;
      const res1 = await request(app).post('/auth/newuser').type('json').send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
      expect(res1.status).toBe(200);

      const res2 = await request(app).post('/auth/newproject').type('json').send({
        login: res1.body.login,
        projectName: 'Welcome Email Project',
      });
      expect(res2.status).toBe(200);

      const welcomeCall = sendEmailSpy.mock.calls.find((call) => call[1]?.subject === WELCOME_EMAIL_SUBJECT);
      expect(welcomeCall).toBeDefined();
      expect(welcomeCall?.[1].to).toBe(email);
      expect(welcomeCall?.[1].text).toContain('Welcome Email Project');
      // The project is passed so sendEmail can resolve project-level sender settings.
      expect(welcomeCall?.[2]?.resourceType).toBe('Project');
    } finally {
      sendEmailSpy.mockRestore();
    }
  });

  test('Does not send welcome email when the user already owns a project', async () => {
    const sendEmailSpy = vi.spyOn(emailModule, 'sendEmail').mockResolvedValue(undefined);
    try {
      const email = `alex${randomUUID()}@example.com`;
      const res1 = await request(app).post('/auth/newuser').type('json').send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
      expect(res1.status).toBe(200);

      // Simulate the user already owning a project, so the new one is not their first.
      const systemRepo = getGlobalSystemRepo();
      const login = await systemRepo.readResource<Login>('Login', res1.body.login);
      await systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: 'Existing Project',
        owner: login.user as Reference<User>,
      });

      const res2 = await request(app).post('/auth/newproject').type('json').send({
        login: res1.body.login,
        projectName: 'Second Project',
      });
      expect(res2.status).toBe(200);

      const welcomeCall = sendEmailSpy.mock.calls.find((call) => call[1]?.subject === WELCOME_EMAIL_SUBJECT);
      expect(welcomeCall).toBeUndefined();
    } finally {
      sendEmailSpy.mockRestore();
    }
  });

  test('Default ClientApplication is restricted to project', async () => {
    // User1 registers
    // User1 creates a patient
    // User2 registers
    // User2 creates a client
    // Client should not be able to see User1 patients
    // Client should not see User1 patients in search
    const user1_res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'User1',
        lastName: 'User1',
        email: `user1-${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(user1_res1).toHaveStatus(200);

    const user1_res2 = await request(app).post('/auth/newproject').type('json').send({
      login: user1_res1.body.login,
      projectName: 'User1 Project',
    });
    expect(user1_res2).toHaveStatus(200);

    const user1_res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: user1_res2.body.code,
      code_verifier: 'xyz',
    });
    expect(user1_res3).toHaveStatus(200);

    const user1_res4 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + user1_res3.body.access_token)
      .type('json')
      .send({
        resourceType: 'Patient',
        name: [
          {
            given: ['Patient1'],
            family: 'Patient1',
          },
        ],
      });
    expect(user1_res4).toHaveStatus(201);

    const patient = user1_res4.body;

    const user2_res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'User2',
        lastName: 'User2',
        email: `user2-${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(user2_res1).toHaveStatus(200);

    const user2_res2 = await request(app).post('/auth/newproject').type('json').send({
      login: user2_res1.body.login,
      projectName: 'User2 Project',
    });
    expect(user2_res2).toHaveStatus(200);

    const user2_res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: user2_res2.body.code,
      code_verifier: 'xyz',
    });
    expect(user2_res3).toHaveStatus(200);

    // Try to access User1 patient using User2 directly
    // This should fail
    const user2_res4 = await request(app)
      .get(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + user2_res3.body.access_token);
    expect(user2_res4).toHaveStatus(404);

    // Get the client
    const user2_res5 = await request(app)
      .get(`/fhir/R4/ClientApplication`)
      .set('Authorization', 'Bearer ' + user2_res3.body.access_token);
    expect(user2_res5).toHaveStatus(200);
    expect(user2_res5.body.entry).toHaveLength(1);

    const client = user2_res5.body.entry[0].resource;
    expect(client.secret).toBeUndefined();

    // The secret is stored as a hash, so reset it to get one
    const rotateRes = await request(app)
      .post(`/fhir/R4/ClientApplication/${client.id}/$rotate-secret`)
      .set('Authorization', 'Bearer ' + user2_res3.body.access_token)
      .send({ resourceType: 'Parameters', parameter: [{ name: 'reset', valueBoolean: true }] });
    expect(rotateRes).toHaveStatus(200);

    // Get a token using the client
    const res6 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client.id,
      client_secret: rotateRes.body.secret,
    });
    expect(res6).toHaveStatus(200);
    expect(res6.body.error).toBeUndefined();
    expect(res6.body.access_token).toBeDefined();

    // Try to access User1 patient using User2 directly
    // This should fail
    const res7 = await request(app)
      .get(`/fhir/R4/Patient/${patient.id}`)
      .set('Authorization', 'Bearer ' + res6.body.access_token);
    expect(res7).toHaveStatus(404);

    // Try to search for patients using User2 client
    // This should return empty set
    const res8 = await request(app)
      .get(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + res6.body.access_token);
    expect(res8).toHaveStatus(200);
    expect(res8.body.entry).toBeUndefined();
  });

  test('GraphQL is restricted to project', async () => {
    // User1 registers
    // User1 creates a patient
    // User2 registers
    // User2 should not see User1 patients in search
    // User2 should not be able to see User1 patients by GraphQL
    const user1_res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'User1',
        lastName: 'User1',
        email: `user1-${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(user1_res1).toHaveStatus(200);

    const user1_res2 = await request(app).post('/auth/newproject').type('json').send({
      login: user1_res1.body.login,
      projectName: 'User1 Project',
    });
    expect(user1_res2).toHaveStatus(200);

    const user1_res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: user1_res2.body.code,
      code_verifier: 'xyz',
    });
    expect(user1_res3).toHaveStatus(200);

    const user1_res4 = await request(app)
      .post(`/fhir/R4/Patient`)
      .set('Authorization', 'Bearer ' + user1_res3.body.access_token)
      .type('json')
      .send({
        resourceType: 'Patient',
        name: [
          {
            given: ['Patient1'],
            family: 'Patient1',
          },
        ],
      });
    expect(user1_res4).toHaveStatus(201);

    const user2_res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'User2',
        lastName: 'User2',
        email: `user2-${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(user2_res1).toHaveStatus(200);

    const user2_res2 = await request(app).post('/auth/newproject').type('json').send({
      login: user2_res1.body.login,
      projectName: 'User2 Project',
    });
    expect(user2_res2).toHaveStatus(200);

    const user2_res3 = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: user2_res2.body.code,
      code_verifier: 'xyz',
    });
    expect(user2_res3).toHaveStatus(200);

    // Try to access User1 patient using User2 graphql
    // This should fail
    const res5 = await request(app)
      .post(`/fhir/R4/$graphql`)
      .set('Authorization', 'Bearer ' + user2_res3.body.access_token)
      .type('json')
      .send({
        query: `{
          PatientList(name:"Patient1") {
            name {
              family
            }
          }
        }`,
      });
    expect(res5).toHaveStatus(200);
    expect(res5.body.data).toBeDefined();
    expect(res5.body.data.PatientList).toBeDefined();
    expect(res5.body.data.PatientList.length).toStrictEqual(0);
  });

  test('Require verified email - rejected', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;

    const res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(res1).toHaveStatus(200);

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(
      badRequest('Email verification is required to create a project. Check your email for a verification link.')
    );
  });

  test('Require verified email - sends a verification link', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const sendEmailSpy = vi.spyOn(emailModule, 'sendEmail').mockResolvedValue(undefined);
    try {
      const email = `alex${randomUUID()}@example.com`;
      const res1 = await request(app).post('/auth/newuser').type('json').send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
      expect(res1).toHaveStatus(200);
      sendEmailSpy.mockClear();

      // Blocked, but the user is now told how to unblock themselves
      const res2 = await request(app).post('/auth/newproject').type('json').send({
        login: res1.body.login,
        projectName: 'Hamilton Project',
      });
      expect(res2).toHaveStatus(400);

      const verifyCall = sendEmailSpy.mock.calls.find((call) => call[1]?.subject === 'Medplum Email Verification');
      expect(verifyCall).toBeDefined();
      expect(verifyCall?.[1].to).toBe(email);
      // The link returns to the registration flow carrying this login, so the user
      // resumes project creation instead of starting over
      expect(verifyCall?.[1].text).toContain('verifyemail/');
    } finally {
      sendEmailSpy.mockRestore();
    }
  });

  test('Require verified email - allowed', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;

    const email = `alex${randomUUID()}@example.com`;
    const res1 = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'Alexander',
      lastName: 'Hamilton',
      email,
      password: 'password!@#',
      recaptchaToken: 'xyz',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);

    const systemRepo = getGlobalSystemRepo();
    await systemRepo.conditionalPatch(
      { resourceType: 'User', filters: [{ code: 'email', operator: Operator.EXACT, value: email }] },
      [{ op: 'add', path: '/emailVerified', value: true }]
    );

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(200);
  });

  test('Login for an existing project', async () => {
    const res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(res1).toHaveStatus(200);

    // Simulate a login that was started for an existing project
    await getGlobalSystemRepo().patchResource('Login', res1.body.login, [
      { op: 'add', path: '/project', value: { reference: `Project/${randomUUID()}` } },
    ]);

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Invalid project'));
  });

  test('Register disabled', async () => {
    // Create the user while registration is still enabled
    const email = `alex${randomUUID()}@example.com`;
    const res1 = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'Alexander',
      lastName: 'Hamilton',
      email,
      password: 'password!@#',
      recaptchaToken: 'xyz',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res1).toHaveStatus(200);

    getConfig().registerEnabled = false;

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('Registration is disabled'));

    // An existing user must not be able to bypass the check by logging in with projectId "new"
    const res3 = await request(app).post('/auth/login').type('json').send({
      email,
      password: 'password!@#',
      projectId: 'new',
      codeChallenge: 'xyz',
      codeChallengeMethod: 'plain',
    });
    expect(res3).toHaveStatus(200);

    const res4 = await request(app).post('/auth/newproject').type('json').send({
      login: res3.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res4).toHaveStatus(400);
    expect(res4.body).toMatchObject(badRequest('Registration is disabled'));
  });

  test('New project registration disabled', async () => {
    // Create the user while new project registration is still enabled
    const res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
    expect(res1).toHaveStatus(200);

    getConfig().newProjectRegistrationEnabled = false;

    const res2 = await request(app).post('/auth/newproject').type('json').send({
      login: res1.body.login,
      projectName: 'Hamilton Project',
    });
    expect(res2).toHaveStatus(400);
    expect(res2.body).toMatchObject(badRequest('New project registration is disabled'));
  });

  test('New projects inactive by default', async () => {
    getConfig().newProjectsActiveByDefault = false;
    const sendEmailSpy = vi.spyOn(emailModule, 'sendEmail').mockResolvedValue(undefined);
    try {
      const email = `alex${randomUUID()}@example.com`;
      const password = 'password!@#';
      const projectName = `Hamilton Project ${randomUUID()}`;
      const res1 = await request(app).post('/auth/newuser').type('json').send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email,
        password,
        recaptchaToken: 'xyz',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
      });
      expect(res1).toHaveStatus(200);
      sendEmailSpy.mockClear();

      const res2 = await request(app)
        .post('/auth/newproject')
        .type('json')
        .send({ login: res1.body.login, projectName });
      expect(res2).toHaveStatus(200);
      expect(res2.body).toStrictEqual({
        login: res1.body.login,
        projectActivationRequired: true,
        supportEmail: expect.stringMatching(/^[^<>\s]+@[^<>\s]+$/),
      });
      expect(sendEmailSpy).not.toHaveBeenCalled();

      // Resubmitting the same login must not create another project
      const res3 = await request(app)
        .post('/auth/newproject')
        .type('json')
        .send({ login: res1.body.login, projectName });
      expect(res3).toHaveStatus(400);
      expect(res3.body).toMatchObject(badRequest('Login revoked'));

      const systemRepo = getGlobalSystemRepo();
      const projects = await systemRepo.searchResources<Project>({
        resourceType: 'Project',
        filters: [{ code: 'name', operator: Operator.EXACT, value: projectName }],
      });
      expect(projects).toHaveLength(1);
      expect(projects[0].active).toBe(false);

      // Setting the flag is all it takes to let the owner in
      const signIn = { email, password, codeChallenge: 'xyz', codeChallengeMethod: 'plain' };
      const res4 = await request(app).post('/auth/login').type('json').send(signIn);
      expect(res4).toHaveStatus(400);
      expect(res4.body).toMatchObject(badRequest('Project not active'));

      await systemRepo.updateResource<Project>({ ...projects[0], active: true });
      const res5 = await request(app).post('/auth/login').type('json').send(signIn);
      expect(res5).toHaveStatus(200);
      expect(res5.body.code).toBeDefined();
    } finally {
      sendEmailSpy.mockRestore();
    }
  });
});

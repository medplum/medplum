// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { Operator, badRequest } from '@medplum/core';
import type { DomainConfiguration, OperationOutcome, Project, User } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import { pwnedPassword } from 'hibp';
import request from 'supertest';
import type { Mock } from 'vitest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import { getGlobalSystemRepo, getProjectSystemRepo } from '../fhir/repo';
import { getUserByEmailInProject, getUserByEmailWithoutProject } from '../oauth/utils';
import { setupPwnedPasswordMock, setupRecaptchaMock, withTestContext } from '../test.setup';
import { registerNew } from './register';

const fetchMock = vi.spyOn(globalThis, 'fetch');
const app = express();

async function enableOpenRegistration(project: WithId<Project>): Promise<void> {
  await withTestContext(async () => {
    const systemRepo = await getProjectSystemRepo(project);
    await systemRepo.updateResource({
      ...project,
      setting: [...(project.setting ?? []), { name: 'openPatientRegistration', valueBoolean: true }],
    });
  });
}

describe('New user', () => {
  let prevRecaptchaSecretKey: string | undefined;
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    prevRecaptchaSecretKey = getConfig().recaptchaSecretKey;
  });

  beforeEach(() => {
    getConfig().registerEnabled = undefined;
    getConfig().newProjectRegistrationEnabled = undefined;
    getConfig().requireVerifiedEmailForProjectCreation = undefined;
    getConfig().blockedEmailDomains = undefined;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(async () => {
    fetchMock.mockClear();
    (pwnedPassword as unknown as Mock).mockClear();
    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 0);
    setupRecaptchaMock(true);
    getConfig().recaptchaSecretKey = prevRecaptchaSecretKey;
  });

  test('Success', async () => {
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        projectId: 'new',
      });

    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
    expect(res.body.emailVerificationRequired).toStrictEqual(false);
  });

  test('Register disabled', async () => {
    getConfig().registerEnabled = false;
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Registration is disabled');
  });

  test('New project registration disabled', async () => {
    getConfig().newProjectRegistrationEnabled = false;
    const email = `alex${randomUUID()}@example.com`;
    const res = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'Alexander',
      lastName: 'Hamilton',
      email,
      password: 'password!@#',
      recaptchaToken: 'xyz',
      projectId: 'new',
    });

    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('New project registration is disabled');
    expect(await getUserByEmailWithoutProject(email)).toBeUndefined();

    // Project-scoped registration is still allowed, including when the project comes from clientId
    const { project, client } = await withTestContext(() =>
      registerNew({
        firstName: 'Owner',
        lastName: 'Owner',
        projectName: 'Owner Project',
        email: `owner${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );
    await enableOpenRegistration(project);
    const patientEmail = `patient${randomUUID()}@example.com`;
    const res2 = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'Patient',
      lastName: 'One',
      email: patientEmail,
      password: 'password!@#',
      recaptchaToken: 'xyz',
      clientId: client.id,
    });
    expect(res2).toHaveStatus(200);
    expect(await getUserByEmailWithoutProject(patientEmail)).toBeUndefined();
    expect(await getUserByEmailInProject(patientEmail, project.id)).toBeDefined();

    // An empty projectId also takes the project from clientId
    const patientEmail2 = `patient${randomUUID()}@example.com`;
    const res3 = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'Patient',
      lastName: 'Two',
      email: patientEmail2,
      password: 'password!@#',
      recaptchaToken: 'xyz',
      projectId: '',
      clientId: client.id,
    });
    expect(res3).toHaveStatus(200);
    expect(await getUserByEmailInProject(patientEmail2, project.id)).toBeDefined();
  });

  test('Missing recaptcha', async () => {
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Recaptcha token is required');
  });

  test('Incorrect recaptcha', async () => {
    setupRecaptchaMock(false);

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'wrong',
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Recaptcha failed');
  });

  test('Password too short', async () => {
    const registerRequest = {
      firstName: 'George',
      lastName: 'Washington',
      email: `george${randomUUID()}@example.com`,
      password: 'xyz',
      recaptchaToken: 'xyz',
    };

    const res = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Password must be at least 8 characters');
  });

  test('Password too long', async () => {
    const registerRequest = {
      firstName: 'George',
      lastName: 'Washington',
      email: `george${randomUUID()}@example.com`,
      password: 'xyz'.repeat(100),
      recaptchaToken: 'xyz',
    };

    const res = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Password must be no more than 72 characters');
  });

  test('Multibyte password too long', async () => {
    // Use password with 40 multibyte characters
    // This is 80 bytes, which is too long
    // The maximum password length for bcrypt is 72 bytes
    const registerRequest = {
      firstName: 'George',
      lastName: 'Washington',
      email: `george${randomUUID()}@example.com`,
      password: '☺️'.repeat(40),
      recaptchaToken: 'xyz',
    };

    const res = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Password must be no more than 72 characters');
  });

  test('Multibyte password too short', async () => {
    // Two emoji: 2 characters but 8 bytes. The minimum is measured in
    // characters, so this is rejected as too short even though it clears the
    // byte-length check.
    const registerRequest = {
      firstName: 'George',
      lastName: 'Washington',
      email: `george${randomUUID()}@example.com`,
      password: '🔑🔓',
      recaptchaToken: 'xyz',
    };

    const res = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe('Password must be at least 8 characters');
  });

  test('Breached password', async () => {
    // Mock the pwnedPassword function to return "1", meaning the password is breached.
    setupPwnedPasswordMock(pwnedPassword as unknown as Mock, 1);

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'breached',
        recaptchaToken: 'wrong',
      });

    expect(res).toHaveStatus(400);
    expect(res.body).toMatchObject(badRequest('Password found in breach database', 'password'));
  });

  test('Email already registered', async () => {
    const registerRequest = {
      firstName: 'George',
      lastName: 'Washington',
      email: `george${randomUUID()}@example.com`,
      password: 'password!@#',
      recaptchaToken: 'xyz',
    };

    const res = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res).toHaveStatus(200);

    const res2 = await request(app).post('/auth/newuser').type('json').send(registerRequest);
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0].details.text).toBe('Email already registered');
  });

  test('External auth', async () => {
    // Create a domain with external auth
    const domain = randomUUID() + '.example.com';
    await withTestContext(() =>
      getGlobalSystemRepo().createResource<DomainConfiguration>({
        resourceType: 'DomainConfiguration',
        domain,
        identityProvider: {
          authorizeUrl: 'https://example.com/oauth2/authorize',
          tokenUrl: 'https://example.com/oauth2/token',
          userInfoUrl: 'https://example.com/oauth2/userinfo',
          clientId: '123',
          clientSecret: '456',
        },
      })
    );

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alice',
        lastName: 'Smith',
        email: `alice@${domain}`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toBe(
      'Cannot register with password for external auth. Contact your system administrator.'
    );
  });

  test('Custom recaptcha client success', async () => {
    const email = `recaptcha-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const recaptchaSiteKey = 'recaptcha-site-key-' + randomUUID();
    const recaptchaSecretKey = 'recaptcha-secret-key-' + randomUUID();

    const project = await withTestContext(async () => {
      // Register and create a project
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });
      // As a super admin, set the recaptcha site key and enable open registration.
      // The project already has a Patient entry in defaultAccessPolicies.
      const systemRepo = await getProjectSystemRepo(project);
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            recaptchaSiteKey,
            recaptchaSecretKey,
          },
        ],
        setting: [{ name: 'openPatientRegistration', valueBoolean: true }],
      });
      return project;
    });

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: project.id,
        firstName: 'Custom',
        lastName: 'Recaptcha',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaSiteKey,
        recaptchaToken: 'xyz',
      });

    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
  });

  test('Custom recaptcha client with incorrect project ID', async () => {
    const email = `recaptcha-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const recaptchaSiteKey = 'recaptcha-site-key-' + randomUUID();
    const recaptchaSecretKey = 'recaptcha-secret-key-' + randomUUID();

    // Register and create a project
    await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });
      // As a super admin, set the recaptcha site key
      // and the default access policy
      const systemRepo = await getProjectSystemRepo(project);
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            recaptchaSiteKey,
            recaptchaSecretKey,
          },
        ],
        defaultAccessPolicies: [
          { profileType: 'Patient', accessPolicy: { reference: 'AccessPolicy/' + randomUUID() } },
        ],
      });
      return project;
    });

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: randomUUID(),
        firstName: 'Custom',
        lastName: 'Recaptcha',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaSiteKey,
        recaptchaToken: 'xyz',
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe('Invalid recaptchaSiteKey');
  });

  test('Custom recaptcha client rejects registration when open registration is disabled', async () => {
    const email = `recaptcha-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const recaptchaSiteKey = 'recaptcha-site-key-' + randomUUID();
    const recaptchaSecretKey = 'recaptcha-secret-key-' + randomUUID();

    // Register and create a project
    const project = await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });
      // Recaptcha is configured, but openPatientRegistration is not set.
      const systemRepo = await getProjectSystemRepo(project);
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            recaptchaSiteKey,
            recaptchaSecretKey,
          },
        ],
      });
      return project;
    });

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: project.id,
        firstName: 'Custom',
        lastName: 'Recaptcha',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaSiteKey,
        recaptchaToken: 'xyz',
      });

    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('Project does not allow open registration');
  });

  test('Recaptcha site key not found', async () => {
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Custom',
        lastName: 'Recaptcha',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaSiteKey: randomUUID(),
        recaptchaToken: 'xyz',
      });
    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe('Invalid recaptchaSiteKey');
  });

  test('Recaptcha secret key not found', async () => {
    const email = `recaptcha-client${randomUUID()}@example.com`;
    const password = 'password!@#';
    const recaptchaSiteKey = 'recaptcha-site-key-' + randomUUID();

    // Register and create a project
    const project = await withTestContext(async () => {
      const { project } = await registerNew({
        firstName: 'Google',
        lastName: 'Google',
        projectName: 'Require Google Auth',
        email,
        password,
      });
      // As a super admin, set the recaptcha site key
      const systemRepo = await getProjectSystemRepo(project);
      await systemRepo.updateResource({
        ...project,
        site: [
          {
            name: 'Test Site',
            domain: ['example.com'],
            recaptchaSiteKey,
          },
        ],
      });
      return project;
    });

    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: project.id,
        firstName: 'Custom',
        lastName: 'Recaptcha',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaSiteKey,
        recaptchaToken: 'xyz',
      });
    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe('Invalid recaptchaSecretKey');
  });

  test('Isolated projects', async () => {
    // 1 email address, 3 scenarios
    // First, register a new project
    // Next, register as a patient in a different project
    // Third, register as a patient in a different project
    // All 3 of these should be isolated

    const email = `test${randomUUID()}@example.com`;
    const password = 'password!@#';

    // Project P1 is owned by the email address
    const reg1 = await withTestContext(() =>
      registerNew({ firstName: 'P1', lastName: 'P1', projectName: 'P1', email, password })
    );
    expect(reg1).toBeDefined();

    // Project P2 is owned by someone else
    const reg2 = await withTestContext(() =>
      registerNew({
        firstName: 'P2',
        lastName: 'P2',
        projectName: 'P2',
        email: `test${randomUUID()}@example.com`,
        password: randomUUID(),
      })
    );
    expect(reg2).toBeDefined();

    // Project P3 is owned by someone else
    const reg3 = await withTestContext(() =>
      registerNew({
        firstName: 'P3',
        lastName: 'P3',
        projectName: 'P3',
        email: `test${randomUUID()}@example.com`,
        password: randomUUID(),
      })
    );
    expect(reg3).toBeDefined();

    await enableOpenRegistration(reg2.project);
    await enableOpenRegistration(reg3.project);

    // Try to register as a patient in Project P2
    const res1 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: reg2.project.id,
        firstName: 'Isolated1',
        lastName: 'Isolated1',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res1).toHaveStatus(200);
    expect(res1.body.login).toBeDefined();
    expect(res1.body.code).toBeUndefined();

    // Try to register as a patient in Project P3
    const res2 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: reg3.project.id,
        firstName: 'Isolated2',
        lastName: 'Isolated2',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res2).toHaveStatus(200);
    expect(res2.body.login).toBeDefined();
    expect(res2.body.code).toBeUndefined();

    // Try to register with a valid projectId and clientId
    const res3 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: reg2.project.id,
        clientId: reg2.client.id,
        firstName: 'Isolated3',
        lastName: 'Isolated3',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res3).toHaveStatus(200);
    expect(res3.body.login).toBeDefined();
    expect(res3.body.code).toBeUndefined();

    // Try to register with an invalid projectId and clientId pair
    const res4 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        projectId: reg2.project.id,
        clientId: reg3.client.id,
        firstName: 'Isolated4',
        lastName: 'Isolated4',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res4).toHaveStatus(400);
    expect(res4.body.login).toBeUndefined();
    expect(res4.body.code).toBeUndefined();
    expect(res4.body).toMatchObject({
      resourceType: 'OperationOutcome',
      issue: [
        {
          severity: 'error',
          code: 'invalid',
          details: {
            text: 'Invalid client',
          },
        },
      ],
    });

    // Try to register with only a clientId
    const res5 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        clientId: reg2.client.id,
        firstName: 'Isolated5',
        lastName: 'Isolated5',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res5).toHaveStatus(200);
    expect(res5.body.login).toBeDefined();
    expect(res5.body.code).toBeUndefined();

    // Try to register with an invalid clientId
    const res6 = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        clientId: randomUUID(),
        firstName: 'Isolated6',
        lastName: 'Isolated6',
        email: `test${randomUUID()}@example.com`,
        password,
        recaptchaToken: 'xyz',
      });
    expect(res6).toHaveStatus(400);
    expect(res6.body.issue[0].details.text).toBe('Invalid client');
    expect(res6.body.login).toBeUndefined();
    expect(res6.body.code).toBeUndefined();
  });

  test('Self-registered user has meta.project set when projectId is provided', async () => {
    const email = `meta-project${randomUUID()}@example.com`;
    const password = 'password!@#';

    // Register a project owner so we have a valid projectId
    const { project } = await withTestContext(() =>
      registerNew({ firstName: 'Owner', lastName: 'Owner', projectName: 'MetaProjectTest', email, password })
    );
    await enableOpenRegistration(project);

    // Register a new user into that project via the self-registration endpoint
    const newEmail = `patient${randomUUID()}@example.com`;
    const res = await request(app).post('/auth/newuser').type('json').send({
      projectId: project.id,
      firstName: 'Patient',
      lastName: 'One',
      email: newEmail,
      password: 'password!@#',
      recaptchaToken: 'xyz',
    });

    expect(res).toHaveStatus(200);

    // Read the User back directly and assert meta.project is set
    const systemRepo = getGlobalSystemRepo();
    const bundle = await systemRepo.search<User>({
      resourceType: 'User',
      filters: [{ code: 'email', operator: Operator.EXACT, value: newEmail }],
    });
    expect(bundle.entry).toHaveLength(1);
    expect(bundle.entry?.[0].resource?.meta?.project).toBe(project.id);
  });

  test('Self-registered user without projectId has no meta.project', async () => {
    const newEmail = `no-project${randomUUID()}@example.com`;
    const res = await request(app).post('/auth/newuser').type('json').send({
      firstName: 'No',
      lastName: 'Project',
      email: newEmail,
      password: 'password!@#',
      recaptchaToken: 'xyz',
    });

    expect(res).toHaveStatus(200);

    const systemRepo = getGlobalSystemRepo();
    const bundle = await systemRepo.search<User>({
      resourceType: 'User',
      filters: [{ code: 'email', operator: Operator.EXACT, value: newEmail }],
    });
    expect(bundle.entry).toHaveLength(1);
    expect(bundle.entry?.[0].resource?.meta?.project).toBeUndefined();
  });

  test('Success when config has empty recaptchaSecretKey and missing recaptcha token', async () => {
    getConfig().recaptchaSecretKey = '';
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
      });

    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
  });

  test('Require email verification for new project', async () => {
    getConfig().requireVerifiedEmailForProjectCreation = true;
    const res = await request(app)
      .post('/auth/newuser')
      .type('json')
      .send({
        firstName: 'Alexander',
        lastName: 'Hamilton',
        email: `alex${randomUUID()}@example.com`,
        password: 'password!@#',
        recaptchaToken: 'xyz',
        projectId: 'new',
      });

    expect(res).toHaveStatus(200);
    expect(res.body.login).toBeDefined();
    expect(res.body.code).toBeUndefined();
    expect(res.body.emailVerificationRequired).toBe(true);
  });
});

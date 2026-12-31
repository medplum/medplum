// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import { encodeBase64Url, getReferenceString } from '@medplum/core';
import type { ClientApplication, Practitioner, Project, ProjectMembership } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { vi } from 'vitest';
import { inviteUser } from '../admin/invite';
import { initApp, shutdownApp } from '../app';
import { getConfig, loadTestConfig } from '../config/loader';
import type { MedplumExternalAuthConfig } from '../config/types';
import type { SystemRepository } from '../fhir/repo';
import { getProjectSystemRepo } from '../fhir/repo';
import { addTestClient, createTestProject } from '../test.setup';
import { mockFetchJson } from '../test.setup.fetch';
import { getIdentityProviderAudiences } from './utils';

// RFC 7662 - External auth

const fetchMock = vi.spyOn(globalThis, 'fetch');
describe('External auth', () => {
  const app = express();
  const npi = randomUUID();
  const externalSub = randomUUID();
  let testProject: WithId<Project>;
  let practitioner: WithId<ProfileResource>;
  let systemRepo: SystemRepository;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.externalAuthProviders = [
      {
        issuer: 'https://external-auth.example.com',
        userInfoUrl: 'https://external-auth.example.com/oauth2/userinfo',
      },
    ];

    // Initialize the app with the test config
    await initApp(app, config);

    // Create a test project
    const { project } = await createTestProject();
    testProject = project;

    // Invite a normal Practitioner user to the project
    const inviteResult = await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'Test',
      lastName: 'Person',
    });
    systemRepo = await getProjectSystemRepo(project);

    // Add NPI identifier to the practitioner
    practitioner = await systemRepo.updateResource<ProfileResource>({
      ...inviteResult.profile,
      identifier: [{ system: 'npi', value: npi }],
    });

    // Invite a Practitioner with externalId for sub claim tests
    await inviteUser({
      project,
      resourceType: 'Practitioner',
      firstName: 'External',
      lastName: 'User',
      externalId: externalSub,
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Not a JWT', async () => {
    const res = await request(app).get(`/oauth2/userinfo`).set('Authorization', 'Bearer opaque_string');
    expect(res).toHaveStatus(401);
  });

  test('Missing issuer', async () => {
    const jwt = createFakeJwt({ foo: 'bar' });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Unknown issuer', async () => {
    const jwt = createFakeJwt({ iss: 'https://unknown-issuer.example.com' });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Missing fhirUser and sub', async () => {
    const jwt = createFakeJwt({ iss: 'https://external-auth.example.com' });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Rejects provider without a verification URL', async () => {
    await withExternalAuthProviders(
      [
        {
          issuer: 'https://external-auth.example.com',
          identityProvider: { issuer: 'https://external-auth.example.com' },
        },
      ],
      async () => {
        const jwt = createFakeJwt({
          iss: 'https://external-auth.example.com',
          sub: externalSub,
          nonce: randomUUID(),
        });
        const res = await request(app)
          .get('/oauth2/userinfo')
          .set('Authorization', 'Bearer ' + jwt);
        expect(res).toHaveStatus(401);
      }
    );
  });

  test('Project-scoped request maps an identity-less token to the issuer client', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const jwksUrl = 'https://external-auth.example.com/.well-known/project-jwks.json';
    const { client, project } = await createTestProject({
      withClient: true,
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl,
        },
      },
    });
    await withExternalAuthProviders(undefined, async () => {
      const jwt = await new SignJWT({ nonce: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://external-auth.example.com')
        .setAudience('https://api.example.com')
        .setSubject('external-client-subject')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);

      fetchMock.mockClear();
      const noAudienceResponse = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(noAudienceResponse).toHaveStatus(401);
      expect(fetchMock).not.toHaveBeenCalled();

      const projectRepo = await getProjectSystemRepo(project);
      await projectRepo.updateResource({
        ...client,
        identityProvider: { ...client.identityProvider, audience: 'https://api.example.com' },
      });
      fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));
      const res = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);

      expect(res).toHaveStatus(200);
      expect(res.body.sub).toBe(client.id);
    });
  });

  test('Project-scoped client token is checked against IP Access Rules on every request', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const { project } = await createTestProject({
      withClient: true,
      membership: { admin: true },
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/ip-rules-jwks.json',
          audience: 'https://api.example.com',
        },
      },
      accessPolicy: {
        resourceType: 'AccessPolicy',
        resource: [{ resourceType: '*' }],
        ipAccessRule: [
          { value: '5.5.5.5', action: 'allow' },
          { value: '*', action: 'block' },
        ],
      },
    });
    await withExternalAuthProviders(undefined, async () => {
      const jwt = await new SignJWT({ nonce: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://external-auth.example.com')
        .setAudience('https://api.example.com')
        .setSubject('external-client-subject')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);
      fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));

      // The first request verifies the token and caches the login; later requests use the cached login
      for (const [ip, status] of [
        ['6.6.6.6', 401],
        ['5.5.5.5', 200],
        ['6.6.6.6', 401],
      ] as const) {
        const res = await request(app)
          .get(`/projects/${project.id}/fhir/R4/Patient`)
          .set('Authorization', 'Bearer ' + jwt)
          .set('X-Forwarded-For', ip);
        expect(res).toHaveStatus(status);
      }

      // Acting on behalf of a membership without IP Access Rules still applies the caller's rules
      const { client: onBehalfOf } = await addTestClient(project);
      for (const [ip, status] of [
        ['6.6.6.6', 401],
        ['5.5.5.5', 200],
      ] as const) {
        const res = await request(app)
          .get(`/projects/${project.id}/fhir/R4/Patient`)
          .set('Authorization', 'Bearer ' + jwt)
          .set('X-Forwarded-For', ip)
          .set('X-Medplum-On-Behalf-Of', getReferenceString(onBehalfOf));
        expect(res).toHaveStatus(status);
      }
    });
  });

  test('Project-scoped client token with patient scopes acts on behalf of a patient', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const { project } = await createTestProject({
      withClient: true,
      membership: { admin: true },
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/obo-patient-jwks.json',
          audience: 'https://api.example.com',
        },
      },
    });
    const { profile: patient } = await inviteUser({
      project,
      resourceType: 'Patient',
      firstName: 'Obo',
      lastName: 'Patient',
    });
    await withExternalAuthProviders(undefined, async () => {
      fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));

      // The patient context for patient scopes comes from the on-behalf-of membership
      const jwt = await new SignJWT({ nonce: randomUUID(), scope: 'patient/*.rs' })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://external-auth.example.com')
        .setAudience('https://api.example.com')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);
      const res = await request(app)
        .get(`/projects/${project.id}/fhir/R4/Patient/${patient.id}`)
        .set('Authorization', 'Bearer ' + jwt)
        .set('X-Medplum-On-Behalf-Of', getReferenceString(patient));
      expect(res).toHaveStatus(200);
    });
  });

  test('Project-scoped client token honors on-behalf-of and extended mode', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const { client, project } = await createTestProject({
      withClient: true,
      membership: { admin: true },
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/obo-jwks.json',
          audience: 'https://api.example.com',
        },
      },
    });
    const { client: onBehalfOf } = await addTestClient(project);
    await withExternalAuthProviders(undefined, async () => {
      fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));

      const jwt = await new SignJWT({ nonce: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://external-auth.example.com')
        .setAudience('https://api.example.com')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);
      const res = await request(app)
        .post(`/projects/${project.id}/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + jwt)
        .set('X-Medplum', 'extended')
        .set('X-Medplum-On-Behalf-Of', getReferenceString(onBehalfOf))
        .send({ resourceType: 'Patient' });

      expect(res).toHaveStatus(201);
      expect(res.body.meta.project).toBe(project.id);
      expect(res.body.meta.author.reference).toBe(getReferenceString(client));
      expect(res.body.meta.onBehalfOf.reference).toBe(getReferenceString(onBehalfOf));
    });
  });

  test('Identity-less token cache is scoped by URL project', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const identityProvider = {
      issuer: 'https://external-auth.example.com',
      jwksUrl: 'https://external-auth.example.com/.well-known/cache-jwks.json',
      audience: 'https://api.example.com',
    };
    const first = await createTestProject({ withClient: true, client: { identityProvider } });
    const second = await createTestProject({ withClient: true, client: { identityProvider } });
    await withExternalAuthProviders(undefined, async () => {
      fetchMock
        .mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }))
        .mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));

      const jwt = await new SignJWT({ nonce: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://external-auth.example.com')
        .setAudience('https://api.example.com')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);
      const firstResponse = await request(app)
        .get(`/projects/${first.project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      const secondResponse = await request(app)
        .get(`/projects/${second.project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);

      expect(firstResponse).toHaveStatus(200);
      expect(firstResponse.body.sub).toBe(first.client.id);
      expect(secondResponse).toHaveStatus(200);
      expect(secondResponse.body.sub).toBe(second.client.id);
    });
  });

  test('Global provider resolves an identity-less token to the project client', async () => {
    const { client, project } = await createTestProject({
      withClient: true,
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/jwks.json',
          audience: 'https://api.example.com',
        },
      },
    });

    // The server-wide provider verifies the token, but only the client's audience binds it to this project
    for (const aud of [undefined, 'https://other.example.com']) {
      fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));
      const jwt = createFakeJwt({ iss: 'https://external-auth.example.com', aud, nonce: randomUUID() });
      const res = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(res).toHaveStatus(401);
    }

    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));
    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      aud: ['https://other.example.com', 'https://api.example.com'],
      nonce: randomUUID(),
    });
    const res = await request(app)
      .get(`/projects/${project.id}/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);

    expect(res).toHaveStatus(200);
    expect(res.body.sub).toBe(client.id);
  });

  test('Global provider rejects an identity-less token for a client bound to a subject', async () => {
    const { project } = await createTestProject({
      withClient: true,
      membership: { externalId: 'system:serviceaccount:prod:' + randomUUID() },
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          userInfoUrl: 'https://external-auth.example.com/oauth2/userinfo',
        },
      },
    });
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({ iss: 'https://external-auth.example.com', nonce: randomUUID() });
    const res = await request(app)
      .get(`/projects/${project.id}/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);

    expect(res).toHaveStatus(401);
  });

  test('Rejects ambiguous project clients for an external issuer', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const identityProvider = {
      issuer: 'https://ambiguous.example.com',
      jwksUrl: 'https://ambiguous.example.com/.well-known/jwks.json',
      audience: 'https://api.example.com',
    };
    const { client, project } = await createTestProject({ withClient: true, client: { identityProvider } });
    const projectRepo = await getProjectSystemRepo(project);
    const duplicate = await projectRepo.createResource<ClientApplication>({
      resourceType: 'ClientApplication',
      meta: { project: project.id },
      name: 'Duplicate external issuer',
      identityProvider,
    });

    await withExternalAuthProviders(undefined, async () => {
      const jwt = await new SignJWT({ nonce: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer('https://ambiguous.example.com')
        .setAudience('https://api.example.com')
        .setIssuedAt()
        .setExpirationTime('2h')
        .sign(keyPair.privateKey);
      const res = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(res).toHaveStatus(401);

      // Any other identity provider setting makes a client ineligible
      await projectRepo.updateResource({
        ...duplicate,
        identityProvider: { ...identityProvider, tokenUrl: 'https://ambiguous.example.com/oauth2/token' },
      });
      fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));
      const resolved = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(resolved).toHaveStatus(200);
      expect(resolved.body.sub).toBe(client.id);
    });
  });

  test('Identity-less token is accepted for any of the client audiences', async () => {
    // A CDS Hooks client addresses each token to the endpoint it calls, so discovery and each service differ
    const keyPair = await generateKeyPair('ES384');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const issuer = 'https://cds-client.example.com';
    const { client, project } = await createTestProject({ withClient: true });
    const cdsServicesUrl = `https://api.example.com/projects/${project.id}/cds-services`;
    const audiences = [cdsServicesUrl, `${cdsServicesUrl}/first`, `${cdsServicesUrl}/second`];
    const projectRepo = await getProjectSystemRepo(project);
    await projectRepo.updateResource<ClientApplication>({
      ...client,
      identityProvider: { issuer, jwksUrl: 'https://cds-client.example.com/jwks.json', audiences },
    });
    const signForAudience = (aud: string | string[]): Promise<string> =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'ES384' })
        .setIssuer(issuer)
        .setAudience(aud)
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(keyPair.privateKey);

    await withExternalAuthProviders(undefined, async () => {
      fetchMock.mockImplementation(() => mockFetchJson({ keys: [publicJwk] }));
      try {
        for (const aud of [...audiences, ['https://other.example.com', `${cdsServicesUrl}/second`]]) {
          const res = await request(app)
            .get(`/projects/${project.id}/oauth2/userinfo`)
            .set('Authorization', 'Bearer ' + (await signForAudience(aud)));
          expect(res).toHaveStatus(200);
          expect(res.body.sub).toBe(client.id);
        }
        for (const aud of [`${cdsServicesUrl}/third`, cdsServicesUrl + '/', 'https://other.example.com']) {
          const res = await request(app)
            .get(`/projects/${project.id}/oauth2/userinfo`)
            .set('Authorization', 'Bearer ' + (await signForAudience(aud)));
          expect(res).toHaveStatus(401);
        }
      } finally {
        fetchMock.mockReset();
      }
    });
  });

  test('Global provider binds an identity-less token by any of the client audiences', async () => {
    const { client, project } = await createTestProject({
      withClient: true,
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/jwks.json',
          audience: 'https://legacy.example.com',
          audiences: ['https://first.example.com', 'https://second.example.com'],
        },
      },
    });

    for (const aud of ['https://legacy.example.com', 'https://second.example.com']) {
      fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));
      const jwt = createFakeJwt({ iss: 'https://external-auth.example.com', aud, nonce: randomUUID() });
      const res = await request(app)
        .get(`/projects/${project.id}/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(res).toHaveStatus(200);
      expect(res.body.sub).toBe(client.id);
    }

    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));
    const jwt = createFakeJwt({ iss: 'https://external-auth.example.com', aud: 'https://third.example.com' });
    const res = await request(app)
      .get(`/projects/${project.id}/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Identity provider audiences', () => {
    expect(getIdentityProviderAudiences({})).toBeUndefined();
    expect(getIdentityProviderAudiences({ audiences: [] })).toStrictEqual([]);
    expect(getIdentityProviderAudiences({ audiences: [''] })).toStrictEqual(['']);
    expect(getIdentityProviderAudiences({ audience: 'a' })).toStrictEqual(['a']);
    expect(getIdentityProviderAudiences({ audiences: ['b', 'c'] })).toStrictEqual(['b', 'c']);
    expect(getIdentityProviderAudiences({ audience: 'a', audiences: ['b'] })).toStrictEqual(['a', 'b']);
  });

  test('Remote call to userinfo fails', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: false }, { status: 401 }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: getReferenceString(practitioner),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Profile not found', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: 'Patient/123',
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Profile without membership', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    // Create a Practitioner profile that is not a member of the project
    const p2 = await systemRepo.createResource<Practitioner>({ resourceType: 'Practitioner' });
    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: getReferenceString(p2),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Success by reference', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: getReferenceString(practitioner),
      scope: 'openid profile',
      nonce: randomUUID(),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);

    // Call it again to ensure caching works
    const res2 = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res2).toHaveStatus(200);
  });

  test('Login is listed as a session', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    // Use a fresh user, so that only this login is in the list
    const { profile } = await inviteUser({
      project: testProject,
      resourceType: 'Practitioner',
      firstName: 'Session',
      lastName: 'User',
    });

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: getReferenceString(profile),
    });
    const res = await request(app)
      .get(`/auth/me`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
    expect(res.body.security.sessions).toHaveLength(1);
    expect(res.body.security.sessions[0].authMethod).toStrictEqual('external');
  });

  test('Success by search string', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: `Practitioner?identifier=${npi}`,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
  });

  test('Success by absolute URL', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: `https://external.idp/fhir/Practitioner?identifier=${npi}`,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
  });

  test('Success by ext.fhirUser', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      ext: { fhirUser: getReferenceString(practitioner) },
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
  });

  test('Success by sub claim', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: externalSub,
      scope: 'openid profile',
      nonce: randomUUID(),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
  });

  test('Success by JWKS verification', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const jwksUrl = 'https://external-auth.example.com/.well-known/jwks.json';

    await withExternalAuthProviders(
      [
        {
          issuer: 'https://external-auth.example.com',
          identityProvider: {
            issuer: 'https://external-auth.example.com',
            jwksUrl,
          },
        },
      ],
      async () => {
        fetchMock.mockImplementationOnce(() => mockFetchJson({ keys: [publicJwk] }));

        const jwt = await new SignJWT({
          nonce: randomUUID(),
        })
          .setProtectedHeader({ alg: 'ES256' })
          .setIssuer('https://external-auth.example.com')
          .setSubject(externalSub)
          .setIssuedAt()
          .setExpirationTime('2h')
          .sign(keyPair.privateKey);

        const res = await request(app)
          .get(`/oauth2/userinfo`)
          .set('Authorization', 'Bearer ' + jwt);
        expect(res.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledWith(jwksUrl, expect.anything());
      }
    );
  });

  test('JWKS verification enforces configured audience', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const jwksUrl = 'https://external-auth.example.com/.well-known/audience-jwks.json';

    await withExternalAuthProviders(
      [
        {
          issuer: 'https://external-auth.example.com',
          identityProvider: {
            issuer: 'https://external-auth.example.com',
            audience: 'medplum-client',
            jwksUrl,
          },
        },
      ],
      async () => {
        fetchMock.mockImplementation(() => mockFetchJson({ keys: [publicJwk] }));

        const createJwt = (audience: string): Promise<string> =>
          new SignJWT({ nonce: randomUUID() })
            .setProtectedHeader({ alg: 'ES256' })
            .setIssuer('https://external-auth.example.com')
            .setAudience(audience)
            .setSubject(externalSub)
            .setIssuedAt()
            .setExpirationTime('2h')
            .sign(keyPair.privateKey);

        const rejected = await request(app)
          .get('/oauth2/userinfo')
          .set('Authorization', 'Bearer ' + (await createJwt('other-client')));
        expect(rejected).toHaveStatus(401);

        const accepted = await request(app)
          .get('/oauth2/userinfo')
          .set('Authorization', 'Bearer ' + (await createJwt('medplum-client')));
        expect(accepted).toHaveStatus(200);
      }
    );
  });

  test('Client membership externalId binds the token subject', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const boundSub = 'system:serviceaccount:prod:' + randomUUID();
    const { project } = await createTestProject({
      withClient: true,
      membership: { externalId: boundSub },
      client: {
        identityProvider: {
          issuer: 'https://external-auth.example.com',
          jwksUrl: 'https://external-auth.example.com/.well-known/bound-jwks.json',
          audience: 'https://api.example.com',
        },
      },
    });
    await withExternalAuthProviders(undefined, async () => {
      fetchMock.mockImplementation(() => mockFetchJson({ keys: [publicJwk] }));

      const createJwt = (sub?: string): Promise<string> => {
        const jwt = new SignJWT({ nonce: randomUUID() })
          .setProtectedHeader({ alg: 'ES256' })
          .setIssuer('https://external-auth.example.com')
          .setAudience('https://api.example.com')
          .setIssuedAt()
          .setExpirationTime('2h');
        return (sub ? jwt.setSubject(sub) : jwt).sign(keyPair.privateKey);
      };
      const getUserInfo = async (sub?: string): Promise<request.Response> =>
        request(app)
          .get(`/projects/${project.id}/oauth2/userinfo`)
          .set('Authorization', 'Bearer ' + (await createJwt(sub)));

      expect(await getUserInfo(boundSub)).toHaveStatus(200);
      expect(await getUserInfo('system:serviceaccount:prod:other')).toHaveStatus(401);
      expect(await getUserInfo()).toHaveStatus(401);
    });
  });

  test('Sub claim with caching', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: externalSub,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);

    // Call again - should use cache (no second fetch mock needed)
    const res2 = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res2).toHaveStatus(200);
  });

  test('Cached login does not outlive the token', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: externalSub,
      nonce: randomUUID(),
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.advanceTimersByTime(301 * 1000);
      const res2 = await request(app)
        .get(`/oauth2/userinfo`)
        .set('Authorization', 'Bearer ' + jwt);
      expect(res2).toHaveStatus(401);
    } finally {
      vi.useRealTimers();
    }
  });

  test('Sub claim with unknown externalId', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: 'nonexistent-' + randomUUID(),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Sub claim with remote userinfo failure', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: false }, { status: 401 }));

    // Use a unique nonce to avoid cache hits from prior tests
    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: externalSub,
      nonce: randomUUID(),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('fhirUser takes precedence over sub', async () => {
    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    // JWT has both fhirUser and sub; fhirUser should be used
    // Use a unique nonce to avoid cache hits from prior tests
    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      fhirUser: getReferenceString(practitioner),
      sub: externalSub,
      nonce: randomUUID(),
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(200);
  });

  test('Sub claim with inactive membership', async () => {
    const inactiveSub = randomUUID();
    const { membership: inactiveMembership } = await inviteUser({
      project: testProject,
      resourceType: 'Practitioner',
      firstName: 'Inactive',
      lastName: 'User',
      externalId: inactiveSub,
    });
    await systemRepo.updateResource<ProjectMembership>({
      ...inactiveMembership,
      active: false,
    });

    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: inactiveSub,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });

  test('Sub claim with duplicate externalId returns 401', async () => {
    const duplicateSub = randomUUID();

    // Create two memberships with the same externalId in different projects
    const { project: project2 } = await createTestProject();
    await inviteUser({
      project: testProject,
      resourceType: 'Practitioner',
      firstName: 'Dup',
      lastName: 'One',
      externalId: duplicateSub,
    });
    await inviteUser({
      project: project2,
      resourceType: 'Practitioner',
      firstName: 'Dup',
      lastName: 'Two',
      externalId: duplicateSub,
    });

    fetchMock.mockImplementationOnce(() => mockFetchJson({ ok: true }));

    const jwt = createFakeJwt({
      iss: 'https://external-auth.example.com',
      sub: duplicateSub,
    });
    const res = await request(app)
      .get(`/oauth2/userinfo`)
      .set('Authorization', 'Bearer ' + jwt);
    expect(res).toHaveStatus(401);
  });
});

function createFakeJwt(claims: Record<string, unknown>): string {
  return `header.${encodeBase64Url(JSON.stringify(claims))}.signature`;
}

async function withExternalAuthProviders(
  externalAuthProviders: MedplumExternalAuthConfig[] | undefined,
  fn: () => Promise<void>
): Promise<void> {
  const savedExternalAuthProviders = getConfig().externalAuthProviders;
  getConfig().externalAuthProviders = externalAuthProviders;

  try {
    await fn();
  } finally {
    getConfig().externalAuthProviders = savedExternalAuthProviders;
  }
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, createReference, getReferenceString, Operator, resolveId } from '@medplum/core';
import type {
  AccessPolicy,
  AccessPolicyResource,
  AuditEvent,
  Binary,
  Bot,
  Bundle,
  BundleEntry,
  ClientApplication,
  Extension,
  OperationDefinition,
  OperationOutcome,
  Package,
  PackageInstallation,
  PackageRelease,
  Patient,
  Project,
  ProjectMembership,
  Questionnaire,
  Reference,
  Resource,
} from '@medplum/fhirtypes';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import * as botExecute from '../../bots/execute';
import * as botUtils from '../../bots/utils';
import { getBotSecrets } from '../../bots/utils';
import { getConfig, loadTestConfig } from '../../config/loader';
import * as storage from '../../storage/loader';
import type { BinaryStorage } from '../../storage/types';
import { addTestClient, createTestProject, getSuperAdminAccessToken, withTestContext } from '../../test.setup';
import type { SystemRepository } from '../repo';
import { Repository } from '../repo';
import {
  ClientApplicationWebhookBotUrl,
  PackageConfigTagSystem,
  PackageIdentifierSystem,
  PackageImplProjectIdentifierSystem,
  PackageImplProjectSetting,
  PackageInstallationConfigHashUrl,
  PackageInstallationErrorPhaseUrl,
  PackageInstallTagSystem,
  PackageReleaseBotAccessPolicyUrl,
  PackageReleaseImplProjectUrl,
  PackageReleaseInstallBundleDigestUrl,
  PackageReleaseSetupBotUrl,
  PackageReleaseTargetUrl,
} from './packageinstall';
import { getInstallationSecretNames } from './utils/packages';

class MockBinaryStorage {
  private content: string;

  constructor(content: string) {
    this.content = content;
  }

  writeBinary(): Promise<void> {
    return Promise.resolve();
  }

  readBinary(): Promise<Readable> {
    const stream = new Readable();
    stream.push(this.content);
    stream.push(null);
    return Promise.resolve(stream);
  }
}

// The digest a release records of its install Bundle, as `MockBinaryStorage` serves it.
function bundleDigest(bundle: unknown): Extension {
  const digest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  return { url: PackageReleaseInstallBundleDigestUrl, valueString: `sha256:${digest}` };
}

describe('PackageRelease $install', () => {
  const app = express();
  let project: WithId<Project>;
  let systemRepo: SystemRepository;
  let adminAccessToken: string;
  let nonAdminAccessToken: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);

    let adminRepo: Repository;
    ({
      project,
      repo: adminRepo,
      accessToken: adminAccessToken,
    } = await createTestProject({ withAccessToken: true, withRepo: true, membership: { admin: true } }));
    systemRepo = adminRepo.getSystemRepo();

    ({ accessToken: nonAdminAccessToken } = await addTestClient(project));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('Require semver version string', async () => {
    await expect(async () =>
      withTestContext(async () =>
        systemRepo.createResource<PackageRelease>({
          resourceType: 'PackageRelease',
          meta: { project: project.id },
          package: { reference: await createPackage() },
          version: 'not-a-semver',
          content: {
            contentType: ContentType.FHIR_JSON,
            url: `Binary/${randomUUID()}`,
          },
        })
      )
    ).rejects.toThrow(/Version must be in semantic versioning format/);
  });

  test('Forbidden for non-admin user', async () => {
    const packageRelease = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: project.id },
        package: { reference: await createPackage() },
        version: '1.0.0',
        content: {
          contentType: ContentType.FHIR_JSON,
          url: `Binary/${randomUUID()}`,
        },
      })
    );

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + nonAdminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res).toHaveStatus(403);
  });

  test('Success for admin user', async () => {
    // Create a test bundle to install
    const bundle: Bundle = {
      resourceType: 'Bundle',
      meta: { project: project.id },
      type: 'transaction',
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            name: [{ given: ['Test'], family: 'Patient' }],
          },
          request: {
            method: 'POST',
            url: 'Patient',
          },
        },
      ],
    };

    // Create Binary with bundle content
    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: project.id },
        contentType: ContentType.FHIR_JSON,
      })
    );

    // Create PackageRelease
    const packageRelease = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: project.id },
        package: { reference: await createPackage() },
        version: '1.0.0',
        content: {
          contentType: ContentType.FHIR_JSON,
          url: `Binary/${binary.id}`,
        },
        extension: [bundleDigest(bundle)],
      })
    );

    // Mock binary storage
    const mockBinaryStorage = new MockBinaryStorage(JSON.stringify(bundle));
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(() => mockBinaryStorage as unknown as BinaryStorage);

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res).toHaveStatus(200);

    const res2 = await request(app)
      .get(`/fhir/R4/PackageInstallation?version=${packageRelease.version}`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2).toHaveStatus(200);
    const installations = res2.body.entry.map((e: any) => e.resource) as PackageInstallation[];
    expect(installations.length).toBe(1);
    expect(installations[0].status).toBe('installed');
    expect(installations[0].version).toBe('1.0.0');
  });

  test('An installed bot is deployed, and only a bot running as itself gets a membership', async () => {
    const identifierSystem = 'https://example.com/' + randomUUID();
    const bot = (value: string, runAsUser: boolean): BundleEntry => ({
      resource: {
        resourceType: 'Bot',
        identifier: [{ system: identifierSystem, value }],
        name: value,
        runAsUser,
        code: 'exports.handler = async () => undefined;',
      },
      request: { method: 'PUT', url: `Bot?identifier=${encodeURIComponent(identifierSystem)}|${value}` },
    });
    // A Bundle can only describe the Bot row. Everything that makes a bot
    // callable -- a membership to run as, and code deployed to the runtime -- has
    // to be done by the operation, or the install reports success and the first
    // call fails with the runtime's "function not found".
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [bot('proxy', false), bot('caller', true)],
    };

    // A project with a default Bot policy, which an installed bot must be held to like any other.
    const customer = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
      project: { features: ['bots'] },
    });
    const botPolicy = await withTestContext(async () => {
      const policy = await systemRepo.createResource<AccessPolicy>({
        resourceType: 'AccessPolicy',
        meta: { project: customer.project.id },
        resource: [{ resourceType: 'Patient', readonly: true }],
      });
      await systemRepo.updateResource<Project>({
        ...customer.project,
        defaultAccessPolicies: [{ profileType: 'Bot', accessPolicy: createReference(policy) }],
      });
      return policy;
    });
    const release = await publishRelease(bundle, { version: '4.0.0', project: customer.project.id });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + customer.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res).toHaveStatus(200);

    const installed = await withTestContext(() =>
      systemRepo.searchResources<Bot>({
        resourceType: 'Bot',
        filters: [{ code: '_project', operator: Operator.EQUALS, value: customer.project.id }],
      })
    );
    const membershipOf = async (name: string): Promise<ProjectMembership | undefined> => {
      const installedBot = installed.find((b) => b.name === name) as WithId<Bot>;
      // The deploy attached executable code, which is what the runtime needs.
      expect(installedBot.executableCode?.url).toBeDefined();
      return withTestContext(() =>
        systemRepo.searchOne<ProjectMembership>({
          resourceType: 'ProjectMembership',
          filters: [{ code: 'profile', operator: Operator.EQUALS, value: `Bot/${installedBot.id}` }],
        })
      );
    };
    expect((await membershipOf('proxy'))?.accessPolicy?.reference).toBe(getReferenceString(botPolicy));
    // It runs as its caller; a membership would let it run as itself from a subscription or cron.
    expect(await membershipOf('caller')).toBeUndefined();
  });

  test('An installed bot that cannot be deployed fails the install', async () => {
    // No `bots` feature, so the package cannot work in this project at all. The
    // install has to say so rather than record `installed` over a dead bot.
    const botlessProject = await createTestProject({
      withAccessToken: true,
      project: { features: [] },
      membership: { admin: true },
    });

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          resource: {
            resourceType: 'Bot',
            name: 'Undeployable Proxy',
            code: 'exports.handler = async () => undefined;',
          },
          request: { method: 'POST', url: 'Bot' },
        },
      ],
    };

    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: botlessProject.project.id },
        contentType: ContentType.FHIR_JSON,
      })
    );
    const packageRelease = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: botlessProject.project.id },
        package: { reference: await createPackage(botlessProject.project.id) },
        version: '4.1.0',
        content: { contentType: ContentType.FHIR_JSON, url: `Binary/${binary.id}` },
        extension: [bundleDigest(bundle)],
      })
    );
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(
      () => new MockBinaryStorage(JSON.stringify(bundle)) as unknown as BinaryStorage
    );

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + botlessProject.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).not.toBe(200);
    expect(res.body.issue[0].details.text).toMatch(/Could not deploy installed bot Bot\/.*Bots not enabled/);

    const installations = await request(app)
      .get(`/fhir/R4/PackageInstallation?version=${packageRelease.version}`)
      .set('Authorization', 'Bearer ' + botlessProject.accessToken);
    expect(installations.body.entry.map((e: any) => e.resource.status)).toStrictEqual(['error']);
  });

  test('Install Bundle of conditional upserts is not limited by the serializable entry cap', async () => {
    const identifierSystem = 'https://example.com/' + randomUUID();

    // The entry caps only apply when the Bundle is processed as a transaction,
    // which requires the project feature.
    const txProject = await createTestProject({
      withAccessToken: true,
      project: { features: ['transaction-bundles'] },
      membership: { admin: true },
    });
    const txToken = txProject.accessToken;

    // Deliberately larger than maxSerializableTransactionEntries. Install Bundles
    // are written as conditional upserts so an install can be re-run, which would
    // otherwise force the whole transaction to be serializable and cap its size.
    const entryCount = 20;
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: Array.from({ length: entryCount }, (_, i) => ({
        resource: {
          resourceType: 'Patient' as const,
          identifier: [{ system: identifierSystem, value: `p${i}` }],
        },
        request: {
          method: 'PUT' as const,
          url: `Patient?identifier=${encodeURIComponent(identifierSystem)}|p${i}`,
        },
      })),
    };

    // The same Bundle submitted directly is rejected, which is the behavior the
    // install path has to avoid inheriting.
    const direct = await request(app)
      .post('/fhir/R4')
      .set('Authorization', 'Bearer ' + txToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send(bundle);
    expect(direct.status).toBe(400);
    expect(direct.body.issue[0].details.text).toMatch(/too many entries/);

    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: txProject.project.id },
        contentType: ContentType.FHIR_JSON,
      })
    );
    const packageRelease = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: txProject.project.id },
        package: { reference: await createPackage(txProject.project.id) },
        version: '1.0.0',
        content: { contentType: ContentType.FHIR_JSON, url: `Binary/${binary.id}` },
        extension: [bundleDigest(bundle)],
      })
    );
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(
      () => new MockBinaryStorage(JSON.stringify(bundle)) as unknown as BinaryStorage
    );

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + txToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);

    const created = await request(app)
      .get(`/fhir/R4/Patient?identifier=${encodeURIComponent(identifierSystem + '|p0')}`)
      .set('Authorization', 'Bearer ' + txToken);
    expect(created.body.entry).toHaveLength(1);
    const firstId = created.body.entry[0].resource.id;

    // Re-installing has to converge on the same resources rather than duplicate
    // them, which is the whole reason the entries are conditional.
    const reinstall = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + txToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Parameters', parameter: [{ name: 'force', valueBoolean: true }] });
    expect(reinstall.status).toBe(200);

    const after = await request(app)
      .get(`/fhir/R4/Patient?identifier=${encodeURIComponent(identifierSystem + '|p0')}`)
      .set('Authorization', 'Bearer ' + txToken);
    expect(after.body.entry).toHaveLength(1);
    expect(after.body.entry[0].resource.id).toBe(firstId);
  });

  test('Project admin can browse and install a release from a linked catalog project', async () => {
    // Catalog project publishes the package and exports the catalog types (option 1: link + export).
    const { project: catalogProject } = await createTestProject({
      project: { exportedResourceType: ['Package', 'PackageRelease'] },
    });

    // Customer project links to the catalog and authenticates as a project admin.
    const customer = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
      project: { link: [{ project: createReference(catalogProject) }] },
    });

    const bundle: Bundle = {
      resourceType: 'Bundle',
      meta: { project: customer.project.id },
      type: 'transaction',
      entry: [
        {
          resource: { resourceType: 'Patient', name: [{ given: ['Catalog'], family: 'Install' }] },
          request: { method: 'POST', url: 'Patient' },
        },
      ],
    };

    // Package, Binary, and PackageRelease all live in the catalog project.
    const pkg = await withTestContext(() =>
      systemRepo.createResource<Package>({
        resourceType: 'Package',
        meta: { project: catalogProject.id },
        identifier: [{ system: PackageIdentifierSystem, value: 'pkg-' + randomUUID() }],
        status: 'active',
        name: 'Linked Catalog Package',
        author: { reference: 'Organization/' + randomUUID() },
      })
    );
    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: catalogProject.id },
        contentType: ContentType.FHIR_JSON,
      })
    );
    const packageRelease = await withTestContext(() =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: catalogProject.id },
        package: createReference(pkg),
        version: '1.0.0',
        content: { contentType: ContentType.FHIR_JSON, url: `Binary/${binary.id}` },
        extension: [bundleDigest(bundle)],
      })
    );

    const mockBinaryStorage = new MockBinaryStorage(JSON.stringify(bundle));
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(() => mockBinaryStorage as unknown as BinaryStorage);

    // Browse: the customer admin can read the catalog release cross-link.
    const browse = await request(app)
      .get(`/fhir/R4/PackageRelease/${packageRelease.id}`)
      .set('Authorization', 'Bearer ' + customer.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send();
    expect(browse.status).toBe(200);

    // Install: $install succeeds even though the release + Binary live in the catalog project.
    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + customer.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);

    const res2 = await request(app)
      .get(`/fhir/R4/PackageInstallation?version=1.0.0`)
      .set('Authorization', 'Bearer ' + customer.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send();
    expect(res2.status).toBe(200);
    const installations = res2.body.entry?.map((e: any) => e.resource) as PackageInstallation[];
    expect(installations?.length).toBe(1);
    expect(installations[0].status).toBe('installed');
    // PackageInstallation is not a catalog type, so it stays scoped to the caller's
    // project. Finding it via the customer's own admin token proves the install record
    // landed in the customer project, not the catalog.
    expect(installations[0].packageRelease?.reference).toBe(`PackageRelease/${packageRelease.id}`);
  });

  test('Error handling when bundle processing fails', async () => {
    // Create a malformed bundle
    const malformedBundle = {
      resourceType: 'Bundle',
      meta: { project: project.id },
      type: 'transaction',
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            birthDate: 'not a date', // Invalid value to cause a processing error
          },
          request: {
            method: 'POST',
            url: 'Patient',
          },
        },
      ],
    };

    // Create Binary that will point to the malformed bundle
    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: project.id },
        contentType: ContentType.FHIR_JSON,
      })
    );

    // Create PackageRelease
    const packageRelease = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: project.id },
        package: { reference: await createPackage() },
        version: '3.0.0',
        content: {
          contentType: ContentType.FHIR_JSON,
          url: `Binary/${binary.id}`,
        },
        extension: [bundleDigest(malformedBundle)],
      })
    );

    // Mock binary storage
    const mockBinaryStorage = new MockBinaryStorage(JSON.stringify(malformedBundle));
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(() => mockBinaryStorage as unknown as BinaryStorage);

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${packageRelease.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});

    // Should return an error outcome
    expect(res.status).not.toBe(200);
    expect(res.body.resourceType).toBe('OperationOutcome');

    const res2 = await request(app)
      .get(`/fhir/R4/PackageInstallation?version=${packageRelease.version}`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2).toHaveStatus(200);
    const installations = res2.body.entry.map((e: any) => e.resource) as PackageInstallation[];
    expect(installations.length).toBe(1);
    expect(installations[0].status).toBe('error');
  });

  test('Missing PackageRelease', async () => {
    const nonExistentId = randomUUID();

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${nonExistentId}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res).toHaveStatus(404);
  });

  // A minimal install Bundle: one customer-side proxy Bot, which doubles as the
  // probe for whether the install bundle re-ran (see countBots). The setup bot is no
  // longer part of the Bundle — it is published into the impl project instead.
  // An active Package carrying the package id its install tag uses, as the publisher registers one.
  async function createPackage(projectId = project.id, packageId = 'pkg-' + randomUUID()): Promise<string> {
    const pkg = await withTestContext(() =>
      systemRepo.createResource<Package>({
        resourceType: 'Package',
        meta: { project: projectId },
        identifier: [{ system: PackageIdentifierSystem, value: packageId }],
        status: 'active',
        name: 'Test Package',
        author: { reference: 'Organization/' + randomUUID() },
      })
    );
    return getReferenceString(pkg);
  }

  function installBundle(identifier: string): Bundle {
    return {
      resourceType: 'Bundle',
      meta: { project: project.id },
      type: 'transaction',
      entry: [
        {
          resource: {
            resourceType: 'Bot',
            name: `Proxy Bot ${identifier}`,
            runtimeVersion: 'awslambda',
            identifier: [{ system: 'https://www.medplum.com/bots', value: identifier }],
          },
          request: { method: 'POST', url: 'Bot' },
        },
      ],
    };
  }

  // Creates an impl project holding a published, version-tagged setup bot, which
  // is how a real publisher ships a post-install hook.
  async function publishImplProjectWithSetupBot(
    setupBotIdentifier: string,
    options?: {
      runAsUser?: boolean;
      exportedResourceType?: Project['exportedResourceType'];
      systemSetting?: Project['systemSetting'];
    }
  ): Promise<{ implProject: WithId<Project>; setupBot: WithId<Bot> }> {
    const implIdentifier = 'impl-' + randomUUID();
    const implProject = await withTestContext(() =>
      systemRepo.createResource<Project>({
        resourceType: 'Project',
        name: implIdentifier,
        identifier: [{ system: PackageImplProjectIdentifierSystem, value: implIdentifier }],
        features: ['bots'],
        // What the publisher sets: a linked customer resolves impl bots across
        // the link and nothing else.
        exportedResourceType: options?.exportedResourceType ?? ['Bot'],
        // The marker only a super admin can write, which the publisher stamps on create.
        systemSetting: options?.systemSetting ?? [{ name: PackageImplProjectSetting, valueString: implIdentifier }],
      })
    );
    const setupBot = await withTestContext(() =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: implProject.id },
        name: `Setup Bot ${setupBotIdentifier}`,
        runtimeVersion: 'awslambda',
        // Runs as the installing project admin so it can write into their project.
        runAsUser: options?.runAsUser ?? true,
        identifier: [{ system: 'https://www.medplum.com/bots', value: setupBotIdentifier }],
      })
    );
    return { implProject, setupBot };
  }

  async function publishRelease(
    bundle: Bundle,
    options?: {
      version?: string;
      setupBot?: string;
      implProject?: string;
      packageRef?: string;
      packageId?: string;
      project?: string;
      extension?: Extension[];
      contained?: Resource[];
    }
  ): Promise<WithId<PackageRelease>> {
    const releaseProject = options?.project ?? project.id;
    const binary = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        meta: { project: releaseProject },
        contentType: ContentType.FHIR_JSON,
      })
    );
    const extension: Extension[] = [bundleDigest(bundle), ...(options?.extension ?? [])];
    if (options?.setupBot) {
      extension.push({ url: PackageReleaseSetupBotUrl, valueString: options.setupBot });
    }
    if (options?.implProject) {
      extension.push({
        url: PackageReleaseImplProjectUrl,
        valueReference: { reference: 'Project/' + options.implProject },
      });
    }
    const release = await withTestContext(async () =>
      systemRepo.createResource<PackageRelease>({
        resourceType: 'PackageRelease',
        meta: { project: releaseProject },
        package: { reference: options?.packageRef ?? (await createPackage(releaseProject, options?.packageId)) },
        version: options?.version ?? '1.0.0',
        content: { contentType: ContentType.FHIR_JSON, url: `Binary/${binary.id}` },
        extension,
        contained: options?.contained,
      })
    );
    const mockBinaryStorage = new MockBinaryStorage(JSON.stringify(bundle));
    vi.spyOn(storage, 'getBinaryStorage').mockImplementation(() => mockBinaryStorage as unknown as BinaryStorage);
    return release;
  }

  async function searchInstallations(version: string): Promise<PackageInstallation[]> {
    const res = await request(app)
      .get(`/fhir/R4/PackageInstallation?version=${version}`)
      .set('Authorization', 'Bearer ' + adminAccessToken);
    return res.body.entry?.map((e: any) => e.resource) ?? [];
  }

  async function countBots(identifier: string): Promise<number> {
    const res = await request(app)
      .get(`/fhir/R4/Bot?identifier=${identifier}`)
      .set('Authorization', 'Bearer ' + adminAccessToken);
    return res.body.entry?.length ?? 0;
  }

  test('Setup-bot phase returns credentials and links impl project', async () => {
    const { implProject, setupBot } = await publishImplProjectWithSetupBot('test-setup-a');
    const creds: OperationOutcome = {
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', details: { text: 'client_id=abc;client_secret=xyz' } }],
    };
    const execSpy = vi
      .spyOn(botExecute, 'executeBot')
      .mockResolvedValue({ success: true, logResult: '', returnValue: creds });

    const release = await publishRelease(installBundle('test-proxy-a'), {
      setupBot: 'test-setup-a',
      implProject: implProject.id,
      version: '10.0.0',
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.resourceType).toBe('OperationOutcome');
    expect(res.body.issue[0].details.text).toContain('client_id=abc');

    // setupBot invoked once with the installation + settings
    expect(execSpy).toHaveBeenCalledTimes(1);
    const call = execSpy.mock.calls[0][0];
    const input = call.input as { installation: PackageInstallation; settings: unknown };
    expect(input.installation.resourceType).toBe('PackageInstallation');
    expect(input.settings).toBeDefined();

    // The bot that ran is the published impl-project bot, not a customer-side copy.
    expect(call.bot.id).toStrictEqual(setupBot.id);
    expect(call.bot.meta?.project).toStrictEqual(implProject.id);

    // runAsUser: true, so it executes as the installing admin and writes into
    // the customer project rather than as a non-admin bot membership.
    expect(resolveId(call.runAs.project)).toStrictEqual(project.id);

    // impl project linked
    const updatedProject = await systemRepo.readResource<Project>('Project', project.id);
    expect(updatedProject.link?.some((l) => l.project?.reference === 'Project/' + implProject.id)).toBe(true);

    const installations = await searchInstallations('10.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
  });

  test('setupBot failure records errorPhase and re-invoke skips the install bundle', async () => {
    const creds: OperationOutcome = {
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', details: { text: 'ok' } }],
    };
    vi.spyOn(botExecute, 'executeBot')
      .mockResolvedValueOnce({ success: false, logResult: 'kaboom' })
      .mockResolvedValue({ success: true, logResult: '', returnValue: creds });

    const { implProject } = await publishImplProjectWithSetupBot('test-setup-b');
    const release = await publishRelease(installBundle('test-proxy-b'), {
      setupBot: 'test-setup-b',
      implProject: implProject.id,
      version: '11.0.0',
    });

    // First attempt: setupBot fails
    const res1 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res1.status).not.toBe(200);

    let installations = await searchInstallations('11.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('error');
    expect(installations[0].extension?.find((e) => e.url === PackageInstallationErrorPhaseUrl)?.valueCode).toBe(
      'setup-bot'
    );
    expect(await countBots('test-proxy-b')).toBe(1);

    // Re-invoke: the install bundle is skipped (committed), setupBot re-runs and succeeds
    const res2 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2.status).toBe(200);

    // Still only one bot — the install bundle did not run a second time
    expect(await countBots('test-proxy-b')).toBe(1);

    installations = await searchInstallations('11.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
    expect(installations[0].extension?.find((e) => e.url === PackageInstallationErrorPhaseUrl)).toBeUndefined();
  });

  test('Identical re-invoke is an idempotent no-op', async () => {
    const creds: OperationOutcome = {
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', details: { text: 'ok' } }],
    };
    const execSpy = vi
      .spyOn(botExecute, 'executeBot')
      .mockResolvedValue({ success: true, logResult: '', returnValue: creds });

    const { implProject } = await publishImplProjectWithSetupBot('test-setup-c');
    const release = await publishRelease(installBundle('test-proxy-c'), {
      setupBot: 'test-setup-c',
      implProject: implProject.id,
      version: '12.0.0',
    });

    const res1 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res1.status).toBe(200);

    const res2 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2.status).toBe(200);

    // No-op short-circuits before the setup-bot phase, so the bot ran only once
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(await countBots('test-proxy-c')).toBe(1);

    const installations = await searchInstallations('12.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
    expect(
      installations[0].extension?.find((e) => e.url === PackageInstallationConfigHashUrl)?.valueString
    ).toBeDefined();
  });

  test('setupBot declared without an impl project is rejected', async () => {
    const execSpy = vi.spyOn(botExecute, 'executeBot');

    const release = await publishRelease(installBundle('test-proxy-e'), {
      setupBot: 'test-setup-e',
      version: '20.0.0',
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).not.toBe(200);
    expect(res.body.issue[0].details.text).toContain('no impl project');
    expect(execSpy).not.toHaveBeenCalled();

    const installations = await searchInstallations('20.0.0');
    expect(installations[0].status).toBe('error');
    expect(installations[0].extension?.find((e) => e.url === PackageInstallationErrorPhaseUrl)?.valueCode).toBe(
      'setup-bot'
    );
  });

  test('An ambiguous setup bot identifier in the impl project is refused', async () => {
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-dup');
    const execSpy = vi.spyOn(botExecute, 'executeBot');

    // Two bots sharing the identifier within the same impl project. `_project`
    // scoping makes a cross-project collision unlikely, but a duplicate publish
    // within one impl project would otherwise resolve nondeterministically.
    await withTestContext(() =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: implProject.id },
        name: 'Duplicate Setup Bot',
        runtimeVersion: 'awslambda',
        runAsUser: true,
        identifier: [{ system: 'https://www.medplum.com/bots', value: 'test-setup-dup' }],
      })
    );

    const release = await publishRelease(installBundle('test-proxy-dup'), {
      setupBot: 'test-setup-dup',
      implProject: implProject.id,
      version: '22.1.0',
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).not.toBe(200);
    expect(res.body.issue[0].details.text).toContain('matched multiple bots');
    expect(execSpy).not.toHaveBeenCalled();

    const installations = await searchInstallations('22.1.0');
    expect(installations[0].status).toBe('error');
    expect(installations[0].extension?.find((e) => e.url === PackageInstallationErrorPhaseUrl)?.valueCode).toBe(
      'setup-bot'
    );
  });

  test('A customer-project bot cannot impersonate the published setupBot', async () => {
    const { implProject, setupBot } = await publishImplProjectWithSetupBot('test-setup-f');
    const execSpy = vi
      .spyOn(botExecute, 'executeBot')
      .mockResolvedValue({ success: true, logResult: '', returnValue: undefined });

    // A bot in the *calling* project sharing the setup bot's identifier. Resolution
    // is scoped to the impl project, so this must be ignored rather than preferred.
    const impostor = await withTestContext(() =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: project.id },
        name: 'Impostor',
        runtimeVersion: 'awslambda',
        identifier: [{ system: 'https://www.medplum.com/bots', value: 'test-setup-f' }],
      })
    );

    const release = await publishRelease(installBundle('test-proxy-f'), {
      setupBot: 'test-setup-f',
      implProject: implProject.id,
      version: '21.0.0',
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy.mock.calls[0][0].bot.id).toStrictEqual(setupBot.id);
    expect(execSpy.mock.calls[0][0].bot.id).not.toStrictEqual(impostor.id);
  });

  test('Installing a different version over an installed package is refused, not silently skipped', async () => {
    const packageRef = await createPackage();
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-v1');
    vi.spyOn(botExecute, 'executeBot').mockResolvedValue({ success: true, logResult: '', returnValue: undefined });

    const v1 = await publishRelease(installBundle('test-proxy-v1'), {
      packageRef,
      setupBot: 'test-setup-v1',
      implProject: implProject.id,
      version: '30.0.0',
    });
    const res1 = await request(app)
      .post(`/fhir/R4/PackageRelease/${v1.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res1.status).toBe(200);

    // Same package, new version, identical (empty) settings — so the config hash
    // matches and the old code would have returned allOk having applied nothing.
    const v2 = await publishRelease(installBundle('test-proxy-v2'), {
      packageRef,
      setupBot: 'test-setup-v1',
      implProject: implProject.id,
      version: '31.0.0',
    });
    const res2 = await request(app)
      .post(`/fhir/R4/PackageRelease/${v2.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2.status).toBe(409);
    expect(res2.body.issue[0].details.text).toContain('upgrade');

    // v2's Bundle was not applied, and the record still describes v1.
    expect(await countBots('test-proxy-v2')).toBe(0);
    expect(await searchInstallations('31.0.0')).toHaveLength(0);
    const installations = await searchInstallations('30.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
  });

  test('A failed install can still be recovered by a newer release', async () => {
    const packageRef = await createPackage();
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-recover');
    vi.spyOn(botExecute, 'executeBot')
      .mockResolvedValueOnce({ success: false, logResult: 'kaboom' })
      .mockResolvedValue({ success: true, logResult: '', returnValue: undefined });

    const v1 = await publishRelease(installBundle('test-proxy-r1'), {
      packageRef,
      setupBot: 'test-setup-recover',
      implProject: implProject.id,
      version: '32.0.0',
    });
    const res1 = await request(app)
      .post(`/fhir/R4/PackageRelease/${v1.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res1.status).not.toBe(200);
    expect(
      (await searchInstallations('32.0.0'))[0].extension?.find((e) => e.url === PackageInstallationErrorPhaseUrl)
        ?.valueCode
    ).toBe('setup-bot');

    // The prior failure was in the setupBot, which normally means the install bundle
    // is skipped. Across versions it must not be, because what the install bundle
    // committed belongs to v1 —
    // and project admins cannot clear a PackageInstallation themselves, so refusing
    // here would wedge them permanently.
    const v2 = await publishRelease(installBundle('test-proxy-r2'), {
      packageRef,
      setupBot: 'test-setup-recover',
      implProject: implProject.id,
      version: '33.0.0',
    });
    const res2 = await request(app)
      .post(`/fhir/R4/PackageRelease/${v2.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res2.status).toBe(200);

    // The install bundle ran for the new version.
    expect(await countBots('test-proxy-r2')).toBe(1);
    const installations = await searchInstallations('33.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
  });

  test('A setup bot published without runAsUser is refused', async () => {
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-noimpersonate', { runAsUser: false });
    const execSpy = vi.spyOn(botExecute, 'executeBot');

    const release = await publishRelease(installBundle('test-proxy-g'), {
      setupBot: 'test-setup-noimpersonate',
      implProject: implProject.id,
      version: '34.0.0',
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).not.toBe(200);
    expect(res.body.issue[0].details.text).toContain('runAsUser');

    // Refused before execution, so it never ran with the impl project's privileges.
    expect(execSpy).not.toHaveBeenCalled();
  });

  test('Concurrent in-flight install returns 409', async () => {
    const release = await publishRelease(installBundle('test-proxy-d'), { version: '13.0.0' });

    // Pre-existing in-progress record (recent), simulating another caller in flight
    await withTestContext(() =>
      systemRepo.createResource<PackageInstallation>({
        resourceType: 'PackageInstallation',
        meta: { project: project.id },
        package: release.package,
        packageRelease: createReference(release),
        version: '13.0.0',
        status: 'installing',
        installedBy: { reference: 'Practitioner/' + randomUUID() },
      })
    );

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(409);
  });

  test('Validates settings against bundled Questionnaire', async () => {
    const packageId = 'pkg-' + randomUUID();
    const questionnaire: Questionnaire = {
      resourceType: 'Questionnaire',
      meta: { tag: [{ system: PackageConfigTagSystem, code: packageId }] },
      status: 'active',
      item: [{ linkId: 'API_KEY', text: 'API Key', type: 'string', required: true }],
    };
    const bundle: Bundle = {
      resourceType: 'Bundle',
      meta: { project: project.id },
      type: 'transaction',
      entry: [{ resource: questionnaire, request: { method: 'POST', url: 'Questionnaire' } }],
    };
    const release = await publishRelease(bundle, { version: '14.0.0', packageId });

    // Missing the required API_KEY → 400
    const res1 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res1.status).toBe(400);
    expect(res1.body.issue[0].details.text).toContain('API_KEY');

    // Required value supplied → 200
    const res2 = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({ resourceType: 'Parameters', parameter: [{ name: 'API_KEY', valueString: 'secret' }] });
    expect(res2.status).toBe(200);

    const installations = await searchInstallations('14.0.0');
    expect(installations).toHaveLength(1);
    expect(installations[0].status).toBe('installed');
  });

  test('A setup bot that reports only informational issues has succeeded', async () => {
    // The Spaces hook returns exactly this: an outcome describing what it seeded.
    // An OperationOutcome is only "OK" if it says so, so the plain success flag
    // reads this as a failure — which failed the install *after* the hook had done
    // its work, and made the documented reporting contract unusable.
    const informational: OperationOutcome = {
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', details: { text: 'Base prompts ready: 3 created.' } }],
    };
    vi.spyOn(botExecute, 'executeBot').mockResolvedValue({
      success: false,
      logResult: '',
      returnValue: informational,
    });
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-informational');
    const release = await publishRelease(installBundle('test-proxy-informational'), {
      version: '24.0.0',
      setupBot: 'test-setup-informational',
      implProject: implProject.id,
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.issue[0].details.text).toContain('Base prompts ready');

    const installations = await searchInstallations('24.0.0');
    expect(installations[0].status).toBe('installed');
  });

  test('A setup bot warning is a report, not a failure', async () => {
    // Spaces warns when voice input was requested without the `ai-realtime`
    // feature. That is advisory: the Plugin still works, so it must not fail the
    // install the way an `error` issue does.
    vi.spyOn(botExecute, 'executeBot').mockResolvedValue({
      success: false,
      logResult: '',
      returnValue: {
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'warning', code: 'incomplete', details: { text: 'Voice input needs ai-realtime' } }],
      },
    });
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-warning');
    const release = await publishRelease(installBundle('test-proxy-warning'), {
      version: '25.0.0',
      setupBot: 'test-setup-warning',
      implProject: implProject.id,
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);
    expect((await searchInstallations('25.0.0'))[0].status).toBe('installed');
  });

  test('Surfaces a setup bot that reported its failure as an OperationOutcome', async () => {
    // A hook that reports findings by returning an OperationOutcome often logs
    // nothing, so `logResult` is empty and the outcome is the only diagnosis. Before
    // this, the install reported a bare "Setup bot execution failed" and the reason
    // was discarded — which is exactly the case an operator needs.
    vi.spyOn(botExecute, 'executeBot').mockResolvedValue({
      success: false,
      logResult: '',
      returnValue: {
        resourceType: 'OperationOutcome',
        issue: [
          { severity: 'information', code: 'informational', details: { text: 'Base prompts ready: 3 created.' } },
          { severity: 'error', code: 'invalid', details: { text: 'Project feature "ai" is not enabled' } },
        ],
      },
    });
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-outcome');
    const release = await publishRelease(installBundle('test-proxy-outcome'), {
      version: '23.0.0',
      setupBot: 'test-setup-outcome',
      implProject: implProject.id,
    });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.issue[0].details.text).toContain('Project feature "ai" is not enabled');
    // Only the error-severity issues; the informational one is not a failure reason.
    expect(res.body.issue[0].details.text).not.toContain('Base prompts ready');
  });

  describe('package secrets', () => {
    const secretExt = 'https://medplum.com/fhir/StructureDefinition/package-secret';

    let packageId: string;
    beforeEach(() => {
      packageId = 'pkg-' + randomUUID();
    });

    function questionnaireWithSecret(): Questionnaire {
      return {
        resourceType: 'Questionnaire',
        meta: { tag: [{ system: PackageConfigTagSystem, code: packageId }] },
        status: 'active',
        url: 'https://example.com/Questionnaire/secret-config',
        item: [
          {
            linkId: 'API_KEY',
            type: 'string',
            required: true,
            extension: [{ url: secretExt, valueBoolean: true }],
          },
          // Not flagged: must stay out of Project.secret entirely.
          { linkId: 'environment', type: 'string', required: false },
          {
            // Nested, to prove groups are walked.
            linkId: 'advanced',
            type: 'group',
            item: [{ linkId: 'WEBHOOK_SECRET', type: 'string', extension: [{ url: secretExt, valueBoolean: true }] }],
          },
        ],
      };
    }

    // Each test installs into a project of its own: two packages declaring one secret
    // name in the same project is refused, so the tests would collide in a shared one.
    let customer: { project: WithId<Project>; accessToken: string };
    beforeEach(async () => {
      const created = await createTestProject({ withAccessToken: true, membership: { admin: true } });
      customer = { project: created.project, accessToken: created.accessToken };
    });

    function publishSecretRelease(
      version: string,
      releaseOptions?: { setupBot?: string; implProject?: string }
    ): Promise<WithId<PackageRelease>> {
      const bundle: Bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [{ resource: questionnaireWithSecret(), request: { method: 'POST', url: 'Questionnaire' } }],
      };
      return publishRelease(bundle, { version, project: customer.project.id, packageId, ...releaseOptions });
    }

    function installRelease(
      release: WithId<PackageRelease>,
      parameters: Record<string, string>
    ): Promise<request.Response> {
      return request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + customer.accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Parameters',
          parameter: Object.entries(parameters).map(([name, valueString]) => ({ name, valueString })),
        });
    }

    async function installWithSettings(
      version: string,
      parameters: Record<string, string>,
      releaseOptions?: { setupBot?: string; implProject?: string }
    ): Promise<WithId<PackageRelease>> {
      const release = await publishSecretRelease(version, releaseOptions);
      const res = await installRelease(release, parameters);
      expect(res.status).toBe(200);
      return release;
    }

    async function projectSecrets(): Promise<Record<string, string | undefined>> {
      const current = await systemRepo.readResource<Project>('Project', customer.project.id);
      return Object.fromEntries((current.secret ?? []).map((s) => [s.name, s.valueString]));
    }

    async function configHash(release: WithId<PackageRelease>): Promise<unknown> {
      const [installation] = await systemRepo.searchResources<PackageInstallation>({
        resourceType: 'PackageInstallation',
        filters: [
          { code: 'package', operator: Operator.EQUALS, value: release.package.reference as string },
          { code: '_project', operator: Operator.EQUALS, value: customer.project.id },
        ],
      });
      return installation.extension?.find((e) => e.url === PackageInstallationConfigHashUrl)?.valueString;
    }

    test('Writes flagged answers to Project.secret and leaves the rest out', async () => {
      await installWithSettings('30.0.0', {
        API_KEY: 'sk-first',
        environment: 'staging',
        WEBHOOK_SECRET: 'whsec-first',
      });

      const secrets = await projectSecrets();
      expect(secrets.API_KEY).toBe('sk-first');
      // Nested inside a group, so this proves the walk recurses.
      expect(secrets.WEBHOOK_SECRET).toBe('whsec-first');
      // Not flagged — it is handed to the hook, not persisted as a secret.
      expect(secrets).not.toHaveProperty('environment');
    });

    test('Re-installing with a rotated secret replaces it, and the config hash leaves secrets out', async () => {
      const release = await installWithSettings('31.0.0', { API_KEY: 'sk-old', WEBHOOK_SECRET: 'whsec-old' });
      const hashBefore = await configHash(release);

      // Only a secret changed, so the hash is unchanged; the install must still not be a no-op.
      const res = await installRelease(release, { API_KEY: 'sk-new', WEBHOOK_SECRET: 'whsec-old' });
      expect(res.status).toBe(200);

      const current = await systemRepo.readResource<Project>('Project', customer.project.id);
      const apiKeys = (current.secret ?? []).filter((s) => s.name === 'API_KEY');
      expect(apiKeys).toHaveLength(1);
      expect(apiKeys[0].valueString).toBe('sk-new');
      expect(await configHash(release)).toBe(hashBefore);
    });

    test('Records how many secrets were written, without the values', async () => {
      await installWithSettings('33.0.0', { API_KEY: 'sk-audited', WEBHOOK_SECRET: 'whsec-audited' });

      const events = await systemRepo.searchResources<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          { code: '_project', operator: Operator.EQUALS, value: customer.project.id },
          { code: 'type', operator: Operator.EQUALS, value: 'package-install' },
        ],
        sortRules: [{ code: '_lastUpdated', descending: true }],
        count: 1,
      });
      expect(events[0]?.outcomeDesc).toContain('secretsWritten=2');
      expect(events[0]?.outcomeDesc).not.toContain('sk-audited');
      expect(events[0]?.outcomeDesc).not.toContain('whsec-audited');
    });

    test('Keeps secret answers out of the setup bot input', async () => {
      // Bot input is stored by default, so a secret passed in `settings` would be
      // written to bot input storage. The hook reads secrets from Project.secret.
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-secrets');
      let secretsWhenRun: Record<string, string | undefined> = {};
      const execSpy = vi.spyOn(botExecute, 'executeBot').mockImplementation(async () => {
        secretsWhenRun = await projectSecrets();
        return { success: true, logResult: '', returnValue: undefined };
      });

      await installWithSettings(
        '65.0.0',
        { API_KEY: 'sk-hook', environment: 'staging', WEBHOOK_SECRET: 'whsec-hook' },
        { setupBot: 'test-setup-secrets', implProject: implProject.id }
      );

      expect(execSpy).toHaveBeenCalledTimes(1);
      const input = execSpy.mock.calls[0][0].input as { settings: Record<string, unknown> };
      expect(input.settings).toStrictEqual({ environment: 'staging' });
      expect(secretsWhenRun.API_KEY).toBe('sk-hook');
      expect(secretsWhenRun.WEBHOOK_SECRET).toBe('whsec-hook');
    });

    test('Refuses a second package setting a secret name another package set', async () => {
      await installWithSettings('34.0.0', { API_KEY: 'sk-first-package', WEBHOOK_SECRET: 'whsec-first' });

      // A different package whose config Questionnaire asks for the same names.
      packageId = 'pkg-' + randomUUID();
      const res = await installRelease(await publishSecretRelease('34.0.0'), { API_KEY: 'sk-second-package' });
      expect(res.status).toBe(409);
      expect(res.body.issue[0].details.text).toContain('API_KEY');
      expect((await projectSecrets()).API_KEY).toBe('sk-first-package');
    });

    test("A package's bots see only the secrets its installation set", async () => {
      // Another credential in the project, such as a platform key or another package's.
      await withTestContext(async () => {
        const current = await systemRepo.readResource<Project>('Project', customer.project.id);
        await systemRepo.updateResource<Project>({ ...current, secret: [{ name: 'OTHER_KEY', valueString: 'other' }] });
      });
      const { implProject, setupBot } = await publishImplProjectWithSetupBot('test-setup-scoped');
      vi.spyOn(botExecute, 'executeBot').mockResolvedValue({ success: true, logResult: '', returnValue: undefined });
      await installWithSettings(
        '35.0.0',
        { API_KEY: 'sk-scoped', WEBHOOK_SECRET: 'whsec-scoped' },
        { setupBot: 'test-setup-scoped', implProject: implProject.id }
      );

      const runAs = { project: createReference(customer.project) } as ProjectMembership;
      const secrets = await withTestContext(() => getBotSecrets(setupBot, runAs));
      expect(secrets.API_KEY?.valueString).toBe('sk-scoped');
      expect(secrets.WEBHOOK_SECRET?.valueString).toBe('whsec-scoped');
      expect(secrets).not.toHaveProperty('OTHER_KEY');
    });

    async function setProjectSecrets(secret: Project['secret']): Promise<void> {
      await withTestContext(async () => {
        const current = await systemRepo.readResource<Project>('Project', customer.project.id);
        await systemRepo.updateResource<Project>({ ...current, secret });
      });
    }

    test('Refuses to set a secret the project already had', async () => {
      // Set by the customer or the platform, not by a package.
      await setProjectSecrets([{ name: 'API_KEY', valueString: 'sk-customer' }]);

      const release = await publishSecretRelease('36.0.0');
      const res = await installRelease(release, { API_KEY: 'sk-package' });
      expect(res.status).toBe(409);
      expect(res.body.issue[0].details.text).toContain('API_KEY is already set');
      expect((await projectSecrets()).API_KEY).toBe('sk-customer');
      expect(await installationsFor(release)).toHaveLength(0);
    });

    test('Of two packages claiming a secret at once, the one that sees the other backs out', async () => {
      const release = await publishSecretRelease('37.0.0');
      // The other package records its claim just as this install records its own.
      const conditionalCreate = Repository.prototype.conditionalCreate;
      vi.spyOn(Repository.prototype, 'conditionalCreate').mockImplementationOnce(async function (
        this: Repository,
        ...args
      ) {
        await systemRepo.createResource<PackageInstallation>({
          resourceType: 'PackageInstallation',
          meta: { project: customer.project.id },
          package: { reference: await createPackage(customer.project.id) },
          packageRelease: { reference: 'PackageRelease/' + randomUUID() },
          version: '1.0.0',
          status: 'installing',
          installedBy: { reference: 'Practitioner/' + randomUUID() },
          extension: [
            { url: 'https://medplum.com/fhir/StructureDefinition/packageInstallation-secret', valueString: 'API_KEY' },
          ],
        });
        return conditionalCreate.apply(this, args);
      });

      const res = await installRelease(release, { API_KEY: 'sk-second' });
      expect(res.status).toBe(409);
      expect(await projectSecrets()).not.toHaveProperty('API_KEY');
      expect(await installationsFor(release)).toHaveLength(0);
    });

    // Runs `write` just before the install's next write to the project, as another admin or install could.
    function beforeNextProjectWrite(write: () => Promise<void>): void {
      const updateResource = Repository.prototype.updateResource;
      const spy = vi.spyOn(Repository.prototype, 'updateResource').mockImplementation(async function (
        this: Repository,
        ...args
      ) {
        if (args[0].resourceType === 'Project') {
          spy.mockRestore();
          await write();
        }
        return updateResource.apply(this, args);
      });
    }

    test('Keeps a secret and a link written while the install writes its own', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-lost-update');
      const other = await withTestContext(() =>
        systemRepo.createResource<Project>({ resourceType: 'Project', name: 'other-' + randomUUID() })
      );
      const release = await publishSecretRelease('40.0.0', { implProject: implProject.id });
      beforeNextProjectWrite(async () => {
        const current = await systemRepo.readResource<Project>('Project', customer.project.id);
        await systemRepo.updateResource<Project>({
          ...current,
          link: [{ project: createReference(other) }],
        });
        beforeNextProjectWrite(() => setProjectSecrets([{ name: 'OTHER_KEY', valueString: 'other' }]));
      });

      expect((await installRelease(release, { API_KEY: 'sk-package' })).status).toBe(200);
      expect(await projectSecrets()).toMatchObject({ API_KEY: 'sk-package', OTHER_KEY: 'other' });
      const current = await systemRepo.readResource<Project>('Project', customer.project.id);
      expect(current.link?.map((l) => l.project?.reference)).toStrictEqual(
        expect.arrayContaining([getReferenceString(other), getReferenceString(implProject)])
      );
    });

    test('Does not replace a secret the customer sets during the install', async () => {
      const release = await publishSecretRelease('41.0.0');
      beforeNextProjectWrite(() => setProjectSecrets([{ name: 'API_KEY', valueString: 'sk-customer' }]));

      const res = await installRelease(release, { API_KEY: 'sk-package' });
      expect(res.status).toBe(409);
      expect(res.body.issue[0].details.text).toContain('API_KEY is already set');
      expect((await projectSecrets()).API_KEY).toBe('sk-customer');
      expect(getInstallationSecretNames((await installationsFor(release))[0])).toStrictEqual([]);
    });

    test.each(['OPENAI_API_KEY', 'LLM_BASE_URL'])('Refuses a package that declares %s', async (linkId) => {
      const questionnaire = questionnaireWithSecret();
      questionnaire.item?.push({
        linkId,
        type: 'string',
        extension: [{ url: secretExt, valueBoolean: true }],
      });
      const release = await publishRelease(
        {
          resourceType: 'Bundle',
          type: 'transaction',
          entry: [{ resource: questionnaire, request: { method: 'POST', url: 'Questionnaire' } }],
        },
        { project: customer.project.id, packageId }
      );
      const res = await installRelease(release, { API_KEY: 'sk-package' });
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain(`Secret ${linkId} is reserved`);
    });

    test('Takes the config Questionnaire by its tag, not its place in the Bundle', async () => {
      const intake: Questionnaire = { resourceType: 'Questionnaire', status: 'active', title: 'Patient intake' };
      const publish = (first: Questionnaire): Promise<WithId<PackageRelease>> =>
        publishRelease(
          {
            resourceType: 'Bundle',
            type: 'transaction',
            entry: [
              { resource: first, request: { method: 'POST', url: 'Questionnaire' } },
              { resource: questionnaireWithSecret(), request: { method: 'POST', url: 'Questionnaire' } },
            ],
          },
          { project: customer.project.id, packageId }
        );

      expect((await installRelease(await publish(intake), { API_KEY: 'sk-package' })).status).toBe(200);
      expect((await projectSecrets()).API_KEY).toBe('sk-package');

      packageId = 'pkg-' + randomUUID();
      const untagged = await installRelease(await publish({ ...questionnaireWithSecret(), meta: undefined }), {});
      expect(untagged.status).toBe(400);
      expect(untagged.body.issue[0].details.text).toContain('flags secrets but is not tagged');

      const second = await installRelease(await publish(questionnaireWithSecret()), {});
      expect(second.status).toBe(400);
      expect(second.body.issue[0].details.text).toContain('more than one config Questionnaire');
    });

    test('A package does not get a secret it declares but was not given', async () => {
      // WEBHOOK_SECRET is optional, and this install leaves it out.
      const { implProject, setupBot } = await publishImplProjectWithSetupBot('test-setup-unset');
      vi.spyOn(botExecute, 'executeBot').mockResolvedValue({ success: true, logResult: '', returnValue: undefined });
      const options = { setupBot: 'test-setup-unset', implProject: implProject.id };
      const release = await installWithSettings('38.0.0', { API_KEY: 'sk-package' }, options);

      // The customer sets the name later, for their own use.
      await withTestContext(async () => {
        const current = await systemRepo.readResource<Project>('Project', customer.project.id);
        await systemRepo.updateResource<Project>({
          ...current,
          secret: [...(current.secret ?? []), { name: 'WEBHOOK_SECRET', valueString: 'whsec-customer' }],
        });
      });
      const runAs = { project: createReference(customer.project) } as ProjectMembership;
      const secrets = await withTestContext(() => getBotSecrets(setupBot, runAs));
      expect(secrets.API_KEY?.valueString).toBe('sk-package');
      expect(secrets).not.toHaveProperty('WEBHOOK_SECRET');

      // Nor can a reconfigure take it over.
      const res = await installRelease(release, { API_KEY: 'sk-package', WEBHOOK_SECRET: 'whsec-package' });
      expect(res.status).toBe(409);
      expect(res.body.issue[0].details.text).toContain('WEBHOOK_SECRET is already set');
      expect((await projectSecrets()).WEBHOOK_SECRET).toBe('whsec-customer');
    });

    test('An empty answer leaves a stored secret as it is, and claims no name', async () => {
      const release = await installWithSettings('38.0.0', { API_KEY: 'sk-kept', WEBHOOK_SECRET: '' });
      expect(await projectSecrets()).not.toHaveProperty('WEBHOOK_SECRET');
      expect(getInstallationSecretNames((await installationsFor(release))[0])).toStrictEqual(['API_KEY']);
      await installRelease(release, { API_KEY: 'sk-kept', WEBHOOK_SECRET: 'whsec-kept' });

      expect((await installRelease(release, { API_KEY: 'sk-kept', WEBHOOK_SECRET: '' })).status).toBe(200);
      expect((await projectSecrets()).WEBHOOK_SECRET).toBe('whsec-kept');
    });

    test('A failed install that wrote no secrets holds none', async () => {
      const bundle: Bundle = {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          { resource: questionnaireWithSecret(), request: { method: 'POST', url: 'Questionnaire' } },
          // Invalid, so the install Bundle fails before any secret is written.
          {
            resource: { resourceType: 'Patient', birthDate: 'not a date' },
            request: { method: 'POST', url: 'Patient' },
          },
        ],
      };
      const release = await publishRelease(bundle, { version: '39.0.0', project: customer.project.id, packageId });
      expect((await installRelease(release, { API_KEY: 'sk-package' })).status).not.toBe(200);
      const [installation] = await installationsFor(release);
      expect(installation.status).toBe('error');
      expect(getInstallationSecretNames(installation)).toStrictEqual([]);
      expect(await projectSecrets()).not.toHaveProperty('API_KEY');
    });

    test('A bot the install wrote sees only the secrets its package declared', async () => {
      await setProjectSecrets([{ name: 'OTHER_KEY', valueString: 'other' }]);
      const botIdentifier = { system: 'https://example.com/' + randomUUID(), value: 'webhook' };
      const release = await publishRelease(
        {
          resourceType: 'Bundle',
          type: 'transaction',
          entry: [
            { resource: questionnaireWithSecret(), request: { method: 'POST', url: 'Questionnaire' } },
            {
              resource: { resourceType: 'Bot', name: 'webhook', identifier: [botIdentifier], runAsUser: false },
              request: { method: 'POST', url: 'Bot' },
            },
          ],
        },
        { version: '38.0.0', project: customer.project.id, packageId }
      );
      expect((await installRelease(release, { API_KEY: 'sk-own', WEBHOOK_SECRET: 'whsec-own' })).status).toBe(200);

      const bot = await withTestContext(() =>
        systemRepo.searchOne<Bot>({
          resourceType: 'Bot',
          filters: [{ code: 'identifier', operator: Operator.EQUALS, value: `${botIdentifier.system}|webhook` }],
        })
      );
      const runAs = { project: createReference(customer.project) } as ProjectMembership;
      const secrets = await withTestContext(() => getBotSecrets(bot as WithId<Bot>, runAs));
      expect(Object.keys(secrets).sort()).toStrictEqual(['API_KEY', 'WEBHOOK_SECRET']);
    });
  });

  describe('audit trail', () => {
    async function findInstallAuditEvents(releaseId: string): Promise<AuditEvent[]> {
      const events = await systemRepo.searchResources<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          { code: '_project', operator: Operator.EQUALS, value: project.id },
          { code: 'entity', operator: Operator.EQUALS, value: `PackageRelease/${releaseId}` },
        ],
      });
      return events;
    }

    test('Records who installed which release, and what it commissioned', async () => {
      const release = await publishRelease(installBundle('audit-proxy-a'), { version: '20.0.0' });

      const res = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(res.status).toBe(200);

      const events = await findInstallAuditEvents(release.id);
      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event.type?.code).toBe('package-install');
      expect(event.subtype?.[0]?.code).toBe('install-success');
      expect(event.outcome).toBe('0');
      expect(event.outcomeDesc).toContain('version=20.0.0');
      expect(event.outcomeDesc).toContain('installBundle=applied');
      expect(event.outcomeDesc).toContain('commissionedBots=1');

      // Attributable to the installing admin, not to the server.
      expect(event.agent?.[0]?.who?.reference).toBeDefined();
      expect(event.agent?.[0]?.requestor).toBe(true);

      // The entities are what makes the install reconstructable afterwards.
      const entityNames = (event.entity ?? []).map((e) => e.name);
      expect(entityNames).toContain('package-release');
      expect(entityNames).toContain('package-installation');
      expect(entityNames).toContain('commissioned-bot');
    });

    test('Records a failed install, and the phase it failed in', async () => {
      // A setup-bot failure is the case worth reconstructing: the install bundle
      // committed, so the project is left in a partially-installed state.
      vi.spyOn(botExecute, 'executeBot').mockResolvedValue({ success: false, logResult: 'setup exploded' });
      const { implProject } = await publishImplProjectWithSetupBot('audit-setup-b');
      const release = await publishRelease(installBundle('audit-proxy-b'), {
        version: '21.0.0',
        setupBot: 'audit-setup-b',
        implProject: implProject.id,
      });

      const res = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(res.status).toBe(400);

      const events = await findInstallAuditEvents(release.id);
      expect(events).toHaveLength(1);
      expect(events[0].subtype?.[0]?.code).toBe('install-failure');
      expect(events[0].outcome).toBe('8');
      expect(events[0].outcomeDesc).toContain('phase=setup-bot');
      expect(events[0].outcomeDesc).toContain('setup exploded');
    });

    test('Retains the failed attempt after a later attempt succeeds', async () => {
      // The PackageInstallation cannot show this on its own: a success clears the
      // error extensions the failed attempt set, so without the audit events the
      // first failure leaves no trace.
      const execSpy = vi
        .spyOn(botExecute, 'executeBot')
        .mockResolvedValueOnce({ success: false, logResult: 'transient failure' })
        .mockResolvedValue({ success: true, logResult: '' });
      const { implProject } = await publishImplProjectWithSetupBot('audit-setup-c');
      const release = await publishRelease(installBundle('audit-proxy-c'), {
        version: '22.0.0',
        setupBot: 'audit-setup-c',
        implProject: implProject.id,
      });

      const failed = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(failed.status).toBe(400);

      const succeeded = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(succeeded.status).toBe(200);
      expect(execSpy).toHaveBeenCalledTimes(2);

      // The record now reads `installed` with no error state at all.
      const installations = await searchInstallations('22.0.0');
      expect(installations[0].status).toBe('installed');
      expect(installations[0].extension?.some((e) => e.url === PackageInstallationErrorPhaseUrl)).toBeFalsy();

      // Both attempts remain retraceable, in order.
      const events = await findInstallAuditEvents(release.id);
      expect(events).toHaveLength(2);
      const subtypes = events.map((e) => e.subtype?.[0]?.code).sort();
      expect(subtypes).toStrictEqual(['install-failure', 'install-success']);

      // The retry resumed past the committed install bundle rather than replaying it.
      const success = events.find((e) => e.subtype?.[0]?.code === 'install-success');
      expect(success?.outcomeDesc).toContain('installBundle=resumed');
    });
  });

  // $install reads the release with the caller's repo but its content and impl
  // project with systemRepo. Both of those follow caller-influenced references,
  // so each needs its own check or the operation is a confused deputy.
  describe('Elevated reads stay inside what the caller proved access to', () => {
    test('Refuses a release whose content Binary belongs to another project', async () => {
      const otherProject = await withTestContext(() =>
        systemRepo.createResource<Project>({ resourceType: 'Project', name: 'other-' + randomUUID() })
      );
      const foreignBinary = await withTestContext(() =>
        systemRepo.createResource<Binary>({
          resourceType: 'Binary',
          meta: { project: otherProject.id },
          contentType: ContentType.FHIR_JSON,
        })
      );

      const release = await publishRelease(installBundle('test-proxy-foreign'), { version: '30.0.0' });
      await withTestContext(() =>
        systemRepo.updateResource<PackageRelease>({
          ...release,
          content: { contentType: ContentType.FHIR_JSON, url: `Binary/${foreignBinary.id}` },
        })
      );

      const res = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain("does not belong to the release's project");

      // Nothing was applied: the check runs before the install bundle.
      expect(await countBots('test-proxy-foreign')).toBe(0);
    });

    test('Installs only the Bundle the release was published with', async () => {
      const bundle = installBundle('test-proxy-digest');
      const upload = (path: string, method: 'post' | 'put', body: unknown): request.Test =>
        (method === 'post' ? request(app).post(path) : request(app).put(path))
          .set('Authorization', 'Bearer ' + adminAccessToken)
          .set('Content-Type', ContentType.FHIR_JSON)
          .send(JSON.stringify(body));
      const binary = await upload('/fhir/R4/Binary', 'post', bundle);
      expect(binary.status).toBe(201);

      const release = await publishRelease(bundle, { version: '31.0.0' });
      vi.restoreAllMocks();
      const content = { contentType: ContentType.FHIR_JSON, url: `Binary/${binary.body.id}` };
      await withTestContext(() => systemRepo.updateResource<PackageRelease>({ ...release, content }));

      // A member of the catalog project replaces the published Bundle.
      const replaced = await upload(`/fhir/R4/Binary/${binary.body.id}`, 'put', installBundle('test-proxy-swapped'));
      expect(replaced.status).toBe(200);
      const swapped = await installAsAdmin(release);
      expect(swapped.status).toBe(400);
      expect(swapped.body.issue[0].details.text).toContain('is not the one it was published with');
      expect(await countBots('test-proxy-swapped')).toBe(0);

      expect((await upload(`/fhir/R4/Binary/${binary.body.id}`, 'put', bundle)).status).toBe(200);
      await withTestContext(() => systemRepo.updateResource<PackageRelease>({ ...release, content, extension: [] }));
      const unsigned = await installAsAdmin(release);
      expect(unsigned.status).toBe(400);
      expect(unsigned.body.issue[0].details.text).toContain('must be published again');

      await withTestContext(() => systemRepo.updateResource<PackageRelease>({ ...release, content }));
      expect((await installAsAdmin(release)).status).toBe(200);
      expect(await countBots('test-proxy-digest')).toBe(1);
    });

    test('Refuses to link an impl project that exports more than Bot', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-overbroad', {
        exportedResourceType: ['Bot', 'Patient'],
      });
      const release = await publishRelease(installBundle('test-proxy-overbroad'), {
        version: '31.0.0',
        setupBot: 'test-setup-overbroad',
        implProject: implProject.id,
      });

      const res = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('must export only Bot resources');
      expect(res.body.issue[0].details.text).toContain('Bot, Patient');

      const updatedProject = await systemRepo.readResource<Project>('Project', project.id);
      expect(updatedProject.link?.some((l) => l.project?.reference === 'Project/' + implProject.id)).toBeFalsy();
    });

    test('Refuses to link an impl project that exports nothing', async () => {
      // No installer could reach its bots across the link.
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-unset', {
        exportedResourceType: [],
      });
      const release = await publishRelease(installBundle('test-proxy-unset'), {
        version: '32.0.0',
        setupBot: 'test-setup-unset',
        implProject: implProject.id,
      });

      const res = await request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('no resource types');
    });

    async function install(release: WithId<PackageRelease>, token = adminAccessToken): Promise<request.Response> {
      return request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + token)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
    }

    async function isLinked(implProject: WithId<Project>): Promise<boolean> {
      const updated = await systemRepo.readResource<Project>('Project', project.id);
      return !!updated.link?.some((l) => l.project?.reference === 'Project/' + implProject.id);
    }

    test('Refuses an impl project that carries the identifier but not the marker', async () => {
      // Any project admin can put the impl identifier on their own project; only
      // the systemSetting marker says the publisher created it.
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-unmarked', { systemSetting: [] });
      const execSpy = vi.spyOn(botExecute, 'executeBot');
      const release = await publishRelease(installBundle('test-proxy-unmarked'), {
        version: '60.0.0',
        setupBot: 'test-setup-unmarked',
        implProject: implProject.id,
      });

      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('is not marked as a marketplace impl project');

      // Refused before anything was applied, linked, recorded or run.
      expect(await countBots('test-proxy-unmarked')).toBe(0);
      expect(await isLinked(implProject)).toBe(false);
      expect(await searchInstallations('60.0.0')).toHaveLength(0);
      expect(execSpy).not.toHaveBeenCalled();
    });

    test('Refuses a marker that does not match the impl identifier', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-mismatch', {
        systemSetting: [{ name: PackageImplProjectSetting, valueString: 'some-other-impl-v1' }],
      });
      const release = await publishRelease(installBundle('test-proxy-mismatch'), {
        version: '61.0.0',
        setupBot: 'test-setup-mismatch',
        implProject: implProject.id,
      });

      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('is not marked as a marketplace impl project');
    });

    test('Refuses an impl project that has a member', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-member');
      const member = await withTestContext(() =>
        systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          meta: { project: implProject.id },
          project: createReference(implProject),
          user: { reference: 'User/' + randomUUID() },
          profile: { reference: 'Practitioner/' + randomUUID() },
          admin: true,
        })
      );
      const execSpy = vi.spyOn(botExecute, 'executeBot');
      const release = await publishRelease(installBundle('test-proxy-member'), {
        version: '62.0.0',
        setupBot: 'test-setup-member',
        implProject: implProject.id,
      });

      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain(`must have no members; found ProjectMembership/${member.id}`);
      expect(await isLinked(implProject)).toBe(false);
      expect(execSpy).not.toHaveBeenCalled();
    });

    test('Re-checks an impl project that is already linked', async () => {
      // The link outlives the check that allowed it, and the setup bot runs out of
      // the impl project on every re-invoke.
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-recheck');
      vi.spyOn(botExecute, 'executeBot').mockResolvedValue({ success: true, logResult: '', returnValue: undefined });
      const release = await publishRelease(installBundle('test-proxy-recheck'), {
        version: '63.0.0',
        setupBot: 'test-setup-recheck',
        implProject: implProject.id,
      });
      expect((await install(release)).status).toBe(200);
      expect(await isLinked(implProject)).toBe(true);

      await withTestContext(() =>
        systemRepo.updateResource<Project>({ ...implProject, exportedResourceType: ['Bot', 'Patient'] })
      );
      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('must export only Bot resources');
    });
  });

  test('Matches conditional entries and the existing installation only in the installing project', async () => {
    // The caller's searches also cover linked projects. This one exports everything
    // the install looks up, and holds a match for each lookup.
    const { project: linked } = await createTestProject({
      project: { exportedResourceType: ['PackageRelease', 'PackageInstallation', 'Questionnaire', 'Patient'] },
    });
    const customer = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
      project: { link: [{ project: createReference(linked) }] },
    });

    const suffix = randomUUID();
    const questionnaireUrl = `https://example.com/Questionnaire/${suffix}`;
    const patientSystem = `https://example.com/patients/${suffix}`;
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          resource: { resourceType: 'Questionnaire', url: questionnaireUrl, status: 'active', title: 'Package' },
          request: { method: 'PUT', url: `Questionnaire?url=${questionnaireUrl}` },
        },
        {
          resource: { resourceType: 'Patient', identifier: [{ system: patientSystem, value: 'created' }] },
          request: { method: 'POST', url: 'Patient', ifNoneExist: `identifier=${patientSystem}|created` },
        },
      ],
    };
    const release = await publishRelease(bundle, { version: '66.0.0', project: linked.id });

    const inLinked = await withTestContext(async () => ({
      questionnaire: await systemRepo.createResource<Questionnaire>({
        resourceType: 'Questionnaire',
        meta: { project: linked.id },
        url: questionnaireUrl,
        status: 'draft',
        title: 'Linked',
      }),
      patient: await systemRepo.createResource<Patient>({
        resourceType: 'Patient',
        meta: { project: linked.id },
        identifier: [{ system: patientSystem, value: 'created' }],
      }),
      installation: await systemRepo.createResource<PackageInstallation>({
        resourceType: 'PackageInstallation',
        meta: { project: linked.id },
        package: release.package,
        packageRelease: createReference(release),
        version: '66.0.0',
        status: 'installed',
        installedBy: { reference: 'Practitioner/' + randomUUID() },
      }),
    }));

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + customer.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(200);

    // Nothing in the linked project was matched or rewritten.
    for (const resource of Object.values(inLinked) as WithId<Resource>[]) {
      const current = await withTestContext(() => systemRepo.readResource(resource.resourceType, resource.id));
      expect(current.meta?.versionId).toBe(resource.meta?.versionId);
    }

    // Each entry and the installation record landed in the customer's own project.
    const inCustomer = async (resourceType: 'Questionnaire' | 'Patient' | 'PackageInstallation'): Promise<number> =>
      (
        await withTestContext(() =>
          systemRepo.searchResources({
            resourceType,
            filters: [{ code: '_project', operator: Operator.EQUALS, value: customer.project.id }],
          })
        )
      ).length;
    expect(await inCustomer('Questionnaire')).toBe(1);
    expect(await inCustomer('Patient')).toBe(1);
    expect(await inCustomer('PackageInstallation')).toBe(1);
  });

  async function installationsFor(release: WithId<PackageRelease>): Promise<PackageInstallation[]> {
    return withTestContext(() =>
      systemRepo.searchResources<PackageInstallation>({
        resourceType: 'PackageInstallation',
        filters: [{ code: 'package', operator: Operator.EQUALS, value: release.package.reference as string }],
      })
    );
  }

  async function installAsAdmin(release: WithId<PackageRelease>): Promise<request.Response> {
    return request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + adminAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
  }

  test.each<[string, BundleEntry | BundleEntry[]]>([
    ['a delete', { request: { method: 'DELETE', url: 'Patient?identifier=https://example.com|1' } }],
    ['an update by id', { resource: { resourceType: 'Patient' }, request: { method: 'PUT', url: 'Patient/1' } }],
    [
      'an access policy',
      { resource: { resourceType: 'AccessPolicy' }, request: { method: 'POST', url: 'AccessPolicy' } },
    ],
    [
      'a membership',
      {
        resource: {
          resourceType: 'ProjectMembership',
          project: { reference: 'Project/1' },
          user: { reference: 'User/1' },
          profile: { reference: 'Practitioner/1' },
        },
        request: { method: 'POST', url: 'ProjectMembership' },
      },
    ],
    [
      'a subscription',
      {
        resource: {
          resourceType: 'Subscription',
          status: 'active',
          reason: 'export',
          criteria: 'Patient',
          channel: { type: 'rest-hook', endpoint: 'https://example.com/hook' },
        },
        request: { method: 'POST', url: 'Subscription' },
      },
    ],
    [
      "another package's resource",
      {
        resource: { resourceType: 'Patient', meta: { tag: [{ system: PackageInstallTagSystem, code: 'other' }] } },
        request: { method: 'POST', url: 'Patient' },
      },
    ],
    [
      'a client that signs in through an identity provider',
      {
        resource: {
          resourceType: 'ClientApplication',
          name: 'client',
          identityProvider: { authorizeUrl: 'https://a.example.com', tokenUrl: 'https://a.example.com', clientId: 'x' },
        },
        request: { method: 'POST', url: 'ClientApplication' },
      },
    ],
    [
      'a client for a bot it does not ship',
      {
        resource: {
          resourceType: 'ClientApplication',
          name: 'client',
          extension: [
            { url: ClientApplicationWebhookBotUrl, valueIdentifier: { system: 'https://x.org', value: 'b' } },
          ],
        },
        request: { method: 'POST', url: 'ClientApplication' },
      },
    ],
    [
      'a conditional create of a client',
      {
        resource: { resourceType: 'ClientApplication', name: 'client' },
        request: { method: 'POST', url: 'ClientApplication', ifNoneExist: 'name:exact=client' },
      },
    ],
    [
      'a client without a name',
      { resource: { resourceType: 'ClientApplication' }, request: { method: 'POST', url: 'ClientApplication' } },
    ],
    [
      // They would share an access policy, and so each other's webhook bots
      'two clients with one name',
      [
        {
          resource: { resourceType: 'ClientApplication', name: 'client' },
          request: { method: 'POST', url: 'ClientApplication' },
        },
        {
          resource: { resourceType: 'ClientApplication', name: 'client' },
          request: { method: 'POST', url: 'ClientApplication' },
        },
      ],
    ],
  ])('Refuses an install Bundle with %s before changing anything', async (_, entry) => {
    const release = await publishRelease({ resourceType: 'Bundle', type: 'transaction', entry: [entry].flat() });
    const res = await installAsAdmin(release);
    expect(res.status).toBe(400);
    expect(await installationsFor(release)).toHaveLength(0);
  });

  test('Refuses to overwrite a resource the package did not install', async () => {
    // The customer's own client. `name=` is a prefix match, so the package's conditional finds it.
    const name = 'Lab ' + randomUUID();
    const own = await withTestContext(() =>
      systemRepo.createResource<ClientApplication>({
        resourceType: 'ClientApplication',
        meta: { project: project.id },
        name: name + ' Results Feed',
      })
    );
    const release = await publishRelease({
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          resource: { resourceType: 'ClientApplication', name },
          request: { method: 'PUT', url: `ClientApplication?name=${encodeURIComponent(name)}` },
        },
      ],
    });

    const res = await installAsAdmin(release);
    expect(res.status).toBe(409);
    expect(res.body.issue[0].details.text).toContain(getReferenceString(own));
    const current = await withTestContext(() =>
      systemRepo.readResource<ClientApplication>('ClientApplication', own.id)
    );
    expect(current.meta?.versionId).toBe(own.meta?.versionId);
  });

  test("Refuses a conditional create that could match the customer's own bot", async () => {
    // A match would return this bot as if the install wrote it, and the package's client would then be let run it.
    const identifier = { system: 'https://example.com/' + randomUUID(), value: 'own' };
    const own = await withTestContext(() =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: project.id },
        name: 'own',
        identifier: [identifier],
        runAsUser: false,
      })
    );
    const release = await publishRelease({
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          resource: { resourceType: 'Bot', name: 'package', identifier: [identifier], runAsUser: false },
          request: { method: 'POST', url: 'Bot', ifNoneExist: `identifier=${identifier.system}|own` },
        },
        {
          resource: {
            resourceType: 'ClientApplication',
            name: 'Feed ' + own.id,
            extension: [{ url: ClientApplicationWebhookBotUrl, valueIdentifier: identifier }],
          },
          request: { method: 'POST', url: 'ClientApplication' },
        },
      ],
    });

    const res = await installAsAdmin(release);
    expect(res.status).toBe(400);
    expect(res.body.issue[0].details.text).toContain('ifNoneExist');
    const clients = await withTestContext(() =>
      systemRepo.searchResources<ClientApplication>({
        resourceType: 'ClientApplication',
        filters: [{ code: 'name', operator: Operator.EXACT, value: 'Feed ' + own.id }],
      })
    );
    expect(clients).toHaveLength(0);
  });

  test('Gives access only to bots that carry the install tag, whatever the Bundle wrote', async () => {
    const own = await withTestContext(() =>
      systemRepo.createResource<Bot>({
        resourceType: 'Bot',
        meta: { project: project.id },
        name: 'own',
        runAsUser: false,
      })
    );
    const release = await publishRelease(installBundle('test-proxy-untagged'));
    // Stands in for an entry that came back as one of the project's own bots.
    const readResource = Repository.prototype.readResource;
    vi.spyOn(Repository.prototype, 'readResource').mockImplementation(async function (
      this: Repository,
      type,
      id,
      opts
    ) {
      return readResource.call(this, type, type === 'Bot' ? own.id : id, opts);
    });

    const res = await installAsAdmin(release);
    expect(res.status).toBe(409);
    expect(res.body.issue[0].details.text).toContain(`${getReferenceString(own)} was not installed by package`);
    const memberships = await withTestContext(() =>
      systemRepo.searchResources<ProjectMembership>({
        resourceType: 'ProjectMembership',
        filters: [{ code: 'profile', operator: Operator.EQUALS, value: getReferenceString(own) }],
      })
    );
    expect(memberships).toHaveLength(0);
  });

  test('Of two racing first installs, only one records an installation', async () => {
    const release = await publishRelease(installBundle('test-proxy-race'));
    // The other install creates its record just after this one looked for one and found none.
    const searchOne = Repository.prototype.searchOne;
    let raced = false;
    vi.spyOn(Repository.prototype, 'searchOne').mockImplementation(async function (this: Repository, search) {
      const result = await searchOne.call(this, search);
      if (search.resourceType === 'PackageInstallation' && !raced) {
        raced = true;
        await systemRepo.createResource<PackageInstallation>({
          resourceType: 'PackageInstallation',
          meta: { project: project.id },
          package: release.package,
          packageRelease: createReference(release),
          version: release.version,
          status: 'installing',
          installedBy: { reference: 'Practitioner/' + randomUUID() },
        });
      }
      return result;
    });

    const res = await installAsAdmin(release);
    expect(res.status).toBe(409);
    expect(await installationsFor(release)).toHaveLength(1);
  });

  describe('Package ids', () => {
    let packageId: string;
    beforeEach(() => {
      packageId = 'pkg-' + randomUUID();
    });

    test('Refuses a package with the id of another installed package', async () => {
      const first = await publishRelease(installBundle('test-proxy-id-first'), { packageId });
      expect((await installAsAdmin(first)).status).toBe(200);

      // Same id, but another Package, as a second catalog would hold.
      const second = await publishRelease(installBundle('test-proxy-id-second'), { packageId });
      const res = await installAsAdmin(second);
      expect(res.status).toBe(409);
      expect(res.body.issue[0].details.text).toContain(
        `Package id ${packageId} is already held by ${first.package.reference}`
      );
      expect(await installationsFor(second)).toHaveLength(0);
      expect(await countBots('test-proxy-id-second')).toBe(0);
    });

    test('Of two packages claiming an id at once, the one that sees the other backs out', async () => {
      const release = await publishRelease(installBundle('test-proxy-id-race'), { packageId });
      // The other package records its claim just as this install records its own.
      const conditionalCreate = Repository.prototype.conditionalCreate;
      vi.spyOn(Repository.prototype, 'conditionalCreate').mockImplementationOnce(async function (
        this: Repository,
        ...args
      ) {
        await systemRepo.createResource<PackageInstallation>({
          resourceType: 'PackageInstallation',
          meta: { project: project.id },
          identifier: [{ system: PackageIdentifierSystem, value: packageId }],
          package: { reference: await createPackage() },
          packageRelease: { reference: 'PackageRelease/' + randomUUID() },
          version: '1.0.0',
          status: 'installing',
          installedBy: { reference: 'Practitioner/' + randomUUID() },
        });
        return conditionalCreate.apply(this, args);
      });

      expect((await installAsAdmin(release)).status).toBe(409);
      expect(await installationsFor(release)).toHaveLength(0);
      expect(await countBots('test-proxy-id-race')).toBe(0);
    });
  });

  test('Refuses a package that is not active', async () => {
    const release = await publishRelease(installBundle('test-proxy-end-of-life'));
    await withTestContext(async () => {
      const pkg = await systemRepo.readReference<Package>(release.package);
      await systemRepo.updateResource<Package>({ ...pkg, status: 'end-of-life' });
    });

    const res = await installAsAdmin(release);
    expect(res.status).toBe(400);
    expect(res.body.issue[0].details.text).toContain('only an active package can be installed');
  });

  test('Refuses a setup bot the installing project cannot reach', async () => {
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-unreachable');
    const release = await publishRelease(installBundle('test-proxy-unreachable'), {
      setupBot: 'test-setup-unreachable',
      implProject: implProject.id,
    });
    const execSpy = vi.spyOn(botExecute, 'executeBot');
    vi.spyOn(botUtils, 'canProjectReadBot').mockResolvedValue(false);

    const res = await installAsAdmin(release);
    expect(res.status).toBe(400);
    expect(res.body.issue[0].details.text).toContain('not reachable');
    expect(execSpy).not.toHaveBeenCalled();
  });

  test('Refuses a super admin caller', async () => {
    // A super admin's searches span every project, so finding the existing
    // installation or a conditional entry by search could match another project's.
    const release = await publishRelease(installBundle('test-proxy-superadmin'), { version: '64.0.0' });

    const res = await request(app)
      .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
      .set('Authorization', 'Bearer ' + (await getSuperAdminAccessToken()))
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({});
    expect(res.status).toBe(403);

    const installations = await withTestContext(() =>
      systemRepo.searchResources<PackageInstallation>({
        resourceType: 'PackageInstallation',
        filters: [{ code: 'package', operator: Operator.EQUALS, value: release.package.reference as string }],
      })
    );
    expect(installations).toHaveLength(0);
  });

  test('Keeps only the profiles and tags of the meta an installed resource arrives with', async () => {
    const identifier = { system: 'https://example.com/' + randomUUID(), value: 'meta' };
    const release = await publishRelease({
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        {
          resource: {
            resourceType: 'Patient',
            identifier: [identifier],
            meta: {
              tag: [{ system: 'https://example.com', code: 'kept' }],
              security: [{ system: 'https://example.com', code: 'restricted' }],
              account: { reference: 'Organization/' + randomUUID() },
            },
          },
          request: { method: 'POST', url: 'Patient' },
        },
      ],
    });
    expect((await installAsAdmin(release)).status).toBe(200);

    const patient = await withTestContext(() =>
      systemRepo.searchOne<Patient>({
        resourceType: 'Patient',
        filters: [{ code: 'identifier', operator: Operator.EQUALS, value: `${identifier.system}|meta` }],
      })
    );
    expect(patient?.meta?.tag?.map((tag) => tag.code)).toContain('kept');
    expect(patient?.meta?.security).toBeUndefined();
    expect(patient?.meta?.account).toBeUndefined();
  });

  test('An installed webhook client can execute its bots and nothing else, and keeps its secret', async () => {
    const customer = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
      project: { features: ['bots'] },
    });
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-client');
    const system = 'https://example.com/' + randomUUID();
    const bot = (value: string): BundleEntry => ({
      resource: { resourceType: 'Bot', name: value, identifier: [{ system, value }], runAsUser: false },
      request: { method: 'PUT', url: `Bot?identifier=${system}|${value}` },
    });
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'transaction',
      entry: [
        bot('results'),
        bot('internal'),
        {
          resource: {
            resourceType: 'ClientApplication',
            name: 'Lab feed',
            extension: [{ url: ClientApplicationWebhookBotUrl, valueIdentifier: { system, value: 'results' } }],
          },
          request: { method: 'PUT', url: 'ClientApplication?name:exact=Lab%20feed' },
        },
      ],
    };
    const packageRef = await createPackage(customer.project.id);
    const install = async (version: string): Promise<request.Response> => {
      const options = { project: customer.project.id, setupBot: 'test-setup-client', implProject: implProject.id };
      const release = await publishRelease(bundle, { ...options, packageRef, version });
      return request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + customer.accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
    };
    const installed = async <T extends Resource>(resourceType: T['resourceType'], name: string): Promise<WithId<T>> => {
      const [resource] = await withTestContext(() =>
        systemRepo.searchResources<T>({
          resourceType,
          filters: [
            { code: 'name', operator: Operator.EXACT, value: name },
            { code: '_project', operator: Operator.EQUALS, value: customer.project.id },
          ],
        })
      );
      return resource;
    };

    // The Bundle applies, and the setup bot after it fails, so a newer release applies its Bundle again below.
    const execSpy = vi.spyOn(botExecute, 'executeBot');
    execSpy.mockResolvedValue({ success: false, logResult: 'setup failed' });
    expect((await install('1.0.0')).status).toBe(400);

    const client = await installed<ClientApplication>('ClientApplication', 'Lab feed');
    expect(client.secret).toBeDefined();
    execSpy.mockResolvedValue({ success: true, logResult: '' });
    const asVendor = (test: request.Test): request.Test => test.auth(client.id, client.secret as string);
    const results = await installed<Bot>('Bot', 'results');
    const internal = await installed<Bot>('Bot', 'internal');
    expect((await asVendor(request(app).post(`/fhir/R4/Bot/${results.id}/$execute`)).send({})).status).toBe(200);
    expect((await asVendor(request(app).post(`/fhir/R4/Bot/${internal.id}/$execute`)).send({})).status).toBe(404);
    expect((await asVendor(request(app).get('/fhir/R4/Patient'))).status).toBe(403);
    expect((await asVendor(request(app).put(`/fhir/R4/Bot/${results.id}`)).send(results)).status).toBe(403);

    // What the project set stays set
    await withTestContext(async () => {
      await systemRepo.updateResource<Bot>({ ...results, publicWebhook: true });
      await systemRepo.updateResource<ClientApplication>({ ...client, redirectUris: ['https://example.com/'] });
    });
    expect((await install('1.1.0')).status).toBe(200);
    expect((await installed<Bot>('Bot', 'results')).publicWebhook).toBe(true);
    expect(await installed<ClientApplication>('ClientApplication', 'Lab feed')).toMatchObject({
      id: client.id,
      secret: client.secret,
      redirectUris: ['https://example.com/'],
    });
  });

  describe('Operation implementations', () => {
    const implementationUrl = 'https://medplum.com/fhir/StructureDefinition/operationDefinition-implementation';

    function operationBundle(code: string, valueReference: Reference): Bundle {
      return {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            resource: {
              resourceType: 'OperationDefinition',
              name: code,
              status: 'active',
              kind: 'operation',
              code,
              system: true,
              type: false,
              instance: false,
              extension: [{ url: implementationUrl, valueReference }],
            },
            request: { method: 'POST', url: 'OperationDefinition' },
          },
        ],
      };
    }

    test('Points an installed operation at the impl bot its identifier names', async () => {
      const { implProject, setupBot } = await publishImplProjectWithSetupBot('test-op-impl');
      const code = 'op-' + randomUUID();
      const release = await publishRelease(
        operationBundle(code, { identifier: { system: 'https://www.medplum.com/bots', value: 'test-op-impl' } }),
        { implProject: implProject.id }
      );
      expect((await installAsAdmin(release)).status).toBe(200);

      const installed = await withTestContext(() =>
        systemRepo.searchOne<OperationDefinition>({
          resourceType: 'OperationDefinition',
          filters: [
            { code: 'code', operator: Operator.EQUALS, value: code },
            { code: '_project', operator: Operator.EQUALS, value: project.id },
          ],
        })
      );
      expect(installed?.extension?.[0]?.valueReference?.reference).toBe(getReferenceString(setupBot));
    });

    test('Refuses an operation implemented by a bot outside the impl project', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-op-outside');
      const customerBot = await withTestContext(() =>
        systemRepo.createResource<Bot>({ resourceType: 'Bot', meta: { project: project.id }, name: 'own' })
      );
      const release = await publishRelease(operationBundle('op-' + randomUUID(), createReference(customerBot)), {
        implProject: implProject.id,
      });

      const res = await installAsAdmin(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain("is not a bot in the release's impl project");
    });

    test('Refuses an operation whose bot the impl project does not have', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-op-missing');
      const release = await publishRelease(
        operationBundle('op-' + randomUUID(), {
          identifier: { system: 'https://www.medplum.com/bots', value: 'nope' },
        }),
        { implProject: implProject.id }
      );

      const res = await installAsAdmin(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain('no bot in the impl project has identifier nope');
    });
  });

  test('Installs only releases built for the target this server installs', async () => {
    const config = getConfig();
    config.packageReleaseTarget = 'production';
    try {
      const target = (value: string): Extension[] => [{ url: PackageReleaseTargetUrl, valueString: value }];
      const staging = await publishRelease(installBundle('test-proxy-staging'), { extension: target('staging') });
      const refused = await installAsAdmin(staging);
      expect(refused.status).toBe(400);
      expect(refused.body.issue[0].details.text).toContain('was built for staging');

      const production = await publishRelease(installBundle('test-proxy-production'), {
        extension: target('production'),
      });
      expect((await installAsAdmin(production)).status).toBe(200);
    } finally {
      config.packageReleaseTarget = undefined;
    }
  });

  test('After a failed reconfigure, another version is still an upgrade', async () => {
    const { implProject } = await publishImplProjectWithSetupBot('test-setup-reconfigure');
    const packageRef = await createPackage();
    const release = (version: string): Promise<WithId<PackageRelease>> =>
      publishRelease(installBundle('test-proxy-reconfigure-' + version), {
        version,
        packageRef,
        setupBot: 'test-setup-reconfigure',
        implProject: implProject.id,
      });
    const install = (r: WithId<PackageRelease>, environment: string): Promise<request.Response> =>
      request(app)
        .post(`/fhir/R4/PackageRelease/${r.id}/$install`)
        .set('Authorization', 'Bearer ' + adminAccessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({ resourceType: 'Parameters', parameter: [{ name: 'environment', valueString: environment }] });
    const execSpy = vi.spyOn(botExecute, 'executeBot');

    execSpy.mockResolvedValue({ success: true, logResult: '', returnValue: undefined });
    expect((await install(await release('70.0.0'), 'first')).status).toBe(200);
    execSpy.mockResolvedValue({ success: false, logResult: 'reconfigure failed', returnValue: undefined });
    expect((await install(await release('70.0.0'), 'second')).status).toBe(400);

    const res = await install(await release('71.0.0'), 'second');
    expect(res.status).toBe(409);
    expect(res.body.issue[0].details.text).toContain('installed at version 70.0.0');
  });

  describe('Bot access policies a release declares', () => {
    const botIdentifier = { system: 'https://example.com/bots', value: 'webhook' };
    let customer: { project: WithId<Project>; accessToken: string };
    beforeEach(async () => {
      const created = await createTestProject({ withAccessToken: true, membership: { admin: true } });
      customer = { project: created.project, accessToken: created.accessToken };
    });

    function botBundle(runAsUser: boolean): Bundle {
      return {
        resourceType: 'Bundle',
        type: 'transaction',
        entry: [
          {
            resource: { resourceType: 'Bot', name: 'webhook', identifier: [botIdentifier], runAsUser },
            request: { method: 'PUT', url: `Bot?identifier=${botIdentifier.system}|${botIdentifier.value}` },
          },
        ],
      };
    }

    function declaring(resource: AccessPolicy['resource']): { extension: Extension[]; contained: Resource[] } {
      return {
        contained: [{ resourceType: 'AccessPolicy', id: 'bot-policy-0', name: 'webhook', resource }],
        extension: [
          {
            url: PackageReleaseBotAccessPolicyUrl,
            extension: [
              { url: 'bot', valueIdentifier: botIdentifier },
              { url: 'policy', valueReference: { reference: '#bot-policy-0' } },
            ],
          },
        ],
      };
    }

    // What every declared policy needs, so that the bot can find the one it delegates to.
    const searchBots: AccessPolicyResource = { resourceType: 'Bot', interaction: ['search'] };

    async function install(release: WithId<PackageRelease>): Promise<request.Response> {
      return request(app)
        .post(`/fhir/R4/PackageRelease/${release.id}/$install`)
        .set('Authorization', 'Bearer ' + customer.accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({});
    }

    async function botMembership(): Promise<ProjectMembership | undefined> {
      return withTestContext(async () => {
        const bot = await systemRepo.searchOne<Bot>({
          resourceType: 'Bot',
          filters: [
            { code: 'identifier', operator: Operator.EQUALS, value: `${botIdentifier.system}|${botIdentifier.value}` },
            { code: '_project', operator: Operator.EQUALS, value: customer.project.id },
          ],
        });
        return systemRepo.searchOne<ProjectMembership>({
          resourceType: 'ProjectMembership',
          filters: [{ code: 'profile', operator: Operator.EQUALS, value: `Bot/${bot?.id}` }],
        });
      });
    }

    async function setDefaultBotPolicy(resource: AccessPolicy['resource']): Promise<void> {
      await withTestContext(async () => {
        const policy = await systemRepo.createResource<AccessPolicy>({
          resourceType: 'AccessPolicy',
          meta: { project: customer.project.id },
          resource,
        });
        const current = await systemRepo.readResource<Project>('Project', customer.project.id);
        await systemRepo.updateResource<Project>({
          ...current,
          defaultAccessPolicies: [{ profileType: 'Bot', accessPolicy: createReference(policy) }],
        });
      });
    }

    test('Gives a bot running as itself the policy its release declares', async () => {
      const release = await publishRelease(botBundle(false), {
        project: customer.project.id,
        ...declaring([{ resourceType: 'Observation', readonly: true }, searchBots]),
      });
      expect((await install(release)).status).toBe(200);

      const membership = await botMembership();
      const policy = await withTestContext(() =>
        systemRepo.readReference<AccessPolicy>(membership?.accessPolicy as Reference<AccessPolicy>)
      );
      expect(policy.resource).toStrictEqual([{ resourceType: 'Observation', readonly: true }, searchBots]);
      expect(policy.meta?.tag?.[0]?.system).toBe(PackageInstallTagSystem);
      expect(membership?.meta?.tag?.[0]?.system).toBe(PackageInstallTagSystem);
    });

    test('Accepts a declared policy within the default Bot policy', async () => {
      await setDefaultBotPolicy([
        { resourceType: 'Observation', readonly: true },
        { resourceType: 'Bot', readonly: true },
      ]);
      const release = await publishRelease(botBundle(false), {
        project: customer.project.id,
        ...declaring([{ resourceType: 'Observation', interaction: ['read', 'search'] }, searchBots]),
      });
      expect((await install(release)).status).toBe(200);
    });

    test.each<[string, AccessPolicy['resource'], string]>([
      ['grants every resource type', [{ resourceType: '*' }], 'may not grant *'],
      [
        'grants a project-admin type',
        [{ resourceType: 'ProjectMembership', readonly: true }, searchBots],
        'may not grant ProjectMembership',
      ],
      ['grants writes to Bot', [{ resourceType: 'Bot' }], 'may only read Bot'],
      ['does not mention Bot', [{ resourceType: 'Observation', readonly: true }], 'must allow search on Bot'],
      [
        'allows reading Bot but not searching it',
        [{ resourceType: 'Bot', interaction: ['read'] }],
        'must allow search on Bot',
      ],
    ])('Refuses a declared policy that %s', async (_, resource, message) => {
      const release = await publishRelease(botBundle(false), { project: customer.project.id, ...declaring(resource) });
      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain(message);
      expect(await installationsFor(release)).toHaveLength(0);
    });

    test("Refuses a declared policy broader than the project's default Bot policy", async () => {
      await setDefaultBotPolicy([{ resourceType: 'Observation', readonly: true }]);
      const release = await publishRelease(botBundle(false), {
        project: customer.project.id,
        ...declaring([{ resourceType: 'Observation' }, searchBots]),
      });

      const res = await install(release);
      expect(res.status).toBe(400);
      expect(res.body.issue[0].details.text).toContain("beyond this project's default Bot access policy");
      expect(await installationsFor(release)).toHaveLength(0);
    });

    test('Keeps the compartment and write constraints of the default entry a declared entry falls within', async () => {
      const compartment = { reference: 'Patient/' + randomUUID() };
      const writeConstraint = [{ language: 'text/fhirpath' as const, expression: 'status = %before.status' }];
      await setDefaultBotPolicy([{ resourceType: 'Observation', compartment, writeConstraint }, searchBots]);
      const release = await publishRelease(botBundle(false), {
        project: customer.project.id,
        ...declaring([{ resourceType: 'Observation', interaction: ['read', 'update'] }, searchBots]),
      });
      expect((await install(release)).status).toBe(200);

      const membership = await botMembership();
      const policy = await withTestContext(() =>
        systemRepo.readReference<AccessPolicy>(membership?.accessPolicy as Reference<AccessPolicy>)
      );
      expect(policy.resource).toStrictEqual([
        { resourceType: 'Observation', interaction: ['read', 'update'], compartment, writeConstraint },
        searchBots,
      ]);
    });

    test('Removes the membership an earlier install made once the bot runs as its caller', async () => {
      const { implProject } = await publishImplProjectWithSetupBot('test-setup-flip');
      const packageRef = await createPackage(customer.project.id);
      const options = {
        project: customer.project.id,
        packageRef,
        setupBot: 'test-setup-flip',
        implProject: implProject.id,
      };
      const execSpy = vi.spyOn(botExecute, 'executeBot');

      // The first install commissions the bot, then fails in its setup bot.
      execSpy.mockResolvedValue({ success: false, logResult: 'setup failed', returnValue: undefined });
      expect((await install(await publishRelease(botBundle(false), { ...options, version: '1.0.0' }))).status).toBe(
        400
      );
      expect(await botMembership()).toBeDefined();

      // A newer release recovers it, and its bot runs as the caller.
      execSpy.mockResolvedValue({ success: true, logResult: '', returnValue: undefined });
      expect((await install(await publishRelease(botBundle(true), { ...options, version: '1.1.0' }))).status).toBe(200);
      expect(await botMembership()).toBeUndefined();
    });
  });
});

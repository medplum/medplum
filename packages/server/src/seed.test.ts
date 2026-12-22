// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { Operator } from '@medplum/core';
import type { ClientApplication, Project } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import type { Mock } from 'vitest';
import { initApp, shutdownApp } from './app';
import { loadTestConfig } from './config/loader';
import type { ServerConfig } from './config/utils';
import { r4ProjectId } from './constants';
import { DatabaseMode, getDatabasePool } from './database';
import type { OutputAction } from './fhir/operations/db-configure-indexes';
import { configureGinIndexes } from './fhir/operations/db-configure-indexes';
import { getGlobalSystemRepo, getShardSystemRepo } from './fhir/repo';
import { getAllShards } from './fhir/sharding';
import { globalLogger } from './logger';
import { getPostDeployVersion, getPreDeployVersion } from './migration-sql';
import {
  getPendingPostDeployMigration,
  getPostDeployMigration,
  preparePostDeployMigrationAsyncJob,
} from './migrations/migration-utils';
import {
  getLatestPostDeployMigrationVersion,
  getPreDeployMigrationVersions,
  MigrationVersion,
} from './migrations/migration-versions';
import { generateHashedSecret } from './oauth/secrets';
import { closeRedis, getCacheRedis, initRedis } from './redis';
import * as seedModule from './seed';
import { deleteRedisKeys, withTestContext } from './test.setup';

async function synchronouslyRunAllPendingPostDeployMigrations(shardId: string): Promise<void> {
  const lastVersion = getLatestPostDeployMigrationVersion();

  const pendingMigration = await getPendingPostDeployMigration(getDatabasePool(DatabaseMode.WRITER, shardId));
  if (pendingMigration === MigrationVersion.UNKNOWN) {
    throw new Error('Post-deploy migration version is unknown');
  }

  if (pendingMigration === MigrationVersion.NONE) {
    return;
  }

  globalLogger.write(
    `${new Date().toISOString()} - [${shardId}] Running pending post-deploy migrations ${pendingMigration} through ${lastVersion}`
  );

  for (let i = pendingMigration; i <= lastVersion; i++) {
    await synchronouslyRunPostDeployMigration(shardId, i);
  }
}

async function synchronouslyRunPostDeployMigration(shardId: string, version: number): Promise<void> {
  const migration = getPostDeployMigration(version);
  const asyncJob = await preparePostDeployMigrationAsyncJob(shardId, version);
  const jobData = migration.prepareJobData({ shardId, asyncJob });
  globalLogger.write(`${new Date().toISOString()} - [${shardId}] Starting post-deploy migration v${version}`);
  const result = await migration.run(getShardSystemRepo(shardId), undefined, jobData);
  globalLogger.write(`${new Date().toISOString()} - [${shardId}] Post-deploy migration v${version} result: ${result}`);
}

describe('Seed', () => {
  const app = express();
  let config: ServerConfig;
  let loggerWriteSpy: Mock<typeof globalLogger.write>;
  let seedDatabaseSpy: Mock<(typeof seedModule)['seedDatabase']>;
  // Captured in beforeAll, since mock call history may be cleared before each test
  let seedDatabaseCallsDuringInit: number;
  let logCallsDuringInit: unknown[][];

  beforeAll(async () => {
    loggerWriteSpy = vi.spyOn(globalLogger, 'write').mockImplementation(() => undefined);
    seedDatabaseSpy = vi.spyOn(seedModule, 'seedDatabase');

    config = await loadTestConfig({ sharded: true });
    config.database.runMigrations = true;
    // Since BullMQ is not available in tests, disable automatically running post-deploy migrations
    // asynchronously. Instead, run them synchronously below.
    config.database.disableRunPostDeployMigrations = true;
    for (const shardConfig of getAllShards()) {
      shardConfig.database.runMigrations = true;
      shardConfig.database.disableRunPostDeployMigrations = true;
    }

    // Delete all cache Redis keys to ensure a clean slate since the cache may be out of
    // sync with the database, e.g. if postgres/init_test.sql or something similar was run beforehand.
    // On CI/CD this is effectively a noop since a fresh Redis server is used for each test run
    await initRedis(config);
    await deleteRedisKeys(getCacheRedis(), '');
    await closeRedis();

    globalLogger.write(`${new Date().toISOString()} - Initializing app`);
    await initApp(app, config);

    for (const shardConfig of getAllShards()) {
      await synchronouslyRunAllPendingPostDeployMigrations(shardConfig.id);

      // Scheduling and user creation use serializable transactions that touch these
      // tables. The `fastUpdate` feature can cause seemingly unrelated transactions
      // to append to the same "pending list", which can cause transaction
      // failures.
      //
      // Here we update the indexes on Appointment, Slot, and User tables to disable `fastUpdate`,
      // and then vacuum the tables to clear any existing pending list entries.
      const pool = getDatabasePool(DatabaseMode.WRITER, shardConfig.id);
      const actions: OutputAction[] = [];
      const tables = ['Appointment', 'Appointment_References', 'Slot', 'Slot_References', 'User', 'User_References'];
      await configureGinIndexes(pool, actions, tables, { fastUpdate: false });
    }

    seedDatabaseCallsDuringInit = seedDatabaseSpy.mock.calls.length;
    logCallsDuringInit = [...loggerWriteSpy.mock.calls];
  });

  afterAll(async () => {
    await shutdownApp();
    loggerWriteSpy.mockRestore();
    seedDatabaseSpy.mockRestore();
  });

  test('Seeder completes successfully', () =>
    withTestContext(async () => {
      // seedDatabase executed in beforeAll via initAppServices
      expect(seedDatabaseCallsDuringInit).toBe(1);

      for (const shardConfig of getAllShards()) {
        const pool = getDatabasePool(DatabaseMode.WRITER, shardConfig.id);

        // Every shard gets the base definitions
        expect(
          await getShardSystemRepo(shardConfig.id).searchOne({ resourceType: 'StructureDefinition' })
        ).toBeDefined();

        const preDeployVersion = await getPreDeployVersion(pool);
        expect(preDeployVersion).toBeGreaterThanOrEqual(67);
        expect(preDeployVersion).toBe(getPreDeployMigrationVersions().at(-1) as number);

        const postDeployVersion = await getPostDeployVersion(pool);

        // only show log messages if post-deploy migrations did not run successfully
        if (getLatestPostDeployMigrationVersion() !== postDeployVersion) {
          logCallsDuringInit.forEach((call) => console.log(...call));
          expect(postDeployVersion).toEqual(getLatestPostDeployMigrationVersion());
        }
      }

      // confirm seedDatabase is idempotent
      await seedDatabaseSpy(config);

      const projects = await getGlobalSystemRepo().searchResources<Project>({
        resourceType: 'Project',
        filters: [{ code: 'name', operator: 'eq', value: 'Super Admin' }],
      });
      expect(projects.length).toBe(1);
      for (const project of projects) {
        expect(project).toMatchObject({
          name: 'Super Admin',
          superAdmin: true,
          strictMode: true,
        });
      }
    }));

  test('Seeded super admin user and client can use the server', async () => {
    const loginRes = await request(app)
      .post('/auth/login')
      .type('json')
      .send({
        email: config.defaultSuperAdminEmail ?? 'admin@example.com',
        password: config.defaultSuperAdminPassword ?? 'medplum_admin',
        codeChallenge: 'xyz',
        codeChallengeMethod: 'plain',
        scope: 'openid',
      });
    expect(loginRes).toHaveStatus(200);
    const userTokenRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'authorization_code',
      code: loginRes.body.code,
      code_verifier: 'xyz',
    });
    expect(userTokenRes).toHaveStatus(200);

    // Look up the seeded client: on an already-seeded database, `config` has fresh random client credentials.
    // Only the secret's hash is stored, so give the client a known secret.
    const client = await getGlobalSystemRepo().searchOne<ClientApplication>({
      resourceType: 'ClientApplication',
      filters: [{ code: 'name', operator: Operator.EXACT, value: 'Default Super Admin Client' }],
    });
    expect(client).toBeDefined();
    const { secret, hash } = generateHashedSecret(32);
    await getGlobalSystemRepo().updateResource({ ...(client as WithId<ClientApplication>), secretHash: hash });
    const clientTokenRes = await request(app).post('/oauth2/token').type('form').send({
      grant_type: 'client_credentials',
      client_id: client?.id,
      client_secret: secret,
    });
    expect(clientTokenRes).toHaveStatus(200);

    for (const accessToken of [userTokenRes.body.access_token, clientTokenRes.body.access_token]) {
      const auth = 'Bearer ' + accessToken;

      const patientRes = await request(app)
        .post('/fhir/R4/Patient')
        .set('Authorization', auth)
        .send({ resourceType: 'Patient', name: [{ family: 'Seed' }] });
      expect(patientRes).toHaveStatus(201);
      const readRes = await request(app).get(`/fhir/R4/Patient/${patientRes.body.id}`).set('Authorization', auth);
      expect(readRes).toHaveStatus(200);

      // Admin-level writes that scoped default policies restrict
      const clientRes = await request(app)
        .post('/fhir/R4/ClientApplication')
        .set('Authorization', auth)
        .send({ resourceType: 'ClientApplication', name: 'Seed Test Client' });
      expect(clientRes).toHaveStatus(201);
      const policyRes = await request(app)
        .post('/fhir/R4/AccessPolicy')
        .set('Authorization', auth)
        .send({ resourceType: 'AccessPolicy', name: 'Seed Test Policy', resource: [{ resourceType: 'Patient' }] });
      expect(policyRes).toHaveStatus(201);

      // Super admin: read a project other than its own
      const r4ProjectRes = await request(app).get(`/fhir/R4/Project/${r4ProjectId}`).set('Authorization', auth);
      expect(r4ProjectRes).toHaveStatus(200);
    }
  });
});

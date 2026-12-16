// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BackgroundJobContext, WithId } from '@medplum/core';
import type { Patient } from '@medplum/fhirtypes';
import { vi } from 'vitest';
import { addBackgroundJobs, closeWorkers, initWorkers } from '.';
import { loadTestConfig } from '../config/loader';
import type { WorkerName } from '../config/types';
import { closeDatabase, initDatabase } from '../database';
import { loadStructureDefinitions } from '../fhir/structure';
import { getLogger } from '../logger';
import { closeRedis, initRedis } from '../redis';
import { seedDatabase } from '../seed';
import { initBinaryStorage } from '../storage/loader';
import * as cronModule from './cron';
import * as dispatchModule from './dispatch';
import * as downloadModule from './download';
import * as subscriptionModule from './subscription';
import { queueRegistry } from './utils';

describe('Workers', () => {
  beforeAll(() => {
    loadStructureDefinitions();
  });

  test('Init and close', async () => {
    const config = await loadTestConfig();
    initRedis(config);
    await initDatabase(config);
    await seedDatabase(config);
    initBinaryStorage('file:binary');
    await initWorkers(config);
    await closeWorkers();
    await closeDatabase();
    await closeRedis();
  });

  test('Init with workers.enabled = [] (HTTP-only pool)', async () => {
    const config = await loadTestConfig();
    config.workers = { enabled: [] };
    initRedis(config);
    await initDatabase(config);
    await seedDatabase(config);
    initBinaryStorage('file:binary');
    await initWorkers(config);

    // Queues should still be available for enqueuing even with no workers enabled
    expect(queueRegistry.get('SubscriptionQueue')).toBeDefined();

    await closeWorkers();
    await closeDatabase();
    await closeRedis();
  });

  test.each([[[]], [['subscription']], [['subscription', '*']]] as [(WorkerName | '*')[]][])(
    'Init with workers.enabled %s',
    async (enabledWorkers) => {
      const config = await loadTestConfig();
      config.workers = { enabled: enabledWorkers };
      initRedis(config);
      await initDatabase(config);
      await seedDatabase(config);
      initBinaryStorage('file:binary');
      await initWorkers(config);

      // Queues should still be available regardless of which workers are enabled
      expect(queueRegistry.get('SubscriptionQueue')).toBeDefined();
      expect(queueRegistry.get('DownloadQueue')).toBeDefined();

      await closeWorkers();
      await closeDatabase();
      await closeRedis();
    }
  );

  test('Only applies queue limits for enabled workers', async () => {
    const config = await loadTestConfig();
    config.workers = { enabled: ['download'] };
    initRedis(config);
    await initDatabase(config);
    await seedDatabase(config);
    initBinaryStorage('file:binary');
    await initWorkers(config);

    // Enabled worker: limits are applied (here, cleared since none are configured)
    expect(queueRegistry.get('DownloadQueue')?.removeGlobalRateLimit).toHaveBeenCalledTimes(1);
    expect(queueRegistry.get('DownloadQueue')?.removeGlobalConcurrency).toHaveBeenCalledTimes(1);
    // Disabled worker: the queue's cluster-wide limits are left untouched
    expect(queueRegistry.get('SubscriptionQueue')?.removeGlobalRateLimit).not.toHaveBeenCalled();
    expect(queueRegistry.get('SubscriptionQueue')?.removeGlobalConcurrency).not.toHaveBeenCalled();

    await closeWorkers();
    await closeDatabase();
    await closeRedis();
  });

  describe('addBackgroundJobs', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    test.each(['error', 'string'])('Errors handled', async (errorType) => {
      const resource: WithId<Patient> = {
        resourceType: 'Patient',
        id: '123',
        meta: {
          versionId: '1',
        },
      };

      const loggerErrorSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});

      const dispatchSpy = vi.spyOn(dispatchModule, 'addDispatchJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const subSpy = vi.spyOn(subscriptionModule, 'addSubscriptionJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const downloadSpy = vi.spyOn(downloadModule, 'addDownloadJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      const cronSpy = vi.spyOn(cronModule, 'addCronJobs').mockImplementation(() => {
        throw errorType === 'error' ? new Error('Test error') : 'Test error';
      });

      await addBackgroundJobs(resource, undefined, {} as BackgroundJobContext);

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(subSpy).toHaveBeenCalledTimes(0);
      expect(downloadSpy).toHaveBeenCalledTimes(0);
      expect(cronSpy).toHaveBeenCalledTimes(0);
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    });

    test('Missing dispatch queue is logged', async () => {
      const resource: WithId<Patient> = {
        resourceType: 'Patient',
        id: '123',
        meta: {
          versionId: '1',
        },
      };

      const loggerErrorSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
      vi.spyOn(queueRegistry, 'get').mockReturnValue(undefined);

      await addBackgroundJobs(resource, undefined, {} as BackgroundJobContext);

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Error adding dispatch jobs',
        expect.objectContaining({
          resourceType: 'Patient',
          resource: '123',
          err: expect.objectContaining({
            message: 'DispatchQueue is not initialized; call initWorkers() before enqueuing dispatch jobs',
          }),
        })
      );
    });
  });
});

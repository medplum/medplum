// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { AsyncJob, Bot, Timing } from '@medplum/fhirtypes';
import { initAppServices, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { DatabaseMode, getDatabasePool } from '../../database';
import { getShardSystemRepo } from '../../fhir/repo';
import { buildResourceCacheDelete, writeResourceCache } from '../../fhir/repository/resource-cache';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';
import { getLogger } from '../../logger';
import { createTestProject, withTestContext } from '../../test.setup';
import type { LegacyBot } from './v58';
import { convertTimingToCron, migration } from './v58';

describe('Post-deploy migration v58', () => {
  const systemRepo = getShardSystemRepo(GLOBAL_SHARD_ID);

  beforeAll(async () => {
    await initAppServices(await loadTestConfig());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Rewrites Bot.cronTiming to the cronString it runs on', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true });
      const timingOnly = await writeLegacyBotCronTiming(await repo.createResource<Bot>({ resourceType: 'Bot' }), {
        repeat: { period: 30, periodUnit: 'd', dayOfWeek: ['mon', 'wed', 'fri'] },
      });
      // cronTiming takes precedence over cronString, so the converted timing replaces it
      const timingOverridesString = await writeLegacyBotCronTiming(
        await repo.createResource<Bot>({ resourceType: 'Bot', cronString: '0 0 * * *' }),
        { repeat: { period: 2, periodUnit: 'd' } }
      );
      // A timing without repeat has no schedule, so the bot already runs on its cronString
      const timingWithoutRepeat = await writeLegacyBotCronTiming(
        await repo.createResource<Bot>({ resourceType: 'Bot', cronString: '0 0 * * *' }),
        { event: ['2026-01-01T00:00:00Z'] }
      );
      // A cronString that never ran (seconds field, saved before bot-1) is dropped instead of failing bot-1
      const invalidString = await repo.createResource<Bot>({ resourceType: 'Bot' });
      await writeLegacyBotCronTiming(
        { ...invalidString, cronString: '0 0 0 * * *' },
        { event: ['2026-01-01T00:00:00Z'] }
      );
      // A non-string cronString (saved by a non-strict project) is dropped and logged instead of throwing
      const numericString = await repo.createResource<Bot>({ resourceType: 'Bot' });
      await writeLegacyBotCronTiming(
        { ...numericString, cronString: 12345 as unknown as string },
        { event: ['2026-01-01T00:00:00Z'] }
      );
      // Malformed timings the cron worker still converts keep that schedule, and are logged for review
      const stringTiming = await writeLegacyBotCronTiming(
        await repo.createResource<Bot>({ resourceType: 'Bot' }),
        '0 * * * *' as unknown as Timing
      );
      const unknownDay = await writeLegacyBotCronTiming(await repo.createResource<Bot>({ resourceType: 'Bot' }), {
        repeat: { period: 1, periodUnit: 'd', dayOfWeek: ['xyz'] },
      } as unknown as Timing);
      // A timing that converts to an invalid string ran nothing, so neither field survives
      const invalidTiming = await writeLegacyBotCronTiming(
        await repo.createResource<Bot>({ resourceType: 'Bot', cronString: '0 0 * * *' }),
        { repeat: { period: -1, periodUnit: 'd' } }
      );
      const stringOnly = await repo.createResource<Bot>({ resourceType: 'Bot', cronString: '0 0 * * *' });

      const warnSpy = vi.spyOn(getLogger(), 'warn');
      const updatedJob = await runMigration();
      expect(updatedJob.status).toBe('completed');

      const read = (bot: WithId<Bot>): Promise<LegacyBot> => systemRepo.readResource<LegacyBot>('Bot', bot.id);
      expect(await read(timingOnly)).toMatchObject({ cronString: '*/48 * * * 1,3,5' });
      expect(await read(timingOverridesString)).toMatchObject({ cronString: '0 */12 * * *' });
      expect(await read(timingWithoutRepeat)).toMatchObject({ cronString: '0 0 * * *' });
      expect(await read(stringTiming)).toMatchObject({ cronString: '0 */24 * * *' });
      expect(await read(unknownDay)).toMatchObject({ cronString: '0 */24 * * ' });
      const migrated = [
        timingOnly,
        timingOverridesString,
        timingWithoutRepeat,
        invalidString,
        numericString,
        stringTiming,
        unknownDay,
        invalidTiming,
      ];
      for (const bot of migrated) {
        expect((await read(bot)).cronTiming).toBeUndefined();
      }
      for (const bot of [invalidString, numericString, invalidTiming]) {
        expect((await read(bot)).cronString).toBeUndefined();
      }
      expect((await read(stringOnly)).meta?.versionId).toBe(stringOnly.meta?.versionId);

      // A cronString that never ran is logged before it is dropped
      expect(warnSpy).toHaveBeenCalledWith('Dropping Bot.cronString that never ran', {
        botId: timingOverridesString.id,
        cronString: '0 0 * * *',
        replacement: '0 */12 * * *',
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Dropping Bot.cronString that never ran',
        expect.objectContaining({ botId: numericString.id, cronString: 12345 })
      );
      for (const bot of [stringTiming, unknownDay]) {
        expect(warnSpy).toHaveBeenCalledWith(
          'Keeping schedule converted from a malformed Bot.cronTiming',
          expect.objectContaining({ botId: bot.id })
        );
      }
      for (const bot of [timingOnly, timingWithoutRepeat, stringOnly]) {
        expect(warnSpy).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ botId: bot.id }));
      }
    }));

  test('Fails after migrating the rest when a Bot cannot be migrated', () =>
    withTestContext(async () => {
      const { repo } = await createTestProject({ withRepo: true });
      const unknownField = { ...(await repo.createResource<Bot>({ resourceType: 'Bot' })), legacyField: true };
      await writeLegacyBotCronTiming(unknownField, { repeat: { period: 2, periodUnit: 'd' } });
      const valid = await writeLegacyBotCronTiming(await repo.createResource<Bot>({ resourceType: 'Bot' }), {
        repeat: { period: 2, periodUnit: 'd' },
      });

      try {
        const errorSpy = vi.spyOn(getLogger(), 'error');
        const updatedJob = await runMigration();
        expect(updatedJob.status).toBe('error');
        expect(errorSpy).toHaveBeenCalledWith(
          'Unable to migrate Bot.cronTiming',
          expect.objectContaining({ botId: unknownField.id })
        );
        expect((await systemRepo.readResource<LegacyBot>('Bot', unknownField.id)).cronTiming).toBeDefined();
        expect((await systemRepo.readResource<Bot>('Bot', valid.id)).cronString).toBe('0 */12 * * *');
      } finally {
        // Left behind, it would fail every later run of this migration against the test database
        await systemRepo.deleteResource('Bot', unknownField.id);
      }
    }));

  async function runMigration(): Promise<AsyncJob> {
    const asyncJob = await systemRepo.createResource<AsyncJob>({
      resourceType: 'AsyncJob',
      status: 'accepted',
      dataVersion: 58,
      requestTime: new Date().toISOString(),
      request: '/admin/super/migrate',
    });
    const result = await migration.run(
      systemRepo,
      undefined,
      migration.prepareJobData({ shardId: GLOBAL_SHARD_ID, asyncJob })
    );
    expect(result).toBe('finished');
    return systemRepo.readResource<AsyncJob>('AsyncJob', asyncJob.id);
  }
});

// Stores a Bot.cronTiming directly, since writes reject it now that it is no longer part of Bot
async function writeLegacyBotCronTiming(bot: WithId<Bot>, cronTiming: Timing): Promise<WithId<LegacyBot>> {
  const legacy = { ...bot, cronTiming };
  await getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID).query('UPDATE "Bot" SET content = $1 WHERE id = $2', [
    JSON.stringify(legacy),
    bot.id,
  ]);
  await writeResourceCache([buildResourceCacheDelete('Bot', [bot.id])]);
  return legacy;
}

describe('convertTimingToCron', () => {
  test('cron pattern for repeating job 15 times a day', () => {
    const timing = {
      repeat: {
        period: 15,
      },
    };

    const expected = '0 */2 * * *';

    const result = convertTimingToCron(timing);

    expect(result).toStrictEqual(expected);
  });

  test('cron pattern for repeating job 48 times a day', () => {
    const timing = {
      repeat: {
        period: 48,
      },
    };

    const expected = '*/30 * * * *';

    const result = convertTimingToCron(timing);

    expect(result).toStrictEqual(expected);
  });

  test('cron pattern for specific days of the week', () => {
    const timing = {
      repeat: {
        dayOfWeek: ['mon', 'wed', 'fri'] as ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[],
      },
    };

    const expected = '0 */24 * * 1,3,5';

    const result = convertTimingToCron(timing);

    expect(result).toStrictEqual(expected);
  });

  test('cron pattern for no repeat period or days of the week', () => {
    const timing = {};

    const expected = undefined;

    const result = convertTimingToCron(timing);

    expect(result).toStrictEqual(expected);
  });
});

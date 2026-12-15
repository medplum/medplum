// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  DEFAULT_MAX_SEARCH_COUNT,
  isValidCronString,
  normalizeErrorString,
  OperationOutcomeError,
} from '@medplum/core';
import type { Bot } from '@medplum/fhirtypes';
import type { SystemRepository } from '../../fhir/repo';
import { getLogger } from '../../logger';
import { convertTimingToCron } from '../../workers/cron';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) =>
    runCustomMigration(repo, job, jobData, (_client, results) => migrateBotCronTiming(repo, results)),
};

// Bot.cronTiming is removed in v6 and writes reject new ones, so each remaining one is rewritten to the cronString
// it already runs on; the schedule is unchanged, so the cron worker leaves its job alone.
async function migrateBotCronTiming(repo: SystemRepository, results: MigrationActionResult[]): Promise<void> {
  const start = Date.now();
  let migratedCount = 0;
  let failedCount = 0;
  await repo.processAllResources<Bot>(
    // Cursor pagination: an updated Bot moves past the cursor and is revisited, where offset pages would shift and skip Bots
    { resourceType: 'Bot', count: DEFAULT_MAX_SEARCH_COUNT, sortRules: [{ code: '_lastUpdated' }] },
    async (bot) => {
      if (!bot.cronTiming) {
        return;
      }
      try {
        await repo.updateResource<Bot>(moveCronTimingToCronString(bot));
        migratedCount++;
      } catch (err) {
        // A Bot whose stored data no longer validates must not block the v6 upgrade for every other Bot
        if (!(err instanceof OperationOutcomeError)) {
          throw err;
        }
        getLogger().error('Unable to migrate Bot.cronTiming', { botId: bot.id, error: normalizeErrorString(err) });
        failedCount++;
      }
    }
  );
  results.push({ name: 'migrateBotCronTiming', durationMs: Date.now() - start, migratedCount, failedCount });
}

// Keeps the schedule getCronStringForBot gives the Bot; a value that never produced one is dropped, since bot-1 rejects it
function moveCronTimingToCronString(bot: Bot): Bot {
  const converted = bot.cronTiming && convertTimingToCron(bot.cronTiming);
  const scheduled = converted || bot.cronString;
  const result = { ...bot, cronString: scheduled && isValidCronString(scheduled) ? scheduled : undefined };
  delete result.cronTiming;

  if (bot.cronString && bot.cronString !== result.cronString) {
    // Logged so it can be recovered
    getLogger().warn('Dropping Bot.cronString that never ran', {
      botId: bot.id,
      cronString: bot.cronString,
      replacement: result.cronString,
    });
  }
  if (converted && converted !== result.cronString) {
    // Only an illegal Timing (e.g. a negative period) gets here
    getLogger().warn('Dropping Bot.cronTiming that converts to an invalid cron string', {
      botId: bot.id,
      cronString: converted,
    });
  }
  return result;
}

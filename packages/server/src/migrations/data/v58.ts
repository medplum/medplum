// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_MAX_SEARCH_COUNT, isValidCronString } from '@medplum/core';
import type { Bot } from '@medplum/fhirtypes';
import type { SystemRepository } from '../../fhir/repo';
import { globalLogger } from '../../logger';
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
  await repo.processAllResources<Bot>(
    // Cursor pagination: an updated Bot moves past the cursor and is revisited, where offset pages would shift and skip Bots
    { resourceType: 'Bot', count: DEFAULT_MAX_SEARCH_COUNT, sortRules: [{ code: '_lastUpdated' }] },
    async (bot) => {
      if (!bot.cronTiming) {
        return;
      }
      const { cronTiming, ...rest } = bot;
      const converted = convertTimingToCron(cronTiming);
      let cronString = bot.cronString;
      if (converted && isValidCronString(converted)) {
        if (bot.cronString && bot.cronString !== converted) {
          // cronTiming takes precedence, so this cronString never ran; log it so it can be recovered
          globalLogger.warn('Overwriting Bot.cronString that cronTiming overrode', {
            botId: bot.id,
            cronString: bot.cronString,
            replacement: converted,
          });
        }
        cronString = converted;
      } else if (converted) {
        // Only an illegal Timing (e.g. a negative period) gets here; bot-1 would reject it as a cronString
        globalLogger.warn('Dropping Bot.cronTiming that converts to an invalid cron string', {
          botId: bot.id,
          cronString: converted,
        });
      }
      await repo.updateResource<Bot>({ ...rest, cronString });
      migratedCount++;
    }
  );
  results.push({ name: 'migrateBotCronTiming', durationMs: Date.now() - start, migratedCount });
}

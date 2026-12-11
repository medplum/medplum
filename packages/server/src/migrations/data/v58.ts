// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  DEFAULT_MAX_SEARCH_COUNT,
  isObject,
  isValidCronString,
  normalizeErrorString,
  OperationOutcomeError,
  Operator,
} from '@medplum/core';
import type { Bot, Timing } from '@medplum/fhirtypes';
import type { SystemRepository } from '../../fhir/repo';
import { getLogger } from '../../logger';
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { MigrationActionResult } from '../types';
import type { CustomPostDeployMigration } from './types';

export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) =>
    runCustomMigration(repo, job, jobData, (_client, results) => migrateBotCronTiming(repo, results)),
};

/** A Bot as stored before v6 removed `Bot.cronTiming`. */
export type LegacyBot = Bot & { cronTiming?: Timing };

const daysOfWeekConversion = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

// Bot.cronTiming is removed in v6 and writes reject new ones, so each remaining one is rewritten to the cronString
// it already runs on; the schedule is unchanged, so the cron worker leaves its job alone.
async function migrateBotCronTiming(repo: SystemRepository, results: MigrationActionResult[]): Promise<void> {
  const start = Date.now();
  let migratedCount = 0;
  let failedCount = 0;
  await repo.processAllResources<LegacyBot>(
    {
      resourceType: 'Bot',
      count: DEFAULT_MAX_SEARCH_COUNT,
      filters: [{ code: '_lastUpdated', operator: Operator.LESS_THAN_OR_EQUALS, value: new Date(start).toISOString() }],
      sortRules: [{ code: '_lastUpdated' }],
    },
    async (bot) => {
      if (!bot.cronTiming) {
        return;
      }
      try {
        await repo.updateResource<Bot>(moveCronTimingToCronString(bot), { ifMatch: bot.meta?.versionId });
        migratedCount++;
      } catch (err) {
        // Keep going so every Bot that needs a super admin's attention is logged before the migration fails
        if (!(err instanceof OperationOutcomeError)) {
          throw err;
        }
        getLogger().error('Unable to migrate Bot.cronTiming', { botId: bot.id, error: normalizeErrorString(err) });
        failedCount++;
      }
    }
  );
  results.push({ name: 'migrateBotCronTiming', durationMs: Date.now() - start, migratedCount, failedCount });

  // A Bot left with cronTiming would silently lose its schedule in v6, so it blocks the upgrade until fixed
  if (failedCount) {
    throw new Error(`Failed to migrate Bot.cronTiming on ${failedCount} bot(s)`);
  }
}

// Keeps the schedule the cron worker ran the Bot on before v6; a value that never produced one is dropped, since bot-1 rejects it
function moveCronTimingToCronString(bot: LegacyBot): Bot {
  const converted = bot.cronTiming && convertTimingToCron(bot.cronTiming);
  const scheduled = converted || bot.cronString;
  const result: LegacyBot = { ...bot, cronString: scheduled && isValidCronString(scheduled) ? scheduled : undefined };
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
    // Only a malformed Timing gets here, e.g. a negative period or an unknown dayOfWeek code
    getLogger().warn('Dropping Bot.cronTiming that converts to an invalid cron string', {
      botId: bot.id,
      cronString: converted,
    });
  }
  if (converted && converted === result.cronString && !isWellFormedTiming(bot.cronTiming)) {
    // The Bot already runs on this schedule, so it is kept, but it came from malformed data and may not be intended
    getLogger().warn('Keeping schedule converted from a malformed Bot.cronTiming', {
      botId: bot.id,
      cronTiming: bot.cronTiming,
      cronString: converted,
    });
  }
  return result;
}

// Whether the fields convertTimingToCron reads have the types and codes it expects
function isWellFormedTiming(timing: unknown): boolean {
  if (!isObject(timing) || Array.isArray(timing)) {
    return false;
  }
  const repeat = timing.repeat;
  if (repeat === undefined) {
    return true;
  }
  if (!isObject(repeat) || Array.isArray(repeat)) {
    return false;
  }
  const { period, dayOfWeek } = repeat;
  return (
    (period === undefined || typeof period === 'number') &&
    (dayOfWeek === undefined ||
      (Array.isArray(dayOfWeek) && dayOfWeek.every((day) => Object.hasOwn(daysOfWeekConversion, day))))
  );
}

/**
 * Converts a Timing to the cron string the cron worker scheduled it as before v6.
 * @param timing - The Bot's cronTiming.
 * @returns The cron string, or undefined if the Timing has no repeat.
 */
export function convertTimingToCron(timing: Timing): string | undefined {
  let minute = '0';
  let hour = '*';
  // The timing input doesn't have a feature for this
  const dayOfMonth = '*';
  // The timing input doesn't have a feature for this
  const month = '*';
  let dayOfWeek = '*';

  if (!timing.repeat) {
    return undefined;
  }

  // if period isn't available, we'll have it at 1
  const repeat = timing.repeat.period ? timing.repeat.period : 1;

  // Keep it a max rate of Once a minute for the time being
  if (repeat > 24 && repeat < 60) {
    // If more than once an hour we'll need to add to the rate of every Nth min
    const timesAnHour = Math.ceil((24 * 60) / repeat);
    minute = `*/${timesAnHour}`;
  } else {
    const timesADay = Math.ceil(24 / repeat);
    hour = `*/${timesADay}`;
  }

  // Days of the week
  const days = timing.repeat.dayOfWeek;
  if (days) {
    const daysCronFormat = [];
    for (const day of days) {
      daysCronFormat.push(daysOfWeekConversion[day]);
    }
    dayOfWeek = daysCronFormat.join(',');
  }
  return `${minute} ${hour} ${dayOfMonth} ${month} ${dayOfWeek}`;
}

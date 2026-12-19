// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Bot, Timing } from '@medplum/fhirtypes';
import { DatabaseMode, getDatabasePool } from '../../database';
import { buildResourceCacheDelete, writeResourceCache } from '../../fhir/repository/resource-cache';
import { GLOBAL_SHARD_ID } from '../../fhir/sharding';

export type LegacyCronTimingBot = WithId<Bot> & { cronTiming?: Timing };

/**
 * Stores a legacy `Bot.cronTiming` directly, bypassing validation that rejects it.
 * @param bot - The stored Bot.
 * @param cronTiming - The legacy schedule to store on it.
 * @returns The Bot as now stored.
 */
export async function writeLegacyBotCronTiming(bot: WithId<Bot>, cronTiming: Timing): Promise<LegacyCronTimingBot> {
  const legacy = { ...bot, cronTiming };
  await getDatabasePool(DatabaseMode.WRITER, GLOBAL_SHARD_ID).query('UPDATE "Bot" SET content = $1 WHERE id = $2', [
    JSON.stringify(legacy),
    bot.id,
  ]);
  await writeResourceCache([buildResourceCacheDelete('Bot', [bot.id])]);
  return legacy;
}

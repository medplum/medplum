// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
/*
 * This is a generated file
 * Do not edit manually.
 */

import type { PoolClient } from 'pg';
import * as fns from '../migrate-functions';

// prettier-ignore
export async function run(client: PoolClient): Promise<void> {
  const results: { name: string; durationMs: number }[] = []
  await fns.query(client, results, `ALTER TABLE IF EXISTS "Provenance" ADD COLUMN IF NOT EXISTS "__activity" UUID[]`);
  await fns.query(client, results, `ALTER TABLE IF EXISTS "Provenance" ADD COLUMN IF NOT EXISTS "__activityText" TEXT[]`);
  await fns.query(client, results, `ALTER TABLE IF EXISTS "Provenance" ADD COLUMN IF NOT EXISTS "__activitySort" TEXT`);
};

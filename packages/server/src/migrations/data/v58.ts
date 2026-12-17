// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { prepareCustomMigrationJobData, runCustomMigration } from '../../workers/post-deploy-migration';
import type { CustomPostDeployMigration } from './types';

// v58 moved Bot.cronTiming to cronString. It must complete on 5.x before a server can start on 6.0.0, so a 6.x
// server only ever runs it against data that has no cronTiming left.
export const migration: CustomPostDeployMigration = {
  type: 'custom',
  prepareJobData: prepareCustomMigrationJobData,
  run: async (repo, job, jobData) => runCustomMigration(repo, job, jobData, async () => undefined),
};

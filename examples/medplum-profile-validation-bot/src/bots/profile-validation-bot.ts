// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

// Advisory profile validation for an asynchronous create/update Subscription.
// Validates a temporary copy of each saved resource against the configured profiles that apply to
// it and reports violations without blocking writes. Never edits the validated resource.
// Keep advisory profiles out of enforced defaultProfile and stored meta.profile until adoption.

import type { BotEvent, MedplumClient } from '@medplum/core';
import type { Resource, Task } from '@medplum/fhirtypes';
import { applicableProfiles, readConfig } from '../common/config';
import {
  cancelViolationTask,
  completeViolationTask,
  findOpenViolationTasks,
  logViolation,
  openViolationTask,
} from '../common/report';
import { resolveProfile, validateAgainstProfile } from '../common/validate';

export async function handler(medplum: MedplumClient, event: BotEvent<Resource>): Promise<void> {
  const config = readConfig(event.secrets ?? {});
  const resource = event.input;
  if (!resource?.resourceType || !resource.id) {
    throw new Error('Profile validation requires a saved resource. Configure create/update-only Subscriptions.');
  }

  // Decide every rule before any I/O, so a bad "when" fails the run without partial reporting.
  const profileUrls = applicableProfiles(config, resource);
  const useTasks = config.report.has('task');
  const openTasks: Map<string, Task> = useTasks ? await findOpenViolationTasks(medplum, resource) : new Map();

  for (const profileUrl of profileUrls) {
    const profile = await resolveProfile(medplum, resource.resourceType, profileUrl);
    const issues = await validateAgainstProfile(medplum, resource, profileUrl);
    if (issues.length > 0) {
      if (config.report.has('log')) {
        logViolation(resource, profile, issues);
      }
      if (useTasks) {
        await openViolationTask(medplum, resource, profile, issues);
      }
    } else {
      const openTask = openTasks.get(profileUrl);
      if (openTask) {
        await completeViolationTask(medplum, openTask);
      }
    }
  }

  // Open Tasks for profiles that no longer apply would otherwise never close.
  for (const [profileUrl, task] of openTasks) {
    if (!profileUrls.includes(profileUrl)) {
      await cancelViolationTask(medplum, task);
    }
  }
}

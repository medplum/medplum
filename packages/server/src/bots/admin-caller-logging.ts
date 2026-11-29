// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Login, Project, ProjectMembership } from '@medplum/fhirtypes';
import { getLogger } from '../logger';
import { LogThrottle } from '../util/logthrottle';

// Temporary diagnostics: find runAsUser Bots that rely on their caller's admin rights.
const botAdminCallerLogThrottle = new LogThrottle(10 * 60 * 1000);

/**
 * Returns true if the login belongs to Bot code running with a project admin's or super admin's identity.
 * Bot logins have `authMethod: 'execute'`; the membership is the caller's (not a Bot's) when the Bot has `runAsUser`.
 * @param login - The login.
 * @param membership - The login's membership.
 * @param project - The membership's project.
 * @returns True if a Bot is running as an admin caller.
 */
export function isBotRunningAsAdminCaller(login: Login, membership: ProjectMembership, project: Project): boolean {
  return (
    login.authMethod === 'execute' &&
    !membership.profile?.reference?.startsWith('Bot/') &&
    Boolean(membership.admin || project.superAdmin)
  );
}

/**
 * Logs, throttled per login and target, an admin-only action taken by a Bot running as an admin caller.
 * @param loginId - The Bot's login ID, which joins to the "Bot login created for admin caller" log line.
 * @param target - What was accessed, such as a resource type and interaction or an HTTP route.
 */
export function logBotAdminCallerAccess(loginId: string, target: string): void {
  botAdminCallerLogThrottle.maybeLog(`${loginId}|${target}`, (suppressed) => {
    getLogger().warn('Bot used admin caller access', { loginId, target, suppressed });
  });
}

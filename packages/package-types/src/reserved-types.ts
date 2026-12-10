// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

// Copies of the lists in core's `access.ts`, since this package does not depend on
// `@medplum/core`. The CLI tests check them against core.

/** Core's `projectAdminResourceTypes`: only project admins may read or write these. */
export const PROJECT_ADMIN_RESOURCE_TYPES = [
  'AccessPolicy',
  'Cron',
  'Package',
  'PackageRelease',
  'PackageInstallation',
  'Project',
  'ProjectMembership',
  'User',
  'UserSecurityRequest',
];

/** Core's `protectedResourceTypes`: only the system may read or write these. */
export const PROTECTED_RESOURCE_TYPES = ['DomainConfiguration', 'Enterprise', 'JsonWebKey', 'Login'];

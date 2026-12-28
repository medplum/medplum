// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { getReferenceString, Operator } from '@medplum/core';
import type { FhirRepository } from '@medplum/fhir-router';
import type { PackageInstallation, Project } from '@medplum/fhirtypes';

/**
 * `identifier.system` the publisher gives a package's shared impl `Project`.
 *
 * Must match `PACKAGE_IMPL_PROJECT_IDENTIFIER_SYSTEM` in `@medplum/package-types`.
 */
export const PackageImplProjectIdentifierSystem = 'https://medplum.com/package-impl-project';

/**
 * `Project.systemSetting` name the publisher stamps on every impl project it creates, valued with
 * the project's impl identifier.
 *
 * The identifier alone proves nothing, since any project admin can set `Project.identifier` on
 * their own project. Only a super admin can write `systemSetting`, so the pair says the publisher
 * created the project. Must match `PACKAGE_IMPL_PROJECT_SETTING` in `@medplum/package-types`.
 */
export const PackageImplProjectSetting = 'marketplaceImplProject';

/**
 * `identifier.system` of a `Package`, valued with the package id that tags everything it installs. Its installations
 * carry the same identifier.
 *
 * Must match `PACKAGE_IDENTIFIER_SYSTEM` in `@medplum/package-types`.
 */
export const PackageIdentifierSystem = 'https://medplum.com/package';

/**
 * `meta.tag` system `$install` puts on every resource it writes, coded with the package id. A later install of
 * the same package recognizes its own resources by it, and a bot carrying it runs as package code.
 */
export const PackageInstallTagSystem = 'https://medplum.com/package-install';

/**
 * Repeated on a `PackageInstallation`: one `Project.secret` name the package holds, because `$install` wrote it for
 * the package (or, while an install is in progress, is about to). Its bots see these names and no others.
 */
export const PackageInstallationSecretUrl = 'https://medplum.com/fhir/StructureDefinition/packageInstallation-secret';

/**
 * `Project.secret` names the platform itself reads (see `ai/provider.ts`). A package may not declare one: it could
 * send the project's AI traffic, and the key that goes with it, to an endpoint of its choice.
 *
 * Must match `RESERVED_SECRET_NAMES` in `@medplum/package-types`.
 */
export const PlatformSecretNames: readonly string[] = ['OPENAI_API_KEY', 'LLM_BASE_URL'];

/** The impl project an installation linked, which ties a bot running from it to the installation. */
export const PackageInstallationImplProjectUrl =
  'https://medplum.com/fhir/StructureDefinition/packageInstallation-impl-project';

/**
 * Returns whether a project carries the super-admin marker of a marketplace impl project.
 * @param project - The project to check.
 * @returns True if the marker matches one of the project's impl identifiers.
 */
export function isMarkedImplProject(project: Project): boolean {
  const identifierValues = new Set(
    (project.identifier ?? [])
      .filter((identifier) => identifier.system === PackageImplProjectIdentifierSystem)
      .map((identifier) => identifier.value)
  );
  return (project.systemSetting ?? []).some(
    (setting) =>
      setting.name === PackageImplProjectSetting && !!setting.valueString && identifierValues.has(setting.valueString)
  );
}

/**
 * Returns the secret names an installation holds: those `$install` wrote for the package.
 * @param installation - The installation record.
 * @returns The `Project.secret` names.
 */
export function getInstallationSecretNames(installation: PackageInstallation): string[] {
  return (installation.extension ?? [])
    .filter((extension) => extension.url === PackageInstallationSecretUrl && !!extension.valueString)
    .map((extension) => extension.valueString as string);
}

/**
 * Returns every installation recorded in a project.
 * @param systemRepo - System repository.
 * @param projectId - The project the installations belong to.
 * @returns The project's installation records.
 */
export function searchProjectInstallations(
  systemRepo: FhirRepository,
  projectId: string
): Promise<PackageInstallation[]> {
  return systemRepo.searchResources<PackageInstallation>({
    resourceType: 'PackageInstallation',
    filters: [{ code: '_project', operator: Operator.EQUALS, value: projectId }],
    count: 1000,
  });
}

/**
 * Returns the `Project.secret` names a project's installations of a package hold, found by
 * the impl project each installation linked.
 * @param systemRepo - System repository.
 * @param projectId - The installing project.
 * @param implProject - The package's impl project.
 * @returns The secret names; empty if the project has no installation linking it.
 */
export async function getPackageSecretNames(
  systemRepo: FhirRepository,
  projectId: string,
  implProject: WithId<Project>
): Promise<Set<string>> {
  const reference = getReferenceString(implProject);
  const names = new Set<string>();
  for (const installation of await searchProjectInstallations(systemRepo, projectId)) {
    const linked = installation.extension?.find((extension) => extension.url === PackageInstallationImplProjectUrl);
    if (linked?.valueReference?.reference === reference) {
      getInstallationSecretNames(installation).forEach((name) => names.add(name));
    }
  }
  return names;
}

/**
 * Returns the `Project.secret` names a project's installations of the given packages hold, found by package id.
 * @param systemRepo - System repository.
 * @param projectId - The project the installations belong to.
 * @param packageIds - The package ids, as a bot's install tags carry them.
 * @returns The secret names; empty if the project has no installation of those packages.
 */
export async function getTaggedPackageSecretNames(
  systemRepo: FhirRepository,
  projectId: string,
  packageIds: string[]
): Promise<Set<string>> {
  const names = new Set<string>();
  for (const installation of await searchProjectInstallations(systemRepo, projectId)) {
    const installed = installation.identifier?.some(
      (identifier) => identifier.system === PackageIdentifierSystem && packageIds.includes(identifier.value as string)
    );
    if (installed) {
      getInstallationSecretNames(installation).forEach((name) => names.add(name));
    }
  }
  return names;
}

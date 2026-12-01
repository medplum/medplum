// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

export const SETTINGS_BASE_URL = '/Settings';
export const BILLING_SETTINGS_BASE_URL = `${SETTINGS_BASE_URL}/Billing`;

/** The sections of the billing settings. */
export type BillingSettingsSection = 'Organizations' | 'Practitioners' | 'Payers' | 'Directory';

/**
 * A billing settings section with the URL path it lives at, relative to the billing settings root. The Payers
 * section lists Organizations, so its path names the resource type: `Payers/Organization`, and
 * `Payers/Organization/:id` for an open payer.
 */
export interface BillingSettingsSectionInfo {
  readonly label: string;
  readonly value: BillingSettingsSection;
  readonly path: string;
}

export const BILLING_SETTINGS_SECTIONS: readonly BillingSettingsSectionInfo[] = [
  { label: 'Billing Organizations', value: 'Organizations', path: 'Organizations' },
  { label: 'Billing Practitioners', value: 'Practitioners', path: 'Practitioners' },
  { label: 'Enrolled Payers', value: 'Payers', path: 'Payers/Organization' },
  { label: 'Payer Directory', value: 'Directory', path: 'Directory' },
];

export interface BillingSettingsLocation {
  readonly section: BillingSettingsSectionInfo;
  readonly resourceId?: string;
}

/**
 * Reads the section and the linked resource out of a billing settings path. A payer ID without the
 * `Organization` segment is accepted too.
 * @param path - The URL path below the billing settings root.
 * @returns The section and, when the path opens one, the ID of the resource it opens.
 */
export function parseBillingSettingsPath(path: string | undefined): BillingSettingsLocation {
  const segments = (path ?? '').split('/').filter(Boolean);
  const section =
    BILLING_SETTINGS_SECTIONS.find((s) => s.value.toLowerCase() === segments[0]?.toLowerCase()) ??
    BILLING_SETTINGS_SECTIONS[0];
  const rest = segments.slice(1);
  if (section.value === 'Payers' && rest[0]?.toLowerCase() === 'organization') {
    rest.shift();
  }
  const hasResources = section.value !== 'Directory';
  return { section, resourceId: hasResources ? rest[0] : undefined };
}

/**
 * Builds the billing settings path for a section and, optionally, the resource to open on it.
 * @param section - The section.
 * @param resourceId - The ID of the resource to open, or `NEW_BILLING_ORGANIZATION_ID`.
 * @returns The URL path below the billing settings root.
 */
export function billingSettingsPath(section: BillingSettingsSection, resourceId?: string): string {
  const base = BILLING_SETTINGS_SECTIONS.find((s) => s.value === section)?.path ?? BILLING_SETTINGS_SECTIONS[0].path;
  return resourceId ? `${base}/${resourceId}` : base;
}

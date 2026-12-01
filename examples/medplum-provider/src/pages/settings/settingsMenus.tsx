// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { NavbarMenu } from '@medplum/react';
import {
  IconArrowBarLeft,
  IconBook2,
  IconBuildingBank,
  IconBuildingHospital,
  IconListCheck,
  IconStethoscope,
  IconUserCircle,
} from '@tabler/icons-react';
import type { JSX } from 'react';
import type { BillingSettingsSection } from '../../utils/billingSettings';
import { BILLING_SETTINGS_BASE_URL, BILLING_SETTINGS_SECTIONS, SETTINGS_BASE_URL } from '../../utils/billingSettings';

export const ELIGIBILITY_SETTINGS_URL = `${SETTINGS_BASE_URL}/Eligibility`;

const BILLING_SECTION_ICONS: Record<BillingSettingsSection, JSX.Element> = {
  Organizations: <IconBuildingHospital />,
  Practitioners: <IconStethoscope />,
  Payers: <IconBuildingBank />,
  Directory: <IconBook2 />,
};

/**
 * Whether a pathname is inside the settings area, which swaps the app navbar for the settings navbar.
 * @param pathname - The current pathname.
 * @returns True when the pathname is under `/Settings`.
 */
export function isSettingsPathname(pathname: string): boolean {
  return isUnder(pathname, SETTINGS_BASE_URL);
}

/**
 * The navbar menus of the settings area: a link back to the app, then one group per settings category.
 * @param accountUrl - The signed-in user's profile under `/Settings`, e.g. `/Settings/Practitioner/123`.
 * @param hasBilling - Whether the project has the billing feature.
 * @returns The settings navbar menus.
 */
export function getSettingsMenus(accountUrl: string, hasBilling: boolean): NavbarMenu[] {
  const menus: NavbarMenu[] = [
    { links: [{ icon: <IconArrowBarLeft />, label: 'Back to app', href: '/' }] },
    { title: 'Personal', links: [{ icon: <IconUserCircle />, label: 'Account', href: accountUrl }] },
    {
      title: 'Eligibility',
      links: [{ icon: <IconListCheck />, label: 'Service Types', href: ELIGIBILITY_SETTINGS_URL }],
    },
  ];
  if (hasBilling) {
    menus.push({
      title: 'Candid Billing',
      links: BILLING_SETTINGS_SECTIONS.map((section) => ({
        icon: BILLING_SECTION_ICONS[section.value],
        label: section.label,
        href: `${BILLING_SETTINGS_BASE_URL}/${section.path}`,
      })),
    });
  }
  return menus;
}

/**
 * The navbar only highlights a link whose href is exactly the pathname, so a pathname below a settings link (an
 * open resource or a tab) resolves to that link.
 * @param pathname - The current pathname.
 * @param menus - The settings navbar menus.
 * @returns The href of the settings link the pathname is under, or the pathname itself.
 */
export function getSettingsNavbarPathname(pathname: string, menus: NavbarMenu[]): string {
  const links = menus.flatMap((menu) => menu.links ?? []);
  return links.find((link) => isUnder(pathname, link.href))?.href ?? pathname;
}

function isUnder(pathname: string, base: string): boolean {
  const lower = pathname.toLowerCase();
  const baseLower = base.toLowerCase();
  return lower === baseLower || lower.startsWith(`${baseLower}/`);
}

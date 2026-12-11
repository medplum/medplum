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

export const SETTINGS_BASE_URL = '/Settings';
export const ELIGIBILITY_SETTINGS_URL = `${SETTINGS_BASE_URL}/Eligibility`;
export const BILLING_SETTINGS_BASE_URL = `${SETTINGS_BASE_URL}/Billing`;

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
      links: [
        {
          icon: <IconBuildingHospital />,
          label: 'Billing Organizations',
          href: `${BILLING_SETTINGS_BASE_URL}/Organizations`,
        },
        {
          icon: <IconStethoscope />,
          label: 'Billing Practitioners',
          href: `${BILLING_SETTINGS_BASE_URL}/Practitioners`,
        },
        {
          icon: <IconBuildingBank />,
          label: 'Enrolled Payers',
          href: `${BILLING_SETTINGS_BASE_URL}/Payers/Organization`,
        },
        { icon: <IconBook2 />, label: 'Payer Directory', href: `${BILLING_SETTINGS_BASE_URL}/Directory` },
      ],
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

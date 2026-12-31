// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Flex, Menu, Text, Tooltip } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import type { MedplumClient } from '@medplum/core';
import { locationUtils } from '@medplum/core';
import type { Claim, Media } from '@medplum/fhirtypes';
import { IconChevronRight, IconDownload, IconFileText } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';

/** Menu icons, dimmed like the task list's Filter Tasks menu. */
export const MENU_ICON_COLOR = 'var(--mantine-color-dimmed)';

/**
 * A menu item that may be unavailable, with why in a tooltip rather than under it. A disabled item gets no hover
 * events, so the tooltip hangs on a wrapper around it.
 * @param props - The item, and why it's unavailable, if it is.
 * @param props.reason - Why the item is unavailable; none shows it as is.
 * @param props.children - The menu item.
 * @returns The item, with its tooltip when unavailable.
 */
export function UnavailableReason(props: { readonly reason?: string; readonly children: ReactNode }): JSX.Element {
  if (!props.reason) {
    return <>{props.children}</>;
  }
  return (
    <Tooltip label={props.reason} position="left" openDelay={200} withinPortal>
      <div>{props.children}</div>
    </Tooltip>
  );
}

/**
 * Exports a claim as a CMS 1500 form and opens the PDF in a new tab.
 * @param medplum - The Medplum client.
 * @param claim - The claim.
 */
export async function exportClaimAsCms1500(medplum: MedplumClient, claim: Claim): Promise<void> {
  const response = await medplum.post<Media>(medplum.fhirUrl('Claim', '$export'), {
    resourceType: 'Parameters',
    parameter: [{ name: 'resource', resource: claim }],
  });
  if (response.resourceType !== 'Media' || !response.content?.url) {
    throw new Error('Failed to download PDF');
  }
  locationUtils.openInNewTab(response.content.url);
}

/**
 * A claim menu's Export Claim item, with the export formats in a submenu that opens on hover, like the task list's
 * filter submenus. Formats without an export yet say so.
 * @param props - The ExportClaimSubmenu React props.
 * @param props.onCms1500 - Exports the claim as a CMS 1500 form.
 * @returns The menu item.
 */
export function ExportClaimSubmenu(props: { readonly onCms1500: () => void }): JSX.Element {
  const comingSoon = (name: string) => () =>
    showNotification({ title: name, message: `Please contact sales to enable ${name} export`, color: 'blue' });
  return (
    <Menu.Item p={0}>
      <Menu trigger="hover" position="right-start" offset={{ mainAxis: 0, crossAxis: -8 }} shadow="md" radius="md">
        <Menu.Target>
          <Flex align="center" justify="space-between" w="100%" px="sm" py="xs" style={{ cursor: 'default' }}>
            <Flex align="center" gap="xs">
              <IconDownload size={16} color={MENU_ICON_COLOR} />
              <Text size="sm">Export Claim</Text>
            </Flex>
            <IconChevronRight size={16} color={MENU_ICON_COLOR} />
          </Flex>
        </Menu.Target>
        <Menu.Dropdown className="filter-submenu-dropdown">
          <Menu.Item leftSection={<IconFileText size={16} color={MENU_ICON_COLOR} />} onClick={props.onCms1500}>
            <Text size="sm">CMS 1500 Form</Text>
          </Menu.Item>
          <Menu.Item leftSection={<IconFileText size={16} color={MENU_ICON_COLOR} />} onClick={comingSoon('EDI X12')}>
            <Text size="sm">EDI X12</Text>
          </Menu.Item>
          <Menu.Item
            leftSection={<IconFileText size={16} color={MENU_ICON_COLOR} />}
            onClick={comingSoon('NUCC Crosswalk')}
          >
            <Text size="sm">NUCC Crosswalk CSV</Text>
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </Menu.Item>
  );
}

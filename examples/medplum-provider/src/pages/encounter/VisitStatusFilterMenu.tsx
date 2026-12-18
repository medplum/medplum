// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ActionIcon, Divider, Indicator, Menu, Text, Tooltip } from '@mantine/core';
import type { Encounter } from '@medplum/fhirtypes';
import { IconCheck, IconFilter2Plus, IconX } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useState } from 'react';
import { VISIT_STATUS_LABELS } from './VisitStatusFilterMenu.utils';

interface VisitStatusFilterMenuProps {
  readonly statuses: Encounter['status'][];
  readonly selected: Encounter['status'][];
  readonly onToggle: (status: Encounter['status']) => void;
  readonly onClear: () => void;
}

/**
 * Filters the visit list by status, like the Tasks filter.
 * @param props - The component props.
 * @returns The filter menu.
 */
export function VisitStatusFilterMenu(props: VisitStatusFilterMenuProps): JSX.Element {
  const { statuses, selected, onToggle, onClear } = props;
  const [opened, setOpened] = useState(false);

  return (
    <Menu shadow="md" width={200} position="bottom-start" radius="md" opened={opened} onChange={setOpened}>
      <Menu.Target>
        <Tooltip label="Filter Visits" position="bottom" openDelay={500} disabled={opened}>
          <Indicator disabled={selected.length === 0} color="blue" size={8} offset={5}>
            <ActionIcon
              variant="transparent"
              size={32}
              radius="xl"
              aria-label="Filter visits"
              className="outline-icon-button"
              data-opened={opened || undefined}
            >
              <IconFilter2Plus size={16} />
            </ActionIcon>
          </Indicator>
        </Tooltip>
      </Menu.Target>

      <Menu.Dropdown>
        <Menu.Label c="light-dark(var(--mantine-color-gray-7), var(--mantine-color-dark-1))">
          Filter by Status
        </Menu.Label>
        {statuses.map((status) => (
          <Menu.Item
            key={status}
            onClick={() => onToggle(status)}
            rightSection={
              selected.includes(status) ? <IconCheck size={16} color="var(--mantine-color-blue-6)" /> : null
            }
          >
            <Text size="sm">{VISIT_STATUS_LABELS[status]}</Text>
          </Menu.Item>
        ))}
        {selected.length > 0 && (
          <>
            <Divider my={4} mx={4} />
            <Menu.Item leftSection={<IconX size={16} color="var(--mantine-color-dimmed)" />} onClick={onClear}>
              <Text size="sm">Clear All Filters</Text>
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import { Button, Popover } from '@mantine/core';
import { IconChevronDown } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { useState } from 'react';
import classes from './PopoverButton.module.css';

export interface PopoverButtonProps {
  readonly label: ReactNode;
  readonly size?: ButtonProps['size'];
  /** Renders the dropdown. `close` shuts the popover, for picks that should. */
  readonly children: (close: () => void) => ReactNode;
}

export function PopoverButton(props: PopoverButtonProps): JSX.Element {
  const { label, size = 'compact-sm', children } = props;
  const [opened, setOpened] = useState(false);

  return (
    <Popover opened={opened} onChange={setOpened} position="bottom-start" shadow="md" trapFocus>
      <Popover.Target>
        <Button
          variant="subtle"
          color="gray"
          size={size}
          classNames={{ label: classes.label }}
          rightSection={<IconChevronDown size={14} />}
          onClick={() => setOpened((o) => !o)}
        >
          {label}
        </Button>
      </Popover.Target>
      <Popover.Dropdown p="xs">{children(() => setOpened(false))}</Popover.Dropdown>
    </Popover>
  );
}

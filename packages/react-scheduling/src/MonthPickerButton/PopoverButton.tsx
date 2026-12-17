// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import { Button, Popover } from '@mantine/core';
import { IconChevronDown } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import classes from './PopoverButton.module.css';

export interface PopoverButtonProps {
  readonly label: ReactNode;
  readonly size?: ButtonProps['size'];
  readonly opened: boolean;
  /** Called with `true` when the button is clicked while closed, and `false` to close it again. */
  readonly onChange: (opened: boolean) => void;
  /** The dropdown's contents. */
  readonly children: ReactNode;
}

export function PopoverButton(props: PopoverButtonProps): JSX.Element {
  const { label, size = 'compact-sm', opened, onChange, children } = props;

  return (
    <Popover opened={opened} onChange={onChange} position="bottom-start" shadow="md" trapFocus>
      <Popover.Target>
        <Button
          variant="subtle"
          color="gray"
          size={size}
          classNames={{ label: classes.label }}
          rightSection={<IconChevronDown size={14} />}
          onClick={() => onChange(!opened)}
        >
          {label}
        </Button>
      </Popover.Target>
      <Popover.Dropdown p="xs">{children}</Popover.Dropdown>
    </Popover>
  );
}

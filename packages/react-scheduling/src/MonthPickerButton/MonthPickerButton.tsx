// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import { Button, Popover } from '@mantine/core';
import { IconChevronDown } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { useState } from 'react';
import classes from './MonthPickerButton.module.css';
import { MonthYearGrid } from './MonthYearGrid';

export interface MonthPickerButtonProps {
  readonly label: ReactNode;
  /** The month on show, which the picker opens on and marks. */
  readonly date: Date;
  readonly minDate?: Date;
  readonly size?: ButtonProps['size'];
  /** Called with local midnight on the first of the picked month. */
  readonly onChange: (month: Date) => void;
}

export function MonthPickerButton(props: MonthPickerButtonProps): JSX.Element {
  const { label, date, minDate, size = 'compact-sm', onChange } = props;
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
      <Popover.Dropdown p="xs">
        <MonthYearGrid
          month={date}
          minDate={minDate}
          onPickYear={onChange}
          onPickMonth={(month) => {
            onChange(month);
            setOpened(false);
          }}
        />
      </Popover.Dropdown>
    </Popover>
  );
}

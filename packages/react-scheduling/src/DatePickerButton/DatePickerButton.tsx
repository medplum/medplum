// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import { Divider, Group } from '@mantine/core';
import type { JSX, ReactNode } from 'react';
import { useState } from 'react';
import { MonthYearGrid } from '../MonthPickerButton/MonthYearGrid';
import { PopoverButton } from '../MonthPickerButton/PopoverButton';
import { DayGrid } from './DayGrid';

export interface DatePickerButtonProps {
  readonly label: ReactNode;
  /** The date the calendar is on. The pickers show its month, and the day grid marks it. */
  readonly date: Date;
  readonly size?: ButtonProps['size'];
  /** Called with local midnight on the 1st of a month picked by year, by month, or by the day grid's arrows. */
  readonly onChangeMonth: (month: Date) => void;
  /** Called with local midnight on the day picked. */
  readonly onPickDay: (day: Date) => void;
}

export function DatePickerButton(props: DatePickerButtonProps): JSX.Element {
  const { label, date, size, onChangeMonth, onPickDay } = props;
  // Every pick moves the calendar and leaves the popover open, so it can be paged through.
  const [opened, setOpened] = useState(false);

  return (
    <PopoverButton label={label} size={size} opened={opened} onChange={setOpened}>
      <Group align="flex-start" gap="xs" wrap="nowrap">
        <MonthYearGrid month={date} onPickYear={onChangeMonth} onPickMonth={onChangeMonth} />
        <Divider orientation="vertical" />
        <DayGrid date={date} onChangeMonth={onChangeMonth} onPickDay={onPickDay} />
      </Group>
    </PopoverButton>
  );
}

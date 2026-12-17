// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import { Divider, Group } from '@mantine/core';
import type { DayProps } from '@mantine/dates';
import { DatePicker } from '@mantine/dates';
import '@mantine/dates/styles.css';
import dayjs from 'dayjs';
import type { JSX, ReactNode } from 'react';
import { MonthYearGrid } from '../MonthPickerButton/MonthYearGrid';
import { PopoverButton } from '../MonthPickerButton/PopoverButton';
import type { DateTimeRange } from '../types';

export interface DatePickerButtonProps {
  readonly label: ReactNode;
  /** The date the calendar is on. The pickers show its month. */
  readonly date: Date;
  /** The days on show, `end` exclusive, marked in the day grid. Omitted when a whole month is on show. */
  readonly range?: DateTimeRange;
  readonly size?: ButtonProps['size'];
  /** Called with local midnight on the 1st of a month picked by year, by month, or by the day grid's arrows. */
  readonly onChangeMonth: (month: Date) => void;
  /** Called with local midnight on the day picked. */
  readonly onPickDay: (day: Date) => void;
}

export function DatePickerButton(props: DatePickerButtonProps): JSX.Element {
  const { label, date, range, size, onChangeMonth, onPickDay } = props;

  function getRangeDayProps(day: string): Partial<DayProps> {
    if (!range) {
      return {};
    }
    const first = dayjs(range.start).startOf('day');
    const last = dayjs(range.end).subtract(1, 'millisecond').startOf('day');
    const d = dayjs(day);
    if (d.isBefore(first) || d.isAfter(last)) {
      return {};
    }
    const isFirst = d.isSame(first, 'day');
    const isLast = d.isSame(last, 'day');
    return { inRange: true, firstInRange: isFirst, lastInRange: isLast, selected: isFirst || isLast };
  }

  return (
    // Every pick moves the calendar and leaves the popover open, so it can be paged through.
    <PopoverButton label={label} size={size}>
      {() => (
        <Group align="flex-start" gap="xs" wrap="nowrap">
          <MonthYearGrid month={date} onPickYear={onChangeMonth} onPickMonth={onChangeMonth} />
          <Divider orientation="vertical" />
          <DatePicker
            value={null}
            date={dayjs(date).startOf('month').format('YYYY-MM-DD')}
            onDateChange={(d) => onChangeMonth(dayjs(d).startOf('month').toDate())}
            onChange={(d) => {
              if (d) {
                onPickDay(dayjs(d).toDate());
              }
            }}
            // The year strip and month grid pick the month, so the header label doesn't open year or decade views.
            maxLevel="month"
            // Rows start on Sunday like the calendar's weeks, so a week's band stays on one row.
            firstDayOfWeek={0}
            ariaLabels={{ previousMonth: 'Previous month', nextMonth: 'Next month' }}
            getDayProps={getRangeDayProps}
          />
        </Group>
      )}
    </PopoverButton>
  );
}

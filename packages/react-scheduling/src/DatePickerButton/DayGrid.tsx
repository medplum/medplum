// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SimpleGrid, Stack, Text, UnstyledButton } from '@mantine/core';
import type { JSX, KeyboardEvent } from 'react';
import { PickerHeader } from '../MonthPickerButton/PickerHeader';
import classes from './DayGrid.module.css';

export interface DayGridProps {
  /** The day marked. The grid shows its month. */
  readonly date: Date;
  /** Called with local midnight on the 1st of the month before or after. */
  readonly onChangeMonth: (month: Date) => void;
  /** Called with local midnight on the day picked. */
  readonly onPickDay: (day: Date) => void;
}

const DAYS_PER_WEEK = 7;

const ARROW_KEY_DAYS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -DAYS_PER_WEEK,
  ArrowDown: DAYS_PER_WEEK,
};

// Only the marked day is a tab stop, so the arrow keys move between the month's other days.
function handleArrowKey(event: KeyboardEvent<HTMLButtonElement>): void {
  const offset = ARROW_KEY_DAYS[event.key];
  if (!offset) {
    return;
  }
  event.preventDefault();
  const days = Array.from(
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button:not([data-outside])') ?? []
  );
  days[days.indexOf(event.currentTarget) + offset]?.focus();
}

export function DayGrid(props: DayGridProps): JSX.Element {
  const { date, onChangeMonth, onPickDay } = props;
  const year = date.getFullYear();
  const month = date.getMonth();

  // Whole weeks, Sunday first like the calendar's, so the ends hold days of the months either side.
  const daysBefore = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const weeks = Math.ceil((daysBefore + daysInMonth) / DAYS_PER_WEEK);
  const days = Array.from({ length: weeks * DAYS_PER_WEEK }, (_, i) => new Date(year, month, 1 - daysBefore + i));

  const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
  const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
  const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });

  return (
    <Stack gap="xs" w={258}>
      <PickerHeader
        label={monthFormat.format(date)}
        previousLabel="Previous month"
        nextLabel="Next month"
        onPrevious={() => onChangeMonth(new Date(year, month - 1, 1))}
        onNext={() => onChangeMonth(new Date(year, month + 1, 1))}
      />
      <SimpleGrid cols={DAYS_PER_WEEK} spacing={1} verticalSpacing={1}>
        {days.slice(0, DAYS_PER_WEEK).map((day) => (
          // Each day's label already says its weekday.
          <Text key={day.getDay()} size="sm" c="dimmed" ta="center" pb={8} aria-hidden>
            {weekdayFormat.format(day).slice(0, 2)}
          </Text>
        ))}
        {days.map((day) => {
          const outside = day.getMonth() !== month;
          const selected = !outside && day.getDate() === date.getDate();
          return (
            <UnstyledButton
              key={day.getTime()}
              className={classes.day}
              mod={{ outside, selected, weekend: day.getDay() === 0 || day.getDay() === 6 }}
              aria-label={dayFormat.format(day)}
              aria-pressed={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onPickDay(day)}
              onKeyDown={handleArrowKey}
            >
              {day.getDate()}
            </UnstyledButton>
          );
        })}
      </SimpleGrid>
    </Stack>
  );
}

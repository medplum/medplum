// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Group, ScrollArea, SimpleGrid, Stack } from '@mantine/core';
import type { JSX } from 'react';
import { useEffect, useRef } from 'react';
import classes from './MonthYearGrid.module.css';

export interface MonthYearGridProps {
  /** The month on show, marked in both the year strip and the month grid. */
  readonly month: Date;
  /** Years before this one are left out of the strip, and months before this one are disabled. */
  readonly minDate?: Date;
  /** Called with local midnight on the 1st when a year is picked. Keeps the month, moved up to `minDate`'s month if it would be earlier. */
  readonly onPickYear: (month: Date) => void;
  /** Called with local midnight on the 1st of the month picked. */
  readonly onPickMonth: (month: Date) => void;
}

export function MonthYearGrid(props: MonthYearGridProps): JSX.Element {
  const { month, minDate, onPickYear, onPickMonth } = props;
  const selectedYear = month.getFullYear();
  const thisYear = new Date().getFullYear();
  // A month outside the default range stretches the strip to include it.
  const firstYear = minDate ? minDate.getFullYear() : Math.min(thisYear - 2, selectedYear);
  const lastYear = Math.max(thisYear + 5, selectedYear);
  const minMonth = minDate && new Date(minDate.getFullYear(), minDate.getMonth(), 1);
  const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'short' });
  const selectedYearRef = useRef<HTMLButtonElement>(null);

  // The popover unmounts while closed, so this also runs each time it opens.
  useEffect(() => {
    selectedYearRef.current?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [selectedYear]);

  return (
    <Stack gap="xs" w={180}>
      <ScrollArea type="auto" scrollbars="x" offsetScrollbars="x" scrollbarSize={6}>
        <Group gap={2} wrap="nowrap">
          {Array.from({ length: lastYear - firstYear + 1 }, (_, i) => {
            const year = firstYear + i;
            const selected = year === selectedYear;
            return (
              <Button
                key={year}
                ref={selected ? selectedYearRef : undefined}
                size="xs"
                px={8}
                className={classes.year}
                variant={selected ? 'light' : 'subtle'}
                color={selected ? undefined : 'gray'}
                aria-pressed={selected}
                onClick={() => {
                  const candidate = new Date(year, month.getMonth(), 1);
                  onPickYear(minMonth && candidate < minMonth ? minMonth : candidate);
                }}
              >
                {year}
              </Button>
            );
          })}
        </Group>
      </ScrollArea>
      <SimpleGrid cols={3} spacing={2} verticalSpacing={2}>
        {Array.from({ length: 12 }, (_, monthIndex) => {
          const monthDate = new Date(selectedYear, monthIndex, 1);
          const selected = monthIndex === month.getMonth();
          return (
            <Button
              key={monthIndex}
              size="xs"
              variant={selected ? 'light' : 'subtle'}
              color={selected ? undefined : 'gray'}
              aria-pressed={selected}
              disabled={!!minMonth && monthDate < minMonth}
              onClick={() => onPickMonth(monthDate)}
            >
              {monthFormat.format(monthDate)}
            </Button>
          );
        })}
      </SimpleGrid>
    </Stack>
  );
}

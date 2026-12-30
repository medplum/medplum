// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { SimpleGrid, Stack, UnstyledButton } from '@mantine/core';
import type { JSX, ReactNode } from 'react';
import { useState } from 'react';
import classes from './MonthYearGrid.module.css';
import { PickerHeader } from './PickerHeader';

export interface MonthYearGridProps {
  /** The month on show, marked in the month grid, with its year in the header. */
  readonly month: Date;
  /** Years before this one can't be picked, and months before this one are disabled. */
  readonly minDate?: Date;
  /** Called with local midnight on the 1st when a year is picked. Keeps the month, moved up to `minDate`'s month if it would be earlier. */
  readonly onPickYear: (month: Date) => void;
  /** Called with local midnight on the 1st of the month picked. */
  readonly onPickMonth: (month: Date) => void;
}

const YEARS_PER_PAGE = 12;

/**
 * A month grid under a `‹ 2026 ›` header that steps the year. Clicking the year swaps the months
 * for a page of years.
 * @param props - The month on show, the earliest pickable date, and the pick callbacks.
 * @returns The grid.
 */
export function MonthYearGrid(props: MonthYearGridProps): JSX.Element {
  const { month, minDate, onPickYear, onPickMonth } = props;
  const selectedYear = month.getFullYear();
  const minYear = minDate?.getFullYear() ?? -Infinity;
  const minMonth = minDate && new Date(minDate.getFullYear(), minDate.getMonth(), 1);
  const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'short' });
  const [pageStart, setPageStart] = useState<number>();

  const pickYear = (year: number): void => {
    const candidate = new Date(year, month.getMonth(), 1);
    onPickYear(minMonth && candidate < minMonth ? minMonth : candidate);
  };

  if (pageStart !== undefined) {
    const pageEnd = pageStart + YEARS_PER_PAGE - 1;
    return (
      <Stack gap="lg" w={180}>
        <PickerHeader
          label={`${pageStart} – ${pageEnd}`}
          previousLabel="Previous years"
          nextLabel="Next years"
          previousDisabled={pageStart <= minYear}
          onPrevious={() => setPageStart(pageStart - YEARS_PER_PAGE)}
          onNext={() => setPageStart(pageStart + YEARS_PER_PAGE)}
        />
        <SimpleGrid cols={3} spacing={2} verticalSpacing={2}>
          {Array.from({ length: YEARS_PER_PAGE }, (_, i) => {
            const year = pageStart + i;
            return (
              <PillButton
                key={year}
                selected={year === selectedYear}
                disabled={year < minYear}
                onClick={() => {
                  pickYear(year);
                  setPageStart(undefined);
                }}
              >
                {year}
              </PillButton>
            );
          })}
        </SimpleGrid>
      </Stack>
    );
  }

  return (
    <Stack gap="lg" w={180}>
      <PickerHeader
        label={
          <UnstyledButton
            className={classes.year}
            aria-label="Pick a year"
            onClick={() => setPageStart(Math.floor(selectedYear / YEARS_PER_PAGE) * YEARS_PER_PAGE)}
          >
            {selectedYear}
          </UnstyledButton>
        }
        previousLabel="Previous year"
        nextLabel="Next year"
        previousDisabled={selectedYear <= minYear}
        onPrevious={() => pickYear(selectedYear - 1)}
        onNext={() => pickYear(selectedYear + 1)}
      />
      <SimpleGrid cols={3} spacing={2} verticalSpacing={2}>
        {Array.from({ length: 12 }, (_, monthIndex) => {
          const monthDate = new Date(selectedYear, monthIndex, 1);
          return (
            <PillButton
              key={monthIndex}
              selected={monthIndex === month.getMonth()}
              disabled={!!minMonth && monthDate < minMonth}
              onClick={() => onPickMonth(monthDate)}
            >
              {monthFormat.format(monthDate)}
            </PillButton>
          );
        })}
      </SimpleGrid>
    </Stack>
  );
}

interface PillButtonProps {
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

function PillButton(props: PillButtonProps): JSX.Element {
  const { selected, disabled, onClick, children } = props;
  return (
    <UnstyledButton
      className={classes.pill}
      data-active={selected || undefined}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </UnstyledButton>
  );
}

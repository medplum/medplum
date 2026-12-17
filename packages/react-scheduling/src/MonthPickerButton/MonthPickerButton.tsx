// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ButtonProps } from '@mantine/core';
import type { JSX, ReactNode } from 'react';
import { MonthYearGrid } from './MonthYearGrid';
import { PopoverButton } from './PopoverButton';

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
  const { label, date, minDate, size, onChange } = props;

  return (
    <PopoverButton label={label} size={size}>
      {(close) => (
        <MonthYearGrid
          month={date}
          minDate={minDate}
          onPickYear={onChange}
          onPickMonth={(month) => {
            onChange(month);
            close();
          }}
        />
      )}
    </PopoverButton>
  );
}

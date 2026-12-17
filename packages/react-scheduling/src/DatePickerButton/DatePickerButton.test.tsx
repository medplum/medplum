// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen } from '../test-utils/render';
import type { DatePickerButtonProps } from './DatePickerButton';
import { DatePickerButton } from './DatePickerButton';

describe('DatePickerButton', () => {
  function setup(props: Partial<DatePickerButtonProps> = {}): void {
    render(
      <DatePickerButton
        label="September 2026"
        date={new Date(2026, 8, 15)}
        onChangeMonth={vi.fn()}
        onPickDay={vi.fn()}
        {...props}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'September 2026' }));
  }

  test('Picks a day', () => {
    const onPickDay = vi.fn();
    setup({ onPickDay });

    fireEvent.click(screen.getByRole('button', { name: '22 September 2026' }));

    expect(onPickDay).toHaveBeenCalledWith(new Date(2026, 8, 22));
    expect(screen.getByRole('button', { name: 'Mar' })).toBeInTheDocument();
  });

  test('Month and year navigate and stay open', () => {
    const onChangeMonth = vi.fn();
    setup({ onChangeMonth });

    fireEvent.click(screen.getByRole('button', { name: 'Mar' }));
    expect(onChangeMonth).toHaveBeenLastCalledWith(new Date(2026, 2, 1));
    fireEvent.click(screen.getByRole('button', { name: '2027' }));
    expect(onChangeMonth).toHaveBeenLastCalledWith(new Date(2027, 8, 1));

    expect(screen.getByRole('button', { name: 'Mar' })).toBeInTheDocument();
  });

  test('Day-grid arrow changes the month', () => {
    const onChangeMonth = vi.fn();
    setup({ onChangeMonth });

    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));

    expect(onChangeMonth).toHaveBeenCalledWith(new Date(2026, 9, 1));
  });

  test('Marks the days on show', () => {
    setup({ range: { start: new Date(2026, 8, 13), end: new Date(2026, 8, 20) } });

    expect(screen.getByRole('button', { name: '13 September 2026' })).toHaveAttribute('data-selected');
    expect(screen.getByRole('button', { name: '19 September 2026' })).toHaveAttribute('data-selected');
    expect(screen.getByRole('button', { name: '16 September 2026' })).toHaveAttribute('data-in-range');
    const after = screen.getByRole('button', { name: '20 September 2026' });
    expect(after).not.toHaveAttribute('data-selected');
    expect(after).not.toHaveAttribute('data-in-range');
  });
});

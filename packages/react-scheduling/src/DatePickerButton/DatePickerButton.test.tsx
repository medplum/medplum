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

    expect(screen.getByRole('button', { name: 'Tuesday, September 15, 2026' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Tuesday, September 22, 2026' }));

    expect(onPickDay).toHaveBeenCalledWith(new Date(2026, 8, 22));
    expect(screen.getByRole('button', { name: 'Mar' })).toBeInTheDocument();
  });

  test('Month and year navigate and stay open', () => {
    const onChangeMonth = vi.fn();
    setup({ onChangeMonth });

    fireEvent.click(screen.getByRole('button', { name: 'Mar' }));
    expect(onChangeMonth).toHaveBeenLastCalledWith(new Date(2026, 2, 1));
    fireEvent.click(screen.getByRole('button', { name: 'Next year' }));
    expect(onChangeMonth).toHaveBeenLastCalledWith(new Date(2027, 8, 1));

    expect(screen.getByRole('button', { name: 'Mar' })).toBeInTheDocument();
  });

  test('Day-grid arrow changes the month', () => {
    const onChangeMonth = vi.fn();
    setup({ onChangeMonth });

    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));

    expect(onChangeMonth).toHaveBeenCalledWith(new Date(2026, 9, 1));
  });

  test('Shows whole weeks, with the days of the months either side', () => {
    setup();

    const days = screen.getAllByRole('button', { name: /day, / });
    expect(days).toHaveLength(35);
    expect(days[0]).toHaveAccessibleName('Sunday, August 30, 2026');
    expect(days[34]).toHaveAccessibleName('Saturday, October 3, 2026');
  });

  test('Arrow keys move between the days of the month', () => {
    setup({ date: new Date(2026, 8, 29) });
    const day = (name: string): HTMLElement => screen.getByRole('button', { name });

    day('Tuesday, September 29, 2026').focus();
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    expect(day('Wednesday, September 30, 2026')).toHaveFocus();

    // The month ends here, so there is no next day or week to go to.
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
    expect(day('Wednesday, September 30, 2026')).toHaveFocus();

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowLeft' });
    expect(day('Tuesday, September 22, 2026')).toHaveFocus();
  });
});

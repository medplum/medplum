// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen } from '../test-utils/render';
import { MonthPickerButton } from './MonthPickerButton';

describe('MonthPickerButton', () => {
  test('Picks a month', () => {
    const onChange = vi.fn();
    render(<MonthPickerButton label="September 2026" date={new Date(2026, 8, 15)} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'September 2026' }));
    expect(screen.getByRole('button', { name: 'Sep' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '2026' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Mar' }));

    expect(onChange).toHaveBeenCalledWith(new Date(2026, 2, 1));
    expect(screen.queryByRole('button', { name: 'Mar' })).toBeNull();
  });

  test('Picks a year', () => {
    const onChange = vi.fn();
    render(<MonthPickerButton label="September 2026" date={new Date(2026, 8, 15)} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: 'September 2026' }));
    fireEvent.click(screen.getByRole('button', { name: '2027' }));

    expect(onChange).toHaveBeenCalledWith(new Date(2027, 8, 1));
    expect(screen.getByRole('button', { name: 'Feb' })).toBeInTheDocument();
  });

  test('Marks a year from long ago', () => {
    render(<MonthPickerButton label="June 2015" date={new Date(2015, 5, 15)} onChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'June 2015' }));

    expect(screen.getByRole('button', { name: '2015' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('Nothing before the minimum', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <MonthPickerButton
        label="March 2027"
        date={new Date(2027, 2, 15)}
        minDate={new Date(2026, 8, 10)}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'March 2027' }));
    expect(screen.queryByRole('button', { name: '2025' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2026' }));
    expect(onChange).toHaveBeenCalledWith(new Date(2026, 8, 1));

    rerender(
      <MonthPickerButton
        label="March 2027"
        date={new Date(2026, 8, 15)}
        minDate={new Date(2026, 8, 10)}
        onChange={onChange}
      />
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Aug' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sep' }).disabled).toBe(false);
  });
});

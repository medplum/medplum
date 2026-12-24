// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { JSX } from 'react';
import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { render } from '../test-utils/render';
import { useDragReorder } from './useDragReorder';

function List(props: {
  readonly onMove?: (from: number, to: number) => void;
  readonly contents?: boolean;
}): JSX.Element {
  const [rows, setRows] = useState(['A', 'B', 'C']);
  const reorder = useDragReorder(rows.length, (from, to) => {
    props.onMove?.(from, to);
    const next = [...rows];
    next.splice(to, 0, ...next.splice(from, 1));
    setRows(next);
  });
  return (
    <ul>
      {rows.map((row, i) => (
        <li key={row} data-testid={`row-${row}`} {...reorder.getItemProps(i)}>
          {props.contents ? <span data-testid={`cell-${row}`}>{row}</span> : row}
          <button type="button" aria-label={`Drag ${row}`} {...reorder.getHandleProps(i)} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Lays the rows out 50px apart, 40px tall, from the top of the page.
 * @param contents - Whether to lay out the rows' cells instead, as for rows with no box of their own.
 */
function layOut(contents = false): void {
  ['A', 'B', 'C'].forEach((row, i) => {
    const el = screen.getByTestId(`row-${row}`);
    for (const box of contents ? Array.from(el.children) : [el]) {
      box.getBoundingClientRect = () => new DOMRect(0, i * 50, 200, 40);
    }
  });
}

const order = (): string[] => screen.getAllByRole('listitem').map((li) => li.textContent ?? '');

describe('useDragReorder', () => {
  test('drags a row down past the rows below it, which slide up to make room', () => {
    render(<List />);
    layOut();
    const handle = screen.getByRole('button', { name: 'Drag A' });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 20 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 22 });
    // Under the threshold, nothing moves yet.
    expect(screen.getByTestId('row-A')).not.toHaveAttribute('data-dragging');

    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 120 });
    expect(screen.getByTestId('row-A')).toHaveAttribute('data-dragging');
    expect(screen.getByTestId('row-A').style.getPropertyValue('--drag-y')).toBe('100px');
    expect(screen.getByTestId('row-B').style.getPropertyValue('--drag-y')).toBe('-50px');
    expect(screen.getByTestId('row-C').style.getPropertyValue('--drag-y')).toBe('-50px');

    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 120 });
    expect(order()).toEqual(['B', 'C', 'A']);
    expect(screen.getByTestId('row-A')).not.toHaveAttribute('data-drag-active');
  });

  test('drags a row up, keeping it within the list', () => {
    render(<List />);
    layOut();
    const handle = screen.getByRole('button', { name: 'Drag C' });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 120 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: -500 });
    expect(screen.getByTestId('row-C').style.getPropertyValue('--drag-y')).toBe('-100px');
    expect(screen.getByTestId('row-A').style.getPropertyValue('--drag-y')).toBe('50px');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(order()).toEqual(['C', 'A', 'B']);
  });

  test('measures a row with no box of its own by its cells', () => {
    render(<List contents />);
    layOut(true);
    const handle = screen.getByRole('button', { name: 'Drag A' });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 20 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 70 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(order()).toEqual(['B', 'A', 'C']);
  });

  test('leaves the order alone for a click, another button, another pointer, a cancel or a drop in place', () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    layOut();
    const handle = screen.getByRole('button', { name: 'Drag B' });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 70 });
    fireEvent.pointerUp(handle, { pointerId: 1 });

    fireEvent.pointerDown(handle, { button: 2, pointerId: 1, clientY: 70 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 200 });
    fireEvent.pointerUp(handle, { pointerId: 1 });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 70 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientY: 200 });
    fireEvent.pointerUp(handle, { pointerId: 2 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 200 });
    fireEvent.pointerCancel(handle, { pointerId: 1 });
    expect(screen.getByTestId('row-B')).not.toHaveAttribute('data-dragging');

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 70 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 80 });
    fireEvent.pointerUp(handle, { pointerId: 1 });

    expect(onMove).not.toHaveBeenCalled();
    expect(order()).toEqual(['A', 'B', 'C']);
  });

  test('cancels a drag with Escape', () => {
    const onMove = vi.fn();
    render(<List onMove={onMove} />);
    layOut();
    const handle = screen.getByRole('button', { name: 'Drag A' });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 20 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 120 });
    fireEvent.keyDown(handle, { key: 'Escape' });
    expect(screen.getByTestId('row-A')).not.toHaveAttribute('data-dragging');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
  });

  test('moves a row with the arrow keys, keeping the focus on its handle and stopping at the ends', async () => {
    const user = userEvent.setup();
    const onMove = vi.fn();
    render(<List onMove={onMove} />);

    screen.getByRole('button', { name: 'Drag B' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(order()).toEqual(['A', 'C', 'B']);
    expect(screen.getByRole('button', { name: 'Drag B' })).toHaveFocus();

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onMove).toHaveBeenCalledTimes(1);

    screen.getByRole('button', { name: 'Drag A' }).focus();
    await user.keyboard('{ArrowUp}');
    expect(order()).toEqual(['A', 'C', 'B']);
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { useColumnResize } from './useColumnResize';

function Harness(props: { readonly columns: string[]; readonly resetKey?: string }): JSX.Element {
  const { getColumnStyle, getHandleProps, tableStyle } = useColumnResize(props.columns, props.resetKey);
  return (
    <table data-testid="table" style={tableStyle}>
      <thead>
        <tr>
          {props.columns.map((key) => (
            <th key={key} data-testid={`header-${key}`} data-column-key={key} style={getColumnStyle(key)}>
              {key}
              <div data-testid={`handle-${key}`} {...getHandleProps(key)} />
            </th>
          ))}
        </tr>
      </thead>
    </table>
  );
}

function mockWidth(el: HTMLElement, width: number): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    width,
    height: 32,
    top: 0,
    left: 0,
    bottom: 32,
    right: width,
    x: 0,
    y: 0,
    toJSON: () => undefined,
  });
}

async function drag(key: string, from: number, to: number): Promise<void> {
  const handle = screen.getByTestId(`handle-${key}`);
  await act(async () => {
    fireEvent.pointerDown(handle, { clientX: from, button: 0 });
  });
  await act(async () => {
    fireEvent.pointerMove(handle, { clientX: to });
  });
  await act(async () => {
    fireEvent.pointerUp(handle);
  });
}

describe('useColumnResize', () => {
  test('Truncates only the resized column; frozen columns keep their width and the last one flexes', async () => {
    render(<Harness columns={['a', 'b', 'c']} />);
    mockWidth(screen.getByTestId('header-a'), 120);
    mockWidth(screen.getByTestId('header-b'), 80);
    mockWidth(screen.getByTestId('header-c'), 50);

    expect(screen.getByTestId('table').style.tableLayout).toBe('');

    await drag('a', 120, 170);

    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '170px', maxWidth: '170px', whiteSpace: 'nowrap' });
    expect(screen.getByTestId('header-b')).toHaveStyle({ width: '80px' });
    expect(screen.getByTestId('header-b').style.whiteSpace).toBe('');
    expect(screen.getByTestId('header-c').style.width).toBe('');
    expect(screen.getByTestId('table')).toHaveStyle({ tableLayout: 'fixed', width: '300px', minWidth: '100%' });
  });

  test('Double-clicking a handle resets that column and unfreezes untouched columns', async () => {
    render(<Harness columns={['a', 'b', 'c']} />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    mockWidth(screen.getByTestId('header-c'), 100);
    await drag('a', 100, 150);
    await drag('b', 100, 130);

    await act(async () => {
      fireEvent.doubleClick(screen.getByTestId('handle-b'));
    });

    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '150px' });
    expect(screen.getByTestId('header-b').style.width).toBe('');
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
  });

  test('Clears all widths when the reset key changes', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} resetKey="Patient" />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    await drag('a', 100, 150);
    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '150px' });

    rerender(<Harness columns={['a', 'b']} resetKey="Observation" />);
    expect(screen.getByTestId('header-a').style.width).toBe('');
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
  });

  test('Does not shrink below the minimum width', async () => {
    render(<Harness columns={['a']} />);
    mockWidth(screen.getByTestId('header-a'), 100);

    await drag('a', 100, 10);

    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '60px' });
  });

  test('Captures the pointer on the handle', async () => {
    const setPointerCapture = vi.fn();
    HTMLElement.prototype.setPointerCapture = setPointerCapture;
    try {
      render(<Harness columns={['a']} />);
      mockWidth(screen.getByTestId('header-a'), 100);
      await act(async () => {
        fireEvent.pointerDown(screen.getByTestId('handle-a'), { clientX: 100, button: 0, pointerId: 7 });
      });
      expect(setPointerCapture).toHaveBeenCalledWith(7);
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
  });

  test('Ignores non-primary buttons and stops when pointer capture is lost', async () => {
    render(<Harness columns={['a', 'b']} />);
    const header = screen.getByTestId('header-a');
    mockWidth(header, 100);
    const handle = screen.getByTestId('handle-a');

    await act(async () => {
      fireEvent.pointerDown(handle, { clientX: 100, button: 2 });
      fireEvent.pointerMove(handle, { clientX: 200 });
    });
    expect(header.style.width).toBe('');
    expect(document.body.style.cursor).toBe('');

    await act(async () => {
      fireEvent.pointerDown(handle, { clientX: 100, button: 0 });
    });
    await act(async () => {
      fireEvent.lostPointerCapture(handle);
    });
    await act(async () => {
      fireEvent.pointerMove(handle, { clientX: 300 });
    });
    expect(header).toHaveStyle({ width: '100px' });
    expect(document.body.style.cursor).toBe('');
  });

  test('Restores previous body styles after the drag', async () => {
    document.body.style.cursor = 'wait';
    try {
      render(<Harness columns={['a']} />);
      mockWidth(screen.getByTestId('header-a'), 100);

      await act(async () => {
        fireEvent.pointerDown(screen.getByTestId('handle-a'), { clientX: 100, button: 0 });
      });
      expect(document.body.style.cursor).toBe('col-resize');

      await act(async () => {
        fireEvent.pointerUp(screen.getByTestId('handle-a'));
      });
      expect(document.body.style.cursor).toBe('wait');
    } finally {
      document.body.style.cursor = '';
    }
  });

  test('Resizes with arrow keys', async () => {
    render(<Harness columns={['a']} />);
    mockWidth(screen.getByTestId('header-a'), 100);

    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('handle-a'), { key: 'ArrowRight' });
    });
    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '110px' });

    await act(async () => {
      fireEvent.keyDown(screen.getByTestId('handle-a'), { key: 'ArrowLeft' });
    });
    expect(screen.getByTestId('header-a')).toHaveStyle({ width: '100px' });
  });

  test('Drops widths of removed columns and leaves fixed layout when a new column has no width', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    await drag('a', 100, 150);
    expect(screen.getByTestId('table')).toHaveStyle({ tableLayout: 'fixed' });

    rerender(<Harness columns={['b', 'c']} />);
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
    expect(screen.getByTestId('header-b')).toHaveStyle({ width: '100px' });

    rerender(<Harness columns={['a', 'b']} />);
    expect(screen.getByTestId('header-a').style.width).toBe('');
  });

  test('Applies only the latest width when many moves arrive before a frame', async () => {
    let rafCallback: FrameRequestCallback | undefined;
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallback = cb;
      return 1;
    });
    const cancelAnimationFrameSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rafCallback = undefined;
    });

    try {
      render(<Harness columns={['a']} />);
      const header = screen.getByTestId('header-a');
      mockWidth(header, 120);

      await act(async () => {
        fireEvent.pointerDown(screen.getByTestId('handle-a'), { clientX: 120, button: 0 });
      });
      await act(async () => {
        const handle = screen.getByTestId('handle-a');
        fireEvent.pointerMove(handle, { clientX: 140 });
        fireEvent.pointerMove(handle, { clientX: 160 });
        fireEvent.pointerMove(handle, { clientX: 180 });
      });

      expect(header).not.toHaveStyle({ width: '180px' });

      await act(async () => {
        rafCallback?.(0);
      });

      expect(header).toHaveStyle({ width: '180px' });
      expect(requestAnimationFrameSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      requestAnimationFrameSpy.mockRestore();
      cancelAnimationFrameSpy.mockRestore();
    }
  });
});

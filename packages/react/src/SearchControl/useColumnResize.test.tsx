// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { useColumnResize } from './useColumnResize';

function Harness(props: { readonly columns: string[]; readonly resetKey?: string }): JSX.Element {
  const { widths, getHandleProps, tableStyle } = useColumnResize(props.columns, props.resetKey);
  return (
    <table data-testid="table" style={tableStyle}>
      <colgroup>
        {props.columns.map((key) => (
          <col key={key} data-testid={`col-${key}`} style={{ width: widths[key] }} />
        ))}
      </colgroup>
      <thead>
        <tr>
          {props.columns.map((key) => (
            <th key={key} data-testid={`header-${key}`} data-column-key={key}>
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
  test('Freezes every column on the first drag and sizes the table to their sum', async () => {
    render(<Harness columns={['a', 'b', 'c']} />);
    mockWidth(screen.getByTestId('header-a'), 120);
    mockWidth(screen.getByTestId('header-b'), 80);
    mockWidth(screen.getByTestId('header-c'), 50);
    expect(screen.getByTestId('table').style.tableLayout).toBe('');

    await drag('a', 120, 170);

    expect(screen.getByTestId('col-a')).toHaveStyle({ width: '170px' });
    expect(screen.getByTestId('col-b')).toHaveStyle({ width: '80px' });
    expect(screen.getByTestId('col-c')).toHaveStyle({ width: '50px' });
    expect(screen.getByTestId('table')).toHaveStyle({ tableLayout: 'fixed', width: '300px' });
  });

  test('Does not shrink below the minimum width', async () => {
    render(<Harness columns={['a']} />);
    mockWidth(screen.getByTestId('header-a'), 100);

    await drag('a', 100, 10);

    expect(screen.getByTestId('col-a')).toHaveStyle({ width: '60px' });
  });

  test('Double-clicking a handle clears every width and returns to auto layout', async () => {
    render(<Harness columns={['a', 'b']} />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    await drag('a', 100, 150);
    await drag('b', 100, 130);

    await act(async () => {
      fireEvent.doubleClick(screen.getByTestId('handle-b'));
    });

    expect(screen.getByTestId('col-a').style.width).toBe('');
    expect(screen.getByTestId('col-b').style.width).toBe('');
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
  });

  test('Re-measures every column when a resize starts from auto layout', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    await drag('a', 100, 300);

    // A new column has no width, so the table falls back to auto layout and lays out afresh.
    rerender(<Harness columns={['a', 'b', 'c']} />);
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
    mockWidth(screen.getByTestId('header-a'), 90);
    mockWidth(screen.getByTestId('header-b'), 110);
    mockWidth(screen.getByTestId('header-c'), 70);

    await drag('c', 70, 80);

    expect(screen.getByTestId('col-a')).toHaveStyle({ width: '90px' });
    expect(screen.getByTestId('col-b')).toHaveStyle({ width: '110px' });
    expect(screen.getByTestId('col-c')).toHaveStyle({ width: '80px' });
  });

  test('Clears all widths when the reset key changes', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} resetKey="Patient" />);
    mockWidth(screen.getByTestId('header-a'), 100);
    mockWidth(screen.getByTestId('header-b'), 100);
    await drag('a', 100, 150);
    expect(screen.getByTestId('table')).toHaveStyle({ tableLayout: 'fixed' });

    rerender(<Harness columns={['a', 'b']} resetKey="Observation" />);
    expect(screen.getByTestId('col-a').style.width).toBe('');
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
  });

  test('Captures the pointer and stops when capture is lost', async () => {
    const setPointerCapture = vi.fn();
    HTMLElement.prototype.setPointerCapture = setPointerCapture;
    try {
      render(<Harness columns={['a']} />);
      mockWidth(screen.getByTestId('header-a'), 100);
      const handle = screen.getByTestId('handle-a');

      await act(async () => {
        fireEvent.pointerDown(handle, { clientX: 100, button: 0, pointerId: 7 });
      });
      expect(setPointerCapture).toHaveBeenCalledWith(7);
      expect(document.body.style.cursor).toBe('col-resize');

      await act(async () => {
        fireEvent.lostPointerCapture(handle);
      });
      await act(async () => {
        fireEvent.pointerMove(handle, { clientX: 300 });
      });
      expect(screen.getByTestId('col-a')).toHaveStyle({ width: '100px' });
      expect(document.body.style.cursor).toBe('');
    } finally {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
  });

  test('Applies only the latest width when many moves arrive before a frame', async () => {
    let rafCallback: FrameRequestCallback | undefined;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallback = cb;
      return 1;
    });
    try {
      render(<Harness columns={['a']} />);
      mockWidth(screen.getByTestId('header-a'), 120);
      const handle = screen.getByTestId('handle-a');

      await act(async () => {
        fireEvent.pointerDown(handle, { clientX: 120, button: 0 });
      });
      await act(async () => {
        fireEvent.pointerMove(handle, { clientX: 140 });
        fireEvent.pointerMove(handle, { clientX: 180 });
      });
      expect(screen.getByTestId('col-a')).toHaveStyle({ width: '120px' });
      expect(rafSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        rafCallback?.(0);
      });
      expect(screen.getByTestId('col-a')).toHaveStyle({ width: '180px' });
    } finally {
      rafSpy.mockRestore();
    }
  });
});

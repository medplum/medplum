// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { useColumnResize } from './useColumnResize';

function Harness(props: { readonly columns: string[]; readonly resetKey?: string }): JSX.Element {
  const { widths, getHandleProps, tableStyle } = useColumnResize(props.columns, props.resetKey);
  return (
    <table data-testid="table" style={tableStyle}>
      <thead>
        <tr>
          {props.columns.map((key) => (
            <th key={key} data-testid={`header-${key}`} data-column-key={key} data-width={widths[key]}>
              <div data-testid={`handle-${key}`} {...getHandleProps(key)} />
            </th>
          ))}
        </tr>
      </thead>
    </table>
  );
}

function mockWidths(widths: Record<string, number>): void {
  for (const [key, width] of Object.entries(widths)) {
    vi.spyOn(screen.getByTestId(`header-${key}`), 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
  }
}

function widthOf(key: string): string | null {
  return screen.getByTestId(`header-${key}`).getAttribute('data-width');
}

async function drag(key: string, from: number, to: number): Promise<void> {
  const handle = screen.getByTestId(`handle-${key}`);
  await act(async () => fireEvent.pointerDown(handle, { clientX: from, button: 0 }));
  await act(async () => fireEvent.pointerMove(handle, { clientX: to }));
  await act(async () => fireEvent.pointerUp(handle));
}

describe('useColumnResize', () => {
  test('Drag captures the pointer, applies one width per frame, clamps it and fixes the table width', async () => {
    let frame: FrameRequestCallback | undefined;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frame = cb;
      return 1;
    });
    const setPointerCapture = vi.fn();
    HTMLElement.prototype.setPointerCapture = setPointerCapture;
    try {
      render(<Harness columns={['a', 'b']} />);
      mockWidths({ a: 120, b: 80 });
      const handle = screen.getByTestId('handle-a');

      await act(async () => fireEvent.pointerDown(handle, { clientX: 120, button: 0, pointerId: 7 }));
      expect(setPointerCapture).toHaveBeenCalledWith(7);
      await act(async () => {
        fireEvent.pointerMove(handle, { clientX: 150 });
        fireEvent.pointerMove(handle, { clientX: 0 });
      });
      expect(raf).toHaveBeenCalledTimes(1);
      expect(widthOf('a')).toBe('120');

      await act(async () => frame?.(0));
      expect(widthOf('a')).toBe('60');
      expect(widthOf('b')).toBe('80');
      expect(screen.getByTestId('table')).toHaveStyle({ tableLayout: 'fixed', width: '140px' });

      await act(async () => fireEvent.lostPointerCapture(handle));
      await act(async () => fireEvent.pointerMove(handle, { clientX: 300 }));
      expect(raf).toHaveBeenCalledTimes(1);
    } finally {
      raf.mockRestore();
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    }
  });

  test('Clears every width on double-click and when the reset key changes', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} resetKey="Patient" />);
    mockWidths({ a: 100, b: 100 });
    await drag('a', 100, 150);
    await act(async () => fireEvent.doubleClick(screen.getByTestId('handle-b')));
    expect(widthOf('a')).toBeNull();
    expect(screen.getByTestId('table').style.tableLayout).toBe('');

    await drag('a', 100, 150);
    rerender(<Harness columns={['a', 'b']} resetKey="Observation" />);
    expect(widthOf('a')).toBeNull();
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
  });

  test('Re-measures every column when a resize starts from auto layout', async () => {
    const { rerender } = render(<Harness columns={['a', 'b']} />);
    mockWidths({ a: 100, b: 100 });
    await drag('a', 100, 300);

    // The new column has no width, so the table returns to auto layout and lays out afresh.
    rerender(<Harness columns={['a', 'b', 'c']} />);
    expect(screen.getByTestId('table').style.tableLayout).toBe('');
    mockWidths({ a: 90, b: 110, c: 70 });
    await drag('c', 70, 80);

    expect([widthOf('a'), widthOf('b'), widthOf('c')]).toEqual(['90', '110', '80']);
  });
});

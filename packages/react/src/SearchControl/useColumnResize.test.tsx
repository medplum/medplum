// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { act, fireEvent, render, screen } from '../test-utils/render';
import { useColumnResize } from './useColumnResize';

function Harness(): JSX.Element {
  const { getColumnStyle, startResize } = useColumnResize();
  const style = getColumnStyle('name');
  return (
    <table>
      <thead>
        <tr>
          <th data-testid="header" style={style}>
            Name
            <div
              data-testid="column-resize-name"
              onPointerDown={(e) => startResize('name', e)}
            />
          </th>
        </tr>
      </thead>
    </table>
  );
}

describe('useColumnResize', () => {
  test('Resizes column width by dragging the handle', async () => {
    render(<Harness />);

    const header = screen.getByTestId('header');
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({
      width: 120,
      height: 32,
      top: 0,
      left: 0,
      bottom: 32,
      right: 120,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    });

    const handle = screen.getByTestId('column-resize-name');
    await act(async () => {
      fireEvent.pointerDown(handle, { clientX: 120 });
    });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 170 });
    });
    await act(async () => {
      fireEvent.pointerUp(window);
    });

    expect(header).toHaveStyle({ width: '170px', minWidth: '170px', maxWidth: '170px' });
  });

  test('Does not shrink below the minimum width', async () => {
    render(<Harness />);

    const header = screen.getByTestId('header');
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 32,
      top: 0,
      left: 0,
      bottom: 32,
      right: 100,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    });

    const handle = screen.getByTestId('column-resize-name');
    await act(async () => {
      fireEvent.pointerDown(handle, { clientX: 100 });
    });
    await act(async () => {
      fireEvent.pointerMove(window, { clientX: 10 });
    });
    await act(async () => {
      fireEvent.pointerUp(window);
    });

    expect(header).toHaveStyle({ width: '60px' });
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
      render(<Harness />);

      const header = screen.getByTestId('header');
      vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({
        width: 120,
        height: 32,
        top: 0,
        left: 0,
        bottom: 32,
        right: 120,
        x: 0,
        y: 0,
        toJSON: () => undefined,
      });

      const handle = screen.getByTestId('column-resize-name');
      await act(async () => {
        fireEvent.pointerDown(handle, { clientX: 120 });
      });
      await act(async () => {
        fireEvent.pointerMove(window, { clientX: 140 });
        fireEvent.pointerMove(window, { clientX: 160 });
        fireEvent.pointerMove(window, { clientX: 180 });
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

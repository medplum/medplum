// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, HTMLAttributes } from 'react';
import { useRef, useState } from 'react';

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 2000;
const KEYBOARD_DELTAS: Record<string, number> = { ArrowLeft: -10, ArrowRight: 10 };

export interface ColumnResize {
  readonly widths: Readonly<Record<string, number>>;
  readonly activeKey: string | undefined;
  /** Fixed layout once every column has a width, else undefined (auto layout). */
  readonly tableStyle: CSSProperties | undefined;
  readonly getHandleProps: (columnKey: string) => HTMLAttributes<HTMLElement>;
  /** For aria-valuenow: the column's width, or its width when the handle last gained focus. */
  readonly getValueNow: (columnKey: string) => number | undefined;
}

/**
 * Session-only column widths, set by dragging or arrow keys on a handle inside each header cell
 * (a `th[data-column-key]`). A resize that starts in auto layout measures every header first, so
 * switching to fixed layout moves nothing. Double-clicking a handle clears every width.
 * @param columnKeys - Keys of the rendered columns, in order.
 * @param resetKey - Clears every width when it changes, e.g. the searched resource type.
 * @returns Widths, table style and handle props.
 */
export function useColumnResize(columnKeys: readonly string[], resetKey?: string): ColumnResize {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [focusWidths, setFocusWidths] = useState<Record<string, number>>({});
  const [activeKey, setActiveKey] = useState<string>();
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const dragRef = useRef<{ startX: number; startWidth: number }>(undefined);
  const pendingRef = useRef<{ columnKey: string; width: number }>(undefined);
  const rafRef = useRef<number>(undefined);

  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setWidths({});
  }

  const fixedLayout = columnKeys.length > 0 && columnKeys.every((k) => widths[k] !== undefined);

  const setWidth = (columnKey: string, width: number): void =>
    setWidths((prev) => ({ ...prev, [columnKey]: clampWidth(width) }));

  // Returns the column's width, first storing every header's measured width if in auto layout.
  const freezeWidths = (handle: Element, columnKey: string): number => {
    if (fixedLayout) {
      return widths[columnKey];
    }
    const measured: Record<string, number> = {};
    handle
      .closest('tr')
      ?.querySelectorAll('th[data-column-key]')
      .forEach((th) => {
        measured[th.getAttribute('data-column-key') as string] = th.getBoundingClientRect().width;
      });
    setWidths(measured);
    return measured[columnKey] ?? MIN_COLUMN_WIDTH;
  };

  const flush = (): void => {
    rafRef.current = undefined;
    if (pendingRef.current) {
      setWidth(pendingRef.current.columnKey, pendingRef.current.width);
      pendingRef.current = undefined;
    }
  };

  const endDrag = (): void => {
    if (dragRef.current) {
      dragRef.current = undefined;
      setActiveKey(undefined);
      if (rafRef.current !== undefined) {
        cancelAnimationFrame(rafRef.current);
      }
      flush();
    }
  };

  const getHandleProps = (columnKey: string): HTMLAttributes<HTMLElement> => ({
    // Pointer capture keeps moves (and the col-resize cursor) on the handle anywhere on the page.
    onPointerDown: (e) => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      dragRef.current = { startX: e.clientX, startWidth: freezeWidths(e.currentTarget, columnKey) };
      setActiveKey(columnKey);
    },
    onPointerMove: (e) => {
      if (dragRef.current) {
        pendingRef.current = { columnKey, width: dragRef.current.startWidth + e.clientX - dragRef.current.startX };
        rafRef.current ??= requestAnimationFrame(flush);
      }
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
    onKeyDown: (e) => {
      const delta = KEYBOARD_DELTAS[e.key];
      if (delta) {
        e.preventDefault();
        e.stopPropagation();
        setWidth(columnKey, freezeWidths(e.currentTarget, columnKey) + delta);
      }
    },
    // Measure without freezing, so tabbing through headers leaves the layout alone.
    onFocus: (e) => {
      const width = e.currentTarget.closest('th')?.getBoundingClientRect().width;
      if (width !== undefined) {
        setFocusWidths((prev) => ({ ...prev, [columnKey]: width }));
      }
    },
    onDoubleClick: () => setWidths({}),
  });

  const getValueNow = (columnKey: string): number | undefined => {
    const width = widths[columnKey] ?? focusWidths[columnKey];
    return width === undefined ? undefined : clampWidth(Math.round(width));
  };

  const tableStyle: CSSProperties | undefined = fixedLayout
    ? { tableLayout: 'fixed', width: columnKeys.reduce((sum, k) => sum + widths[k], 0) }
    : undefined;

  return { widths, activeKey, tableStyle, getHandleProps, getValueNow };
}

function clampWidth(width: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width));
}

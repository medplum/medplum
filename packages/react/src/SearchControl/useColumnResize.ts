// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, FocusEvent, KeyboardEvent, PointerEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 2000;
export const KEYBOARD_RESIZE_STEP = 10;

/** Attribute that marks a header cell as a column whose width is tracked by {@link useColumnResize}. */
export const COLUMN_KEY_ATTRIBUTE = 'data-column-key';

export interface ColumnResize {
  /** Pixel widths keyed by column key. Empty until the user resizes a column. */
  readonly widths: Readonly<Record<string, number>>;
  /** Key of the column being dragged, if any. */
  readonly activeKey: string | undefined;
  /** Inline style for the table: fixed layout once every rendered column has a width, else undefined. */
  readonly tableStyle: CSSProperties | undefined;
  /** Event handlers to spread onto the named column's resize handle. */
  readonly getHandleProps: (columnKey: string) => ColumnResizeHandleProps;
  /** The column's width for the handle's aria-valuenow: its set width, else its width when the handle was focused. */
  readonly getValueNow: (columnKey: string) => number | undefined;
}

export interface ColumnResizeHandleProps {
  readonly onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: () => void;
  readonly onPointerCancel: () => void;
  readonly onLostPointerCapture: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  readonly onFocus: (e: FocusEvent<HTMLElement>) => void;
  readonly onDoubleClick: () => void;
}

/**
 * Session-only column widths driven by dragging (or arrow keys on) the right edge of a header cell.
 *
 * When a resize starts while the table is in auto layout, every header cell in the row that carries
 * {@link COLUMN_KEY_ATTRIBUTE} is measured, so the table can switch to fixed layout without columns
 * jumping. The table is then exactly as wide as its columns, so a dragged edge follows the pointer.
 * Double-clicking any handle clears every width, returning the table to auto layout.
 * Widths for keys no longer in `columnKeys` are dropped, and all widths are cleared when `resetKey`
 * changes. A column without a width also returns the table to auto layout until the next resize.
 * @param columnKeys - Keys of the columns currently rendered, in order.
 * @param resetKey - Clears every width when it changes, e.g. the resource type being searched.
 * @returns Width map and handlers for resizable columns.
 */
export function useColumnResize(columnKeys: readonly string[], resetKey?: string): ColumnResize {
  const [widths, setWidths] = useState<Record<string, number>>({});
  // Measured when a handle gains focus, without freezing the table, so aria-valuenow is always set.
  const [focusWidths, setFocusWidths] = useState<Record<string, number>>({});
  const [activeKey, setActiveKey] = useState<string>();
  const dragRef = useRef<{ columnKey: string; startX: number; startWidth: number } | undefined>(undefined);
  const savedBodyStyleRef = useRef<{ cursor: string; userSelect: string } | undefined>(undefined);
  const rafRef = useRef<number | undefined>(undefined);
  const pendingRef = useRef<{ columnKey: string; width: number } | undefined>(undefined);

  // Adjust state during render (not in an effect) when the search or its columns change.
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const keysSignature = columnKeys.join('\u0000');
  const [prevKeysSignature, setPrevKeysSignature] = useState(keysSignature);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setWidths({});
  } else if (prevKeysSignature !== keysSignature) {
    setPrevKeysSignature(keysSignature);
    if (Object.keys(widths).some((k) => !columnKeys.includes(k))) {
      setWidths(Object.fromEntries(Object.entries(widths).filter(([k]) => columnKeys.includes(k))));
    }
  }

  const applyWidth = useCallback((columnKey: string, width: number) => {
    setWidths((prev) => (prev[columnKey] === width ? prev : { ...prev, [columnKey]: width }));
  }, []);

  const resetAll = useCallback(() => setWidths({}), []);

  const fixedLayout = columnKeys.length > 0 && columnKeys.every((k) => widths[k] !== undefined);

  /**
   * In auto layout, replaces every stored width with the header cells' rendered widths, so widths
   * left over from an earlier fixed layout cannot make columns jump.
   * @param handle - The resize handle element inside a header cell.
   * @param columnKey - The column being resized.
   * @returns The current width of the column being resized.
   */
  const freezeWidths = useCallback(
    (handle: Element, columnKey: string): number => {
      if (fixedLayout) {
        return widths[columnKey];
      }
      const measured: Record<string, number> = {};
      handle
        .closest('tr')
        ?.querySelectorAll(`th[${COLUMN_KEY_ATTRIBUTE}]`)
        .forEach((th) => {
          measured[th.getAttribute(COLUMN_KEY_ATTRIBUTE) as string] = th.getBoundingClientRect().width;
        });
      setWidths(measured);
      return measured[columnKey] ?? MIN_COLUMN_WIDTH;
    },
    [fixedLayout, widths]
  );

  const flushPendingWidth = useCallback(() => {
    rafRef.current = undefined;
    const pending = pendingRef.current;
    pendingRef.current = undefined;
    if (pending) {
      applyWidth(pending.columnKey, pending.width);
    }
  }, [applyWidth]);

  const endDrag = useCallback(() => {
    if (!dragRef.current) {
      return;
    }
    dragRef.current = undefined;
    setActiveKey(undefined);
    if (rafRef.current !== undefined) {
      cancelAnimationFrame(rafRef.current);
    }
    flushPendingWidth();
    const saved = savedBodyStyleRef.current;
    savedBodyStyleRef.current = undefined;
    document.body.style.cursor = saved?.cursor ?? '';
    document.body.style.userSelect = saved?.userSelect ?? '';
  }, [flushPendingWidth]);

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag) {
        return;
      }
      pendingRef.current = {
        columnKey: drag.columnKey,
        width: clampWidth(drag.startWidth + (e.clientX - drag.startX)),
      };
      rafRef.current ??= requestAnimationFrame(flushPendingWidth);
    },
    [flushPendingWidth]
  );

  // Only needed if the component unmounts mid-drag: restore the page and drop any queued frame.
  useEffect(() => {
    return () => {
      if (rafRef.current !== undefined) {
        cancelAnimationFrame(rafRef.current);
      }
      if (dragRef.current) {
        const saved = savedBodyStyleRef.current;
        document.body.style.cursor = saved?.cursor ?? '';
        document.body.style.userSelect = saved?.userSelect ?? '';
      }
    };
  }, []);

  const startResize = useCallback(
    (columnKey: string, e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const handle = e.currentTarget;
      if ('setPointerCapture' in handle) {
        handle.setPointerCapture(e.pointerId);
      }
      const startWidth = freezeWidths(handle, columnKey);
      dragRef.current = { columnKey, startX: e.clientX, startWidth };
      setActiveKey(columnKey);
      savedBodyStyleRef.current ??= {
        cursor: document.body.style.cursor,
        userSelect: document.body.style.userSelect,
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    [freezeWidths]
  );

  const onHandleKeyDown = useCallback(
    (columnKey: string, e: KeyboardEvent<HTMLElement>) => {
      let delta: number;
      if (e.key === 'ArrowLeft') {
        delta = -KEYBOARD_RESIZE_STEP;
      } else if (e.key === 'ArrowRight') {
        delta = KEYBOARD_RESIZE_STEP;
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const current = freezeWidths(e.currentTarget, columnKey);
      applyWidth(columnKey, clampWidth(current + delta));
    },
    [freezeWidths, applyWidth]
  );

  const onHandleFocus = useCallback((columnKey: string, e: FocusEvent<HTMLElement>) => {
    const th = e.currentTarget.closest('th');
    if (th) {
      const width = th.getBoundingClientRect().width;
      setFocusWidths((prev) => (prev[columnKey] === width ? prev : { ...prev, [columnKey]: width }));
    }
  }, []);

  const getHandleProps = useCallback(
    (columnKey: string): ColumnResizeHandleProps => ({
      onPointerDown: (e) => startResize(columnKey, e),
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      // Fires whenever capture ends, including when the browser swallows the pointerup.
      onLostPointerCapture: endDrag,
      onKeyDown: (e) => onHandleKeyDown(columnKey, e),
      onFocus: (e) => onHandleFocus(columnKey, e),
      onDoubleClick: resetAll,
    }),
    [startResize, onPointerMove, endDrag, onHandleKeyDown, onHandleFocus, resetAll]
  );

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

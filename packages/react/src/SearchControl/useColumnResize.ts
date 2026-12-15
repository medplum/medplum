// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 2000;
export const KEYBOARD_RESIZE_STEP = 10;

/** Attribute that marks a header cell as a column whose width is tracked by {@link useColumnResize}. */
export const COLUMN_KEY_ATTRIBUTE = 'data-column-key';

export interface ColumnResize {
  /** Pixel widths keyed by column key, both user-resized and frozen. Empty until the user resizes a column. */
  readonly widths: Readonly<Record<string, number>>;
  /** Key of the column being dragged, if any. */
  readonly activeKey: string | undefined;
  /** Inline style for the table: fixed layout once every rendered column has a width, else undefined. */
  readonly tableStyle: CSSProperties | undefined;
  /** Event handlers to spread onto the named column's resize handle. */
  readonly getHandleProps: (columnKey: string) => ColumnResizeHandleProps;
  /** Inline style for a cell in the named column, else undefined. */
  readonly getColumnStyle: (columnKey: string) => CSSProperties | undefined;
}

export interface ColumnResizeHandleProps {
  readonly onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: () => void;
  readonly onPointerCancel: () => void;
  readonly onLostPointerCapture: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  readonly onDoubleClick: () => void;
}

/**
 * Session-only column widths driven by dragging (or arrow keys on) the right edge of a header cell.
 *
 * On the first resize, every header cell in the row that carries {@link COLUMN_KEY_ATTRIBUTE} is
 * measured and frozen, so the table can switch to fixed layout without other columns jumping.
 * Only columns the user resized are truncated; frozen columns just keep their width, and the last
 * column stays flexible (unless resized) so the table still fills its container.
 * Dragging captures the pointer on the handle, so it keeps receiving moves anywhere on the page.
 * Double-clicking a handle resets that column and returns untouched columns to automatic widths.
 * Widths for keys no longer in `columnKeys` are dropped, and all widths are cleared when `resetKey`
 * changes. If a column appears that has no width, the table falls back to auto layout until the
 * next resize freezes it.
 * @param columnKeys - Keys of the columns currently rendered, in order.
 * @param resetKey - Clears every width when it changes, e.g. the resource type being searched.
 * @returns Width map and handlers for resizable columns.
 */
export function useColumnResize(columnKeys: readonly string[], resetKey?: string): ColumnResize {
  const [widths, setWidths] = useState<Record<string, number>>({});
  // Columns the user resized, as opposed to ones frozen at their measured width.
  const [resized, setResized] = useState<Record<string, true>>({});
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
    setResized({});
  } else if (prevKeysSignature !== keysSignature) {
    setPrevKeysSignature(keysSignature);
    if (Object.keys(widths).some((k) => !columnKeys.includes(k))) {
      setWidths(pickKeys(widths, (k) => columnKeys.includes(k)));
      setResized(pickKeys(resized, (k) => columnKeys.includes(k)));
    }
  }

  /** Sets a width the user chose, as opposed to a frozen one. */
  const applyWidth = useCallback((columnKey: string, width: number) => {
    setWidths((prev) => (prev[columnKey] === width ? prev : { ...prev, [columnKey]: width }));
    setResized((prev) => (prev[columnKey] ? prev : { ...prev, [columnKey]: true }));
  }, []);

  const resetColumn = useCallback(
    (columnKey: string) => {
      setWidths((prev) => pickKeys(prev, (k) => k !== columnKey && !!resized[k]));
      setResized((prev) => pickKeys(prev, (k) => k !== columnKey));
    },
    [resized]
  );

  /**
   * Measures every keyed header cell in the handle's row and stores widths for any not yet tracked.
   * @param handle - The resize handle element inside a header cell.
   * @param columnKey - The column being resized.
   * @returns The current width of the column being resized.
   */
  const freezeWidths = useCallback(
    (handle: Element, columnKey: string): number => {
      const measured: Record<string, number> = {};
      handle
        .closest('tr')
        ?.querySelectorAll(`th[${COLUMN_KEY_ATTRIBUTE}]`)
        .forEach((th) => {
          const key = th.getAttribute(COLUMN_KEY_ATTRIBUTE) as string;
          if (widths[key] === undefined) {
            measured[key] = th.getBoundingClientRect().width;
          }
        });
      if (Object.keys(measured).length > 0) {
        setWidths((prev) => ({ ...measured, ...prev }));
      }
      return widths[columnKey] ?? measured[columnKey] ?? MIN_COLUMN_WIDTH;
    },
    [widths]
  );

  const flushPendingWidth = useCallback(() => {
    if (rafRef.current !== undefined) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = undefined;
    }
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
      if (rafRef.current !== undefined) {
        cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = undefined;
        const pending = pendingRef.current;
        pendingRef.current = undefined;
        if (pending) {
          applyWidth(pending.columnKey, pending.width);
        }
      });
    },
    [applyWidth]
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

  const getHandleProps = useCallback(
    (columnKey: string): ColumnResizeHandleProps => ({
      onPointerDown: (e) => startResize(columnKey, e),
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      // Fires whenever capture ends, including when the browser swallows the pointerup.
      onLostPointerCapture: endDrag,
      onKeyDown: (e) => onHandleKeyDown(columnKey, e),
      onDoubleClick: () => resetColumn(columnKey),
    }),
    [startResize, onPointerMove, endDrag, onHandleKeyDown, resetColumn]
  );

  const lastKey = columnKeys.at(-1);
  const getColumnStyle = useCallback(
    (columnKey: string): CSSProperties | undefined => {
      const width = widths[columnKey];
      if (width === undefined) {
        return undefined;
      }
      if (!resized[columnKey]) {
        // Frozen: keep the measured width without clipping content. The last column takes up any slack.
        return columnKey === lastKey ? undefined : { width };
      }
      return {
        width,
        minWidth: width,
        maxWidth: width,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      };
    },
    [widths, resized, lastKey]
  );

  let tableStyle: CSSProperties | undefined;
  if (columnKeys.length > 0 && columnKeys.every((k) => widths[k] !== undefined)) {
    tableStyle = {
      tableLayout: 'fixed',
      width: columnKeys.reduce((sum, k) => sum + widths[k], 0),
      minWidth: '100%',
    };
  }

  return { widths, activeKey, tableStyle, getHandleProps, getColumnStyle };
}

function clampWidth(width: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width));
}

function pickKeys<T>(record: Record<string, T>, keep: (key: string) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => keep(k)));
}

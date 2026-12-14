// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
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
  /** Starts a drag resize for the named column from a pointer event on its handle. */
  readonly startResize: (columnKey: string, e: ReactPointerEvent) => void;
  /** Resizes the named column with the left/right arrow keys on its handle. */
  readonly onHandleKeyDown: (columnKey: string, e: ReactKeyboardEvent) => void;
  /** Inline style for a cell in the named column, else undefined. */
  readonly getColumnStyle: (columnKey: string) => CSSProperties | undefined;
}

/**
 * Session-only column widths driven by dragging (or arrow keys on) the right edge of a header cell.
 *
 * On the first resize, every header cell in the row that carries {@link COLUMN_KEY_ATTRIBUTE} is
 * measured and frozen, so the table can switch to fixed layout without other columns jumping.
 * Widths for keys no longer in `columnKeys` are dropped. If a column appears that has no width,
 * the table falls back to auto layout until the next resize freezes it.
 * @param columnKeys - Keys of the columns currently rendered, in order.
 * @returns Width map and handlers for resizable columns.
 */
export function useColumnResize(columnKeys: readonly string[]): ColumnResize {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [activeKey, setActiveKey] = useState<string>();
  const dragRef = useRef<{ columnKey: string; startX: number; startWidth: number } | undefined>(undefined);
  const savedBodyStyleRef = useRef<{ cursor: string; userSelect: string } | undefined>(undefined);
  const rafRef = useRef<number | undefined>(undefined);
  const pendingRef = useRef<{ columnKey: string; width: number } | undefined>(undefined);

  // Drop widths for columns that are no longer rendered (adjusting state during render, not in an effect).
  const keysSignature = columnKeys.join('\u0000');
  const [prevKeysSignature, setPrevKeysSignature] = useState(keysSignature);
  if (prevKeysSignature !== keysSignature) {
    setPrevKeysSignature(keysSignature);
    const stale = Object.keys(widths).filter((k) => !columnKeys.includes(k));
    if (stale.length > 0) {
      setWidths(Object.fromEntries(Object.entries(widths).filter(([k]) => columnKeys.includes(k))));
    }
  }

  const applyWidth = useCallback((columnKey: string, width: number) => {
    setWidths((prev) => (prev[columnKey] === width ? prev : { ...prev, [columnKey]: width }));
  }, []);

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
    (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) {
        return;
      }
      if (e.buttons === 0) {
        // The pointerup was swallowed (e.g. by a context menu); don't keep resizing with no button held.
        endDrag();
        return;
      }
      const next = clampWidth(drag.startWidth + (e.clientX - drag.startX));
      pendingRef.current = { columnKey: drag.columnKey, width: next };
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
    [applyWidth, endDrag]
  );

  useEffect(() => {
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      if (rafRef.current !== undefined) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = undefined;
      }
      pendingRef.current = undefined;
      if (dragRef.current) {
        dragRef.current = undefined;
        const saved = savedBodyStyleRef.current;
        savedBodyStyleRef.current = undefined;
        document.body.style.cursor = saved?.cursor ?? '';
        document.body.style.userSelect = saved?.userSelect ?? '';
      }
    };
  }, [onPointerMove, endDrag]);

  const startResize = useCallback(
    (columnKey: string, e: ReactPointerEvent) => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const startWidth = freezeWidths(e.currentTarget, columnKey);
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
    (columnKey: string, e: ReactKeyboardEvent) => {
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

  const getColumnStyle = useCallback(
    (columnKey: string): CSSProperties | undefined => {
      const width = widths[columnKey];
      if (width === undefined) {
        return undefined;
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
    [widths]
  );

  let tableStyle: CSSProperties | undefined;
  if (columnKeys.length > 0 && columnKeys.every((k) => widths[k] !== undefined)) {
    tableStyle = { tableLayout: 'fixed', width: columnKeys.reduce((sum, k) => sum + widths[k], 0) };
  }

  return { widths, activeKey, tableStyle, startResize, onHandleKeyDown, getColumnStyle };
}

function clampWidth(width: number): number {
  return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width));
}

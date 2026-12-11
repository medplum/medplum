// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

const MIN_COLUMN_WIDTH = 60;

export interface ColumnResize {
  /** Pixel widths keyed by column name for columns the user has resized. */
  readonly widths: Readonly<Record<string, number>>;
  /** Starts a drag resize for the named column from a pointer event on its handle. */
  readonly startResize: (columnKey: string, e: ReactPointerEvent) => void;
  /** Inline style for a column that has an explicit width, else undefined. */
  readonly getColumnStyle: (columnKey: string) => CSSProperties | undefined;
}

/**
 * Session-only column widths driven by dragging the right edge of a header cell.
 * Widths are not persisted across remounts.
 * @returns Width map and handlers for resizable SearchControl columns.
 */
export function useColumnResize(): ColumnResize {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const dragRef = useRef<
    | {
        columnKey: string;
        startX: number;
        startWidth: number;
      }
    | undefined
  >(undefined);
  const rafRef = useRef<number | undefined>(undefined);
  const pendingRef = useRef<{ columnKey: string; width: number } | undefined>(undefined);

  const applyWidth = useCallback((columnKey: string, width: number) => {
    setWidths((prev) => (prev[columnKey] === width ? prev : { ...prev, [columnKey]: width }));
  }, []);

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

  const onPointerMove = useCallback(
    (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) {
        return;
      }
      const next = Math.max(MIN_COLUMN_WIDTH, drag.startWidth + (e.clientX - drag.startX));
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
    [applyWidth]
  );

  const endDrag = useCallback(() => {
    if (!dragRef.current) {
      return;
    }
    dragRef.current = undefined;
    flushPendingWidth();
    document.body.style.removeProperty('cursor');
    document.body.style.removeProperty('user-select');
  }, [flushPendingWidth]);

  useEffect(() => {
    function onPointerUp(): void {
      endDrag();
    }
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      if (rafRef.current !== undefined) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = undefined;
      }
      pendingRef.current = undefined;
      document.body.style.removeProperty('cursor');
      document.body.style.removeProperty('user-select');
    };
  }, [onPointerMove, endDrag]);

  const startResize = useCallback((columnKey: string, e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.currentTarget as HTMLElement).closest('th');
    const startWidth = th?.getBoundingClientRect().width ?? MIN_COLUMN_WIDTH;
    dragRef.current = { columnKey, startX: e.clientX, startWidth };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  const getColumnStyle = useCallback(
    (columnKey: string): CSSProperties | undefined => {
      const width = widths[columnKey];
      if (width === undefined) {
        return undefined;
      }
      return { width, minWidth: width, maxWidth: width, overflow: 'hidden' };
    },
    [widths]
  );

  return { widths, startResize, getColumnStyle };
}

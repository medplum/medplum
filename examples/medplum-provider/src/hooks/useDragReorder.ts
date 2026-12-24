// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { useEffect, useId, useRef, useState } from 'react';

/** How far the pointer moves before a press on a handle becomes a drag, so a click stays a click. */
const DRAG_THRESHOLD = 4;

/** Which way each arrow key moves a row. */
const ARROW_STEPS: Record<string, number | undefined> = { ArrowUp: -1, ArrowDown: 1 };

export interface DragHandleProps {
  readonly 'data-drag-handle': string;
  readonly onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (e: PointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

export interface DragItemProps {
  readonly 'data-drag-item': string;
  /** Set on every item while a drag is underway, so they can animate making room. */
  readonly 'data-drag-active'?: true;
  /** Set on the item being dragged. */
  readonly 'data-dragging'?: true;
  /** Sets `--drag-y`, how far the item is moved; the item's CSS translates by it. */
  readonly style?: CSSProperties;
}

export interface DragReorder {
  /** Whether a row is being dragged. */
  readonly dragging: boolean;
  /** Props for the drag handle of the row at an index. */
  readonly getHandleProps: (index: number) => DragHandleProps;
  /** Props for the row at an index. */
  readonly getItemProps: (index: number) => DragItemProps;
}

interface Gesture {
  readonly pointerId: number;
  readonly startY: number;
  readonly from: number;
  readonly rects: readonly DOMRect[];
  active: boolean;
  to: number;
}

interface DragState {
  readonly from: number;
  readonly to: number;
  readonly offset: number;
  /** How far the rows between the old and new place move to make room. */
  readonly shift: number;
}

/**
 * Lets a list be reordered by dragging its rows' handles, or by pressing the up and down arrows on a handle. The
 * dragged row follows the pointer and the rows it passes slide out of its way; the order changes only on release.
 * @param count - How many rows the list has.
 * @param onMove - Moves the row at one index to another.
 * @returns Props for the rows and their handles.
 */
export function useDragReorder(count: number, onMove: (from: number, to: number) => void): DragReorder {
  const id = useId();
  const gesture = useRef<Gesture | undefined>(undefined);
  const focusIndex = useRef<number | undefined>(undefined);
  const [drag, setDrag] = useState<DragState>();

  // A row moved from the keyboard is rendered again in its new place, so its handle gets the focus back.
  useEffect(() => {
    if (focusIndex.current === undefined) {
      return;
    }
    document.querySelectorAll<HTMLElement>(`[data-drag-handle="${id}"]`)[focusIndex.current]?.focus();
    focusIndex.current = undefined;
  });

  const end = (): void => {
    gesture.current = undefined;
    setDrag(undefined);
  };

  const getHandleProps = (index: number): DragHandleProps => ({
    'data-drag-handle': id,
    onPointerDown: (e) => {
      if (e.button !== 0 || count < 2) {
        return;
      }
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const rows = document.querySelectorAll<HTMLElement>(`[data-drag-item="${id}"]`);
      gesture.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        from: index,
        rects: Array.from(rows, getRowRect),
        active: false,
        to: index,
      };
    },
    onPointerMove: (e) => {
      const g = gesture.current;
      if (g?.pointerId !== e.pointerId) {
        return;
      }
      const moved = e.clientY - g.startY;
      if (!g.active && Math.abs(moved) < DRAG_THRESHOLD) {
        return;
      }
      g.active = true;
      const { rects, from } = g;
      const own = rects[from];
      const offset = Math.min(Math.max(moved, rects[0].top - own.top), (rects.at(-1) as DOMRect).bottom - own.bottom);
      const center = own.top + own.height / 2 + offset;
      // The row goes after each row whose middle it has passed. Ties go to the row being dragged, so pulling it to
      // either end of the list moves it there.
      g.to = rects.filter((r, i) => {
        const middle = r.top + r.height / 2;
        return i < from ? middle < center : i > from && middle <= center;
      }).length;
      setDrag({ from, to: g.to, offset, shift: own.height + getGap(rects, from) });
    },
    onPointerUp: (e) => {
      const g = gesture.current;
      if (g?.pointerId !== e.pointerId) {
        return;
      }
      end();
      if (g.active && g.to !== g.from) {
        onMove(g.from, g.to);
      }
    },
    onPointerCancel: end,
    onKeyDown: (e) => {
      if (e.key === 'Escape' && gesture.current) {
        end();
        return;
      }
      const step = ARROW_STEPS[e.key];
      if (!step) {
        return;
      }
      e.preventDefault();
      const to = index + step;
      if (to >= 0 && to < count) {
        focusIndex.current = to;
        onMove(index, to);
      }
    },
  });

  const getItemProps = (index: number): DragItemProps => {
    if (!drag) {
      return { 'data-drag-item': id };
    }
    return {
      'data-drag-item': id,
      'data-drag-active': true,
      'data-dragging': index === drag.from ? true : undefined,
      style: { '--drag-y': `${getRowOffset(drag, index)}px` } as CSSProperties,
    };
  };

  return { dragging: !!drag, getHandleProps, getItemProps };
}

function getRowOffset(drag: DragState, index: number): number {
  const { from, to, offset, shift } = drag;
  if (index === from) {
    return offset;
  }
  if (index > from && index <= to) {
    return -shift;
  }
  if (index < from && index >= to) {
    return shift;
  }
  return 0;
}

/**
 * A row's box. A row laid out with `display: contents`, its cells sitting in the list's grid, has no box of its own,
 * so it spans its cells'.
 * @param row - The row.
 * @returns Its box.
 */
function getRowRect(row: HTMLElement): DOMRect {
  const rect = row.getBoundingClientRect();
  if (rect.height || !row.children.length) {
    return rect;
  }
  const cells = Array.from(row.children, (cell) => cell.getBoundingClientRect());
  const top = Math.min(...cells.map((c) => c.top));
  const bottom = Math.max(...cells.map((c) => c.bottom));
  const left = Math.min(...cells.map((c) => c.left));
  const right = Math.max(...cells.map((c) => c.right));
  return new DOMRect(left, top, right - left, bottom - top);
}

function getGap(rects: readonly DOMRect[], index: number): number {
  if (index + 1 < rects.length) {
    return rects[index + 1].top - rects[index].bottom;
  }
  return index > 0 ? rects[index].top - rects[index - 1].bottom : 0;
}

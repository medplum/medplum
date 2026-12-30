// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useReducedMotion } from '@mantine/hooks';
import type { RefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

/** How gradually the view glides to new content. */
const GLIDE_MS = 150;
const NEAR_BOTTOM_PX = 100;
/** An upward scroll of more than this lets go of the bottom. */
const RELEASE_PX = 10;

export interface UsePinnedScrollResult {
  /** True while the view follows new content. */
  readonly pinned: boolean;
  /** Moves to the bottom if pinned: glides over short distances, jumps over long ones. */
  readonly follow: () => void;
  readonly repin: () => void;
  readonly onScroll: () => void;
}

/**
 * Keeps a scroll area at the bottom as its content grows, until the user scrolls up.
 * @param viewportRef - The scrolling element.
 * @returns Whether the view is pinned, and the actions that move or pin it.
 */
export function usePinnedScroll(viewportRef: RefObject<HTMLDivElement | null>): UsePinnedScrollResult {
  const [pinned, setPinned] = useState(true);
  const reduceMotion = useReducedMotion();
  const pinnedRef = useRef(true);
  const lastTopRef = useRef(0);
  const frameRef = useRef<number | undefined>(undefined);

  const updatePinned = useCallback((next: boolean): void => {
    pinnedRef.current = next;
    setPinned(next);
  }, []);

  const stopGlide = useCallback((): void => {
    if (frameRef.current !== undefined) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = undefined;
    }
  }, []);

  useEffect(() => stopGlide, [stopGlide]);

  const follow = useCallback((): void => {
    const viewport = viewportRef.current;
    if (!viewport || !pinnedRef.current || frameRef.current !== undefined) {
      return;
    }
    const getBottom = (): number => viewport.scrollHeight - viewport.clientHeight;
    if (reduceMotion || getBottom() - viewport.scrollTop > viewport.clientHeight) {
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'auto' });
      return;
    }

    if (getBottom() - viewport.scrollTop < 1) {
      return;
    }

    // Tracked here because the browser may round scrollTop, which would stall the last pixels
    let top = viewport.scrollTop;
    let last: number | undefined;
    const glide = (now: number): void => {
      const elapsed = now - (last ?? now);
      last = now;
      const distance = getBottom() - top;
      if (distance < 0.5) {
        frameRef.current = undefined;
        return;
      }
      top += distance * (1 - Math.exp(-elapsed / GLIDE_MS));
      viewport.scrollTop = top;
      frameRef.current = requestAnimationFrame(glide);
    };
    frameRef.current = requestAnimationFrame(glide);
  }, [viewportRef, reduceMotion]);

  const onScroll = useCallback((): void => {
    const viewport = viewportRef.current;
    if (!viewport) {
      return;
    }
    const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    const movedUp = viewport.scrollTop < lastTopRef.current - 1;
    lastTopRef.current = viewport.scrollTop;
    if (movedUp && distance > RELEASE_PX) {
      stopGlide();
      updatePinned(false);
    } else if (frameRef.current === undefined) {
      updatePinned(distance < NEAR_BOTTOM_PX);
    }
  }, [viewportRef, stopGlide, updatePinned]);

  const repin = useCallback(() => updatePinned(true), [updatePinned]);

  return { pinned, follow, repin, onScroll };
}

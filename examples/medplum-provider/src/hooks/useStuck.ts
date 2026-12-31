// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { RefObject } from 'react';
import { useEffect, useState } from 'react';

/**
 * Tracks whether a sticky element is stuck, for showing its shadow only then. Put the sentinel, an empty element,
 * right before the sticky element: once the sentinel scrolls past the edge the element sticks to, it is stuck.
 * @param sentinelRef - The empty element just before the sticky one.
 * @param edgeRef - The element whose edge the sticky one sticks to.
 * @param edge - Which edge of that element: its top (the scroll area itself) or its bottom (a bar above).
 * @returns True while the sticky element is stuck.
 */
export function useStuck(
  sentinelRef: RefObject<HTMLElement | null>,
  edgeRef: RefObject<HTMLElement | null>,
  edge: 'top' | 'bottom'
): boolean {
  const [stuck, setStuck] = useState(false);

  useEffect(() => {
    const update = (): void => {
      const sentinel = sentinelRef.current;
      const edgeElement = edgeRef.current;
      if (sentinel && edgeElement) {
        setStuck(sentinel.getBoundingClientRect().top < edgeElement.getBoundingClientRect()[edge]);
      }
    };
    // Capture catches scrolling in any scroll area, not just the document.
    document.addEventListener('scroll', update, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', update, { capture: true });
  }, [sentinelRef, edgeRef, edge]);

  return stuck;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { UsePinnedScrollResult } from './usePinnedScroll';
import { usePinnedScroll } from './usePinnedScroll';

describe('usePinnedScroll', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(
    scrollHeight: number,
    scrollTop: number
  ): { el: HTMLDivElement; result: { current: UsePinnedScrollResult } } {
    const el = document.createElement('div');
    Object.defineProperties(el, { scrollHeight: { value: scrollHeight }, clientHeight: { value: 300 } });
    el.scrollTop = scrollTop;
    el.scrollTo = vi.fn();
    const { result } = renderHook(() => usePinnedScroll({ current: el }));
    act(() => result.current.onScroll());
    return { el, result };
  }

  const advance = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  test('glides to nearby content', () => {
    const { el, result } = setup(1050, 700);
    act(() => result.current.follow());
    advance(100);
    expect(el.scrollTop).toBeGreaterThan(700);
    expect(el.scrollTop).toBeLessThan(750);
    advance(2000);
    expect(el.scrollTop).toBeCloseTo(750, 0);
  });

  test('jumps when the bottom is more than a screen away', () => {
    const { el, result } = setup(1050, 0);
    act(() => result.current.repin());
    act(() => result.current.follow());
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 1050, behavior: 'auto' });
  });

  test('stops following mid-glide when the user scrolls up, and resumes near the bottom', () => {
    const { el, result } = setup(1050, 700);
    act(() => result.current.follow());
    advance(50);
    el.scrollTop = 680;
    act(() => result.current.onScroll());
    expect(result.current.pinned).toBe(false);

    act(() => result.current.follow());
    advance(1000);
    expect(el.scrollTop).toBe(680);

    el.scrollTop = 740;
    act(() => result.current.onScroll());
    expect(result.current.pinned).toBe(true);
  });
});

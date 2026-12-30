// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { closeOpenMarkdown, useStreamedText } from './useStreamedText';

describe('useStreamedText', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const advance = (ms: number): void =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  test('shows text that was never live at once', () => {
    const { result } = renderHook(() => useStreamedText('Saved reply', false));
    expect(result.current).toEqual({ text: 'Saved reply', fadeFrom: undefined, complete: true });
  });

  test('reveals live text gradually, then finishes after the stream ends', () => {
    const source = 'word '.repeat(100);
    const { result, rerender } = renderHook(({ text, live }) => useStreamedText(text, live), {
      initialProps: { text: source, live: true },
    });
    expect(result.current.text).toBe('');

    advance(150);
    const early = result.current;
    expect(early.text.length).toBeGreaterThan(0);
    expect(early.text.length).toBeLessThan(source.length / 2);
    expect(early.fadeFrom).toBe(0);

    advance(900);
    expect(result.current.text.length).toBeGreaterThan(early.text.length);
    expect(result.current.fadeFrom).toBeGreaterThan(0);
    expect(result.current.fadeFrom).toBeLessThan(result.current.text.length);

    rerender({ text: `${source}end`, live: false });
    expect(result.current.complete).toBe(false);
    advance(8000);
    expect(result.current).toEqual({ text: `${source}end`, fadeFrom: undefined, complete: true });
  });

  test('reveals a burst of text one word at a time', () => {
    const source = 'word '.repeat(60);
    const { result } = renderHook(() => useStreamedText(source, true));

    let longestStep = 0;
    for (let i = 0; i < 300; i++) {
      const before = result.current.text.length;
      advance(16);
      longestStep = Math.max(longestStep, result.current.text.length - before);
    }
    expect(result.current.text).toBe(source.trimEnd());
    expect(longestStep).toBeLessThanOrEqual(' word word'.length);
  });

  test.each([
    ['waits for the rest of a word', 'Found thr', 'Found'],
    ['waits for the word after a list marker', 'Labs\n\n2. ', 'Labs'],
    ['flows through long text without spaces', '血'.repeat(60), '血'.repeat(32)],
  ])('%s', (_name, source, expected) => {
    const { result } = renderHook(() => useStreamedText(source, true));
    advance(5000);
    expect(result.current.text).toBe(expected);
  });

  test('resumes when more text arrives after a pause', () => {
    const { result, rerender } = renderHook(({ text }) => useStreamedText(text, true), {
      initialProps: { text: 'First ' },
    });
    advance(2000);
    expect(result.current.text).toBe('First');
    rerender({ text: 'First second ' });
    advance(2000);
    expect(result.current.text).toBe('First second');
  });
});

test.each([
  ['open bold', 'Has **type 2', 'Has **type 2**'],
  ['closed bold', 'Has **type 2** diabetes', 'Has **type 2** diabetes'],
  ['open inline code', 'Run `GET Patient', 'Run `GET Patient`'],
  ['an open link label', 'See [Homer J', 'See [Homer J]()'],
  ['an open link address', 'See [Homer](https://exa', 'See [Homer]()'],
  ['a link inside bold', '**See [Homer', '**See [Homer]()**'],
  ['a table header', 'Labs\n\n| Test | Value', 'Labs\n\n'],
  ['a table separator', 'Labs\n\n| Test |\n| ---', 'Labs\n\n'],
  ['a table with a row started', '| Test |\n| --- |\n| A1c', '| Test |\n| --- |\n| A1c'],
  ['later table rows', '| T |\n| - |\n| a |\n| b', '| T |\n| - |\n| a |\n| b'],
  ['markers on earlier lines', 'a ** b\nnext', 'a ** b\nnext'],
  ['markers inside a code fence', '```\nconst a = [1,', '```\nconst a = [1,'],
])('closeOpenMarkdown handles %s', (_name, text, expected) => {
  expect(closeOpenMarkdown(text)).toBe(expected);
});

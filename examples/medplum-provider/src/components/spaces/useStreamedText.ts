// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from 'react';

/** Slowest reveal, in word cost per millisecond, while more text may arrive and after it all has. */
const MIN_SPEED_LIVE = 0.03;
const MIN_SPEED_DONE = 0.12;
/** The text runs about this far behind the model, which hides the gaps between network chunks. */
const BUFFER_MS = 900;
/** How gradually the speed changes, so a burst of text does not show as a burst of words. */
const SPEED_EASE_MS = 300;
/** At least the length of the fadeWord animation in SpacesInbox.module.css. */
const FADE_MS = 550;
/** Longest unfinished word to wait for. Text without spaces, such as Chinese, still flows. */
const MAX_HELD_WORD = 30;
const LONG_WORD_STEP = 8;
/** A word costs its length within these bounds, so links do not stall the pace. */
const MIN_WORD_COST = 4;
const MAX_WORD_COST = 10;

export interface StreamedText {
  /** The text to show now. */
  readonly text: string;
  /** Words from this offset on are new and should fade in. Undefined when nothing is animating. */
  readonly fadeFrom: number | undefined;
  /** True once the whole reply has arrived and is shown. */
  readonly complete: boolean;
}

/**
 * Reveals text at a steady pace while it streams in, and finishes revealing it after the stream
 * ends. Text that was not live when the component mounted is shown at once.
 * @param source - All the text received so far.
 * @param live - True while more text may arrive.
 * @returns The text to show.
 */
export function useStreamedText(source: string, live: boolean): StreamedText {
  const [animated] = useState(live);
  const [revealed, setRevealed] = useState({ text: '', settled: 0 });
  const inputRef = useRef({ source, live });
  const pacingRef = useRef({ shown: 0, budget: 0, speed: MIN_SPEED_LIVE });

  useEffect(() => {
    inputRef.current = { source, live };
  }, [source, live]);

  const running = animated && (revealed.settled < source.length || live);

  useEffect(() => {
    if (!running) {
      return undefined;
    }
    const pacing = pacingRef.current;
    const history: { time: number; shown: number }[] = [];
    let last: number | undefined;
    let settled: number | undefined;

    const tick = (now: number): void => {
      frame = requestAnimationFrame(tick);
      const input = inputRef.current;
      const elapsed = now - (last ?? now);
      last = now;

      const remaining = Math.max(0, input.source.length - pacing.shown);
      const target = Math.max(input.live ? MIN_SPEED_LIVE : MIN_SPEED_DONE, remaining / BUFFER_MS);
      pacing.speed += (target - pacing.speed) * (1 - Math.exp(-elapsed / SPEED_EASE_MS));
      pacing.budget += elapsed * pacing.speed;

      let word = nextWord(input.source, pacing.shown, input.live);
      while (word && pacing.budget >= word.cost) {
        pacing.budget -= word.cost;
        pacing.shown = word.end;
        history.push({ time: now, shown: word.end });
        word = nextWord(input.source, pacing.shown, input.live);
      }
      if (!word) {
        pacing.budget = 0;
      }

      const allShown = !input.live && !word;
      const text = allShown ? input.source : closeOpenMarkdown(input.source.slice(0, pacing.shown));
      while (history.length > 0 && now - history[0].time >= FADE_MS) {
        settled = history.shift()?.shown;
      }
      // Renders once per word, not once per frame, so parsing Markdown keeps up on long replies
      setRevealed((prev) => {
        const finished = allShown && history.length === 0;
        if (prev.text === text && !finished) {
          return prev;
        }
        return { text, settled: finished ? text.length : (settled ?? prev.settled) };
      });
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running]);

  if (!running) {
    return { text: source, fadeFrom: undefined, complete: true };
  }
  return { text: revealed.text, fadeFrom: revealed.settled, complete: !live && revealed.text === source };
}

/** Markdown that shows nothing by itself, such as list markers and table pipes, then a word. */
const WORD = /(?:\s*(?:[^\p{L}\p{N}\s]+|\d+[.)])(?=\s))*\s*(\S+)/uy;
const MARKER_ONLY = /^(?:[^\p{L}\p{N}]+|\d+[.)])$/u;

/**
 * Finds the next word to reveal, together with any Markdown markers before it.
 * @param source - All the text received so far.
 * @param from - Where the revealed text ends.
 * @param live - True while the last word may still be growing.
 * @returns Where the word ends and what it costs, or undefined if there is none yet.
 */
function nextWord(source: string, from: number, live: boolean): { end: number; cost: number } | undefined {
  WORD.lastIndex = from;
  const match = WORD.exec(source);
  if (!match || MARKER_ONLY.test(match[1])) {
    return undefined;
  }
  const word = match[1];
  const cost = Math.min(MAX_WORD_COST, Math.max(MIN_WORD_COST, word.length));
  const end = from + match[0].length;
  if (live && end === source.length) {
    return word.length > MAX_HELD_WORD ? { end: end - word.length + LONG_WORD_STEP, cost } : undefined;
  }
  return { end, cost };
}

/**
 * Closes bold, code and links that are still open at the end of partial text, so they are styled
 * from their first word. A table is held back until its first row, when Markdown can parse it.
 * @param text - Partial Markdown that ends with a whole word.
 * @returns Markdown that shows no raw symbols.
 */
export function closeOpenMarkdown(text: string): string {
  if ((text.match(/^\s*```/gm)?.length ?? 0) % 2 === 1) {
    return text;
  }

  const tableStart = text.search(/(?<![^\n])\|[^\n]*(\n[^\n]*)?$/);
  if (tableStart >= 0 && !/\|[^\n]*\n$/.test(text.slice(0, tableStart))) {
    return text.slice(0, tableStart);
  }

  const lineStart = text.lastIndexOf('\n') + 1;
  let line = text.slice(lineStart);
  if (isOpen(line, '`')) {
    line += '`';
  }
  if (/\]\([^)]*$/.test(line)) {
    line = line.replace(/\]\([^)]*$/, ']()');
  } else if (line.lastIndexOf('[') > line.lastIndexOf(']')) {
    line += ']()';
  }
  if (isOpen(line, '**')) {
    line += '**';
  }
  return text.slice(0, lineStart) + line;
}

function isOpen(line: string, marker: string): boolean {
  return line.split(marker).length % 2 === 0;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/** The parts of a hast node the Markdown renderer reads. */
export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start: { offset?: number } };
}

export interface FadeWordsOptions {
  /** Words starting at or after this offset in the Markdown source get the class. */
  readonly from: number;
  readonly className: string;
}

/**
 * Rehype plugin that wraps each word in a span, so new words can fade in one by one. Earlier
 * words are wrapped too, without the class: unwrapping them would shift React's keys and replay
 * the animation. Code is left alone.
 * @param options - Which words fade in, and the class that does it.
 * @returns The tree transformer.
 */
export function rehypeFadeWords(options: FadeWordsOptions): (tree: HastNode) => void {
  const visit = (node: HastNode): void => {
    if (!node.children || node.tagName === 'pre' || node.tagName === 'code') {
      return;
    }
    const children: HastNode[] = [];
    for (const child of node.children) {
      if (child.type === 'text' && child.value?.trim()) {
        children.push(...wrapWords(child, options));
      } else {
        visit(child);
        children.push(child);
      }
    }
    node.children = children;
  };
  return visit;
}

function wrapWords(node: HastNode, { from, className }: FadeWordsOptions): HastNode[] {
  let offset = node.position?.start.offset ?? 0;
  const result: HastNode[] = [];
  for (const part of (node.value ?? '').split(/(\s+)/)) {
    if (part.trim()) {
      result.push({
        type: 'element',
        tagName: 'span',
        properties: offset >= from ? { className: [className] } : {},
        children: [{ type: 'text', value: part }],
      });
    } else if (part) {
      result.push({ type: 'text', value: part });
    }
    offset += part.length;
  }
  return result;
}

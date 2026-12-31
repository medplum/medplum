// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { HastNode } from './rehypeFadeWords';

const BLOCKS = new Set(['p', 'ul', 'ol', 'pre', 'table', 'blockquote', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * Rehype plugin that puts the text of every list item in a paragraph. Markdown only does so for
 * lists with blank lines between items, so without this the items already on screen are rebuilt
 * at another size when a streamed list turns out to have one.
 * @returns The tree transformer.
 */
export function rehypeListParagraphs(): (tree: HastNode) => void {
  const visit = (node: HastNode): void => {
    const children = node.children ?? [];
    if (node.tagName === 'li' && !children.some((child) => child.tagName === 'p')) {
      const blockIndex = children.findIndex((child) => BLOCKS.has(child.tagName ?? ''));
      const inline = blockIndex < 0 ? children : children.slice(0, blockIndex);
      if (inline.some((child) => child.type !== 'text' || child.value?.trim())) {
        const paragraph: HastNode = { type: 'element', tagName: 'p', properties: {}, children: inline };
        node.children = [paragraph, ...children.slice(inline.length)];
      }
    }
    node.children?.forEach(visit);
  };
  return visit;
}

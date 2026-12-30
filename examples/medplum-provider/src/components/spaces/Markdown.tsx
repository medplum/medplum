// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Anchor, Code, List, Table, Text, Title } from '@mantine/core';
import type { JSX } from 'react';
import { memo } from 'react';
import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { HastNode } from './rehypeFadeWords';
import { rehypeFadeWords } from './rehypeFadeWords';
import { rehypeListParagraphs } from './rehypeListParagraphs';
import classes from './SpacesInbox.module.css';

interface MarkdownProps {
  children: string;
  /** Fades in the words from this offset on. Omit for static text. */
  fadeFrom?: number;
}

function hastToText(node: HastNode | undefined): string {
  if (!node) {
    return '';
  }
  if (node.type === 'text') {
    return node.value ?? '';
  }
  return (node.children ?? []).map(hastToText).join('');
}

const components: Components = {
  p: ({ children }) => (
    <Text component="p" m={0} style={{ lineHeight: 1.6 }}>
      {children}
    </Text>
  ),
  a: ({ href, children }) => (
    <Anchor href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </Anchor>
  ),
  strong: ({ children }) => (
    <Text component="span" fw={700}>
      {children}
    </Text>
  ),
  em: ({ children }) => (
    <Text component="span" fs="italic">
      {children}
    </Text>
  ),
  // Every fenced block arrives as <pre><code>, with or without a language tag, so the
  // block decision is made on `pre` and `code` is always inline.
  pre: ({ node }) => (
    <Code block style={{ whiteSpace: 'pre-wrap' }}>
      {hastToText(node)}
    </Code>
  ),
  code: ({ children }) => <Code style={{ fontSize: '0.9em' }}>{children}</Code>,
  ul: ({ children }) => (
    <List size="sm" spacing={4} withPadding>
      {children}
    </List>
  ),
  ol: ({ children }) => (
    <List type="ordered" size="sm" spacing={4} withPadding>
      {children}
    </List>
  ),
  li: ({ children }) => <List.Item>{children}</List.Item>,
  h1: ({ children }) => (
    <Title order={3} mt="xs" mb={4}>
      {children}
    </Title>
  ),
  h2: ({ children }) => (
    <Title order={4} mt="xs" mb={4}>
      {children}
    </Title>
  ),
  h3: ({ children }) => (
    <Title order={5} mt="xs" mb={4}>
      {children}
    </Title>
  ),
  h4: ({ children }) => (
    <Title order={6} mt="xs" mb={4}>
      {children}
    </Title>
  ),
  table: ({ children }) => (
    <Table withTableBorder withColumnBorders mt="xs">
      {children}
    </Table>
  ),
  thead: ({ children }) => <Table.Thead>{children}</Table.Thead>,
  tbody: ({ children }) => <Table.Tbody>{children}</Table.Tbody>,
  tr: ({ children }) => <Table.Tr>{children}</Table.Tr>,
  th: ({ children }) => <Table.Th>{children}</Table.Th>,
  td: ({ children }) => <Table.Td>{children}</Table.Td>,
};

export const Markdown = memo(function Markdown({ children, fadeFrom }: MarkdownProps): JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={
        fadeFrom === undefined
          ? [rehypeListParagraphs]
          : [rehypeListParagraphs, [rehypeFadeWords, { from: fadeFrom, className: classes.fadeWord }]]
      }
      components={components}
    >
      {children}
    </ReactMarkdown>
  );
});

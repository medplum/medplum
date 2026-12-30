// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ActionIcon, ScrollArea, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconArrowDown, IconRobot } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useEffect, useMemo, useRef } from 'react';
import type { UseSpacesConversationResult } from '../../hooks/useSpacesConversation';
import type { Message } from '../../types/spaces';
import { ConversationMessage } from './ConversationMessage';
import classes from './SpacesInbox.module.css';
import { usePinnedScroll } from './usePinnedScroll';
import type { UseSpaceInspectorResult } from './useSpaceInspector';

export interface ConversationThreadProps extends Pick<
  UseSpacesConversationResult,
  'status' | 'messages' | 'hasStarted' | 'currentFhirRequest' | 'streamingContent'
> {
  readonly generating: boolean;
  readonly inspector: UseSpaceInspectorResult;
}

/**
 * The scrolling message list. It stays pinned to the bottom until the user scrolls up.
 *
 * The reply being streamed takes the key its finished message will have, so finishing updates
 * that row in place instead of mounting a new one.
 * @param props - The conversation state and the inspector the message cards open.
 * @returns The message list, or the welcome message before anything is sent.
 */
export function ConversationThread(props: ConversationThreadProps): JSX.Element {
  const { status, messages, hasStarted, currentFhirRequest, streamingContent, generating, inspector } = props;
  const viewportRef = useRef<HTMLDivElement>(null);
  const { pinned, follow: followBottom, repin, onScroll } = usePinnedScroll(viewportRef);
  const sending = status === 'sending';

  useEffect(() => {
    if (sending) {
      repin();
    }
  }, [sending, repin]);

  useEffect(followBottom, [followBottom, messages, hasStarted, status, currentFhirRequest, generating]);

  // Scroll again after a send finishes to show resources
  useEffect(() => {
    if (!hasStarted || status !== 'idle') {
      return undefined;
    }
    const timer = setTimeout(followBottom, 300);
    return () => clearTimeout(timer);
  }, [status, hasStarted, followBottom]);

  const scrollToBottom = (): void => {
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' });
    }
    repin();
  };

  const visibleMessages = messages.filter((m) => m.role !== 'system');

  // Map each tool response to the tool call that produced it, so each request can
  // be rendered together with its matching response.
  const toolResponses = useMemo(() => {
    const map = new Map<string, Message>();
    for (const message of messages) {
      if (message.role === 'tool' && message.tool_call_id) {
        map.set(message.tool_call_id, message);
      }
    }
    return map;
  }, [messages]);

  const shared = { toolResponses, inspector, onGrow: followBottom };
  const rows = visibleMessages.map((message, index) => (
    <ConversationMessage key={index} message={message} {...shared} />
  ));
  if (sending) {
    // Must be in the same array as the messages for React to match the keys
    rows.push(
      <ConversationMessage
        key={visibleMessages.length}
        message={{ role: 'assistant', content: streamingContent ?? null }}
        live
        activity={currentFhirRequest && `Executing ${currentFhirRequest}...`}
        generating={generating}
        {...shared}
      />
    );
  }

  if (!hasStarted) {
    return (
      <div className={classes.messagesArea}>
        <div className={classes.emptyState}>
          <ThemeIcon size={64} radius="xl" variant="light" color="gray" className={classes.emptyStateIcon}>
            <IconRobot size={32} />
          </ThemeIcon>
          <Text size="xl" fw={500} mb="sm">
            How can I help you today?
          </Text>
          <Text c="dimmed" size="sm" maw={400}>
            I can help you search for patients, create resources, or answer clinical questions.
          </Text>
        </div>
      </div>
    );
  }

  return (
    <div className={classes.messagesArea}>
      <ScrollArea style={{ flex: 1 }} viewportRef={viewportRef} onScrollPositionChange={onScroll}>
        <Stack gap="xl" py="xl" px={52} w="100%" maw={864} mx="auto">
          {rows}
        </Stack>
      </ScrollArea>
      {!pinned && (
        <div className={classes.scrollToBottomWrapper}>
          <ActionIcon
            variant="default"
            radius="xl"
            size="lg"
            className={classes.scrollToBottomButton}
            onClick={scrollToBottom}
            aria-label="Scroll to bottom"
          >
            <IconArrowDown size={14} />
          </ActionIcon>
        </div>
      )}
    </div>
  );
}

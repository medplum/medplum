// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ActionIcon, Text } from '@mantine/core';
import { IconLayoutSidebarLeftExpand, IconPlus } from '@tabler/icons-react';
import type { JSX } from 'react';
import type { UseSpacesConversationResult } from '../../hooks/useSpacesConversation';
import { ConversationComposer } from './ConversationComposer';
import { ConversationThread } from './ConversationThread';
import { SpaceInspector } from './SpaceInspector';
import classes from './SpacesInbox.module.css';
import { useSpaceInspector } from './useSpaceInspector';

export interface ConversationPaneProps extends Omit<
  UseSpacesConversationResult,
  'topicId' | 'conversationKey' | 'topics' | 'topicsLoading'
> {
  sidebarOpen: boolean;
  onShowSidebar: () => void;
  onAdd?: () => void;
}

/**
 * One conversation's chat, composer and side panels. Mounted with key={conversationKey}, so a
 * change of conversation starts from fresh view state.
 * @param props - The conversation and the sidebar controls.
 * @returns The conversation view.
 */
export function ConversationPane(props: ConversationPaneProps): JSX.Element {
  const { streamingComponentCode, generatedComponent, sidebarOpen, onShowSidebar, onAdd } = props;
  const generating = streamingComponentCode !== undefined;
  const inspector = useSpaceInspector({ generating, generatedComponent });

  return (
    <>
      <div className={classes.chatContainer}>
        <div className={classes.chatHeader}>
          <div>
            {!sidebarOpen && (
              <ActionIcon variant="subtle" color="gray" onClick={onShowSidebar} mr="md" aria-label="Show conversations">
                <IconLayoutSidebarLeftExpand size={16} />
              </ActionIcon>
            )}
          </div>
          {onAdd && (
            <ActionIcon variant="subtle" color="gray" size="sm" onClick={onAdd} aria-label="New conversation">
              <IconPlus size={16} />
            </ActionIcon>
          )}
        </div>

        <ConversationThread
          status={props.status}
          messages={props.messages}
          hasStarted={props.hasStarted}
          currentFhirRequest={props.currentFhirRequest}
          streamingContent={props.streamingContent}
          generating={generating}
          inspector={inspector}
        />

        <div className={classes.inputArea}>
          <div className={classes.inputWrapper}>
            <ConversationComposer
              status={props.status}
              models={props.models}
              model={props.model}
              setModel={props.setModel}
              reasoningEffort={props.reasoningEffort}
              setReasoningEffort={props.setReasoningEffort}
              send={props.send}
            />
          </div>
          <Text size="xs" c="gray.6" className={classes.inputDisclaimer}>
            AI models can make mistakes. Please double-check important information.
          </Text>
        </div>
      </div>

      <SpaceInspector inspector={inspector} streamingCode={streamingComponentCode} />
    </>
  );
}

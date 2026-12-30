// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Badge, Code, Collapse, Group, Paper, Stack, Text, ThemeIcon } from '@mantine/core';
import { getDisplayString } from '@medplum/core';
import type { Patient, Reference } from '@medplum/fhirtypes';
import { useResource } from '@medplum/react';
import { IconCode, IconList, IconUser } from '@tabler/icons-react';
import cx from 'clsx';
import type { JSX, ReactNode } from 'react';
import { memo, useEffect, useState } from 'react';
import type { Message } from '../../types/spaces';
import { Markdown } from './Markdown';
import { ResourceBox } from './ResourceBox';
import classes from './SpacesInbox.module.css';
import type { UseSpaceInspectorResult } from './useSpaceInspector';
import { useStreamedText } from './useStreamedText';

export interface ConversationMessageProps {
  readonly message: Message;
  /** Tool replies by the id of the call they answer. */
  readonly toolResponses: ReadonlyMap<string, Message>;
  readonly inspector: UseSpaceInspectorResult;
  /** Called when the reply gets taller while its text is revealed. */
  readonly onGrow: () => void;
  /** True while the reply is still being produced. */
  readonly live?: boolean;
  /** What the agent is doing, shown until the reply has text. */
  readonly activity?: string;
  /** True while a component is being generated for the reply. */
  readonly generating?: boolean;
}

/** One row of the thread. Memoized so that streaming re-renders only the live reply. */
export const ConversationMessage = memo(function ConversationMessage(
  props: ConversationMessageProps
): JSX.Element | null {
  const { message, toolResponses } = props;

  if (message.role === 'tool') {
    // Rendered with the request it answers
    return null;
  }

  if (message.role === 'user') {
    return (
      <div className={cx(classes.messageWrapper, classes.userMessage)}>
        <UserMessage message={message} />
      </div>
    );
  }

  return (
    <div className={cx(classes.messageWrapper, classes.assistantMessage)}>
      {message.tool_calls && !message.content ? (
        <Stack gap="md">
          {message.tool_calls.map((toolCall, index) => (
            <ToolCall key={toolCall.id ?? index} toolCall={toolCall} response={toolResponses.get(toolCall.id)} />
          ))}
        </Stack>
      ) : (
        <AssistantReply {...props} />
      )}
    </div>
  );
});

function UserMessage({ message }: { readonly message: Message }): JSX.Element {
  return (
    <>
      {message.selectedPatients && message.selectedPatients.length > 0 && (
        <Stack gap={4} mb={4} align="flex-end">
          {message.selectedPatients.map((patient, i) => (
            <PatientContextBubble key={i} patient={patient} />
          ))}
        </Stack>
      )}
      {message.content && (
        <div className={classes.messageContent}>
          <Text style={{ whiteSpace: 'pre-wrap' }}>{message.content}</Text>
        </div>
      )}
    </>
  );
}

function AssistantReply(props: ConversationMessageProps): JSX.Element {
  const { message, inspector, onGrow, live = false, activity, generating = false } = props;
  const { componentCode, resources } = message;
  const { text, fadeFrom, complete } = useStreamedText(message.content ?? '', live);

  useEffect(onGrow, [onGrow, text, complete]);

  const waiting = !text && !complete && !generating;

  return (
    <>
      {(text || waiting) && (
        <div className={classes.messageContent}>
          {text ? (
            <Markdown fadeFrom={fadeFrom}>{text}</Markdown>
          ) : (
            <Text size="sm" c="dimmed" fs="italic">
              {activity ?? 'Thinking...'}
            </Text>
          )}
        </div>
      )}
      {generating && (
        <Stack gap="xs" mt="sm" w={300}>
          <MessageCard
            icon={<IconCode size={20} />}
            label="Generating component..."
            onClick={inspector.openStreaming}
          />
        </Stack>
      )}
      {complete && componentCode && (
        <Stack gap="xs" mt="sm" w={300}>
          <MessageCard
            icon={<IconCode size={20} />}
            label="View Component"
            onClick={() => inspector.openComponent({ code: componentCode, resources })}
          />
        </Stack>
      )}
      {complete && !componentCode && resources && resources.length > 0 && (
        <Stack gap="xs" mt="sm" w={300}>
          {resources.length <= 2 ? (
            resources.map((resourceRef, idx) => (
              <ResourceBox key={idx} reference={resourceRef} onClick={inspector.openResource} />
            ))
          ) : (
            <MessageCard
              icon={<IconList size={20} />}
              label={`${resources.length} results`}
              onClick={() => inspector.openResults(resources)}
            />
          )}
        </Stack>
      )}
    </>
  );
}

interface MessageCardProps {
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}

function MessageCard({ icon, label, onClick }: MessageCardProps): JSX.Element {
  return (
    <Paper withBorder p="sm" style={{ cursor: 'pointer' }} onClick={onClick}>
      <Group gap="sm" wrap="nowrap">
        <ThemeIcon size="lg" variant="light" color="violet">
          {icon}
        </ThemeIcon>
        <Text size="sm" fw={600} c="violet.7">
          {label}
        </Text>
      </Group>
    </Paper>
  );
}

interface ToolCallProps {
  readonly toolCall: NonNullable<Message['tool_calls']>[number];
  /** Formatted only once it is first opened, since it can be large. */
  readonly response: Message | undefined;
}

function ToolCall({ toolCall, response }: ToolCallProps): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [opened, setOpened] = useState(false);
  const args = parseToolCallArguments(toolCall.function.arguments);

  return (
    <Stack gap={6}>
      {args ? (
        <Group gap="xs" align="flex-start" wrap="nowrap" className={classes.toolCallGroup}>
          <Badge size="sm" color={getMethodColor(args.method)} variant="filled" className={classes.toolCallBadge}>
            {args.method ?? 'CALL'}
          </Badge>
          <Code className={classes.toolCallPath}>{args.path ?? toolCall.function.name}</Code>
        </Group>
      ) : (
        <Text size="xs" c="dimmed" fs="italic">
          Unable to parse tool call
        </Text>
      )}
      {response && (
        <>
          <Group
            gap="xs"
            style={{ cursor: 'pointer', userSelect: 'none' }}
            onClick={() => {
              setOpened(true);
              setExpanded((prev) => !prev);
            }}
          >
            <Text size="xs" fw={500} c="dimmed">
              Response
            </Text>
            <Text size="xs" c="dimmed">
              {expanded ? '▲' : '▼'}
            </Text>
          </Group>
          <Collapse in={expanded}>{opened && <ToolResponse content={response.content ?? ''} />}</Collapse>
        </>
      )}
    </Stack>
  );
}

const ToolResponse = memo(function ToolResponse({ content }: { readonly content: string }): JSX.Element {
  return (
    <Code block className={classes.toolResponseCode}>
      {formatJson(content)}
    </Code>
  );
});

function PatientContextBubble({ patient }: { readonly patient: Patient | Reference<Patient> }): JSX.Element {
  const [resource] = useResource(patient);
  return (
    <div className={classes.contextBubble}>
      <Group gap={4} wrap="nowrap">
        <IconUser size={12} />
        <Text fz="xs">{resource ? getDisplayString(resource) : ''}</Text>
      </Group>
    </div>
  );
}

function parseToolCallArguments(value: unknown): { method?: string; path?: string } | undefined {
  try {
    return typeof value === 'string' ? JSON.parse(value) : (value as { method?: string; path?: string });
  } catch {
    return undefined;
  }
}

function formatJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

const METHOD_COLORS: Record<string, string> = {
  GET: 'blue',
  POST: 'green',
  PUT: 'orange',
  DELETE: 'red',
};

function getMethodColor(method: string | undefined): string {
  return METHOD_COLORS[method ?? ''] ?? 'gray';
}

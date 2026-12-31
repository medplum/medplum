// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ActionIcon, CloseButton, Code, Group, ScrollArea, Stack, Text } from '@mantine/core';
import { IconArrowLeft } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { ComponentPreview } from './ComponentPreview';
import { ResourceBox } from './ResourceBox';
import { ResourcePanel } from './ResourcePanel';
import classes from './SpacesInbox.module.css';
import type { UseSpaceInspectorResult } from './useSpaceInspector';

export interface SpaceInspectorProps {
  readonly inspector: UseSpaceInspectorResult;
  readonly streamingCode: string | undefined;
}

/**
 * The right-hand panel of a conversation. Panels are keyed by kind so that switching kinds
 * replays the slide-in.
 * @param props - The inspector and the code streamed so far.
 * @returns The panel, or null when closed.
 */
export function SpaceInspector(props: SpaceInspectorProps): JSX.Element | null {
  const { inspector, streamingCode } = props;
  const { state, drillIn, back, close } = inspector;

  switch (state.kind) {
    case 'results':
      return (
        <InspectorPanel key={state.kind} title={`Results (${state.refs.length})`} onClose={close}>
          <Stack gap="xs">
            {state.refs.map((ref, idx) => (
              <ResourceBox key={idx} reference={ref} onClick={drillIn} />
            ))}
          </Stack>
        </InspectorPanel>
      );
    case 'resource':
      return (
        <InspectorPanel
          key={state.kind}
          title="Resource Details"
          onBack={state.back ? back : undefined}
          onClose={close}
        >
          <ResourcePanel key={state.ref.reference} resource={state.ref} />
        </InspectorPanel>
      );
    case 'component':
      return (
        <InspectorPanel key={state.kind} title="Component Preview" onClose={close}>
          {state.preview.status === 'streaming' ? (
            <Code block style={{ whiteSpace: 'pre-wrap' }}>
              {streamingCode || ' '}
            </Code>
          ) : (
            <ComponentPreview
              code={state.preview.component.code}
              resources={state.preview.component.resources}
              initialTab={state.initialTab}
              onResourceClick={drillIn}
            />
          )}
        </InspectorPanel>
      );
    default:
      return null;
  }
}

interface InspectorPanelProps {
  readonly title: string;
  readonly onBack?: () => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

function InspectorPanel(props: InspectorPanelProps): JSX.Element {
  const { title, onBack, onClose, children } = props;
  return (
    <div className={classes.resourcePanel}>
      <div className={classes.resourceHeader}>
        <Group gap="xs">
          {onBack && (
            <ActionIcon variant="subtle" color="gray" size="sm" onClick={onBack} aria-label="Back">
              <IconArrowLeft size={16} />
            </ActionIcon>
          )}
          <Text fw={600} size="sm">
            {title}
          </Text>
        </Group>
        <CloseButton onClick={onClose} />
      </div>
      <ScrollArea style={{ flex: 1 }} p="md">
        {children}
      </ScrollArea>
    </div>
  );
}

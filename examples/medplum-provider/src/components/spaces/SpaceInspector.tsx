// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ActionIcon, CloseButton, Code, Group, ScrollArea, Stack, Text } from '@mantine/core';
import type { Reference } from '@medplum/fhirtypes';
import { IconArrowLeft } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { ComponentPreview } from './ComponentPreview';
import { ResourceBox } from './ResourceBox';
import { ResourcePanel } from './ResourcePanel';
import classes from './SpacesInbox.module.css';
import type { InspectorState } from './useSpaceInspector';

export interface SpaceInspectorProps {
  readonly state: InspectorState;
  readonly streamingCode: string | undefined;
  readonly onDrillIn: (ref: Reference) => void;
  readonly onBack: () => void;
  readonly onClose: () => void;
}

/**
 * The right-hand panel of a conversation. Panels are keyed by kind so that switching kinds
 * replays the slide-in.
 * @param props - The panel state and its callbacks.
 * @returns The panel, or null when closed.
 */
export function SpaceInspector(props: SpaceInspectorProps): JSX.Element | null {
  const { state, streamingCode, onDrillIn, onBack, onClose } = props;

  switch (state.kind) {
    case 'results':
      return (
        <InspectorPanel key={state.kind} title={`Results (${state.refs.length})`} onClose={onClose}>
          <Stack gap="xs">
            {state.refs.map((ref, idx) => (
              <ResourceBox key={idx} reference={ref} onClick={onDrillIn} />
            ))}
          </Stack>
        </InspectorPanel>
      );
    case 'resource':
      return (
        <InspectorPanel
          key={state.kind}
          title="Resource Details"
          onBack={state.back ? onBack : undefined}
          onClose={onClose}
        >
          <ResourcePanel key={state.ref.reference} resource={state.ref} />
        </InspectorPanel>
      );
    case 'component':
      return (
        <InspectorPanel key={state.kind} title="Component Preview" onClose={onClose}>
          {state.preview.status === 'streaming' ? (
            <Code block style={{ whiteSpace: 'pre-wrap' }}>
              {streamingCode || ' '}
            </Code>
          ) : (
            <ComponentPreview
              code={state.preview.component.code}
              resources={state.preview.component.resources}
              initialTab={state.initialTab}
              onResourceClick={onDrillIn}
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

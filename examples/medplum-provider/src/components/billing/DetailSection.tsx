// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MantineSpacing } from '@mantine/core';
import { Card, Group, Stack, Text, Tooltip, UnstyledButton } from '@mantine/core';
import { useTimeout } from '@mantine/hooks';
import { IconCheck } from '@tabler/icons-react';
import type { JSX, MouseEvent, ReactNode } from 'react';
import { useState } from 'react';
import { showErrorNotification } from '../../utils/notifications';
import classes from './DetailSection.module.css';

/**
 * A titled section of the claim drawer, in a card, with an optional dimmed line under the title.
 * @param props - The section props.
 * @param props.title - The subhead.
 * @param props.titleColor - The subhead's colour, e.g. red for an error card.
 * @param props.label - The section's accessible name, when it differs from the title.
 * @param props.description - The dimmed line under it.
 * @param props.descriptionColor - The line's colour, when it shouldn't be dimmed.
 * @param props.action - A button at the right of the subhead.
 * @param props.className - A class for the section.
 * @param props.gap - The space between the header and each child.
 * @param props.children - The section content.
 * @returns The section.
 */
export function DetailSection(props: {
  readonly title: string;
  /** The subhead's colour, e.g. red for an error card. */
  readonly titleColor?: string;
  /** The section's accessible name, when it differs from the title. */
  readonly label?: string;
  readonly description?: ReactNode;
  /** The line's colour, when it shouldn't be dimmed. */
  readonly descriptionColor?: string;
  /** A button at the right of the subhead. */
  readonly action?: ReactNode;
  readonly className?: string;
  /** The space between the header and each child. */
  readonly gap?: MantineSpacing;
  readonly children?: ReactNode;
}): JSX.Element {
  const content = (
    <Stack gap={props.gap ?? 'md'}>
      <div className={props.children ? classes.header : undefined}>
        {/* With a subtitle, the title row is a badge tall (20px) even without one, so the subtitle sits the same 4px under it. */}
        <Group justify="space-between" wrap="nowrap" mih={props.description ? 20 : undefined}>
          <Text fz="lg" lh={1} fw={800} c={props.titleColor}>
            {props.title}
          </Text>
          {props.action}
        </Group>
        {props.description && (
          <Text size="sm" c={props.descriptionColor ?? 'dimmed'} mt={4}>
            {props.description}
          </Text>
        )}
      </div>
      {props.children}
    </Stack>
  );
  return (
    <Card
      withBorder
      shadow="sm"
      p="lg"
      component="section"
      aria-label={props.label ?? props.title}
      onMouseDownCapture={blurOnLabelPress}
      onClickCapture={blurOnLabelPress}
      className={props.className ? `${classes.card} ${props.className}` : classes.card}
    >
      {content}
    </Card>
  );
}

/** How long "Copied" shows before the tooltip fades out, as on the SMART Health Link copy button. */
const COPIED_TIMEOUT_MS = 2000;

/**
 * An ID that copies itself on click. It looks like plain text; a tooltip above the cursor says so, confirms the copy,
 * then fades out until the cursor leaves and comes back.
 * @param props - The component props.
 * @param props.value - The ID.
 * @returns The ID.
 */
export function CopyableId(props: { readonly value: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // Keeps saying "Copied" while it fades, and resets once the cursor leaves.
  const { start, clear } = useTimeout(() => setDismissed(true), COPIED_TIMEOUT_MS);
  const label = copied ? (
    <Group gap={4} wrap="nowrap">
      <IconCheck size={14} />
      Copied
    </Group>
  ) : (
    'Copy ID'
  );
  return (
    <Tooltip.Floating
      label={label}
      position="top"
      style={{ opacity: dismissed ? 0 : 1, transition: 'opacity 200ms ease' }}
    >
      <UnstyledButton
        fz="inherit"
        lh="inherit"
        ta="left"
        aria-label={`Copy ${props.value}`}
        style={{ overflowWrap: 'anywhere' }}
        onMouseLeave={() => {
          clear();
          setCopied(false);
          setDismissed(false);
        }}
        onClick={() => {
          navigator.clipboard.writeText(props.value).catch(showErrorNotification);
          setCopied(true);
          setDismissed(false);
          clear();
          start();
        }}
      >
        {props.value}
      </UnstyledButton>
    </Tooltip.Floating>
  );
}

export function MetaItem(props: { readonly label: string; readonly value: ReactNode }): JSX.Element {
  return (
    <div style={{ minWidth: 0 }}>
      <Text size="xs" c="dimmed" fw={500}>
        {props.label}
      </Text>
      {/* Long IDs have no spaces to break at, so let them wrap anywhere rather than run into the next column. */}
      <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
        {props.value}
      </Text>
    </div>
  );
}

/**
 * Closes an open search dropdown when its field's label is pressed. A label click normally focuses the field, which
 * would keep its dropdown open, so for search fields the press blurs the field instead.
 * @param e - The mouse event.
 */
function blurOnLabelPress(e: MouseEvent<HTMLElement>): void {
  const label = (e.target as HTMLElement).closest('label');
  const field = label?.htmlFor ? document.getElementById(label.htmlFor) : null;
  if (field?.getAttribute('role') === 'searchbox') {
    e.preventDefault();
    if (e.type === 'mousedown' && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }
}

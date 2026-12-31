// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, Text, UnstyledButton } from '@mantine/core';
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import classes from './PickerHeader.module.css';

export interface PickerHeaderProps {
  /** What the arrows step through, such as the year or month on show. */
  readonly label: ReactNode;
  readonly previousLabel: string;
  readonly nextLabel: string;
  readonly previousDisabled?: boolean;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}

export function PickerHeader(props: PickerHeaderProps): JSX.Element {
  const { label, previousLabel, nextLabel, previousDisabled, onPrevious, onNext } = props;
  return (
    <Group gap={0} wrap="nowrap">
      <UnstyledButton
        className={classes.arrow}
        aria-label={previousLabel}
        disabled={previousDisabled}
        onClick={onPrevious}
      >
        <IconChevronLeft size={16} />
      </UnstyledButton>
      <Text size="sm" fw={700} lh="36px" ta="center" flex={1}>
        {label}
      </Text>
      <UnstyledButton className={classes.arrow} aria-label={nextLabel} onClick={onNext}>
        <IconChevronRight size={16} />
      </UnstyledButton>
    </Group>
  );
}

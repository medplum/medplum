// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Button, Stack, Text } from '@mantine/core';
import type { JSX } from 'react';

export interface VersionConflictAlertProps {
  /** What changed, as the start of a sentence: "This appointment", "The Schedule for Dr. Chen". */
  readonly subject: string;
  readonly reloading: boolean;
  readonly onReload: () => void;
}

/**
 * Says a save was refused because a newer version was saved somewhere else, and offers to reload
 * that version, discarding the edits.
 * @param props - What changed, and how to reload it.
 * @returns The alert.
 */
export function VersionConflictAlert(props: VersionConflictAlertProps): JSX.Element {
  return (
    <Alert color="orange" title={`${props.subject} changed since you opened it`}>
      <Stack gap="sm" align="flex-start">
        <Text size="sm">
          A newer version was saved somewhere else, so nothing here was written over it. Reload to see the latest
          version. Your changes here will be discarded.
        </Text>
        <Button size="xs" variant="light" color="orange" loading={props.reloading} onClick={props.onReload}>
          Reload
        </Button>
      </Stack>
    </Alert>
  );
}

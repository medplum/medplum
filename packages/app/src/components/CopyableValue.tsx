// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, CopyButton, TextInput } from '@mantine/core';
import type { JSX } from 'react';

export interface CopyableValueProps {
  readonly label: string;
  readonly value: string;
}

export function CopyableValue({ label, value }: CopyableValueProps): JSX.Element {
  return (
    <TextInput
      label={label}
      value={value}
      readOnly
      rightSectionWidth={80}
      rightSection={
        <CopyButton value={value}>
          {({ copied, copy }) => (
            <Button variant="subtle" size="xs" onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          )}
        </CopyButton>
      }
    />
  );
}

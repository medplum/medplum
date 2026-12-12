// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack, Title } from '@mantine/core';
import { Document } from '@medplum/react';
import type { JSX } from 'react';
import { EligibilityServiceTypeSettings } from '../../components/billing/EligibilityServiceTypeSettings';

export function EligibilitySettingsPage(): JSX.Element {
  return (
    <Document>
      <Stack gap="lg">
        <Title order={1}>Eligibility Service Types</Title>
        <EligibilityServiceTypeSettings />
      </Stack>
    </Document>
  );
}

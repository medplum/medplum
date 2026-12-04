// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack, Title } from '@mantine/core';
import { Document } from '@medplum/react';
import type { JSX } from 'react';
import { useNavigate, useParams } from 'react-router';
import { CandidBillingSettings } from '../../components/billing/CandidBillingSettings';
import { BILLING_SETTINGS_BASE_URL, parseBillingSettingsPath } from '../../utils/billingSettings';

export function BillingSetupPage(): JSX.Element {
  const { '*': path } = useParams();
  const navigate = useNavigate();
  const { section } = parseBillingSettingsPath(path);

  return (
    <Document>
      <Stack gap="lg">
        <Title order={1}>{section.label}</Title>
        <CandidBillingSettings
          path={path}
          onNavigate={(nextPath) => navigate(`${BILLING_SETTINGS_BASE_URL}/${nextPath}`)}
        />
      </Stack>
    </Document>
  );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { EligibilityServiceTypeSettings } from '../../components/billing/EligibilityServiceTypeSettings';
import { SettingsPage, SettingsPanel } from '../../components/settings/SettingsLayout';

export function EligibilitySettingsPage(): JSX.Element {
  return (
    <SettingsPage title="Eligibility" description="The service types eligibility checks ask payers about.">
      <SettingsPanel>
        <EligibilityServiceTypeSettings />
      </SettingsPanel>
    </SettingsPage>
  );
}

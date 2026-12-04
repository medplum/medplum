// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JSX } from 'react';
import { useCandidPayerDirectory } from '../../hooks/useCandidPayerDirectory';
import type { BillingSettingsSection } from '../../utils/billingSettings';
import { billingSettingsPath, parseBillingSettingsPath } from '../../utils/billingSettings';
import { CandidBillingOrganizations } from './CandidBillingOrganizations';
import { CandidBillingPractitioners } from './CandidBillingPractitioners';
import { CandidDirectoryPayers } from './CandidDirectoryPayers';
import { CandidImportedPayers } from './CandidImportedPayers';

/**
 * Props for the billing settings. `path` is the URL below the billing settings root, so the selected section and
 * open modal survive a reload and can be linked to: `Organizations`, `Organizations/:id`, `Organizations/new`,
 * `Organizations/existing`, `Practitioners`, `Practitioners/:id`, `Payers/Organization`,
 * `Payers/Organization/:id` or `Directory`. Payer directory search results are not persisted, so
 * their details modal stays off the URL. The component never navigates itself but calls `onNavigate` with the
 * path below the root the URL should move to. Paths are matched case-insensitively and an unknown one falls back
 * to the first section.
 */
export interface CandidBillingSettingsProps {
  readonly path?: string;
  readonly onNavigate: (path: string) => void;
}

export function CandidBillingSettings(props: CandidBillingSettingsProps): JSX.Element {
  const { path, onNavigate } = props;
  const { section, resourceId } = parseBillingSettingsPath(path);
  const directory = useCandidPayerDirectory();

  const navigate = (target: BillingSettingsSection, id?: string): void => onNavigate(billingSettingsPath(target, id));

  switch (section.value) {
    case 'Practitioners':
      return <CandidBillingPractitioners resourceId={resourceId} onNavigate={(id) => navigate('Practitioners', id)} />;
    case 'Payers':
      return (
        <CandidImportedPayers
          directory={directory}
          resourceId={resourceId}
          onNavigate={(id) => navigate('Payers', id)}
        />
      );
    case 'Directory':
      return <CandidDirectoryPayers directory={directory} />;
    default:
      return <CandidBillingOrganizations resourceId={resourceId} onNavigate={(id) => navigate('Organizations', id)} />;
  }
}

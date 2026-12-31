// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack, Title } from '@mantine/core';
import { Document } from '@medplum/react';
import type { JSX } from 'react';
import { Outlet, useNavigate, useOutletContext, useParams } from 'react-router';
import { CandidBillingOrganizations } from '../../components/billing/CandidBillingOrganizations';
import { CandidBillingPractitioners } from '../../components/billing/CandidBillingPractitioners';
import { CandidDirectoryPayers } from '../../components/billing/CandidDirectoryPayers';
import { CandidImportedPayers } from '../../components/billing/CandidImportedPayers';
import type { CandidPayerDirectory } from '../../hooks/useCandidPayerDirectory';
import { useCandidPayerDirectory } from '../../hooks/useCandidPayerDirectory';
import { BILLING_SETTINGS_BASE_URL } from './settingsMenus';

/**
 * The parent route of the billing settings pages. It owns the Candid payer directory so imports and search
 * results carry over between the Enrolled Payers and Payer Directory pages.
 * @returns The billing settings layout.
 */
export function BillingSettingsLayout(): JSX.Element {
  const directory = useCandidPayerDirectory();
  return (
    <Document>
      <Stack gap="lg">
        <Outlet context={directory} />
      </Stack>
    </Document>
  );
}

interface BillingSection {
  readonly resourceId: string | undefined;
  readonly onNavigate: (resourceId?: string) => void;
  readonly directory: CandidPayerDirectory;
}

/**
 * Wires a billing settings page to its route: the resource the URL opens, navigation to another resource of the
 * section, and the shared payer directory.
 * @param path - The section's path below the billing settings root, e.g. `Payers/Organization`.
 * @returns The open resource ID, navigate callback and payer directory.
 */
function useBillingSection(path: string): BillingSection {
  const { id } = useParams();
  const navigate = useNavigate();
  const directory = useOutletContext<CandidPayerDirectory>();
  const baseUrl = `${BILLING_SETTINGS_BASE_URL}/${path}`;
  return {
    resourceId: id,
    onNavigate: (resourceId) => navigate(resourceId ? `${baseUrl}/${resourceId}` : baseUrl),
    directory,
  };
}

export function BillingOrganizationsPage(): JSX.Element {
  const { resourceId, onNavigate } = useBillingSection('Organizations');
  return (
    <>
      <Title order={1}>Billing Organizations</Title>
      <CandidBillingOrganizations resourceId={resourceId} onNavigate={onNavigate} />
    </>
  );
}

export function BillingPractitionersPage(): JSX.Element {
  const { resourceId, onNavigate } = useBillingSection('Practitioners');
  return (
    <>
      <Title order={1}>Billing Practitioners</Title>
      <CandidBillingPractitioners resourceId={resourceId} onNavigate={onNavigate} />
    </>
  );
}

export function EnrolledPayersPage(): JSX.Element {
  const { resourceId, onNavigate, directory } = useBillingSection('Payers/Organization');
  return (
    <>
      <Title order={1}>Enrolled Payers</Title>
      <CandidImportedPayers directory={directory} resourceId={resourceId} onNavigate={onNavigate} />
    </>
  );
}

export function PayerDirectoryPage(): JSX.Element {
  const { directory } = useBillingSection('Directory');
  return (
    <>
      <Title order={1}>Payer Directory</Title>
      <CandidDirectoryPayers directory={directory} />
    </>
  );
}

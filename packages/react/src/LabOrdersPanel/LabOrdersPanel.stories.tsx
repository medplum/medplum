// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SearchRequest, WithId } from '@medplum/core';
import { createReference, parseSearchRequest } from '@medplum/core';
import type { DiagnosticReport, Observation } from '@medplum/fhirtypes';
import { HomerDiagnosticReport, HomerServiceRequest, HomerSimpson } from '@medplum/mock';
import { useMedplum } from '@medplum/react-hooks';
import type { Meta } from '@storybook/react';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import type { LabItem, LabTab } from './LabOrdersPanel';
import { LabOrdersPanel } from './LabOrdersPanel';

export default {
  title: 'Medplum/LabOrdersPanel',
  component: LabOrdersPanel,
} as Meta;

const TAB_SEARCH: Record<LabTab, string> = {
  completed: 'DiagnosticReport?status=final,corrected,amended,preliminary,partial&_sort=-_lastUpdated&_count=20',
  open: 'ServiceRequest?status=active,draft,on-hold&_sort=-_lastUpdated&_count=20',
  revoked: 'ServiceRequest?status=revoked&_sort=-_lastUpdated&_count=20',
};

function LabOrdersPanelStory(props: { activeTab: LabTab; selectedId: string | undefined }): JSX.Element {
  const [search, setSearch] = useState<SearchRequest>(() => parseSearchRequest(TAB_SEARCH[props.activeTab]));
  return (
    <div style={{ height: '100vh', padding: '1em', boxSizing: 'border-box' }}>
      <LabOrdersPanel
        patient={createReference(HomerSimpson)}
        search={search}
        getItemUri={(item: LabItem) => `/${item.resourceType}/${item.id}`}
        onChange={setSearch}
        completedUri={`/${TAB_SEARCH.completed}`}
        openUri={`/${TAB_SEARCH.open}`}
        revokedUri={`/${TAB_SEARCH.revoked}`}
        {...props}
      />
    </div>
  );
}

// The mock report is based on an order, which shows the order view; a report without one shows the report itself.
const StandaloneReport: WithId<DiagnosticReport> = {
  ...HomerDiagnosticReport,
  id: 'lab-orders-panel-report',
  basedOn: undefined,
  issued: '2020-01-02T12:00:00Z',
};

export const Completed = (): JSX.Element => {
  const medplum = useMedplum();
  const [loaded, setLoaded] = useState(false);

  // Upsert by id so revisiting the story doesn't add duplicates.
  useEffect(() => {
    medplum
      .updateResource(StandaloneReport)
      .then(() => setLoaded(true))
      .catch(console.error);
  }, [medplum]);

  return loaded ? <LabOrdersPanelStory activeTab="completed" selectedId={StandaloneReport.id} /> : <></>;
};

export const Open = (): JSX.Element => <LabOrdersPanelStory activeTab="open" selectedId={HomerServiceRequest.id} />;

// A CBC as resulted by a lab feed: unreported sub-results arrive as "DNR", often followed by units.
// Those units are part of the string value, so the unit column is intentionally undefined.
const CbcResults: WithId<Observation>[] = [
  ['WHITE BLOOD CELL COUNT', 10.9, 'Thousand/uL', '3.8-10.8', 'H'],
  ['RED BLOOD CELL COUNT', 4.75, 'Million/uL', '3.80-5.10', 'N'],
  ['HEMOGLOBIN', 12, 'g/dL', '11.7-15.5', 'N'],
  ['HEMATOCRIT', 45, '%', '35.0-45.0', 'N'],
  ['MPV', 'DNR fL', undefined, '7.5-11.5', 'N'],
  ['ABSOLUTE NEUTROPHILS', 'DNR cells/uL', undefined, undefined, 'N'],
  ['ABSOLUTE LYMPHOCYTES', 'DNR cells/uL', undefined, undefined, 'N'],
  ['NEUTROPHILS', 'DNR %', undefined, undefined, 'N'],
  ['LYMPHOCYTES', 'DNR %', undefined, undefined, 'N'],
  ['NUCLEATED RBC', 'DNR /100 WBC', undefined, '0', 'N'],
  ['COMMENT(S)', 'DNR', undefined, undefined, 'N'],
].map(([text, value, unit, range, interpretation], i) => ({
  resourceType: 'Observation',
  id: `lab-orders-panel-cbc-${i}`,
  status: typeof value === 'string' ? 'cancelled' : 'final',
  code: { text: text as string },
  subject: createReference(HomerSimpson),
  ...(typeof value === 'string'
    ? { valueString: value }
    : { valueQuantity: { value: value as number, unit: unit as string } }),
  referenceRange: range ? [{ text: range as string }] : undefined,
  interpretation: [
    {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation',
          code: interpretation as string,
        },
      ],
    },
  ],
}));

const CbcPanel: WithId<Observation> = {
  resourceType: 'Observation',
  id: 'lab-orders-panel-cbc',
  status: 'final',
  code: { text: 'CBC (INCLUDES DIFF/PLT)' },
  subject: createReference(HomerSimpson),
  hasMember: CbcResults.map((o) => createReference(o)),
};

const CbcReport: WithId<DiagnosticReport> = {
  resourceType: 'DiagnosticReport',
  id: 'lab-orders-panel-cbc-report',
  status: 'final',
  code: { text: 'CBC w/Diff' },
  subject: createReference(HomerSimpson),
  issued: '2020-01-03T12:00:00Z',
  result: [createReference(CbcPanel)],
};

export const CompletedWithDoNotReportResults = (): JSX.Element => {
  const medplum = useMedplum();
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    Promise.all([...CbcResults, CbcPanel, CbcReport].map((r) => medplum.updateResource(r)))
      .then(() => setLoaded(true))
      .catch(console.error);
  }, [medplum]);

  return loaded ? <LabOrdersPanelStory activeTab="completed" selectedId={CbcReport.id} /> : <></>;
};

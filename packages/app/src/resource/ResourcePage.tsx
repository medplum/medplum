// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Paper, ScrollArea, Title } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import { getReferenceString, isGone, isOk, normalizeErrorString } from '@medplum/core';
import type { Resource, ResourceType, ServiceRequest } from '@medplum/fhirtypes';
import type { TabDefinition } from '@medplum/react';
import {
  Document,
  InfoBarSkeleton,
  LinkTabs,
  OperationOutcomeAlert,
  PatientHeader,
  useMedplum,
  useResource,
} from '@medplum/react';
import type { JSX } from 'react';
import { useMemo, useReducer } from 'react';
import { Outlet, useParams } from 'react-router';
import { QuickServiceRequests } from '../components/QuickServiceRequests';
import { QuickStatus } from '../components/QuickStatus';
import { ResourceHeader } from '../components/ResourceHeader';
import { SpecimenHeader } from '../components/SpecimenHeader';
import { getPatient, getSpecimen } from '../utils';
import { cleanResource } from './utils';

const MEMBERSHIP_PROFILE_TYPES = ['Bot', 'ClientApplication', 'Patient', 'Practitioner', 'RelatedPerson'];

function getTabs(resourceType: string, options: { isAdmin: boolean; isSuperAdmin: boolean }): TabDefinition[] {
  const result = ['Timeline'];

  if (resourceType === 'Bot') {
    result.push('Editor', 'Subscriptions');
  }

  if (resourceType === 'PlanDefinition') {
    result.push('Apply', 'Builder');
  }

  if (resourceType === 'Questionnaire') {
    result.push('Preview', 'Builder', 'Bots', 'Responses');
  }

  if (resourceType === 'ValueSet') {
    result.push('Preview');
  }

  if (resourceType === 'DiagnosticReport' || resourceType === 'MeasureReport') {
    result.push('Report');
  }

  if (resourceType === 'RequestGroup') {
    result.push('Checklist');
  }

  if (resourceType === 'ObservationDefinition') {
    result.push('Ranges');
  }

  if (resourceType === 'Agent') {
    result.push('Tools');
  }

  if (resourceType === 'User') {
    result.push('Email');
  }

  if (resourceType === 'Communication') {
    result.push('Payload');
  }

  result.push('Details');

  if (options.isAdmin && MEMBERSHIP_PROFILE_TYPES.includes(resourceType)) {
    result.push('Membership');
  }

  result.push('Edit', 'Event', 'History', 'Blame', 'JSON', 'Apps', 'Profiles');

  if (resourceType === 'Patient') {
    result.push('Accounts', 'Export');
  }

  const tabs: TabDefinition[] = [];
  for (const label of result) {
    tabs.push({ label, value: label.toLowerCase() });
  }

  if (options.isSuperAdmin && resourceType === 'Project') {
    tabs.push({ label: 'Security Health Check (Alpha)', value: 'security' });
  }

  return tabs;
}

export function ResourcePage(): JSX.Element | null {
  const medplum = useMedplum();
  const { resourceType, id } = useParams() as { resourceType: ResourceType; id: string };
  const [refreshKey, refresh] = useReducer((n: number) => n + 1, 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshKey makes a new reference so useResource reads it again
  const reference = useMemo(() => ({ reference: resourceType + '/' + id }), [resourceType, id, refreshKey]);
  const [value, { outcome }] = useResource(reference);
  const isSuperAdmin = medplum.isSuperAdmin();
  const isAdmin = medplum.isProjectAdmin() || isSuperAdmin;
  const tabs = getTabs(resourceType, { isAdmin, isSuperAdmin });

  async function restoreResource(): Promise<void> {
    const historyBundle = await medplum.readHistory(resourceType, id);
    const restoredResource = historyBundle.entry?.find((e) => !!e.resource)?.resource;
    if (restoredResource) {
      onSubmit(restoredResource);
    } else {
      showNotification({ color: 'red', message: 'No history to restore', autoClose: false });
    }
  }

  function onSubmit(newResource: Resource): void {
    medplum
      .updateResource(cleanResource(newResource))
      .then(() => {
        refresh();
        showNotification({ color: 'green', message: 'Success' });
      })
      .catch((err) => {
        showNotification({ color: 'red', message: normalizeErrorString(err), autoClose: false });
      });
  }

  if (outcome && !isOk(outcome)) {
    if (isGone(outcome)) {
      return (
        <Document>
          <Title>Deleted</Title>
          <p>The resource was deleted.</p>
          <Button color="red" onClick={restoreResource}>
            Restore
          </Button>
        </Document>
      );
    }
    return <OperationOutcomeAlert outcome={outcome} />;
  }

  function onStatusChange(status: string): void {
    const serviceRequest = value as ServiceRequest;
    const orderDetail = serviceRequest.orderDetail || [];
    if (orderDetail.length === 0) {
      orderDetail.push({});
    }
    if (orderDetail[0].text !== status) {
      orderDetail[0].text = status;
      onSubmit({ ...serviceRequest, orderDetail });
    }
  }

  const patient = value && getPatient(value);
  const specimen = value && getSpecimen(value);
  const statusValueSet = medplum.getUserConfiguration()?.option?.find((o) => o.id === 'statusValueSet')?.valueString;

  return (
    <>
      {value?.resourceType === 'ServiceRequest' && statusValueSet && (
        <QuickStatus
          key={getReferenceString(value) + '-' + value.orderDetail?.[0]?.text}
          valueSet={{ reference: statusValueSet }}
          defaultValue={value.orderDetail?.[0]?.text}
          onChange={onStatusChange}
        />
      )}
      {value && <QuickServiceRequests value={value} />}
      <Paper>
        {!value && <InfoBarSkeleton withAvatar={resourceType === 'Patient'} />}
        {patient && <PatientHeader patient={patient} />}
        {specimen && <SpecimenHeader specimen={specimen} />}
        {value && resourceType !== 'Patient' && <ResourceHeader resource={reference} />}
        <ScrollArea>
          <LinkTabs baseUrl={`/${resourceType}/${id}`} tabs={tabs} />
        </ScrollArea>
      </Paper>
      <Outlet />
    </>
  );
}

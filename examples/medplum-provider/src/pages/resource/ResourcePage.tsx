// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Stack } from '@mantine/core';
import { getReferenceString } from '@medplum/core';
import type { Resource, ResourceType } from '@medplum/fhirtypes';
import { Document, LinkTabs, useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import { Outlet, useNavigate, useParams } from 'react-router';
import classes from './ResourcePage.module.css';
import { useResourceType } from './useResourceType';

const baseTabs = ['Details', 'Edit', 'History'];

/** `urlPrefix` is the path the resource URL is mounted under, e.g. `/Settings` for `/Settings/Practitioner/123`. */
export interface ResourcePageProps {
  readonly urlPrefix?: string;
}

export function ResourcePage(props: ResourcePageProps): JSX.Element | null {
  const navigate = useNavigate();
  const medplum = useMedplum();

  const project = medplum.getProject();
  const schedulingEnabled = project?.features?.includes('scheduling');

  const { resourceType, id } = useParams();
  const [resource, setResource] = useState<Resource | undefined>(undefined);

  useResourceType(resourceType, { onInvalidResourceType: () => navigate('..')?.catch(console.error) });

  useEffect(() => {
    if (resourceType && id) {
      medplum
        .readResource(resourceType as ResourceType, id)
        .then(setResource)
        .catch(console.error);
    }
  }, [medplum, resourceType, id, navigate]);

  const tabs = [...baseTabs];
  if (resourceType === 'HealthcareService' && schedulingEnabled) {
    tabs.push('Scheduling');
  }

  if (!resource) {
    return null;
  }

  return (
    <Document key={getReferenceString(resource)}>
      <Stack>
        <LinkTabs
          variant="pills"
          baseUrl={`${props.urlPrefix ?? ''}/${resourceType}/${id}`}
          tabs={tabs}
          classNames={classes}
        />
        <Outlet />
      </Stack>
    </Document>
  );
}

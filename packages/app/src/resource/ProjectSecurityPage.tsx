// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { forbidden, notFound } from '@medplum/core';
import { Container, OperationOutcomeAlert, Panel, useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { useParams } from 'react-router';
import { SecurityHealthCheckPage } from '../admin/SecurityHealthCheckPage';

export function ProjectSecurityPage(): JSX.Element {
  const medplum = useMedplum();
  const { resourceType, id } = useParams() as { resourceType: string; id: string };

  if (resourceType !== 'Project') {
    return <OperationOutcomeAlert outcome={notFound} />;
  }

  if (!medplum.isSuperAdmin()) {
    return <OperationOutcomeAlert outcome={forbidden} />;
  }

  return (
    <Container maw="100%">
      <Panel>
        <SecurityHealthCheckPage key={id} projectId={id} />
      </Panel>
    </Container>
  );
}

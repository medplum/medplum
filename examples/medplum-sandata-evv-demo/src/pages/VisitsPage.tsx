// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Anchor, Stack, Table, Text, Title } from '@mantine/core';
import { formatDateTime, getReferenceString, normalizeErrorString } from '@medplum/core';
import type { WithId } from '@medplum/core';
import type { Encounter, Task } from '@medplum/fhirtypes';
import { Document, ResourceName, useMedplum } from '@medplum/react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { Link } from 'react-router';
import { SubmissionBadge } from '../components/SubmissionBadge';
import { SUBMISSION_TASK_CODE } from '../evv';

export function VisitsPage(): JSX.Element {
  const medplum = useMedplum();
  const [visits, setVisits] = useState<WithId<Encounter>[]>();
  const [tasks, setTasks] = useState<Map<string, Task>>(new Map());
  const [error, setError] = useState<string>();

  useEffect(() => {
    (async () => {
      const [encounters, submissions] = await Promise.all([
        medplum.searchResources(
          'Encounter',
          { class: 'HH', status: 'finished,cancelled,entered-in-error', _sort: '-_lastUpdated', _count: 50 },
          { cache: 'no-cache' }
        ),
        medplum.searchResources('Task', { code: SUBMISSION_TASK_CODE, _count: 200 }, { cache: 'no-cache' }),
      ]);
      setVisits(encounters);
      setTasks(new Map(submissions.map((t) => [t.focus?.reference as string, t])));
    })().catch((err) => setError(normalizeErrorString(err)));
  }, [medplum]);

  return (
    <Document>
      <Stack>
        <Title order={2}>Visits</Title>
        {error && <Alert color="red">{error}</Alert>}
        {visits?.length === 0 && <Text c="dimmed">No finished visits yet. Clock someone in and out first.</Text>}
        {!!visits?.length && (
          <Table highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Patient</Table.Th>
                <Table.Th>Caregiver</Table.Th>
                <Table.Th>Start</Table.Th>
                <Table.Th>End</Table.Th>
                <Table.Th>Sandata</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {visits.map((visit) => (
                <Table.Tr key={visit.id}>
                  <Table.Td>
                    <Anchor component={Link} to={`/visits/${visit.id}`}>
                      {visit.subject ? <ResourceName value={visit.subject} /> : 'Visit'}
                    </Anchor>
                  </Table.Td>
                  <Table.Td>
                    {visit.participant?.[0]?.individual && <ResourceName value={visit.participant[0].individual} />}
                  </Table.Td>
                  <Table.Td>{formatDateTime(visit.period?.start)}</Table.Td>
                  <Table.Td>{formatDateTime(visit.period?.end)}</Table.Td>
                  <Table.Td>
                    <SubmissionBadge task={tasks.get(getReferenceString(visit))} />
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>
    </Document>
  );
}

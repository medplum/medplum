// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Alert, Anchor, Button, Group, Radio, Select, Stack, Table, Text, Title } from '@mantine/core';
import { formatDateTime, getReferenceString, normalizeErrorString } from '@medplum/core';
import type { WithId } from '@medplum/core';
import type { Encounter, Location, Task } from '@medplum/fhirtypes';
import { Document, ResourceName, useMedplum } from '@medplum/react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { Link } from 'react-router';
import { clockIn, clockOut, getDemoPeople, getLocationError, getPosition, loadDemoData, runBot } from '../evv';
import type { DemoPerson } from '../evv';
import { statusColor, statusText } from '../status';

type LocationMode = 'sample' | 'device' | 'none';

/**
 * A made-up point in Jefferson City, Missouri, near the demo patients' address, for demos on a laptop that can't get a
 * GPS fix. It is sent to the playground as if it were GPS: a real EVV app must only ever send the device's position.
 */
const SAMPLE_POSITION = { latitude: 38.5767, longitude: -92.1735 };

async function locate(mode: LocationMode): Promise<Location['position'] | undefined> {
  if (mode === 'sample') {
    return SAMPLE_POSITION;
  }
  return mode === 'device' ? getPosition() : undefined;
}

function clockInMessage(mode: LocationMode, located: boolean): string {
  if (mode === 'sample') {
    return 'Clocked in with the sample location.';
  }
  if (located) {
    return "Clocked in with this device's GPS.";
  }
  return `Clocked in without GPS (a manual call)${mode === 'device' ? `: ${getLocationError()}` : ''}.`;
}

export function ClockPage(): JSX.Element {
  const medplum = useMedplum();
  const [people, setPeople] = useState<Awaited<ReturnType<typeof getDemoPeople>>>();
  const [active, setActive] = useState<WithId<Encounter>[]>([]);
  const [patient, setPatient] = useState<string | null>(null);
  const [caregiver, setCaregiver] = useState<string | null>(null);
  const [locationMode, setLocationMode] = useState<LocationMode>('sample');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ color: string; text: string; encounterId?: string }>();

  // Bumped after every action, to reload the lists
  const [version, setVersion] = useState(0);

  useEffect(() => {
    Promise.all([
      getDemoPeople(medplum),
      medplum.searchResources(
        'Encounter',
        { class: 'HH', status: 'in-progress', _sort: '-_lastUpdated' },
        { cache: 'no-cache' }
      ),
    ])
      .then(([demoPeople, inProgress]) => {
        setPeople(demoPeople);
        setActive(inProgress);
      })
      .catch((err) => setMessage({ color: 'red', text: normalizeErrorString(err) }));
  }, [medplum, version]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setMessage(undefined);
    try {
      await action();
      setVersion((v) => v + 1);
    } catch (err) {
      setMessage({ color: 'red', text: normalizeErrorString(err) });
    } finally {
      setBusy(false);
    }
  };

  const options = (list: DemoPerson[] | undefined): { value: string; label: string }[] =>
    (list ?? []).map((p) => ({
      value: p.reference.reference as string,
      label: p.note ? `${p.name} (${p.note})` : p.name,
    }));

  const handleClockIn = (): Promise<void> =>
    run(async () => {
      const agency = people?.agency;
      if (!agency || !patient || !caregiver) {
        throw new Error('Load the demo data and choose a patient and a caregiver');
      }
      const position = await locate(locationMode);
      await clockIn(medplum, {
        agency: { reference: getReferenceString(agency) },
        patient: { reference: patient },
        caregiver: { reference: caregiver },
        position,
      });
      setMessage({
        color: 'blue',
        text: clockInMessage(locationMode, !!position),
      });
    });

  const handleClockOut = (encounter: WithId<Encounter>): Promise<void> =>
    run(async () => {
      const position = await locate(locationMode);
      const finished = await clockOut(medplum, encounter, position);
      // Submitting is the Send Bot's job. In production a Subscription on finished visits runs it; here the app runs it.
      try {
        const task = (await runBot(medplum, 'send', finished)) as Task | undefined;
        setMessage({
          color: statusColor(task),
          text: `Clocked out. Sandata: ${statusText(task)}.`,
          encounterId: finished.id,
        });
      } catch (err) {
        setMessage({
          color: 'red',
          text: `Clocked out, but the Send Bot failed: ${normalizeErrorString(err)}`,
          encounterId: finished.id,
        });
      }
    });

  return (
    <Document>
      <Stack gap="lg">
        <Group justify="space-between">
          <Title order={2}>Clock in / out</Title>
          <Button variant="light" loading={busy} onClick={() => run(() => loadDemoData(medplum))}>
            {people?.agency ? 'Reload demo data' : 'Load demo data'}
          </Button>
        </Group>

        {message && (
          <Alert color={message.color}>
            {message.text}{' '}
            {message.encounterId && (
              <Anchor component={Link} to={`/visits/${message.encounterId}`}>
                See the visit
              </Anchor>
            )}
          </Alert>
        )}

        {!people?.agency && (
          <Text c="dimmed">
            Start by loading the demo data: an agency, three patients, and two caregivers. Some are set up to show
            Sandata's common rejections.
          </Text>
        )}

        <Stack gap="sm">
          <Title order={4}>Start a visit</Title>
          <Select label="Patient" data={options(people?.patients)} value={patient} onChange={setPatient} />
          <Select label="Caregiver" data={options(people?.caregivers)} value={caregiver} onChange={setCaregiver} />
          <Radio.Group
            label="Location at clock-in and clock-out"
            value={locationMode}
            onChange={(v) => setLocationMode(v as LocationMode)}
          >
            <Stack gap={4} mt={4}>
              <Radio value="sample" label="Sample location near the patient's home (for demos on a laptop)" />
              <Radio value="device" label="This device's GPS" />
              <Radio value="none" label="No GPS: a manual call, which needs a supervisor's reason" />
            </Stack>
          </Radio.Group>
          <Group>
            <Button onClick={handleClockIn} loading={busy} disabled={!patient || !caregiver}>
              Clock in
            </Button>
          </Group>
        </Stack>

        <Stack gap="sm">
          <Title order={4}>Visits in progress</Title>
          {active.length === 0 ? (
            <Text c="dimmed">No one is clocked in.</Text>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Patient</Table.Th>
                  <Table.Th>Caregiver</Table.Th>
                  <Table.Th>Clocked in</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {active.map((encounter) => (
                  <Table.Tr key={encounter.id}>
                    <Table.Td>{encounter.subject && <ResourceName value={encounter.subject} />}</Table.Td>
                    <Table.Td>
                      {encounter.participant?.[0]?.individual && (
                        <ResourceName value={encounter.participant[0].individual} />
                      )}
                    </Table.Td>
                    <Table.Td>{formatDateTime(encounter.period?.start)}</Table.Td>
                    <Table.Td>
                      <Button size="xs" loading={busy} onClick={() => handleClockOut(encounter)}>
                        Clock out
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      </Stack>
    </Document>
  );
}

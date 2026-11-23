// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  Alert,
  Button,
  Card,
  Code,
  Group,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { formatDateTime, normalizeErrorString } from '@medplum/core';
import type { WithId } from '@medplum/core';
import type { Encounter, Location, Task } from '@medplum/fhirtypes';
import { Document, ResourceName, useMedplum } from '@medplum/react';
import { useEffect, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import { useParams } from 'react-router';
import { SubmissionBadge } from '../components/SubmissionBadge';
import { correctVisit, getAttachmentText, getOutput, getSubmission, runBot, SYSTEMS } from '../evv';

const RECORD_TYPES = ['employees', 'clients', 'visits'] as const;
type RecordType = (typeof RECORD_TYPES)[number];
const RECORD_LABELS: Record<RecordType, string> = { employees: 'Caregiver', clients: 'Patient', visits: 'Visit' };

export function VisitPage(): JSX.Element {
  const medplum = useMedplum();
  const { id } = useParams() as { id: string };
  const [encounter, setEncounter] = useState<WithId<Encounter>>();
  const [locations, setLocations] = useState<Location[]>([]);
  const [task, setTask] = useState<WithId<Task>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // Bumped after every action, to reload the visit and its submission
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let ignore = false;
    medplum
      .readResource('Encounter', id, { cache: 'no-cache' })
      .then(async (visit) => {
        const [visitLocations, submission] = await Promise.all([
          Promise.all((visit.location ?? []).map((l) => medplum.readReference(l.location))),
          getSubmission(medplum, visit),
        ]);
        if (!ignore) {
          setEncounter(visit);
          setLocations(visitLocations);
          setTask(submission);
        }
      })
      .catch((err) => !ignore && setError(normalizeErrorString(err)));
    return () => {
      ignore = true;
    };
  }, [medplum, id, version]);

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setVersion((v) => v + 1);
    } catch (err) {
      setError(normalizeErrorString(err));
    } finally {
      setBusy(false);
    }
  };

  if (!encounter) {
    return <Document>{error ? <Alert color="red">{error}</Alert> : <Text>Loading…</Text>}</Document>;
  }

  const status = task?.status;
  // Only finished (or voided) visits are sent to Sandata
  const ended = ['finished', 'cancelled', 'entered-in-error'].includes(encounter.status);
  // Sandata hasn't processed it in 24 hours: Check asks again about the pending transactions
  const canCheck = status === 'in-progress' || status === 'on-hold' || task?.businessStatus?.text === 'not-processed';
  const clockEvents = (encounter.location ?? []).map((entry, i) => ({
    event: locations[i]?.type?.[0]?.coding?.find((c) => c.system === SYSTEMS.visitEvents)?.code,
    time: entry.period?.start,
    position: locations[i]?.position,
  }));

  return (
    <Document>
      <Stack gap="lg">
        <Group justify="space-between">
          <Title order={2}>
            Visit for {encounter.subject ? <ResourceName value={encounter.subject} /> : 'patient'}
          </Title>
          <SubmissionBadge task={task} />
        </Group>
        {error && <Alert color="red">{error}</Alert>}

        <Card withBorder>
          <Title order={4} mb="sm">
            The six EVV data elements
          </Title>
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <Field label="Type of service">{encounter.type?.[0]?.coding?.[0]?.display ?? '—'}</Field>
            <Field label="Who received it">
              {encounter.subject ? <ResourceName value={encounter.subject} /> : '—'}
            </Field>
            <Field label="Who provided it">
              {encounter.participant?.[0]?.individual ? (
                <ResourceName value={encounter.participant[0].individual} />
              ) : (
                '—'
              )}
            </Field>
            <Field label="Date">
              {encounter.period?.start ? new Date(encounter.period.start).toLocaleDateString() : '—'}
            </Field>
            <Field label="Start and end">
              {formatDateTime(encounter.period?.start)} – {formatDateTime(encounter.period?.end)}
            </Field>
            <Field label="Location">
              {clockEvents.some((c) => c.position) ? 'GPS at clock-in/out (below)' : 'No GPS: manual calls'}
            </Field>
          </SimpleGrid>
          <Table mt="md">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Captured</Table.Th>
                <Table.Th>Time</Table.Th>
                <Table.Th>Location</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {clockEvents.map((c, i) => (
                <Table.Tr key={i}>
                  <Table.Td>{c.event === 'clock-in' ? 'Clock in' : 'Clock out'}</Table.Td>
                  <Table.Td>{formatDateTime(c.time)}</Table.Td>
                  <Table.Td>
                    {c.position ? `${c.position.latitude.toFixed(4)}, ${c.position.longitude.toFixed(4)}` : 'Manual'}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>

        <Card withBorder>
          <Group justify="space-between" mb="sm">
            <Title order={4}>Sandata</Title>
            <Group>
              {!task && ended && (
                <Button loading={busy} onClick={() => run(() => runBot(medplum, 'send', encounter))}>
                  Submit
                </Button>
              )}
              {canCheck && (
                <Button loading={busy} onClick={() => run(() => runBot(medplum, 'check', encounter))}>
                  Check
                </Button>
              )}
              {status === 'failed' && task?.businessStatus?.text !== 'not-processed' && (
                <Button loading={busy} onClick={() => run(() => runBot(medplum, 'send', encounter))}>
                  Resend
                </Button>
              )}
            </Group>
          </Group>
          <SubmissionDetails task={task} />
        </Card>

        {ended && (
          <CorrectionForm
            key={encounter.meta?.versionId}
            encounter={encounter}
            busy={busy}
            onSave={(period, reason) =>
              run(async () => {
                const updated = await correctVisit(medplum, encounter, period, reason);
                await runBot(medplum, 'send', updated);
              })
            }
          />
        )}

        {task && <Exchanges task={task} />}
      </Stack>
    </Document>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text>{children}</Text>
    </div>
  );
}

function SubmissionDetails({ task }: { task: Task | undefined }): JSX.Element {
  if (!task) {
    return <Text c="dimmed">Not sent yet.</Text>;
  }
  const nextCheck = getOutput(task, 'next-check-at');
  return (
    <Stack gap="sm">
      {task.statusReason?.text && (
        <Alert color={task.status === 'failed' ? 'red' : 'yellow'}>
          <Text style={{ whiteSpace: 'pre-wrap' }}>{task.statusReason.text}</Text>
        </Alert>
      )}
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Record</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th>Transaction</Table.Th>
            <Table.Th>SequenceID</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {RECORD_TYPES.map((type) => (
            <Table.Tr key={type}>
              <Table.Td>{RECORD_LABELS[type]}</Table.Td>
              <Table.Td>{getOutput(task, `${type}-status`) ?? 'not sent'}</Table.Td>
              <Table.Td>
                <Text size="xs" style={{ wordBreak: 'break-all' }}>
                  {shorten(getOutput(task, `${type}-transaction-uuid`))}
                </Text>
              </Table.Td>
              <Table.Td>{getOutput(task, `${type}-sequence-id`) ?? ''}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {(task.status === 'in-progress' || task.status === 'on-hold') && nextCheck && (
        <Text size="sm" c="dimmed">
          In production, the scheduled Check Bot would check again after {formatDateTime(nextCheck)}. Click Check to do
          it now.
        </Text>
      )}
    </Stack>
  );
}

function shorten(uuid: string | undefined): string {
  if (!uuid) {
    return '';
  }
  return uuid.length > 40 ? `${uuid.slice(0, 36)}…` : uuid;
}

function CorrectionForm(props: {
  encounter: Encounter;
  busy: boolean;
  onSave: (period: { start: string; end: string }, reason: string) => Promise<void>;
}): JSX.Element {
  // datetime-local inputs show local time, to the second
  const toLocal = (iso: string | undefined): string => {
    if (!iso) {
      return '';
    }
    const date = new Date(iso);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  };
  const original = { start: props.encounter.period?.start, end: props.encounter.period?.end };
  const [start, setStart] = useState(toLocal(original.start));
  const [end, setEnd] = useState(toLocal(original.end));
  const [reason, setReason] = useState('');
  // A field left as it was keeps its exact original time, so only what the supervisor changed is adjusted
  const toIso = (value: string, initial: string | undefined): string =>
    initial && value === toLocal(initial) ? initial : new Date(value).toISOString();

  return (
    <Card withBorder>
      <Title order={4} mb="xs">
        Supervisor correction
      </Title>
      <Text size="sm" c="dimmed" mb="sm">
        Fix a wrong clock-in or clock-out time, or explain a manual (no GPS) visit. The Bot sends changed times as
        adjusted times, with your reason in VisitChanges.
      </Text>
      <Group align="end">
        <TextInput
          label="Start"
          type="datetime-local"
          step={1}
          value={start}
          onChange={(e) => setStart(e.currentTarget.value)}
        />
        <TextInput
          label="End"
          type="datetime-local"
          step={1}
          value={end}
          onChange={(e) => setEnd(e.currentTarget.value)}
        />
        <TextInput
          label="Reason"
          placeholder="Caregiver forgot to clock out"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          style={{ flex: 1 }}
        />
        <Button
          loading={props.busy}
          disabled={!start || !end || !reason}
          onClick={() => props.onSave({ start: toIso(start, original.start), end: toIso(end, original.end) }, reason)}
        >
          Save and send
        </Button>
      </Group>
    </Card>
  );
}

function Exchanges({ task }: { task: Task }): JSX.Element {
  const medplum = useMedplum();
  const [type, setType] = useState<RecordType>('visits');
  const [kind, setKind] = useState<'request' | 'response'>('request');
  const [text, setText] = useState<string>();

  useEffect(() => {
    let ignore = false;
    getAttachmentText(medplum, task, `${type}-${kind}`)
      .then((t) => !ignore && setText(t ?? 'Nothing sent yet.'))
      .catch((err) => !ignore && setText(normalizeErrorString(err)));
    return () => {
      ignore = true;
    };
  }, [medplum, task, type, kind]);

  return (
    <Card withBorder>
      <Title order={4} mb="sm">
        What was sent, and what came back
      </Title>
      <Group mb="sm">
        <SegmentedControl
          value={type}
          onChange={(v) => setType(v as RecordType)}
          data={RECORD_TYPES.map((t) => ({ value: t, label: RECORD_LABELS[t] }))}
        />
        <SegmentedControl
          value={kind}
          onChange={(v) => setKind(v as 'request' | 'response')}
          data={[
            { value: 'request', label: 'Sent' },
            { value: 'response', label: 'Sandata said' },
          ]}
        />
      </Group>
      <Code block style={{ maxHeight: 480, overflow: 'auto' }}>
        {text ?? 'Loading…'}
      </Code>
    </Card>
  );
}

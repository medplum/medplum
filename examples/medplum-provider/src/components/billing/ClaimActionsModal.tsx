// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Group, Paper, SimpleGrid, Stack, Text } from '@mantine/core';
import type { WithId } from '@medplum/core';
import { formatMoney, getDisplayString } from '@medplum/core';
import type { Claim, ClaimResponse } from '@medplum/fhirtypes';
import { Loading, Modal, useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import { showErrorNotification } from '../../utils/notifications';
import type { ClaimActionId, ClaimActionResult } from './claimActions';
import { CLAIM_ACTIONS, runOnEach, submitClaim } from './claimActions';
import { ComingSoon } from './ComingSoon';

export interface ClaimActionsModalProps {
  readonly opened: boolean;
  readonly claimIds: string[];
  /** The action to run on them. */
  readonly action: Exclude<ClaimActionId, 'follow-up'>;
  readonly title?: string;
  readonly onClose: () => void;
  /** Called after the action ran, so lists can reload. */
  readonly onDone: () => void;
}

/**
 * Runs one action on the checked claims, e.g. Submit. Mount it only while open, so each opening starts fresh. Before
 * anything runs it previews which claims the action applies to and why the rest are skipped; afterwards it reports each
 * claim that failed.
 * @param props - The ClaimActionsModal React props.
 * @returns The ClaimActionsModal React node.
 */
export function ClaimActionsModal(props: ClaimActionsModalProps): JSX.Element {
  const { opened, claimIds, title, onClose, onDone } = props;
  const medplum = useMedplum();
  const [claims, setClaims] = useState<WithId<Claim>[]>();
  const [responses, setResponses] = useState<Record<string, ClaimResponse[]>>({});
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<ClaimActionResult[]>();

  useEffect(() => {
    let active = true;
    Promise.all([
      medplum.searchResources('Claim', { _id: claimIds.join(','), _count: String(claimIds.length) }, { cache: 'no-cache' }),
      medplum.searchResources(
        'ClaimResponse',
        { request: claimIds.map((id) => `Claim/${id}`).join(','), _sort: '_lastUpdated', _count: '1000' },
        { cache: 'no-cache' }
      ),
    ])
      .then(([found, foundResponses]) => {
        if (!active) {
          return;
        }
        const byClaim: Record<string, ClaimResponse[]> = {};
        for (const response of foundResponses) {
          const id = response.request?.reference?.split('/')[1];
          if (id) {
            (byClaim[id] ??= []).push(response);
          }
        }
        setResponses(byClaim);
        setClaims(found);
      })
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [claimIds, medplum]);

  const action = CLAIM_ACTIONS.find((a) => a.id === props.action) ?? CLAIM_ACTIONS[0];
  const reason = (claim: WithId<Claim>): string | undefined => action.check(claim, responses[claim.id] ?? []);
  const eligible = (claims ?? []).filter((c) => !reason(c));
  const skipped = (claims ?? []).filter((c) => reason(c));

  const run = async (): Promise<void> => {
    setRunning(true);
    const next = await runOnEach(eligible, (claim) => submitClaim(medplum, claim));
    setRunning(false);
    setResults(next);
    onDone();
  };

  const failed = results?.filter((r) => r.error) ?? [];

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      size="lg"
      title={title ?? getActionTitle(props.action, claimIds.length)}
      actions={
        results ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <Button
            loading={running}
            disabled={!claims || action.comingSoon || eligible.length === 0}
            onClick={() => run().catch(showErrorNotification)}
          >
            {`${action.label} ${eligible.length} ${eligible.length === 1 ? 'Claim' : 'Claims'}`}
          </Button>
        )
      }
    >
      {!claims && <Loading />}
      {claims && results && (
        <Stack gap="sm">
          <Text>
            {action.label}: {results.length - failed.length} of {results.length} {plural(results.length)} done.
          </Text>
          {failed.length > 0 && (
            <ClaimList
              title="Failed"
              claims={failed.map((r) => r.claim)}
              reason={(c) => failed.find((r) => r.claim.id === c.id)?.error}
            />
          )}
        </Stack>
      )}
      {claims && !results && (
        <Stack gap="md">
          {action.comingSoon && (
            <Group gap="xs">
              <Text size="sm">{action.label} isn&apos;t available yet.</Text>
              <ComingSoon />
            </Group>
          )}
          <SimpleGrid cols={3} spacing="xs">
            <Count label="Selected" value={claims.length} />
            <Count
              label={`Will ${action.label.toLowerCase()}`}
              value={eligible.length}
              color="green"
            />
            <Count label="Skipped" value={skipped.length} color={skipped.length ? 'orange' : undefined} />
          </SimpleGrid>
          {skipped.length > 0 && (
            <ClaimList title="Skipped" claims={skipped} reason={(c) => reason(c as WithId<Claim>)} />
          )}
          <Text size="xs" c="dimmed">
            Each claim runs on its own, so one failure doesn't stop the rest.
          </Text>
        </Stack>
      )}
    </Modal>
  );
}

function Count(props: { readonly label: string; readonly value: number; readonly color?: string }): JSX.Element {
  return (
    <Paper withBorder p="xs" radius="md">
      <Text size="xl" fw={800} c={props.color}>
        {props.value}
      </Text>
      <Text size="xs" c="dimmed">
        {props.label}
      </Text>
    </Paper>
  );
}

function ClaimList(props: {
  readonly title: string;
  readonly claims: Claim[];
  readonly reason: (claim: Claim) => string | undefined;
}): JSX.Element {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        {props.title}
      </Text>
      {props.claims.map((claim) => (
        <Group key={claim.id} justify="space-between" wrap="nowrap">
          <Text size="sm" truncate>
            {claim.patient?.display ?? getDisplayString(claim)} {claim.total && `· ${formatMoney(claim.total)}`}
          </Text>
          <Text size="xs" c="dimmed">
            {props.reason(claim)}
          </Text>
        </Group>
      ))}
    </Stack>
  );
}

function getActionTitle(action: ClaimActionsModalProps['action'], count: number): string {
  const claims = `${count} ${count === 1 ? 'Claim' : 'Claims'}`;
  switch (action) {
    case 'rerun-edits':
      return `Re-Run Edits for ${claims}`;
    case 'write-off':
      return `Write Off ${claims}`;
    default:
      return `Submit ${claims}`;
  }
}

function plural(n: number): string {
  return n === 1 ? 'claim' : 'claims';
}

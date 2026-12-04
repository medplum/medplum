// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Badge, Center, Divider, Group, Stack, Text, ThemeIcon, Tooltip } from '@mantine/core';
import type { SearchRequest } from '@medplum/core';
import { DEFAULT_SEARCH_COUNT, formatSearchQuery, parseSearchRequest } from '@medplum/core';
import type { Claim, ClaimResponse, Resource } from '@medplum/fhirtypes';
import type { SearchLoadEvent } from '@medplum/react';
import { Loading, SearchControl, useMedplum } from '@medplum/react';
import { IconClock, IconHourglassEmpty, IconReceiptOff, IconRefreshAlert, IconSend } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { showErrorNotification } from '../../utils/notifications';
import { setClaimFollowUp } from './claimActions';
import { ClaimActionsModal } from './ClaimActionsModal';
import { ClaimDetailPane } from './ClaimDetailPane';
import { ClaimFollowUpModal } from './ClaimFollowUpModal';
import type { ClaimIssueScan } from './claimIssues';
import { MAX_ISSUE_CLAIMS } from './claimIssues';
import type { ClaimQueue } from './claimQueues';
import { ALL_OPEN_QUEUE_ID, getClaimIdFilter, getClaimQueue, isAgingQueue, sameFilter } from './claimQueues';
import { ClaimsAgingSummary } from './ClaimsAgingSummary';
import { getClaimStatus } from './claimStatus';
import classes from './ClaimsWorklist.module.css';
import type { AgingTotal } from './useClaimsAging';
import { WorklistDrawer } from './WorklistDrawer';

const CLAIM_FIELDS = ['patient', 'created', 'total'];

export interface ClaimsWorklistProps {
  readonly queueId: string;
  readonly claimId?: string;
  /** The URL query, holding the table's own search: columns, filters and sort. */
  readonly query: string;
  readonly agingTotals: AgingTotal[] | undefined;
  /** The open claims with issues, for All Issues, or undefined while they're being checked. */
  readonly issues: ClaimIssueScan | undefined;
  /** The width of the area the worklist fills, which sizes the claim drawer. */
  readonly areaWidth: number;
  /** Navigates to a path below the claims root, e.g. `ready` or `all/:claimId?_sort=created`. */
  readonly onNavigate: (path: string) => void;
  /** Called after claims change, so counts and totals can reload. */
  readonly onChanged: () => void;
}

/**
 * The claims in one worklist queue, with the open claim in a drawer over the list. The queue's filters are added to the
 * table's own search but kept out of the URL query, which holds only what the user changed.
 * @param props - The ClaimsWorklist React props.
 * @returns The ClaimsWorklist React node.
 */
export function ClaimsWorklist(props: ClaimsWorklistProps): JSX.Element {
  const { queueId, claimId, query, agingTotals, issues, areaWidth, onNavigate, onChanged } = props;
  const medplum = useMedplum();
  const queue = getClaimQueue(queueId);
  const [version, setVersion] = useState(0);
  const [responses, setResponses] = useState<Record<string, ClaimResponse[]>>({});
  // The checked claims and the action picked for them from the table's actions menu.
  const [bulk, setBulk] = useState<{ action: 'submit' | 'rerun-edits' | 'write-off'; ids: string[] }>();
  const [submitAll, setSubmitAll] = useState(false);
  const [followUpIds, setFollowUpIds] = useState<string[]>();
  const responsesRequest = useRef(0);

  const queueFilters = useMemo(() => {
    if (queue.scanned) {
      return issues ? [getClaimIdFilter(issues.ids.slice(0, MAX_ISSUE_CLAIMS))] : [];
    }
    return queue.filters?.(new Date()) ?? [];
  }, [queue, issues]);

  const search = useMemo((): SearchRequest => {
    const parsed = parseSearchRequest(`Claim${query}`);
    return {
      ...parsed,
      filters: [...queueFilters, ...(parsed.filters ?? [])],
      fields: parsed.fields ?? CLAIM_FIELDS,
      sortRules: parsed.sortRules ?? [{ code: 'created', descending: true }],
      count: parsed.count ?? DEFAULT_SEARCH_COUNT,
    };
  }, [query, queueFilters]);

  // All Issues lists at most MAX_ISSUE_CLAIMS claims; past that, the count says so, with how many there are.
  const capped = !!queue.scanned && !!issues && issues.ids.length > MAX_ISSUE_CLAIMS;
  const renderCappedCount = ({ start, end }: { start: number; end: number }): JSX.Element => (
    <Tooltip
      label={`Showing the oldest ${MAX_ISSUE_CLAIMS} of ${issues?.ids.length.toLocaleString()} claims with issues`}
      openDelay={300}
    >
      <span style={{ cursor: 'default' }}>
        {start.toLocaleString()}-{end.toLocaleString()} of {MAX_ISSUE_CLAIMS}+
      </span>
    </Tooltip>
  );

  const path = (nextQueueId: string, nextClaimId?: string, nextQuery = query): string =>
    `${nextQueueId}${nextClaimId ? `/${nextClaimId}` : ''}${nextQuery}`;

  const closeClaim = useCallback(() => onNavigate(`${queue.id}${query}`), [onNavigate, queue.id, query]);

  const changeSearch = (next: SearchRequest): void => {
    const own = (next.filters ?? []).filter((f) => !queueFilters.some((q) => sameFilter(q, f)));
    onNavigate(path(queue.id, claimId, formatSearchQuery({ ...next, filters: own })));
  };

  const loadResponses = useCallback(
    (e: SearchLoadEvent): void => {
      const ids = (e.response.entry ?? [])
        .map((entry) => entry.resource)
        .filter((r): r is Resource => r?.resourceType === 'Claim')
        .map((r) => `Claim/${r.id}`);
      const request = ++responsesRequest.current;
      if (!ids.length) {
        return;
      }
      medplum
        .searchResources('ClaimResponse', { request: ids.join(','), _sort: '_lastUpdated', _count: '1000' })
        .then((found) => {
          const byClaim: Record<string, ClaimResponse[]> = {};
          found.forEach((r) => {
            const id = r.request?.reference?.split('/')[1];
            if (id) {
              (byClaim[id] ??= []).push(r);
            }
          });
          if (request === responsesRequest.current) {
            setResponses(byClaim);
          }
        })
        .catch(console.error);
    },
    [medplum]
  );

  const statusColumns = useMemo(
    () => [
      ...(queue.scanned
        ? [
            {
              name: 'Issue',
              renderCell: (resource: Resource) => (
                <Group gap={4}>
                  {(issues?.byClaim[resource.id as string] ?? []).map((issue) => (
                    <Tooltip key={issue.code} label={issue.detail} multiline maw={280} openDelay={300}>
                      <Badge color={issue.color} variant="light">
                        {issue.label}
                      </Badge>
                    </Tooltip>
                  ))}
                </Group>
              ),
            },
          ]
        : []),
      {
        name: 'Status',
        renderCell: (resource: Resource) => {
          const status = getClaimStatus(resource as Claim, responses[resource.id as string] ?? []);
          return (
            <Badge color={status.color} variant="light" title={status.detail}>
              {status.label}
            </Badge>
          );
        },
      },
    ],
    [responses, queue.scanned, issues]
  );

  const changed = (): void => {
    setVersion((v) => v + 1);
    onChanged();
  };

  const showAging = queue.id === ALL_OPEN_QUEUE_ID || isAgingQueue(queue);

  return (
    <div className={classes.root}>
      <div className={classes.main}>
        {showAging && (
          <>
            <ClaimsAgingSummary
              totals={agingTotals}
              selected={isAgingQueue(queue) ? queue.id : undefined}
              onSelect={(bucketId) => onNavigate(path(bucketId ?? ALL_OPEN_QUEUE_ID, claimId))}
            />
            <Divider my="md" className={classes.agingDivider} />
          </>
        )}
        <div className={classes.listArea}>
          {queue.scanned && !issues && <Loading />}
          {(queue.filters || (queue.scanned && issues)) && (
            <SearchControl
              key={version}
              search={search}
              checkboxesEnabled
              activeResourceId={claimId}
              onLoad={loadResponses}
              onChange={(e) => changeSearch(e.definition)}
              onClick={(e) => onNavigate(path(queue.id, e.resource.id))}
              onAuxClick={(e) => window.open(`/Billing/Claims/${path(queue.id, e.resource.id)}`, '_blank')}
              bulkActions={[
                // Claims in the Submitted to Payer and After Payment queues have already gone out; rejected ones get
                // fixed and resubmitted.
                ...((queue.group === 'Submitted to Payer' && queue.id !== 'rejected') || queue.group === 'After Payment'
                  ? []
                  : [
                      {
                        label: 'Submit',
                        icon: <IconSend size={16} />,
                        onClick: (ids: string[]) => setBulk({ action: 'submit', ids }),
                      },
                    ]),
                { label: 'Set Follow-Up', icon: <IconClock size={16} />, onClick: (ids) => setFollowUpIds(ids) },
                {
                  label: 'Re-Run Edits',
                  icon: <IconRefreshAlert size={16} />,
                  onClick: (ids) => setBulk({ action: 'rerun-edits', ids }),
                },
                {
                  label: 'Write Off',
                  icon: <IconReceiptOff size={16} />,
                  onClick: (ids) => setBulk({ action: 'write-off', ids }),
                },
              ]}
              additionalColumns={statusColumns}
              renderCount={capped ? renderCappedCount : undefined}
              primaryAction={
                queue.id === 'ready'
                  ? { label: 'Submit All', icon: <IconSend size={16} />, onClick: () => setSubmitAll(true) }
                  : undefined
              }
            />
          )}
          {!queue.filters && !queue.scanned && <ComingSoonQueue queue={queue} />}
        </div>
        <WorklistDrawer opened={!!claimId} label="Claim" areaWidth={areaWidth} onClose={closeClaim}>
          {claimId && <ClaimDetailPane key={claimId} claimId={claimId} onClose={closeClaim} onChanged={changed} />}
        </WorklistDrawer>
      </div>
      {bulk && (
        <ClaimActionsModal
          opened
          action={bulk.action}
          claimIds={bulk.ids}
          onClose={() => setBulk(undefined)}
          onDone={changed}
        />
      )}
      {submitAll && <SubmitAllModal onClose={() => setSubmitAll(false)} onDone={changed} />}
      <ClaimFollowUpModal
        opened={!!followUpIds}
        count={followUpIds?.length ?? 0}
        onClose={() => setFollowUpIds(undefined)}
        onSave={(followUp) => {
          followUpIds?.forEach((id) => setClaimFollowUp(id, followUp));
          setFollowUpIds(undefined);
        }}
      />
    </div>
  );
}

/**
 * Submits every draft claim, not just the current page. Mount it only while open.
 * @param props - The modal props.
 * @param props.onClose - Closes it.
 * @param props.onDone - Called after the claims were submitted.
 * @returns The modal.
 */
function SubmitAllModal(props: { readonly onClose: () => void; readonly onDone: () => void }): JSX.Element | null {
  const medplum = useMedplum();
  const [ids, setIds] = useState<string[]>();

  useEffect(() => {
    let active = true;
    medplum
      .searchResources('Claim', { status: 'draft', _count: '1000', _elements: 'id' }, { cache: 'no-cache' })
      .then((claims) => active && setIds(claims.map((c) => c.id)))
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [medplum]);

  if (!ids) {
    return null;
  }
  return (
    <ClaimActionsModal
      opened
      claimIds={ids}
      action="submit"
      title="Submit All Ready Claims"
      onClose={props.onClose}
      onDone={props.onDone}
    />
  );
}

function ComingSoonQueue(props: { readonly queue: ClaimQueue }): JSX.Element {
  return (
    <Center py={80}>
      <Stack align="center" gap="xs" maw={420}>
        <ThemeIcon variant="light" color="gray" size={48} radius="xl">
          <IconHourglassEmpty size={24} />
        </ThemeIcon>
        <Text fw={700}>{props.queue.label} is coming soon</Text>
        <Text size="sm" c="dimmed" ta="center">
          {props.queue.missing}
        </Text>
      </Stack>
    </Center>
  );
}

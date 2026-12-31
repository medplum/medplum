// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Badge, Center, Divider, Group, Stack, Text, ThemeIcon, Tooltip } from '@mantine/core';
import type { SearchRequest, WithId } from '@medplum/core';
import {
  DEFAULT_SEARCH_COUNT,
  formatDate,
  formatMoney,
  formatSearchQuery,
  locationUtils,
  parseSearchRequest,
} from '@medplum/core';
import type { Claim, ClaimResponse, Invoice, Resource } from '@medplum/fhirtypes';
import type { SearchLoadEvent } from '@medplum/react';
import { Loading, SearchControl, useMedplum } from '@medplum/react';
import {
  IconCheck,
  IconClock,
  IconFileInvoice,
  IconHourglassEmpty,
  IconReceiptOff,
  IconRefreshAlert,
  IconSend,
} from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { showErrorNotification, showSuccessNotification } from '../../utils/notifications';
import { isPatientBalanceWrittenOff, setClaimFollowUp } from './claimActions';
import { ClaimActionsModal } from './ClaimActionsModal';
import { ClaimDetailPane } from './ClaimDetailPane';
import { ClaimFollowUpModal } from './ClaimFollowUpModal';
import { getInvoicePayment, INVOICE_STATUS, loadClaimInvoices, markInvoicePaid } from './claimInvoices';
import type { ClaimIssueScan } from './claimIssues';
import { getPatientResponsibility, MAX_ISSUE_CLAIMS } from './claimIssues';
import type { ClaimQueue } from './claimQueues';
import {
  ALL_OPEN_QUEUE_ID,
  getClaimIdFilter,
  getClaimQueue,
  getScannedQueueIds,
  isAgingQueue,
  sameFilter,
} from './claimQueues';
import { ClaimsAgingSummary } from './ClaimsAgingSummary';
import { getClaimStatus, isRemitResponse } from './claimStatus';
import classes from './ClaimsWorklist.module.css';
import type { InvoiceTarget } from './CreateInvoiceModal';
import { CreateInvoiceModal } from './CreateInvoiceModal';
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
  const [invoices, setInvoices] = useState<Record<string, WithId<Invoice>>>({});
  const [invoiceTargets, setInvoiceTargets] = useState<InvoiceTarget[]>([]);
  const claimsById = useRef<Record<string, WithId<Claim>>>({});
  const responsesRequest = useRef(0);
  const balanceQueue = queue.issueCode === 'patient-balance';
  const paidQueue = queue.id === 'paid';
  const scannedIds = useMemo(
    () => (queue.scanned && issues ? getScannedQueueIds(queue, issues) : undefined),
    [queue, issues]
  );

  const queueFilters = useMemo(() => {
    if (queue.scanned) {
      return scannedIds ? [getClaimIdFilter(scannedIds.slice(0, MAX_ISSUE_CLAIMS))] : [];
    }
    return queue.filters?.(new Date()) ?? [];
  }, [queue, scannedIds]);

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
  const capped = !!scannedIds && scannedIds.length > MAX_ISSUE_CLAIMS;
  const renderCappedCount = ({ start, end }: { start: number; end: number }): JSX.Element => (
    <Tooltip
      label={`Showing the oldest ${MAX_ISSUE_CLAIMS} of ${scannedIds?.length.toLocaleString()} claims`}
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
      const claims = (e.response.entry ?? [])
        .map((entry) => entry.resource)
        .filter((r): r is WithId<Claim> => r?.resourceType === 'Claim');
      claimsById.current = Object.fromEntries(claims.map((c) => [c.id, c]));
      const ids = claims.map((r) => `Claim/${r.id}`);
      const request = ++responsesRequest.current;
      if (!ids.length) {
        return;
      }
      if (balanceQueue || paidQueue) {
        loadClaimInvoices(
          medplum,
          claims.map((c) => c.id)
        )
          .then((found) => request === responsesRequest.current && setInvoices(found))
          .catch(console.error);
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
    [medplum, balanceQueue, paidQueue]
  );

  const statusColumns = useMemo(
    () => [
      ...(balanceQueue
        ? [
            {
              name: 'Patient Owes',
              renderCell: (resource: Resource) => {
                const owed = getOwed(issues, resource.id as string);
                return owed === undefined ? '—' : formatMoney({ value: owed, currency: 'USD' });
              },
            },
            {
              name: 'Invoice',
              renderCell: (resource: Resource) => {
                const invoice = invoices[resource.id as string];
                if (!invoice) {
                  return (
                    <Badge color="yellow" variant="light">
                      Not invoiced
                    </Badge>
                  );
                }
                const status = INVOICE_STATUS[invoice.status];
                return (
                  <Badge color={status.color} variant="light">
                    {status.label}
                  </Badge>
                );
              },
            },
          ]
        : []),
      ...(paidQueue
        ? [
            {
              name: 'Patient Share',
              renderCell: (resource: Resource) => (
                <PatientShareBadge
                  claimId={resource.id as string}
                  responses={responses[resource.id as string]}
                  invoice={invoices[resource.id as string]}
                />
              ),
            },
          ]
        : []),
      ...(queue.scanned && !balanceQueue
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
    [responses, queue.scanned, balanceQueue, paidQueue, issues, invoices]
  );

  // The checked claims that still owe something and have no invoice yet, with what each owes.
  const getInvoiceTargets = (ids: string[]): InvoiceTarget[] =>
    ids.flatMap((id) => {
      const claim = claimsById.current[id];
      const amount = getOwed(issues, id);
      return claim && amount && !invoices[id] ? [{ claim, amount }] : [];
    });

  // Marks the checked claims' open invoices paid, which takes the claims out of the queue.
  const markPaid = async (ids: string[]): Promise<void> => {
    const open = ids.map((id) => invoices[id]).filter((invoice) => invoice?.status === 'issued');
    if (!open.length) {
      showErrorNotification('None of the selected claims has an open invoice.');
      return;
    }
    await Promise.all(open.map((invoice) => markInvoicePaid(medplum, invoice)));
    showSuccessNotification({
      title: 'Done',
      message: open.length > 1 ? `${open.length} invoices marked as paid` : 'Invoice marked as paid',
    });
    changed();
  };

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
            <Divider my="sm" className={classes.agingDivider} />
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
              onAuxClick={(e) => locationUtils.openInNewTab(`/Billing/Claims/${path(queue.id, e.resource.id)}`)}
              bulkActions={[
                ...(balanceQueue
                  ? [
                      {
                        label: 'Create Invoices',
                        icon: <IconFileInvoice size={16} />,
                        onClick: (ids: string[]) => setInvoiceTargets(getInvoiceTargets(ids)),
                      },
                      {
                        label: 'Mark as Paid',
                        icon: <IconCheck size={16} />,
                        onClick: (ids: string[]) => {
                          markPaid(ids).catch(showErrorNotification);
                        },
                      },
                    ]
                  : []),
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
                {
                  label: 'Set Follow-Up',
                  icon: <IconClock size={16} />,
                  onClick: (ids: string[]) => setFollowUpIds(ids),
                },
                {
                  label: 'Re-Run Edits',
                  icon: <IconRefreshAlert size={16} />,
                  onClick: (ids: string[]) => setBulk({ action: 'rerun-edits', ids }),
                },
                {
                  label: 'Write Off',
                  icon: <IconReceiptOff size={16} />,
                  onClick: (ids: string[]) => setBulk({ action: 'write-off', ids }),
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
      <CreateInvoiceModal
        targets={invoiceTargets}
        onClose={() => setInvoiceTargets([])}
        onCreated={() => {
          setInvoiceTargets([]);
          changed();
        }}
      />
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

/**
 * What a patient still owes on a claim, from the open claims' issues.
 * @param scan - The open claims' issues.
 * @param claimId - The claim.
 * @returns The amount, or undefined when the patient owes nothing.
 */
function getOwed(scan: ClaimIssueScan | undefined, claimId: string): number | undefined {
  return scan?.byClaim[claimId]?.find((issue) => issue.code === 'patient-balance')?.amount;
}

/**
 * Where the patient's share of a paid claim stands: nothing owed, paid, written off, invoiced, or still owed.
 * @param props - The claim's ID, its responses and its invoice.
 * @param props.claimId - The claim's ID.
 * @param props.responses - The claim's responses, once loaded.
 * @param props.invoice - The invoice for the patient's balance, if there is one.
 * @returns The badge.
 */
function PatientShareBadge(props: {
  readonly claimId: string;
  readonly responses?: ClaimResponse[];
  readonly invoice?: Invoice;
}): JSX.Element {
  const { claimId, responses, invoice } = props;
  if (!responses) {
    return <>—</>;
  }
  const owed = getPatientResponsibility(responses.filter(isRemitResponse)) ?? 0;
  const amount = formatMoney({ value: owed, currency: 'USD' });
  let badge: { label: string; color: string; detail?: string };
  if (owed <= 0) {
    badge = { label: 'Nothing owed', color: 'gray', detail: "The patient didn't owe anything after the payer paid." };
  } else if (invoice && getInvoicePayment(invoice)) {
    const payment = getInvoicePayment(invoice);
    badge = {
      label: `Paid ${amount}`,
      color: 'green',
      detail: `The patient paid ${amount}${payment?.date ? ` on ${formatDate(payment.date)}` : ''}${payment?.stripe ? ' via Stripe' : ''}.`,
    };
  } else if (isPatientBalanceWrittenOff(claimId)) {
    badge = { label: `Wrote off ${amount}`, color: 'gray', detail: `The patient's ${amount} balance was written off.` };
  } else if (invoice) {
    badge = {
      label: `Invoiced ${amount}`,
      color: 'blue',
      detail: `The patient was invoiced ${amount} and hasn't paid yet.`,
    };
  } else {
    badge = {
      label: `Owes ${amount}`,
      color: 'yellow',
      detail: `The patient owes ${amount} and hasn't been invoiced.`,
    };
  }
  return (
    <Tooltip label={badge.detail} disabled={!badge.detail} multiline maw={280} openDelay={300}>
      <Badge color={badge.color} variant="light">
        {badge.label}
      </Badge>
    </Tooltip>
  );
}

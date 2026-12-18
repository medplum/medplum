// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Divider,
  Flex,
  Group,
  Paper,
  Stack,
  Tabs,
  Text,
  Title,
  Tooltip,
} from '@mantine/core';
import type { Filter, SearchRequest, WithId } from '@medplum/core';
import {
  DEFAULT_SEARCH_COUNT,
  formatDate,
  formatMoney,
  formatSearchQuery,
  Operator,
  parseSearchRequest,
} from '@medplum/core';
import type {
  Annotation,
  Claim,
  ClaimResponse,
  PaymentReconciliation,
  PaymentReconciliationDetail,
  Resource,
} from '@medplum/fhirtypes';
import { Loading, SearchControl, useMedplum } from '@medplum/react';
import { IconAlertTriangle, IconChevronRight, IconExternalLink, IconX } from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStuck } from '../../hooks/useStuck';
import { isCandidClaimResponse, openCandidClaim } from '../../utils/candid';
import { showErrorNotification } from '../../utils/notifications';
import { isStediClaimResponse, STEDI_PAYMENTS_URL } from '../../utils/stedi';
import stickyTabs from '../StickyTabs.module.css';
import { TruncatedText } from '../TruncatedText';
import { BillingNavDivider, BillingNavGroup, BillingNavLink } from './BillingNavLink';
import { addClaimNote, getClaimNotes } from './claimActions';
import type { ActivityEvent } from './ClaimDetailPane';
import { ActivityTimeline } from './ClaimDetailPane';
import paneClasses from './ClaimDetailPane.module.css';
import { getClaimNumber } from './claimEditing';
import { ClaimNoteInput } from './ClaimNoteInput';
import { sameFilter } from './claimQueues';
import { CopyableId, DetailSection, MetaItem } from './DetailSection';
import sectionClasses from './DetailSection.module.css';
import pillTabs from './PillTabs.module.css';
import { DEPOSIT_STATUSES, describeRemitDeposit, getRemitDeposit } from './remitDeposit';
import { getRemitIssues } from './remitIssues';
import classes from './RemitsWorklist.module.css';
import type { RemitView } from './remitViews';
import { getRemitPayment, getRemitStatus, getRemitView, isUnmatched, REMIT_FIELDS, REMIT_VIEWS } from './remitViews';
import { WorklistDrawer } from './WorklistDrawer';

const BREADCRUMB_TEXT_COLOR = 'light-dark(var(--mantine-color-gray-9), var(--mantine-color-white))';
const BREADCRUMB_ICON_COLOR = 'var(--mantine-color-gray-7)';

export interface RemitNavProps {
  readonly baseUrl: string;
  readonly viewId: string;
  readonly onNavigate: (path: string) => void;
}

/**
 * The remittance views as sidebar links, each with its count.
 * @param props - The RemitNav React props.
 * @returns The RemitNav React node.
 */
export function RemitNav(props: RemitNavProps): JSX.Element {
  const { baseUrl, viewId, onNavigate } = props;
  const medplum = useMedplum();
  const [counts, setCounts] = useState<Record<string, number>>({});

  const scanIds = useRemitScan();

  useEffect(() => {
    let active = true;
    for (const view of REMIT_VIEWS.filter((v) => !isScanned(v))) {
      const query = formatSearchQuery({
        resourceType: 'PaymentReconciliation',
        filters: view.filters,
        count: 0,
        total: 'accurate',
      });
      medplum
        .search('PaymentReconciliation', query.slice(1), { cache: 'no-cache' })
        .then(
          (bundle) =>
            active &&
            bundle.total !== undefined &&
            setCounts((prev) => ({ ...prev, [view.id]: bundle.total as number }))
        )
        .catch(console.error);
    }
    return () => {
      active = false;
    };
  }, [medplum]);

  return (
    <Stack gap={2} component="nav" aria-label="Remittance views">
      {REMIT_VIEWS.map((view, i) => {
        const showGroup = view.group && REMIT_VIEWS[i - 1]?.group !== view.group;
        return (
          <Fragment key={view.id}>
            {showGroup && view.group === 'Posting' && <BillingNavDivider />}
            {showGroup && <BillingNavGroup>{view.group}</BillingNavGroup>}
            <BillingNavLink
              href={`${baseUrl}/${view.id}`}
              label={view.label}
              dotColor={view.color}
              count={isScanned(view) ? scanIds?.[view.id]?.length : counts[view.id]}
              active={view.id === viewId}
              onNavigate={() => onNavigate(view.id)}
            />
          </Fragment>
        );
      })}
      <BillingNavDivider />
    </Stack>
  );
}

export interface RemitsWorklistProps {
  readonly viewId: string;
  /** Set to show one remittance's detail in a drawer over the list. */
  readonly remitId?: string;
  readonly query: string;
  /** The width of the area the worklist fills, which sizes the remittance drawer. */
  readonly areaWidth: number;
  /** Navigates to a path below the remits root. */
  readonly onNavigate: (path: string) => void;
  /** Opens a claim in the claims worklist. */
  readonly onOpenClaim: (claimId: string) => void;
}

/**
 * The remittances in one view. Partially posted and Posting error list each remittance with what needs fixing
 * under it; the other views are a plain table.
 * @param props - The RemitsWorklist React props.
 * @returns The RemitsWorklist React node.
 */
export function RemitsWorklist(props: RemitsWorklistProps): JSX.Element {
  const { viewId, remitId, query, areaWidth, onNavigate, onOpenClaim } = props;
  const view = getRemitView(viewId);
  const scanIds = useRemitScan(isScanned(view));

  // A Deposit view or All Issues searches the remits that match it by ID. Until they're found, it matches nothing.
  const viewFilters = useMemo((): Filter[] => {
    if (!isScanned(view)) {
      return view.filters;
    }
    const ids = scanIds?.[view.id] ?? [];
    return [...view.filters, { code: '_id', operator: Operator.EQUALS, value: ids.join(',') || NO_MATCH_ID }];
  }, [view, scanIds]);

  const search = useMemo((): SearchRequest => {
    const parsed = parseSearchRequest(`PaymentReconciliation${query}`);
    return {
      ...parsed,
      filters: [...viewFilters, ...(parsed.filters ?? [])],
      fields: parsed.fields ?? (view.issues ? REMIT_FIELDS.filter((field) => field !== 'paymentAmount') : REMIT_FIELDS),
      sortRules: parsed.sortRules ?? [{ code: 'created', descending: true }],
      count: parsed.count ?? DEFAULT_SEARCH_COUNT,
    };
  }, [query, viewFilters, view.issues]);

  const openRemit = (id: string | undefined): void => onNavigate(`${view.id}/${id}${query}`);
  const closeRemit = useCallback(() => onNavigate(`${view.id}${query}`), [onNavigate, view.id, query]);

  return (
    <>
      {view.id === 'partial' || view.id === 'error' ? (
        <RemitExceptions view={view} onOpenRemit={openRemit} />
      ) : (
        <RemitTable
          view={view}
          viewFilters={viewFilters}
          search={search}
          remitId={remitId}
          onNavigate={onNavigate}
          onOpenRemit={openRemit}
        />
      )}
      <WorklistDrawer opened={!!remitId} label="Remittance" areaWidth={areaWidth} onClose={closeRemit}>
        {remitId && <RemitDetail key={remitId} remitId={remitId} onClose={closeRemit} onOpenClaim={onOpenClaim} />}
      </WorklistDrawer>
    </>
  );
}

function RemitTable(props: {
  readonly view: RemitView;
  readonly viewFilters: Filter[];
  readonly search: SearchRequest;
  readonly remitId?: string;
  readonly onNavigate: (path: string) => void;
  readonly onOpenRemit: (id: string | undefined) => void;
}): JSX.Element {
  const { view, viewFilters, search, remitId, onNavigate, onOpenRemit } = props;
  return (
    <SearchControl
      search={search}
      activeResourceId={remitId}
      onChange={(e) => {
        const own = (e.definition.filters ?? []).filter((f) => !viewFilters.some((v) => sameFilter(v, f)));
        onNavigate(`${view.id}${formatSearchQuery({ ...e.definition, filters: own })}`);
      }}
      onClick={(e) => onOpenRemit(e.resource.id)}
      additionalColumns={[
        {
          name: 'Payment ID',
          renderCell: (resource) => (resource as PaymentReconciliation).paymentIdentifier?.value ?? '—',
        },
        ...(view.issues
          ? [
              {
                name: 'Issues',
                renderCell: (resource: Resource) => (
                  <Group gap={4} wrap="nowrap">
                    {getRemitIssues(resource as PaymentReconciliation).map((issue) => (
                      <Tooltip
                        key={issue.code}
                        label={issue.detail}
                        disabled={!issue.detail}
                        multiline
                        maw={280}
                        openDelay={300}
                      >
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
          name: 'Posting',
          renderCell: (resource) => <PostingBadge remit={resource as PaymentReconciliation} />,
        },
        ...(view.issues
          ? []
          : [
              {
                name: 'Deposit',
                renderCell: (resource: Resource) => <DepositBadge remit={resource as PaymentReconciliation} />,
              },
            ]),
      ]}
    />
  );
}

/**
 * The remittances that need someone, each with a callout per problem and the fix beside it.
 * @param props - The view and a way to open a remittance.
 * @param props.view - The Partially posted or Posting error view.
 * @param props.onOpenRemit - Opens a remittance's detail.
 * @returns The list.
 */
function RemitExceptions(props: { readonly view: RemitView; readonly onOpenRemit: (id: string) => void }): JSX.Element {
  const { view, onOpenRemit } = props;
  const medplum = useMedplum();
  const [remits, setRemits] = useState<WithId<PaymentReconciliation>[]>();

  useEffect(() => {
    let active = true;
    const query = formatSearchQuery({ resourceType: 'PaymentReconciliation', filters: view.filters, count: 100 });
    medplum
      .searchResources('PaymentReconciliation', query.slice(1), { cache: 'no-cache' })
      .then((found) => active && setRemits(found))
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [medplum, view]);

  if (!remits) {
    return <Loading />;
  }
  if (!remits.length) {
    return (
      <Text c="dimmed" ta="center" py={80}>
        Nothing to resolve. Every remittance in this view has been handled.
      </Text>
    );
  }
  return (
    <Stack gap="sm">
      {remits.map((remit) => (
        <Paper key={remit.id} withBorder radius="md" p="sm">
          <Stack gap="xs">
            <RemitSummaryRow remit={remit} onOpen={() => onOpenRemit(remit.id)} />
            {view.id === 'error' ? (
              <IssueCallout
                color="red"
                text={remit.disposition ?? 'This 835 could not be posted. Nothing from it reached a claim.'}
                actions={['Dismiss', 'Retry posting']}
              />
            ) : (
              (remit.detail ?? [])
                .filter(isUnmatched)
                .map((detail, i) => (
                  <IssueCallout
                    key={`${detail.identifier?.value ?? i}`}
                    color="orange"
                    text={describeUnmatched(detail)}
                    actions={
                      detail.type?.coding?.[0]?.code === 'adjustment'
                        ? ['Post as adjustment']
                        : ['Match to claim', 'Post manually']
                    }
                  />
                ))
            )}
          </Stack>
        </Paper>
      ))}
    </Stack>
  );
}

function RemitSummaryRow(props: { readonly remit: PaymentReconciliation; readonly onOpen: () => void }): JSX.Element {
  const { remit, onOpen } = props;
  const status = getRemitStatus(remit);
  return (
    <Group justify="space-between" wrap="nowrap">
      <Anchor component="button" type="button" onClick={onOpen} c="inherit" underline="never">
        <Group gap="md" wrap="nowrap">
          <Text size="sm">{formatDate(remit.paymentDate)}</Text>
          <Text size="sm" fw={600}>
            {remit.paymentIssuer?.display ?? 'Unknown payer'}
          </Text>
          <Text size="sm" ff="monospace" c="dimmed">
            {remit.paymentIdentifier?.value}
          </Text>
          <Text size="sm">{formatMoney(remit.paymentAmount)}</Text>
        </Group>
      </Anchor>
      <Badge color={status.color} variant="light">
        {status.label}
      </Badge>
    </Group>
  );
}

function IssueCallout(props: {
  readonly color: string;
  readonly text: string;
  readonly actions: string[];
}): JSX.Element {
  return (
    <Alert color={props.color} variant="light" p="xs" icon={<IconAlertTriangle size={16} />}>
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Text size="sm">{props.text}</Text>
        <Group gap={6} wrap="nowrap">
          {props.actions.map((label) => (
            <Tooltip key={label} label="Coming soon">
              <Button size="compact-sm" variant="default" disabled>
                {label}
              </Button>
            </Tooltip>
          ))}
        </Group>
      </Group>
    </Alert>
  );
}

function describeUnmatched(detail: PaymentReconciliationDetail): string {
  const amount = detail.amount ? formatMoney(detail.amount) : 'A payment';
  const what = detail.type?.coding?.[0]?.display ?? detail.type?.text;
  const ref = detail.identifier?.value ? ` (${detail.identifier.value})` : '';
  return `${amount}${what ? ` ${what.toLowerCase()}` : ''}${ref} didn't match a claim.`;
}

/**
 * One remittance: its payment, posting status, and each line with the claim it paid.
 * @param props - The remittance ID and navigation callbacks.
 * @param props.remitId - The PaymentReconciliation ID.
 * @param props.onClose - Closes the drawer, back to the list.
 * @param props.onOpenClaim - Opens a claim.
 * @returns The detail.
 */
export function RemitDetail(props: {
  readonly remitId: string;
  readonly onClose: () => void;
  readonly onOpenClaim: (claimId: string) => void;
}): JSX.Element {
  const { remitId, onClose, onOpenClaim } = props;
  const medplum = useMedplum();
  const [remit, setRemit] = useState<WithId<PaymentReconciliation>>();
  const [tab, setTab] = useState<'overview' | 'activity'>('overview');
  // Notes are kept like a claim's, keyed by the remit's ID.
  const [notes, setNotes] = useState<Annotation[]>(() => getClaimNotes(remitId));
  const bodyRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const tabsStuck = useStuck(sentinelRef, bodyRef, 'top');

  useEffect(() => {
    let active = true;
    medplum
      .readResource('PaymentReconciliation', remitId)
      .then((found) => active && setRemit(found))
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [medplum, remitId]);

  if (!remit) {
    return <Loading />;
  }
  const status = getRemitStatus(remit);
  const details = remit.detail ?? [];

  const statusLabel = status.label.replace(/\b\w/g, (c) => c.toUpperCase());
  const title = [
    remit.paymentIssuer?.display ?? 'Unknown payer',
    remit.paymentIdentifier?.value,
    formatDate(remit.paymentDate),
  ]
    .filter(Boolean)
    .join(' · ');

  // The same header as a claim's: a breadcrumb, the status pill and a close button, over a scrolling body.
  return (
    <div className={paneClasses.root}>
      <Flex justify="space-between" align="center" gap="md" pt="sm" pr="xs" pb="sm" pl={22}>
        <Group gap={4} wrap="nowrap" miw={0}>
          <Text fz={14} lh="22px" fw={450} c={BREADCRUMB_TEXT_COLOR} style={{ flexShrink: 0 }}>
            Remit
          </Text>
          <IconChevronRight size={14} color={BREADCRUMB_ICON_COLOR} style={{ flexShrink: 0 }} aria-hidden />
          <TruncatedText fz={14} lh="22px" fw={450} c={BREADCRUMB_TEXT_COLOR}>
            {title}
          </TruncatedText>
        </Group>
        <Group gap={8} wrap="nowrap">
          <Button component="div" variant="light" color={status.color} radius="xl" size="sm" h={32} px="sm" fw={500}>
            {statusLabel}
          </Button>
          <Tooltip label="Close" position="bottom" openDelay={500}>
            <ActionIcon
              variant="transparent"
              radius="xl"
              size={32}
              className="outline-icon-button"
              aria-label="Close"
              onClick={onClose}
            >
              <IconX size={16} />
            </ActionIcon>
          </Tooltip>
        </Group>
      </Flex>
      <Divider mx="xs" />
      <div ref={bodyRef} className={paneClasses.body}>
        {/* Marks where the tabs start; once it scrolls past the top, the tabs are stuck and get a shadow. */}
        <div ref={sentinelRef} />
        <div
          className={`${stickyTabs.root} ${stickyTabs.inPaddedBody} ${stickyTabs.atTop}`}
          data-stuck={tabsStuck || undefined}
        >
          <Tabs
            value={tab}
            onChange={(value) => value && setTab(value as 'overview' | 'activity')}
            variant="unstyled"
            className={pillTabs.root}
          >
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="activity">Notes & Activity</Tabs.Tab>
            </Tabs.List>
          </Tabs>
        </div>
        {/* Cards sit 34px in from the edge, sides and bottom, sm apart, like a claim's cards */}
        <Stack gap="sm" px={14} pt={14} pb={14}>
          {tab === 'overview' && (
            <>
              {/* A title lined up with the cards, as on a claim's first tab. */}
              <Stack gap={0} pb="sm">
                <Title order={4} fw={800}>
                  {remit.paymentIssuer?.display ?? 'Unknown payer'}
                </Title>
                <Text c="gray.7">
                  {[remit.paymentIdentifier?.value, formatDate(remit.paymentDate)].filter(Boolean).join(' · ')}
                </Text>
              </Stack>
              {remit.status === 'cancelled' && (
                <DetailSection
                  title="Payment Reversed"
                  titleColor="red"
                  description="The payer reversed this payment, so nothing posts from it."
                  descriptionColor="var(--mantine-color-text)"
                  className={classes.errorCard}
                />
              )}
              <RemitPayment remit={remit} />
              <RemitClaims key={remit.id} details={details} onOpenClaim={onOpenClaim} />
              <DetailSection title="IDs" label="Identifiers">
                <div className={sectionClasses.idGrid}>
                  <MetaItem label="Medplum ID" value={<CopyableId value={remit.id} />} />
                  <MetaItem
                    label="Payment ID"
                    value={remit.paymentIdentifier?.value ? <CopyableId value={remit.paymentIdentifier.value} /> : '—'}
                  />
                  {(remit.identifier ?? [])
                    .filter((id) => id.value)
                    .map((id) => (
                      <MetaItem
                        key={`${id.system}|${id.value}`}
                        label="Identifier"
                        value={<CopyableId value={id.value as string} />}
                      />
                    ))}
                </div>
              </DetailSection>
            </>
          )}
          {tab === 'activity' && (
            <Card withBorder shadow="sm" p="lg" className={sectionClasses.card}>
              <ActivityTimeline events={getRemitEvents(remit, notes)} />
            </Card>
          )}
        </Stack>
      </div>
      {tab === 'overview' && <RemitSourceLink details={details} />}
      {tab === 'activity' && (
        <div className={paneClasses.footer}>
          <ClaimNoteInput autoFocus onAdd={(note) => setNotes(addClaimNote(remitId, note))} />
        </div>
      )}
    </div>
  );
}

/**
 * The payment an 835 describes: who paid whom, how, and when, with whether the money has been deposited. Fields the
 * remittance doesn't have are left out.
 * @param props - The remittance and a way to save it.
 * @param props.remit - The remittance.
 * @returns The Details card.
 */
function RemitPayment(props: { readonly remit: WithId<PaymentReconciliation> }): JSX.Element {
  const { remit } = props;
  const { method, number } = getRemitPayment(remit);
  const period =
    remit.period?.start || remit.period?.end
      ? `${formatDate(remit.period.start) || '…'} – ${formatDate(remit.period.end) || '…'}`
      : undefined;
  const items: [string, ReactNode][] = [
    ['Payer', remit.paymentIssuer?.display],
    ['Payer ID', remit.paymentIssuer?.identifier?.value],
    ['Payment Method', method],
    [method === 'Check' ? 'Check Number' : 'Check / EFT Number', number && <CopyableId value={number} />],
    ['Payment Date', remit.paymentDate && formatDate(remit.paymentDate)],
    ['Payment Amount', remit.paymentAmount && formatMoney(remit.paymentAmount)],
    ['Payee', remit.requestor?.display],
    ['Payee ID', remit.requestor?.identifier?.value],
    ['Production Date', remit.created && formatDate(remit.created)],
    ['Period', period],
    ['Form', remit.formCode?.text ?? remit.formCode?.coding?.[0]?.display],
  ];
  const notes = (remit.processNote ?? []).map((note) => note.text).filter(Boolean);
  const depositNote = describeRemitDeposit(remit);
  return (
    <DetailSection title="Details">
      <div className={sectionClasses.idGrid}>
        <MetaItem
          label="Posting"
          value={
            <Stack gap={4} align="flex-start">
              <PostingBadge remit={remit} />
              {remit.outcome === 'error' && (
                <Text size="sm">
                  {remit.disposition ?? 'This 835 could not be posted. Nothing from it reached a claim.'}
                </Text>
              )}
            </Stack>
          }
        />
        <MetaItem
          label="Deposit"
          value={
            <Stack gap={4} align="flex-start">
              <DepositBadge remit={remit} />
              {depositNote && (
                <Text size="sm">
                  {depositNote}
                </Text>
              )}
            </Stack>
          }
        />
      </div>
      <div className={sectionClasses.idGrid}>
        {items
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <MetaItem key={label} label={label} value={value} />
          ))}
      </div>
      {notes.length > 0 && <MetaItem label="Notes" value={notes.join('; ')} />}
    </DetailSection>
  );
}

/**
 * The claims a remittance paid, as a search of those claims, each with what this remittance paid on it. Clicking a
 * claim opens it. Lines that matched no claim are listed under it.
 * @param props - The remittance's lines and a way to open a claim.
 * @param props.details - The remittance's payment lines.
 * @param props.onOpenClaim - Opens a claim.
 * @returns The list.
 */
function RemitClaims(props: {
  readonly details: readonly PaymentReconciliationDetail[];
  readonly onOpenClaim: (claimId: string) => void;
}): JSX.Element {
  const { details, onOpenClaim } = props;
  const byClaim = new Map<string, PaymentReconciliationDetail>();
  for (const detail of details) {
    const id = getDetailClaimId(detail);
    if (id && !byClaim.has(id)) {
      byClaim.set(id, detail);
    }
  }
  const ids = [...byClaim.keys()].join(',');
  const [search, setSearch] = useState<SearchRequest>(() => remitClaimsSearch(ids));
  const unmatched = details.filter((detail) => !getDetailClaimId(detail));

  return (
    <DetailSection title="Payments & Adjustments">
      {byClaim.size > 0 ? (
        <div className={classes.claims}>
          <SearchControl
            search={search}
            hideToolbar
            hideFilters
            onChange={(e) => setSearch({ ...e.definition, filters: remitClaimsSearch(ids).filters })}
            onClick={(e) => onOpenClaim(e.resource.id as string)}
            additionalColumns={[
              { name: 'Patient Control #', renderCell: (resource) => getClaimNumber(resource as Claim) ?? '—' },
              { name: 'Lines', renderCell: (resource) => String((resource as Claim).item?.length ?? 0) },
              {
                name: 'Paid',
                renderCell: (resource) => formatMoney(byClaim.get(resource.id as string)?.amount),
              },
              {
                name: 'Paid On',
                renderCell: (resource) => formatDate(byClaim.get(resource.id as string)?.date),
              },
            ]}
          />
        </div>
      ) : (
        !unmatched.length && (
          <Text size="sm" c="dimmed" ta="center" py="md">
            No payment lines on this remittance.
          </Text>
        )
      )}
      {unmatched.map((detail, i) => (
        <Group key={detail.identifier?.value ?? i} justify="space-between" wrap="nowrap" gap="sm">
          <Text size="sm">{describeUnmatched(detail)}</Text>
          <Badge color="orange" variant="light" style={{ flexShrink: 0 }}>
            Unmatched
          </Badge>
        </Group>
      ))}
    </DetailSection>
  );
}

/**
 * The claim a remittance line paid.
 * @param detail - The remittance line.
 * @returns The claim's ID, or undefined when the line matched no claim.
 */
function getDetailClaimId(detail: PaymentReconciliationDetail): string | undefined {
  const reference = detail.request?.reference;
  return reference?.startsWith('Claim/') ? reference.split('/')[1] : undefined;
}

/**
 * The search for the claims a remittance paid.
 * @param ids - The claims' IDs, comma-separated.
 * @returns The search.
 */
function remitClaimsSearch(ids: string): SearchRequest {
  return {
    resourceType: 'Claim',
    filters: [{ code: '_id', operator: Operator.EQUALS, value: ids }],
    fields: ['patient', 'total'],
    count: 100,
  };
}

/**
 * A remittance's deposit status, as the bank-side integration reported it. Read-only: Stedi or Candid sets it.
 * @param props - The remittance.
 * @param props.remit - The remittance.
 * @returns The badge.
 */
function PostingBadge(props: { readonly remit: PaymentReconciliation }): JSX.Element {
  const status = getRemitStatus(props.remit);
  return (
    <Badge variant="light" color={status.color}>
      {status.label}
    </Badge>
  );
}

/** An ID no remit has, so a Deposit view with no matches searches for nothing rather than everything. */
const NO_MATCH_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Whether a view's remits are matched in the browser rather than by the server: a Deposit view or All Issues.
 * @param view - The view.
 * @returns True when the view is matched here.
 */
function isScanned(view: RemitView): boolean {
  return !!view.deposit || !!view.issues;
}

/**
 * The IDs of the remits in each Deposit view and All Issues, by view ID. Deposit status is kept in an extension the
 * server can't search, and issues are worked out here, so this reads the remits that aren't voided and sorts them.
 * @param enabled - Whether to look; false skips the search.
 * @returns The IDs by view ID, or undefined while loading.
 */
function useRemitScan(enabled = true): Record<string, string[]> | undefined {
  const medplum = useMedplum();
  const [ids, setIds] = useState<Record<string, string[]>>();
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    let active = true;
    medplum
      .searchResources('PaymentReconciliation', { status: 'active', _count: '1000' }, { cache: 'no-cache' })
      .then((remits) => {
        const byView: Record<string, string[]> = {};
        for (const view of REMIT_VIEWS.filter(isScanned)) {
          byView[view.id] = remits
            .filter((remit) =>
              view.deposit ? getRemitDeposit(remit).status === view.deposit : getRemitIssues(remit).length > 0
            )
            .map((remit) => remit.id);
        }
        if (active) {
          setIds(byView);
        }
      })
      .catch(console.error);
    return () => {
      active = false;
    };
  }, [medplum, enabled]);
  return ids;
}

function DepositBadge(props: { readonly remit: PaymentReconciliation }): JSX.Element {
  const { remit } = props;
  const status = DEPOSIT_STATUSES.find((s) => s.code === getRemitDeposit(remit).status) ?? DEPOSIT_STATUSES[0];
  return (
    <Badge variant="light" color={status.color}>
      {status.label}
    </Badge>
  );
}

/**
 * A button to open where the remit's claims were submitted: Candid opens the first claim's page, where its remits
 * are; Stedi opens its Payments page, since Stedi has no link to one ERA. Nothing shows for claims sent elsewhere.
 * @param props - The remit's lines.
 * @param props.details - The remit's lines.
 * @returns The button, or nothing.
 */
function RemitSourceLink(props: { readonly details: PaymentReconciliationDetail[] }): JSX.Element | null {
  const medplum = useMedplum();
  const [source, setSource] = useState<{ name: 'Candid'; response: ClaimResponse } | { name: 'Stedi' }>();
  const claimRefs = useMemo(
    () => [
      ...new Set(props.details.map((d) => d.request?.reference).filter((r): r is string => !!r?.startsWith('Claim/'))),
    ],
    [props.details]
  );

  useEffect(() => {
    if (!claimRefs.length) {
      return undefined;
    }
    let active = true;
    medplum
      .searchResources('ClaimResponse', { request: claimRefs.join(','), _count: '100' })
      .then((responses) => {
        if (!active) {
          return;
        }
        const candid = responses.find(isCandidClaimResponse);
        if (candid) {
          setSource({ name: 'Candid', response: candid });
        } else if (responses.some(isStediClaimResponse)) {
          setSource({ name: 'Stedi' });
        }
      })
      .catch(console.error);
    return () => {
      active = false;
    };
  }, [medplum, claimRefs]);

  if (!source) {
    return null;
  }
  const open = (): void => {
    if (source.name === 'Candid') {
      openCandidClaim(medplum, source.response).catch(showErrorNotification);
    } else {
      window.open(STEDI_PAYMENTS_URL, '_blank');
    }
  };
  return (
    // Pinned under the scrolling body, like a claim's next-step button, and the same size.
    <div className={paneClasses.footer}>
      <Button
        size="md"
        radius="md"
        variant="default"
        fullWidth
        leftSection={<IconExternalLink size={18} />}
        onClick={open}
      >
        Open in {source.name}
      </Button>
    </div>
  );
}

/**
 * A remit's history, newest first: when it arrived, how posting went, whether it was reversed or deposited, and notes.
 * @param remit - The remit.
 * @param notes - Notes added to it.
 * @returns The events.
 */
function getRemitEvents(remit: PaymentReconciliation, notes: Annotation[]): ActivityEvent[] {
  const events: ActivityEvent[] = [{ title: 'Remit received', time: remit.created ?? remit.paymentDate }];
  if (remit.outcome) {
    const status = getRemitStatus(remit);
    events.push({ title: `Status: ${status.label}`, time: remit.meta?.lastUpdated, color: status.color });
  }
  const deposit = getRemitDeposit(remit);
  if (deposit.status === 'deposited' || deposit.status === 'issue') {
    events.push({
      title: deposit.status === 'deposited' ? 'Deposited' : 'Deposit issue',
      time: deposit.date,
      color: deposit.status === 'deposited' ? 'green' : 'red',
      body: deposit.note,
    });
  }
  notes.forEach((n) =>
    events.push({ title: `Note from ${n.authorString}`, time: n.time, color: 'grape', body: n.text })
  );
  return events.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''));
}

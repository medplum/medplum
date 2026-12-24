// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  ActionIcon,
  Anchor,
  Badge,
  Button,
  Card,
  Divider,
  Flex,
  Group,
  Menu,
  Stack,
  Table,
  Tabs,
  Text,
  Timeline,
  Title,
  Tooltip,
} from '@mantine/core';
import { useTimeout } from '@mantine/hooks';
import type { WithId } from '@medplum/core';
import { formatDate, formatDateTime, formatMoney } from '@medplum/core';
import type { Annotation, Claim, ClaimResponse, Invoice, PaymentReconciliation } from '@medplum/fhirtypes';
import { Loading, ResourceName, useMedplum } from '@medplum/react';
import {
  IconAlertTriangle,
  IconArrowsSplit2,
  IconBan,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconDots,
  IconExternalLink,
  IconFileDiff,
  IconSend,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import type { JSX, ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useStuck } from '../../hooks/useStuck';
import { CANDID_ENCOUNTER_ID_SYSTEM, isCandidClaimResponse, openCandidClaim } from '../../utils/candid';
import { showErrorNotification, showSuccessNotification } from '../../utils/notifications';
import stickyTabs from '../StickyTabs.module.css';
import { TruncatedText } from '../TruncatedText';
import type { ClaimFollowUp } from './claimActions';
import {
  addClaimNote,
  getClaimFollowUp,
  getClaimNotes,
  isPatientBalanceWrittenOff,
  markPatientBalanceWrittenOff,
  setClaimFollowUp,
  submitClaim,
} from './claimActions';
import { getClaimEncounter } from './claimConditions';
import classes from './ClaimDetailPane.module.css';
import { getClaimNumber, getLineCharge, isPatientControlNumber } from './claimEditing';
import { ClaimDiagnosesEditor, ClaimLinesEditor, ClaimVisitDetails } from './ClaimEditor';
import { ClaimFollowUpModal } from './ClaimFollowUpModal';
import { ClaimInsurance } from './ClaimInsurance';
import { buildPatientInvoice, getInvoicePayment, INVOICE_STATUS, loadClaimInvoices } from './claimInvoices';
import { getClaimIssues, getPatientResponsibility } from './claimIssues';
import { ClaimNoteInput } from './ClaimNoteInput';
import type { ClaimDisplayStatus } from './claimStatus';
import {
  getAdjustmentReasons,
  getClaimDisplayStatus,
  getClaimStatus,
  isClaimEditable,
  isRemitResponse,
  sumAdjudicationAmount,
} from './claimStatus';
import { getSplitBlocker } from './claimSync';
import { CopyableId, DetailSection, MetaItem } from './DetailSection';
import sectionClasses from './DetailSection.module.css';
import { canDiscardClaim } from './discardClaim';
import { DiscardClaimModal } from './DiscardClaimModal';
import { exportClaimAsCms1500, ExportClaimSubmenu, MENU_ICON_COLOR, UnavailableReason } from './ExportClaimSubmenu';
import { IconLinkDollar } from './IconLinkDollar';
import pillTabs from './PillTabs.module.css';
import type { ClaimIssue } from './preSubmitChecks';
import { RelatedClaims } from './RelatedClaims';
import { SplitClaimModal } from './SplitClaimModal';
import { useClaimAutosave } from './useClaimAutosave';
import { findClaimRemittances } from './visitDetails';

type DetailTab = 'overview' | 'lines' | 'insurance' | 'activity';

const BREADCRUMB_TEXT_COLOR = 'light-dark(var(--mantine-color-gray-9), var(--mantine-color-white))';
const BREADCRUMB_ICON_COLOR = 'var(--mantine-color-gray-7)';

export interface ClaimDetailPaneProps {
  readonly claimId: string;
  readonly onClose: () => void;
  /** Called after the claim changes, e.g. once submitted, so lists can reload. */
  readonly onChanged: () => void;
  /** Opens a related claim in place of this one; without it, related claims link to Billing. */
  readonly onOpenClaim?: (id: string) => void;
  /** Whether the pane opens over the claim's own visit, so it needn't link to it. */
  readonly onVisit?: boolean;
}

/**
 * A claim's detail over the worklist: what to do next, its lines with the payer's adjudication and the remittance,
 * then its notes and activity. Key it by `claimId`, so switching claims starts on the first tab.
 * @param props - The ClaimDetailPane React props.
 * @returns The ClaimDetailPane React node.
 */
export function ClaimDetailPane(props: ClaimDetailPaneProps): JSX.Element {
  const { claimId, onClose, onChanged, onOpenClaim, onVisit } = props;
  const medplum = useMedplum();
  const [claim, setClaim] = useState<WithId<Claim>>();
  const [responses, setResponses] = useState<WithId<ClaimResponse>[]>();
  const [remittances, setRemittances] = useState<WithId<PaymentReconciliation>[]>();
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [notes, setNotes] = useState<Annotation[]>(() => getClaimNotes(claimId));
  const [followUp, setFollowUp] = useState<ClaimFollowUp | undefined>(() => getClaimFollowUp(claimId));
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [splitting, setSplitting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invoice, setInvoice] = useState<WithId<Invoice>>();
  const [paymentLink, setPaymentLink] = useState<PaymentLinkState>('idle');
  const copiedTimeout = useTimeout(() => setPaymentLink('idle'), COPIED_TIMEOUT_MS);
  const autosave = useClaimAutosave(onChanged);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // The tabs stick to the top of the body as it scrolls; they get a shadow only while stuck.
  const tabsStuck = useStuck(sentinelRef, bodyRef, 'top');

  useEffect(() => {
    let active = true;
    Promise.all([
      medplum.readResource('Claim', claimId, { cache: 'no-cache' }),
      medplum.searchResources(
        'ClaimResponse',
        { request: `Claim/${claimId}`, _sort: '_lastUpdated', _count: '100' },
        { cache: 'no-cache' }
      ),
    ])
      .then(([c, r]) => {
        if (active) {
          setClaim(c);
          setResponses(r);
        }
      })
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [medplum, claimId, version]);

  useEffect(() => {
    let active = true;
    loadClaimInvoices(medplum, [claimId])
      .then((found) => active && setInvoice(found[claimId]))
      .catch(console.error);
    return () => {
      active = false;
    };
  }, [medplum, claimId, version]);

  useEffect(() => {
    let active = true;
    findClaimRemittances(medplum, [claimId])
      .then((found) => active && setRemittances(found))
      .catch(console.error);
    return () => {
      active = false;
    };
  }, [medplum, claimId, version]);

  const run = useCallback(
    async (action: () => Promise<void>, message: string): Promise<void> => {
      setBusy(true);
      try {
        await action();
        showSuccessNotification({ title: 'Done', message });
        setVersion((v) => v + 1);
        onChanged();
      } catch (err) {
        showErrorNotification(err);
      } finally {
        setBusy(false);
      }
    },
    [onChanged]
  );

  if (!claim || !responses) {
    return (
      <div className={classes.root}>
        <Loading />
      </div>
    );
  }

  const remits = responses.filter(isRemitResponse);
  const response = responses.findLast((r) => !isRemitResponse(r)) ?? remits.at(-1);
  const status = getClaimStatus(claim, responses);
  const editable = isClaimEditable(claim, responses);
  const encounterUrl = getEncounterUrl(claim);
  const editClaim = (next: Claim): void => {
    const edited = { ...next, id: claim.id };
    setClaim(edited);
    autosave.queue(edited);
  };

  const nextActionSubmit = (): Promise<void> =>
    run(async () => {
      await autosave.flush();
      await submitClaim(medplum, claim);
    }, 'Claim submitted to Candid');

  const issues = getClaimIssues(claim, responses);
  const owed = issues.find((i) => i.code === 'patient-balance')?.amount;
  const nextAction = getNextAction({
    response,
    status,
    issues,
    followUp,
    busy,
    invoice,
    onSubmit: nextActionSubmit,
    paymentLink,
    onCopyPaymentLink: () => {
      setPaymentLink('loading');
      copiedTimeout.clear();
      const copy = async (): Promise<void> => {
        // The link takes a moment to make, so the spinner always shows for that long.
        const [target] = await Promise.all([
          invoice ?? medplum.createResource(buildPatientInvoice(claim, owed ?? 0)),
          new Promise<void>((resolve) => {
            setTimeout(resolve, PAYMENT_LINK_DELAY_MS);
          }),
        ]);
        if (!invoice) {
          setInvoice(target);
          onChanged();
        }
        await navigator.clipboard.writeText(getPaymentLink(target));
        setPaymentLink('copied');
        copiedTimeout.start();
      };
      copy().catch((err) => {
        setPaymentLink('idle');
        showErrorNotification(err);
      });
    },
    writtenOff: isPatientBalanceWrittenOff(claim.id),
    onWriteOff: () => {
      markPatientBalanceWrittenOff(claim.id);
      setVersion((v) => v + 1);
      onChanged();
    },
  });

  const patientName = claim.patient ? <ResourceName value={claim.patient} inherit /> : 'Claim';
  const serviceDate = getServiceDate(claim);

  return (
    <div className={classes.root}>
      <Flex justify="space-between" align="center" gap="md" pt="sm" pr="xs" pb="sm" pl={22}>
        <Group gap={4} wrap="nowrap" miw={0}>
          <Text fz={14} lh="22px" fw={450} c={BREADCRUMB_TEXT_COLOR} style={{ flexShrink: 0 }}>
            Claim
          </Text>
          <IconChevronRight size={14} color={BREADCRUMB_ICON_COLOR} style={{ flexShrink: 0 }} aria-hidden />
          <TruncatedText fz={14} lh="22px" fw={450} c={BREADCRUMB_TEXT_COLOR}>
            {patientName}
            {serviceDate && ` · ${serviceDate}`}
          </TruncatedText>
        </Group>
        <Group gap={8} wrap="nowrap">
          <Button
            component="div"
            variant="light"
            color={status.color}
            radius="xl"
            size="sm"
            h={32}
            px="sm"
            fw={500}
            title={status.detail}
          >
            {toTitleCase(status.label)}
          </Button>
          <ClaimMoreMenu
            claim={claim}
            response={responses.find(isCandidClaimResponse) ?? null}
            encounterUrl={onVisit ? undefined : encounterUrl}
            billingUrl={onVisit ? `/Billing/Claims/all/${claim.id}` : undefined}
            onFollowUp={() => setFollowUpOpen(true)}
            onDiscard={canDiscardClaim(claim, responses) ? () => setDiscarding(true) : undefined}
            onSubmit={editable ? nextActionSubmit : undefined}
            onSplit={() => setSplitting(true)}
            splitBlocker={getSplitBlocker(claim, editable)}
            onExport={() =>
              autosave
                .flush()
                .then(() => exportClaimAsCms1500(medplum, claim))
                .catch(showErrorNotification)
            }
          />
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
      <div ref={bodyRef} className={classes.body}>
        {/* Marks where the tabs start; once it scrolls past the top, the tabs are stuck and get a shadow. */}
        <div ref={sentinelRef} />
        <div
          className={`${stickyTabs.root} ${stickyTabs.inPaddedBody} ${stickyTabs.atTop}`}
          data-stuck={tabsStuck || undefined}
        >
          <Tabs
            value={tab}
            onChange={(value) => value && setTab(value as DetailTab)}
            variant="unstyled"
            className={pillTabs.root}
          >
            <Tabs.List>
              <Tabs.Tab value="overview">Overview</Tabs.Tab>
              <Tabs.Tab value="lines">Lines & Details</Tabs.Tab>
              <Tabs.Tab value="insurance">Insurance</Tabs.Tab>
              <Tabs.Tab value="activity">Notes & Activity</Tabs.Tab>
            </Tabs.List>
          </Tabs>
        </div>
        <div className={classes.content}>
          {/* Cards sit 14px inside the body's lg padding, sides and bottom, sm apart; lg under the tab strip */}
          <Stack gap="sm" px={14} pt={14} pb={14} w="100%">
            {tab === 'overview' && (
              <>
                {/* The title shows on the first tab only, lined up with the cards; the others are just their cards. */}
                <Stack gap={0} pb="sm">
                  <Title order={4} fw={800}>
                    {patientName}
                  </Title>
                  <Text c="gray.7">{[getPayerName(responses), serviceDate].filter(Boolean).join(' · ')}</Text>
                </Stack>
                <ClaimTotals claim={claim} remits={remits} invoice={invoice} />
                <RemittanceDetails claimId={claimId} remits={remits} remittances={remittances} />
                <DetailSection title="Next Steps" label={nextAction.title}>
                  {nextAction.message}
                </DetailSection>
                <RelatedClaims claim={claim} onOpenClaim={onOpenClaim} />
                <ClaimIdentifiers claim={claim} />
              </>
            )}
            {tab === 'lines' && (
              <>
                <ClaimVisitDetails claim={claim} showVisitLink={!onVisit} />
                {editable ? (
                  <>
                    <ClaimDiagnosesEditor claim={claim} onChange={editClaim} />
                    <ClaimLinesEditor claim={claim} onChange={editClaim} />
                  </>
                ) : (
                  <>
                    <ClaimDiagnoses claim={claim} />
                    <ClaimLines claim={claim} remits={remits} />
                  </>
                )}
              </>
            )}
            {tab === 'insurance' && <ClaimInsurance claim={claim} />}
            {tab === 'activity' && (
              <Card withBorder shadow="sm" p="lg" className={sectionClasses.card}>
                <ClaimActivity claim={claim} responses={responses} notes={notes} followUp={followUp} />
              </Card>
            )}
          </Stack>
        </div>
      </div>
      {(tab === 'overview' || tab === 'lines') && nextAction.actions && (
        <div className={classes.footer}>
          <Stack gap="sm" className={classes.content} role="group" aria-label="Claim actions">
            {nextAction.actions}
          </Stack>
        </div>
      )}
      {tab === 'activity' && (
        <div className={classes.footer}>
          <div className={classes.content}>
            <ClaimNoteInput autoFocus onAdd={(note) => setNotes(addClaimNote(claimId, note))} />
          </div>
        </div>
      )}
      <SplitClaimModal
        claim={splitting ? claim : undefined}
        onClose={() => setSplitting(false)}
        onSplit={(created) => {
          setSplitting(false);
          setVersion((v) => v + 1);
          onChanged();
          onOpenClaim?.(created.id);
        }}
      />
      <DiscardClaimModal
        claim={discarding ? claim : undefined}
        onClose={() => setDiscarding(false)}
        onDiscarded={() => {
          onChanged();
          onClose();
        }}
      />
      <ClaimFollowUpModal
        opened={followUpOpen}
        count={1}
        onClose={() => setFollowUpOpen(false)}
        onSave={(next) => {
          setClaimFollowUp(claimId, next);
          setFollowUp(next);
          setFollowUpOpen(false);
        }}
      />
    </div>
  );
}

function ClaimMoreMenu(props: {
  readonly claim: WithId<Claim>;
  readonly response: WithId<ClaimResponse> | null;
  readonly encounterUrl?: string;
  /** Links to the claim in Billing, when it's open over its visit. */
  readonly billingUrl?: string;
  readonly onFollowUp: () => void;
  /** Discards the claim; offered only for a claim that can be discarded. */
  readonly onDiscard?: () => void;
  /** Submits the claim; disabled once it's been submitted. */
  readonly onSubmit?: () => void;
  /** Moves some of its charge items onto a new claim. */
  readonly onSplit: () => void;
  /** Why the claim can't be split, if it can't. */
  readonly splitBlocker?: string;
  /** Exports it as a CMS 1500 form. */
  readonly onExport: () => void;
}): JSX.Element {
  const { response, encounterUrl, billingUrl, onFollowUp, onDiscard, onSubmit, onSplit, splitBlocker, onExport } =
    props;
  const medplum = useMedplum();
  const candidLink = !!response && isCandidClaimResponse(response);

  const openInCandid = async (): Promise<void> => {
    if (response) {
      await openCandidClaim(medplum, response);
    }
  };

  return (
    <Menu position="bottom-end" shadow="md" width={220} radius="md">
      <Menu.Target>
        <ActionIcon
          variant="transparent"
          radius="xl"
          size={32}
          className="outline-icon-button"
          aria-label="More actions"
        >
          <IconDots size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <UnavailableReason reason={onSubmit ? undefined : 'This claim has already been submitted'}>
          <Menu.Item
            leftSection={<IconSend size={16} color={MENU_ICON_COLOR} />}
            disabled={!onSubmit}
            onClick={onSubmit}
          >
            <Text size="sm">Submit Claim</Text>
          </Menu.Item>
        </UnavailableReason>
        {encounterUrl && (
          <Menu.Item
            leftSection={<IconExternalLink size={16} color="var(--mantine-color-dimmed)" />}
            component="a"
            href={encounterUrl}
          >
            <Text size="sm">Open Visit</Text>
          </Menu.Item>
        )}
        {billingUrl && (
          <Menu.Item
            component={Link}
            to={billingUrl}
            leftSection={<IconExternalLink size={16} color="var(--mantine-color-dimmed)" />}
          >
            <Text size="sm">Open in Billing</Text>
          </Menu.Item>
        )}
        <UnavailableReason reason={splitBlocker}>
          <Menu.Item
            leftSection={<IconArrowsSplit2 size={16} color={MENU_ICON_COLOR} />}
            disabled={!!splitBlocker}
            onClick={onSplit}
          >
            <Text size="sm">Split Claim</Text>
          </Menu.Item>
        </UnavailableReason>
        <ExportClaimSubmenu onCms1500={onExport} />
        <Menu.Divider />
        <Menu.Item leftSection={<IconClock size={16} color="var(--mantine-color-dimmed)" />} onClick={onFollowUp}>
          <Text size="sm">Set Follow-Up</Text>
        </Menu.Item>
        <UnavailableReason reason="Coming soon">
          <Menu.Item disabled leftSection={<IconFileDiff size={16} color="var(--mantine-color-dimmed)" />}>
            <Text size="sm">Corrected Claim</Text>
          </Menu.Item>
        </UnavailableReason>
        <UnavailableReason reason="Coming soon">
          <Menu.Item disabled leftSection={<IconBan size={16} color="var(--mantine-color-dimmed)" />}>
            <Text size="sm">Void Claim</Text>
          </Menu.Item>
        </UnavailableReason>
        {candidLink && (
          <Menu.Item
            leftSection={<IconExternalLink size={16} color="var(--mantine-color-dimmed)" />}
            onClick={() => openInCandid().catch(showErrorNotification)}
          >
            <Text size="sm">View on Candid</Text>
          </Menu.Item>
        )}
        {onDiscard && <Menu.Divider />}
        {onDiscard && (
          <Menu.Item color="red" leftSection={<IconTrash size={16} />} onClick={onDiscard}>
            <Text size="sm">Discard Claim</Text>
          </Menu.Item>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

interface NextActionProps {
  readonly response?: ClaimResponse;
  readonly status: ClaimDisplayStatus;
  /** What needs attention on the claim, the same reasons All Issues shows. */
  readonly issues: ClaimIssue[];
  readonly followUp?: ClaimFollowUp;
  readonly busy: boolean;
  /** The invoice for the patient's balance, once there is one. */
  readonly invoice?: Invoice;
  readonly onSubmit: () => void;
  /** Where the Copy Payment Link button is: idle, making the link, or showing that it copied. */
  readonly paymentLink: PaymentLinkState;
  /** Creates the invoice if there isn't one, then copies its payment link. */
  readonly onCopyPaymentLink: () => void;
  /** Whether the patient's balance was written off. */
  readonly writtenOff: boolean;
  readonly onWriteOff: () => void;
}

type PaymentLinkState = 'idle' | 'loading' | 'copied';

/** How long the Copy Payment Link button spins before the link is copied. */
const PAYMENT_LINK_DELAY_MS = 1500;
/** How long "Copied!" shows before the button resets, as on the SMART Health Link copy button. */
const COPIED_TIMEOUT_MS = 2000;

/**
 * The link a patient follows to pay an invoice. There's no payment page yet, so it links to the invoice in this app.
 * @param invoice - The invoice.
 * @returns The link.
 */
function getPaymentLink(invoice: WithId<Invoice>): string {
  return `${window.location.origin}/Invoice/${invoice.id}`;
}

/**
 * The Copy Payment Link button: it spins while the link is made, then says "Copied!" with a check until it resets.
 * @param props - The button's state and click handler.
 * @param props.state - Idle, making the link, or copied.
 * @param props.onClick - Makes and copies the link.
 * @returns The button.
 */
function CopyPaymentLinkButton(props: { readonly state: PaymentLinkState; readonly onClick: () => void }): JSX.Element {
  const copied = props.state === 'copied';
  return (
    <Button
      size="md"
      radius="md"
      fullWidth
      loading={props.state === 'loading'}
      leftSection={copied ? <IconCheck size={18} /> : <IconLinkDollar size={18} />}
      onClick={copied ? undefined : props.onClick}
    >
      {copied ? 'Copied!' : 'Copy Payment Link'}
    </Button>
  );
}

interface NextAction {
  /** What the claim needs, shown at the top of the tab under its status. */
  readonly title: string;
  readonly message: ReactNode;
  /** The buttons for it, pinned under the tab, full width like a modal's actions. */
  readonly actions?: ReactNode;
}

/**
 * What to do with the claim next, given its stage: the message, and the buttons that do it.
 * @param props - The claim, its stage and the action callbacks.
 * @returns The alert and the actions.
 */
function getNextAction(props: NextActionProps): NextAction {
  const {
    response,
    status,
    issues,
    followUp,
    busy,
    invoice,
    paymentLink,
    onSubmit,
    onCopyPaymentLink,
    writtenOff,
    onWriteOff,
  } = props;
  const comingSoon = (...labels: string[]): ReactNode => (
    <Group grow gap="sm">
      {labels.map((label) => (
        <Tooltip label="Coming soon" key={label}>
          <Button size="md" radius="md" variant="default" disabled>
            {label}
          </Button>
        </Tooltip>
      ))}
    </Group>
  );
  const followUpLine = followUp && (
    <Text size="sm">
      <IconClock size={14} style={{ verticalAlign: -2 }} /> Follow up {formatDate(followUp.date)}: {followUp.note}
    </Text>
  );
  const balance = issues.find((i) => i.code === 'patient-balance');
  const balanceLine = balance && <Text size="sm">{balance.detail}</Text>;

  switch (status.stage) {
    case 'needs-fixing':
      return {
        title: 'Needs fixing',
        message: (
          <Stack gap={4}>
            {issues.map((issue) => (
              // Icon and text spaced like a menu item's.
              <Group key={issue.code} gap="xs" wrap="nowrap" align="flex-start">
                <IconAlertTriangle
                  size={14}
                  color="var(--mantine-color-orange-6)"
                  style={{ flex: 'none', marginTop: 3 }}
                />
                <Text size="sm">{issue.detail}</Text>
              </Group>
            ))}
          </Stack>
        ),
        actions: (
          <Button size="md" radius="md" fullWidth leftSection={<IconSend size={18} />} disabled>
            Submit to Candid
          </Button>
        ),
      };
    case 'ready':
      return {
        title: 'Ready to submit',
        message: (
          <Text size="sm">Coverage, diagnoses and pointers are in place. Review the lines before submitting.</Text>
        ),
        actions: (
          <>
            <Button
              size="md"
              radius="md"
              fullWidth
              leftSection={<IconSend size={18} />}
              loading={busy}
              onClick={onSubmit}
            >
              Submit to Candid
            </Button>
          </>
        ),
      };
    case 'rejected':
      return {
        title: 'Rejected before adjudication',
        message: (
          <Stack gap={4}>
            <Text size="sm">{getResponseMessage(response) ?? 'The clearinghouse or payer rejected this claim.'}</Text>
            <Text size="xs" c="dimmed">
              The payer never processed it, so it isn't a denial. Fix it and resubmit before the filing limit.
            </Text>
          </Stack>
        ),
      };
    case 'denied':
      return {
        title: 'Denied',
        message: (
          <Stack gap={4}>
            <Text size="sm">{getResponseMessage(response) ?? 'The payer denied this claim.'}</Text>
            {balanceLine}
            {followUpLine}
          </Stack>
        ),
        actions: comingSoon('Appeal', 'Corrected Claim', 'Write Off'),
      };
    case 'paid-incorrectly':
      return {
        title: 'Paid incorrectly',
        message: (
          <Stack gap={4}>
            <Text size="sm">The payer's allowed amount doesn't match the contracted rate.</Text>
            {balanceLine}
          </Stack>
        ),
        actions: comingSoon('Appeal underpayment', 'Accept as paid'),
      };
    case 'paid':
      if (invoice?.status === 'balanced') {
        return {
          title: 'Paid',
          message: (
            <Stack gap={4}>
              <Text size="sm">The payer finalized this claim, and the patient paid their balance.</Text>
              <InvoiceLine invoice={invoice} />
            </Stack>
          ),
        };
      }
      if (balance) {
        return {
          title: 'Patient balance',
          message: (
            <Stack gap={4}>
              <Text size="sm">The payer finalized this claim. {balance.detail}</Text>
            </Stack>
          ),
          actions: (
            <>
              <CopyPaymentLinkButton state={paymentLink} onClick={onCopyPaymentLink} />
              <Button size="md" radius="md" variant="default" fullWidth onClick={onWriteOff}>
                Write Off
              </Button>
            </>
          ),
        };
      }
      return {
        title: 'Paid',
        message: (
          <Text size="sm">
            {writtenOff
              ? "The payer finalized this claim, and the patient's balance was written off."
              : "The payer finalized this claim, and the patient didn't owe anything."}
          </Text>
        ),
      };
    case 'awaiting-remit':
      return {
        title: 'Waiting for the remit',
        message: (
          <Stack gap={4}>
            <Text size="sm">
              {status.detail ? `Clearinghouse status: ${status.detail}. ` : ''}The payment posts when the 835 arrives.
            </Text>
            {followUpLine}
          </Stack>
        ),
      };
    case 'voided':
      return {
        title: 'Voided',
        message: <Text size="sm">This claim was cancelled.</Text>,
      };
    default:
      return {
        title: 'With the payer',
        message: (
          <Stack gap={4}>
            <Text size="sm">
              {status.detail ? `Clearinghouse status: ${status.detail}.` : 'Waiting for the payer to adjudicate.'}
            </Text>
            {balanceLine}
            {followUpLine}
          </Stack>
        ),
      };
  }
}

/**
 * When a claim's patient balance was invoiced, for how much, and where the invoice stands.
 * @param props - The invoice.
 * @param props.invoice - The invoice.
 * @returns The line.
 */
function InvoiceLine(props: { readonly invoice: Invoice }): JSX.Element {
  const { invoice } = props;
  const payment = getInvoicePayment(invoice);
  const amount = invoice.totalGross ? formatMoney(invoice.totalGross) : '';
  return (
    <Group gap="xs" wrap="nowrap">
      <Text size="sm">
        {payment
          ? `Patient paid ${amount}${payment.date ? ` on ${formatDate(payment.date)}` : ''}${payment.stripe ? ' via Stripe' : ''}`
          : `Invoiced ${amount} on ${formatDate(invoice.date)}${invoice.paymentTerms ? ` · ${invoice.paymentTerms}` : ''}`}
      </Text>
      {!payment && (
        <Badge color={INVOICE_STATUS[invoice.status].color} variant="light">
          {INVOICE_STATUS[invoice.status].label}
        </Badge>
      )}
    </Group>
  );
}

function money(value: number | undefined): string {
  return value === undefined ? '—' : formatMoney({ value, currency: 'USD' });
}

function ClaimTotals(props: {
  readonly claim: Claim;
  readonly remits: ClaimResponse[];
  readonly invoice?: Invoice;
}): JSX.Element {
  const { claim, remits, invoice } = props;
  const patientPaid = invoice && getInvoicePayment(invoice) ? invoice.totalGross?.value : undefined;
  const items = remits.flatMap((r) => r.item ?? []);
  const sum = (...categories: string[]): number | undefined => sumAdjudicationAmount(items, ...categories);
  const payments = remits.map((r) => r.payment?.amount?.value).filter((v) => v !== undefined);
  const paid = payments.length ? payments.reduce((a, b) => a + b, 0) : sum('benefit');
  return (
    <DetailSection title="Totals">
      <div className={classes.totalsGrid}>
        <MetaItem label="Billed" value={money(claim.total?.value)} />
        <MetaItem label="Allowed" value={money(sum('eligible'))} />
        <MetaItem label="Paid" value={money(paid)} />
        <MetaItem
          label="Patient"
          value={
            patientPaid === undefined ? (
              money(getPatientResponsibility(remits))
            ) : (
              <>
                {money(patientPaid)}
                <Text component="span" size="xs" c="green.7" fw={500} display="block">
                  Paid by patient
                </Text>
              </>
            )
          }
        />
      </div>
    </DetailSection>
  );
}

function ClaimLines(props: { readonly claim: Claim; readonly remits: ClaimResponse[] }): JSX.Element {
  const { claim, remits } = props;
  const lines = claim.item ?? [];
  const remitItems = remits.flatMap((r) => r.item ?? []);
  return (
    <DetailSection
      title="Service Lines"
      description={`${lines.length} ${lines.length === 1 ? 'line' : 'lines'}, with the payer's adjudication`}
    >
      <Table horizontalSpacing="sm" verticalSpacing="md" className={classes.table}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Code</Table.Th>
            <Table.Th>Dx</Table.Th>
            <Table.Th>Billed</Table.Th>
            <Table.Th>Allowed</Table.Th>
            <Table.Th>Paid</Table.Th>
            <Table.Th>Adjustments</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {lines.map((item) => {
            const coding = item.productOrService?.coding?.[0];
            const adjudicated = remitItems.filter((r) => r.itemSequence === item.sequence);
            const billed = getLineCharge(item);
            return (
              <Table.Tr key={item.sequence}>
                <Table.Td>
                  <Text size="sm">{coding?.code ?? '—'}</Text>
                  <Text size="xs" c="dimmed" lineClamp={1}>
                    {coding?.display ?? item.productOrService?.text}
                  </Text>
                </Table.Td>
                <Table.Td>
                  {item.diagnosisSequence?.length ? (
                    <Text size="sm">{item.diagnosisSequence.map(toDiagnosisLetter).join(', ')}</Text>
                  ) : (
                    <Tooltip label="No diagnosis pointer. Payers reject a line without one.">
                      <IconAlertTriangle
                        size={16}
                        color="var(--mantine-color-orange-6)"
                        role="img"
                        aria-label="No diagnosis pointer"
                      />
                    </Tooltip>
                  )}
                </Table.Td>
                <Table.Td>
                  <Text size="sm">{money(billed)}</Text>
                </Table.Td>
                <Table.Td>
                  <Text size="sm">{money(sumAdjudicationAmount(adjudicated, 'eligible'))}</Text>
                </Table.Td>
                <Table.Td>
                  <Text size="sm">{money(sumAdjudicationAmount(adjudicated, 'benefit'))}</Text>
                </Table.Td>
                <Table.Td>
                  {adjudicated.flatMap(getAdjustmentReasons).map((r, i) => (
                    <Text key={`${r.code}-${i}`} size="xs" ff="monospace">
                      {r.code} {r.amount?.value !== undefined && money(r.amount.value)}
                    </Text>
                  ))}
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </DetailSection>
  );
}

function toTitleCase(text: string): string {
  return text.replace(/\b\w/g, (c) => c.toUpperCase());
}

function toDiagnosisLetter(sequence: number): string {
  return String.fromCharCode(64 + sequence);
}

/**
 * The claim's diagnoses, lettered like box 21 of a CMS-1500, so the Dx pointers on the lines below mean something.
 * Flags a diagnosis that no line points to, and a claim with no diagnoses.
 * @param props - The component props.
 * @param props.claim - The claim.
 * @returns The diagnoses section.
 */
function ClaimDiagnoses(props: { readonly claim: Claim }): JSX.Element {
  const diagnoses = props.claim.diagnosis ?? [];
  const pointed = new Set((props.claim.item ?? []).flatMap((item) => item.diagnosisSequence ?? []));
  return (
    <DetailSection
      title="Diagnoses"
      description={diagnoses.length ? undefined : 'No diagnoses on this claim. Payers reject a claim without one.'}
    >
      {diagnoses.length > 0 && (
        <Stack gap={6}>
          {diagnoses.map((d) => {
            const coding = d.diagnosisCodeableConcept?.coding?.[0];
            return (
              <Group key={d.sequence} gap="sm" wrap="nowrap" align="baseline">
                <Text size="sm" fw={600} w={16}>
                  {toDiagnosisLetter(d.sequence)}
                </Text>
                <Text size="sm">{coding?.code ?? d.diagnosisReference?.display ?? '—'}</Text>
                <Text size="sm" c="dimmed" truncate style={{ flex: 1 }}>
                  {coding?.display ?? d.diagnosisCodeableConcept?.text}
                </Text>
                {!pointed.has(d.sequence) && (
                  <Badge color="orange" variant="light" size="sm" style={{ flexShrink: 0 }}>
                    Not on any line
                  </Badge>
                )}
              </Group>
            );
          })}
        </Stack>
      )}
    </DetailSection>
  );
}

/**
 * The remittances (835s) that pay the claim, each linking to its detail on the Remits tab. Until one is found, the
 * payments on the claim's remit responses stand in.
 * @param props - The component props.
 * @param props.claimId - The claim ID.
 * @param props.remits - The claim's remit responses.
 * @param props.remittances - The PaymentReconciliations that pay the claim, or undefined while loading.
 * @returns The remittance section.
 */
function RemittanceDetails(props: {
  readonly claimId: string;
  readonly remits: ClaimResponse[];
  readonly remittances?: WithId<PaymentReconciliation>[];
}): JSX.Element {
  const { claimId, remits, remittances } = props;
  const payments = remits.map((r) => r.payment).filter((p) => p !== undefined);
  const hasAny = !!remittances?.length || payments.length > 0;
  return (
    <DetailSection
      title="Remittances"
      description={hasAny ? undefined : 'No remittance yet. When the 835 arrives, its payment shows here.'}
    >
      {remittances?.length
        ? remittances.map((remit) => {
            const lines = (remit.detail ?? []).filter((d) => d.request?.reference === `Claim/${claimId}`);
            const amount = lines.reduce((sum, d) => sum + (d.amount?.value ?? 0), 0);
            return (
              <Stack gap={0} key={remit.id}>
                <Anchor component={Link} to={`/Billing/Remits/all/${remit.id}`} size="sm" fw={500}>
                  {[remit.paymentIssuer?.display, remit.paymentIdentifier?.value].filter(Boolean).join(' · ') ||
                    'Remittance'}
                </Anchor>
                <Text size="xs" c="dimmed">
                  {[
                    remit.paymentDate ? formatDate(remit.paymentDate) : undefined,
                    `${money(amount)} paid on this claim`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </Stack>
            );
          })
        : remits
            .filter((r) => r.payment)
            .map((r, i) => (
              <Stack gap={0} key={r.payment?.identifier?.value ?? i}>
                <Text size="sm" fw={500}>
                  {[r.insurer?.display, r.payment?.identifier?.value].filter(Boolean).join(' · ') || 'Payment'}
                </Text>
                <Text size="xs" c="dimmed">
                  {[
                    r.payment?.date ? formatDate(r.payment.date) : undefined,
                    `${formatMoney(r.payment?.amount)} paid on this claim`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </Stack>
            ))}
    </DetailSection>
  );
}

const IDENTIFIER_LABELS: Record<string, string> = {
  [CANDID_ENCOUNTER_ID_SYSTEM]: 'Candid Encounter ID',
  'https://www.stedi.com/claims': 'Stedi Claim ID',
  'https://www.stedi.com/claim-submissions': 'Stedi Submission ID',
};

/**
 * The IDs to quote when calling the clearinghouse or payer: the PCN, the clearinghouse's own IDs and the Medplum ID.
 * @param props - The component props.
 * @param props.claim - The claim.
 * @returns The IDs card.
 */
function ClaimIdentifiers(props: { readonly claim: WithId<Claim> }): JSX.Element {
  const { claim } = props;
  const pcn = getClaimNumber(claim);
  const others = (claim.identifier ?? []).filter((id) => id.value && !isPatientControlNumber(id.system));
  return (
    <DetailSection title="IDs" label="Identifiers">
      <div className={sectionClasses.idGrid}>
        <MetaItem label="Medplum ID" value={<CopyableId value={claim.id} />} />
        {others.map((id) => (
          <MetaItem
            key={`${id.system}|${id.value}`}
            label={IDENTIFIER_LABELS[id.system ?? ''] ?? 'Identifier'}
            value={<CopyableId value={id.value as string} />}
          />
        ))}
        <MetaItem label="PCN" value={pcn ? <CopyableId value={pcn} /> : '—'} />
      </div>
    </DetailSection>
  );
}

export interface ActivityEvent {
  readonly title: string;
  readonly time?: string;
  readonly color?: string;
  /** Shown under the title, e.g. a note's text. */
  readonly body?: string;
}

function ClaimActivity(props: {
  readonly claim: Claim;
  readonly responses: ClaimResponse[];
  readonly notes: Annotation[];
  readonly followUp?: ClaimFollowUp;
}): JSX.Element {
  const { claim, responses, notes, followUp } = props;
  const events: ActivityEvent[] = [];
  events.push({ title: 'Claim created', time: claim.created });
  const tracker = responses.findLast((r) => !isRemitResponse(r));
  if (responses.length) {
    events.push({ title: 'Submitted to the clearinghouse', time: responses[0].created, color: 'violet' });
  }
  if (tracker) {
    const status = getClaimDisplayStatus(claim, tracker);
    events.push({
      title: `Status: ${status.detail ?? status.label}`,
      time: tracker.meta?.lastUpdated,
      color: status.color,
    });
  }
  responses.filter(isRemitResponse).forEach((r) =>
    events.push({
      title: r.payment?.amount ? `Remittance: ${formatMoney(r.payment.amount)} paid` : 'Remittance posted',
      time: r.payment?.date ?? r.created,
      color: 'green',
    })
  );
  notes.forEach((n) =>
    events.push({ title: `Note from ${n.authorString}`, time: n.time, color: 'grape', body: n.text })
  );
  events.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''));
  if (followUp) {
    events.unshift({ title: `Follow-up set for ${formatDate(followUp.date)}`, color: 'grape', body: followUp.note });
  }
  return <ActivityTimeline events={events} />;
}

/**
 * A newest-first timeline of events, as on a claim's or a remit's Notes & Activity tab.
 * @param props - The events.
 * @param props.events - The events, already in order.
 * @returns The timeline.
 */
export function ActivityTimeline(props: { readonly events: ActivityEvent[] }): JSX.Element {
  const { events } = props;
  return (
    <Timeline
      bulletSize={14}
      lineWidth={1}
      active={events.length}
      styles={{ itemTitle: { marginBottom: 'calc(var(--mantine-spacing-xs) / 2.5)' } }}
    >
      {events.map((e, i) => (
        <Timeline.Item
          key={`${e.title}-${i}`}
          title={e.title}
          color={e.color ?? 'gray'}
          bullet={<IconCheck size={8} />}
        >
          {e.time && (
            <Text size="xs" c="dimmed">
              {formatActivityTime(e.time)}
            </Text>
          )}
          {e.body && (
            <Text size="sm" mt={6} className={classes.noteText}>
              {e.body}
            </Text>
          )}
        </Timeline.Item>
      ))}
    </Timeline>
  );
}

/**
 * Formats an activity time like `4/12/2026 · 3:05 PM`: the date and time without seconds.
 * @param time - The FHIR dateTime.
 * @returns The formatted time.
 */
function formatActivityTime(time: string): string {
  const date = formatDateTime(time, undefined, { year: 'numeric', month: 'numeric', day: 'numeric' });
  return `${date} · ${formatDateTime(time, undefined, { hour: 'numeric', minute: '2-digit' })}`;
}

function getEncounterUrl(claim: Claim): string | undefined {
  const encounter = getClaimEncounter(claim)?.reference;
  const patient = claim.patient?.reference;
  return encounter && patient ? `/${patient}/${encounter}` : undefined;
}

function getServiceDate(claim: Claim): string | undefined {
  const date = claim.billablePeriod?.start ?? claim.item?.[0]?.servicedDate ?? claim.created;
  return date ? `DOS ${formatDate(date)}` : undefined;
}

function getPayerName(responses: ClaimResponse[]): string | undefined {
  return responses.findLast((r) => r.insurer?.display)?.insurer?.display;
}

function getResponseMessage(response: ClaimResponse | undefined): string | undefined {
  return response?.disposition ?? response?.processNote?.[0]?.text ?? response?.error?.[0]?.code?.text;
}

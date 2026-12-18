// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  ActionIcon,
  Button,
  Divider,
  Flex,
  Group,
  Menu,
  Modal,
  Stack,
  Tabs,
  Text,
  Title,
  Tooltip,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { formatDate, formatHumanName } from '@medplum/core';
import type { Encounter, Patient, Practitioner, Reference } from '@medplum/fhirtypes';
import { IconChevronRight, IconLock, IconLockOpen, IconShieldCheck, IconX } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useRef, useState } from 'react';
import { useStuck } from '../../hooks/useStuck';
import { ChartNoteStatus } from '../../types/encounter';
import pillTabs from '../billing/PillTabs.module.css';
import stickyTabs from '../StickyTabs.module.css';
import { TruncatedText } from '../TruncatedText';
import { EncounterCoverageEligibilityModal } from './EncounterCoverageEligibilityModal';
import classes from './EncounterHeader.module.css';
import { SignLockDialog } from './SignLockDialog';

const BREADCRUMB_COLOR = 'var(--mantine-color-gray-7)';

// Matches the Task and message status buttons.
const STATUS_BUTTON_STYLES = { root: { paddingInline: 'var(--mantine-spacing-sm)', fontWeight: 500 } };

/**
 * The visit's title and date, shown above the first tab's cards.
 * @param props - The component props.
 * @param props.encounter - The visit.
 * @param props.practitioner - Its practitioner.
 * @returns The title.
 */
export function EncounterTitle(props: {
  readonly encounter: Encounter;
  readonly practitioner?: Practitioner | undefined;
}): JSX.Element {
  const { encounter, practitioner } = props;
  const practitionerName = practitioner?.name?.[0] ? formatHumanName(practitioner.name[0]) : 'Unknown Provider';
  const formattedDate = formatDate(encounter.period?.start);
  return (
    <Stack gap={2} pb="lg">
      <Title order={4} fw={800}>
        {encounter.type?.[0]?.text || 'Visit'}
      </Title>
      <Text c="gray.7">{formattedDate ? `${formattedDate} · ${practitionerName}` : practitionerName}</Text>
    </Stack>
  );
}

interface EncounterHeaderProps {
  encounter: Encounter;
  chartNoteStatus?: ChartNoteStatus;
  onStatusChange?: (status: Encounter['status']) => void;
  onTabChange?: (tab: string) => void;
  onSign?: (practitioner: Reference<Practitioner>, lock: boolean) => void;
  onSignLock?: (practitioner: Reference<Practitioner>) => void;
  /** Shows a close button, e.g. where the visit opens in a side panel. */
  onClose?: () => void;
}

export const EncounterHeader = (props: EncounterHeaderProps): JSX.Element => {
  const { encounter, chartNoteStatus = ChartNoteStatus.Unsigned, onStatusChange, onTabChange, onSign, onClose } = props;
  const [status, setStatus] = useState<Encounter['status']>(encounter.status);
  const [activeTab, setActiveTab] = useState('notes');
  const barRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // The tabs stick under the bar as the visit scrolls; they get a shadow only while stuck.
  const stuck = useStuck(sentinelRef, barRef, 'bottom');
  const [confirmOpened, { open: openConfirm, close: closeConfirm }] = useDisclosure(false);
  const [signOpened, { open: openSign, close: closeSign }] = useDisclosure(false);
  const [insuranceOpened, { open: openInsurance, close: closeInsurance }] = useDisclosure(false);

  const handleStatusChange = (newStatus: Encounter['status']): void => {
    if (newStatus === 'cancelled') {
      openConfirm();
      return;
    }

    setStatus(newStatus);
    onStatusChange?.(newStatus);
  };

  const confirmStatusChange = (): void => {
    setStatus('cancelled');
    onStatusChange?.('cancelled');
    closeConfirm();
  };

  const onConfirmSign = (practitioner: Reference<Practitioner>, lock: boolean): void => {
    onSign?.(practitioner, lock);
    closeSign();
  };

  const handleTabChange = (tab: string): void => {
    setActiveTab(tab);
    onTabChange?.(tab);
  };

  const handleSign = (): void => {
    if (chartNoteStatus === ChartNoteStatus.SignedAndLocked) {
      return;
    }
    openSign();
  };

  const handleCheckEligibility = (): void => {
    openInsurance();
  };

  const patientSubject = encounter.subject as Reference<Patient> | undefined;

  const visitName = encounter.type?.[0]?.text || 'Visit';

  const renderMenuItems = (): JSX.Element | null => {
    if (status === 'planned') {
      return (
        <>
          <Menu.Item onClick={() => handleStatusChange('arrived')}>Arrived</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('in-progress')}>In Progress</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('finished')}>Finished</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('cancelled')}>Cancelled</Menu.Item>
        </>
      );
    }

    if (status === 'arrived') {
      return (
        <>
          <Menu.Item onClick={() => handleStatusChange('in-progress')}>In Progress</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('finished')}>Finished</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('cancelled')}>Cancelled</Menu.Item>
        </>
      );
    }

    if (status === 'in-progress') {
      return (
        <>
          <Menu.Item onClick={() => handleStatusChange('finished')}>Finished</Menu.Item>
          <Menu.Item onClick={() => handleStatusChange('cancelled')}>Cancelled</Menu.Item>
        </>
      );
    }

    return null;
  };

  return (
    <>
      <div ref={barRef} className={classes.bar}>
        <Flex justify="space-between" align="center" gap="md" mih={56} pt="sm" pr="xs" pb="sm" pl={22}>
          <Group gap={4} wrap="nowrap" miw={0}>
            <Text
              fz={14}
              lh="22px"
              fw={450}
              c="light-dark(var(--mantine-color-gray-9), var(--mantine-color-white))"
              style={{ flexShrink: 0 }}
            >
              Visit
            </Text>
            <IconChevronRight size={14} color={BREADCRUMB_COLOR} style={{ flexShrink: 0 }} aria-hidden />
            <TruncatedText
              fz={14}
              lh="22px"
              fw={450}
              c="light-dark(var(--mantine-color-gray-9), var(--mantine-color-white))"
            >
              {visitName}
            </TruncatedText>
          </Group>
          <Group gap={8} wrap="nowrap">
            {status === 'cancelled' || status === 'finished' ? (
              <Button
                component="div"
                variant="light"
                color={getStatusColor(status)}
                radius="xl"
                size="sm"
                h={32}
                styles={STATUS_BUTTON_STYLES}
              >
                {getStatusDisplay(status)}
              </Button>
            ) : (
              <Menu position="bottom-end" shadow="md">
                <Menu.Target>
                  <Button
                    variant="light"
                    color={getStatusColor(status)}
                    radius="xl"
                    size="sm"
                    h={32}
                    styles={STATUS_BUTTON_STYLES}
                  >
                    {getStatusDisplay(status)}
                  </Button>
                </Menu.Target>

                <Menu.Dropdown>
                  <Menu.Label>Status</Menu.Label>
                  {renderMenuItems()}
                </Menu.Dropdown>
              </Menu>
            )}
            <Tooltip label="Insurance Eligibility" position="bottom" openDelay={500}>
              <ActionIcon
                variant="transparent"
                radius="xl"
                size={32}
                className="outline-icon-button"
                aria-label="Insurance Eligibility"
                onClick={handleCheckEligibility}
              >
                <IconShieldCheck size={16} />
              </ActionIcon>
            </Tooltip>
            {status === 'finished' && chartNoteStatus === ChartNoteStatus.Unsigned && (
              <Tooltip label="Sign & Lock" position="bottom" openDelay={500}>
                <ActionIcon
                  radius="xl"
                  variant="transparent"
                  size={32}
                  className="outline-icon-button"
                  aria-label="Sign"
                  onClick={handleSign}
                >
                  <IconLock size={16} />
                </ActionIcon>
              </Tooltip>
            )}
            {status === 'finished' && chartNoteStatus === ChartNoteStatus.Signed && (
              <Tooltip label="Sign and lock" position="bottom" openDelay={500}>
                <ActionIcon
                  radius="xl"
                  variant="transparent"
                  size={32}
                  className="outline-icon-button"
                  aria-label="Sign and lock"
                  onClick={handleSign}
                >
                  <IconLockOpen size={16} />
                </ActionIcon>
              </Tooltip>
            )}
            {status === 'finished' && chartNoteStatus === ChartNoteStatus.SignedAndLocked && (
              <Tooltip label="Signed and locked" position="bottom" openDelay={500}>
                <ActionIcon
                  radius="xl"
                  variant="filled"
                  color="blue"
                  size={32}
                  aria-label="Signed and locked"
                  onClick={handleSign}
                >
                  <IconLock size={16} />
                </ActionIcon>
              </Tooltip>
            )}
            {onClose && (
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
            )}
          </Group>
        </Flex>
        <Divider mx="xs" />
      </div>

      {/* Marks where the tabs start; once it scrolls under the bar, the tabs are stuck and get a shadow. */}
      <div ref={sentinelRef} />
      <div className={`${stickyTabs.root} ${classes.tabs}`} data-stuck={stuck || undefined}>
        <Tabs
          value={activeTab}
          onChange={(value) => value && handleTabChange(value)}
          variant="unstyled"
          className={pillTabs.root}
        >
          <Tabs.List>
            <Tabs.Tab value="notes">Notes & Tasks</Tabs.Tab>
            <Tabs.Tab value="billing">Billing & Details</Tabs.Tab>
          </Tabs.List>
        </Tabs>
      </div>

      <Modal opened={confirmOpened} onClose={closeConfirm}>
        <Text size="lg" fw={500}>
          Are you sure you want to cancel this encounter?
        </Text>
        <Text size="sm" c="dimmed" mt="xs">
          This action cannot be undone.
        </Text>
        <Group justify="flex-end" mt="xl" gap="xs">
          <Button onClick={closeConfirm} color="red" variant="outline">
            No, keep it
          </Button>
          <Button onClick={confirmStatusChange} color="red">
            Yes, cancel it
          </Button>
        </Group>
      </Modal>

      <Modal opened={signOpened} onClose={closeSign} title="Signing As">
        <SignLockDialog onSign={onConfirmSign} />
      </Modal>

      {patientSubject && (
        <EncounterCoverageEligibilityModal patient={patientSubject} opened={insuranceOpened} onClose={closeInsurance} />
      )}
    </>
  );
};

const getStatusColor = (status: Encounter['status']): string => {
  if (status === 'finished') {
    return 'green';
  }
  if (status === 'cancelled') {
    return 'red';
  }
  if (status === 'arrived' || status === 'in-progress' || status === 'planned') {
    return 'blue';
  }
  return 'gray';
};

const getStatusDisplay = (status: Encounter['status']): string => {
  return status
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
};

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Checkbox, Group, Select, Stack, Text } from '@mantine/core';
import { showNotification } from '@mantine/notifications';
import type { MedplumClient, WithId } from '@medplum/core';
import { badRequest, createReference, formatDate, formatMoney, OperationOutcomeError } from '@medplum/core';
import type { Claim, ClaimItem, Coverage } from '@medplum/fhirtypes';
import { Modal, useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import { getCoveragePickerLabel } from '../../utils/coverage';
import { showErrorNotification } from '../../utils/notifications';
import classes from '../encounter/NewVisitClaimModal.module.css';
import { getLineCharge, splitClaim } from './claimEditing';
import { findPatientCoverages } from './visitClaim';

export interface SplitClaimModalProps {
  /** The open claim to split; the modal is open while there is one. */
  readonly claim?: WithId<Claim>;
  readonly onClose: () => void;
  /** Called with the new claim, once the lines have moved onto it. */
  readonly onSplit: (created: WithId<Claim>) => void;
  /** The patient's coverages, when the caller already has them; otherwise they're loaded here. */
  readonly coverages?: WithId<Coverage>[];
}

/**
 * Moves some of an open claim's service lines onto a new claim, as the claim has them, edits and all. Pick the lines,
 * the diagnoses the new claim bills and its insurance; at least one line stays behind.
 * @param props - The SplitClaimModal React props.
 * @returns The modal, or nothing while there's no claim to split.
 */
export function SplitClaimModal(props: SplitClaimModalProps): JSX.Element | null {
  const { claim, onClose, onSplit } = props;
  const medplum = useMedplum();
  const [loadedCoverages, setLoadedCoverages] = useState<WithId<Coverage>[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [diagnosisSequences, setDiagnosisSequences] = useState<string[]>([]);
  const [coverageId, setCoverageId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const coverages = props.coverages ?? loadedCoverages ?? [];

  useEffect(() => {
    setSelected([]);
    setDiagnosisSequences([]);
    setCoverageId(claim?.insurance?.[0]?.coverage.reference?.split('/')[1] ?? null);
    if (!claim || props.coverages) {
      return undefined;
    }
    let active = true;
    medplum
      .readReference(claim.patient)
      .then((patient) => findPatientCoverages(medplum, patient))
      .then((found) => active && setLoadedCoverages(found))
      .catch(showErrorNotification);
    return () => {
      active = false;
    };
  }, [medplum, claim, props.coverages]);

  if (!claim) {
    return null;
  }

  const lines = claim.item ?? [];
  const diagnoses = claim.diagnosis ?? [];
  const picked = lines.filter((l) => selected.includes(String(l.sequence)));
  const takesAll = picked.length > 0 && picked.length === lines.length;
  const unpointed = picked.filter((l) => !l.diagnosisSequence?.length);
  const total = picked.reduce((sum, l) => sum + getLineCharge(l), 0);

  // Picking a line checks the diagnoses it points to; unpicking leaves them, as they may still be wanted.
  const changeSelected = (next: string[]): void => {
    const added = lines.filter((l) => next.includes(String(l.sequence)) && !selected.includes(String(l.sequence)));
    setSelected(next);
    setDiagnosisSequences((prev) => [
      ...new Set([...prev, ...added.flatMap((l) => (l.diagnosisSequence ?? []).map(String))]),
    ]);
  };

  const split = async (): Promise<void> => {
    setSaving(true);
    try {
      const coverage = coverages.find((c) => c.id === coverageId);
      const result = splitClaim(
        claim,
        picked.map((l) => l.sequence),
        diagnosisSequences.map(Number),
        coverage ? createReference(coverage) : claim.insurance?.[0]?.coverage
      );
      const created = await saveSplitClaim(medplum, result.kept, result.split);
      showNotification({
        color: 'green',
        title: 'Claim split',
        message: `${picked.length} ${picked.length === 1 ? 'line' : 'lines'} · ${formatMoney(created.total ?? { value: 0 })} on a new claim`,
      });
      onSplit(created);
    } catch (err) {
      showErrorNotification(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      opened
      onClose={onClose}
      title="Split Claim"
      actions={
        <Button disabled={!picked.length || takesAll} loading={saving} onClick={split}>
          {picked.length ? `Create New Claim · ${formatMoney({ value: total, currency: 'USD' })}` : 'Create New Claim'}
        </Button>
      }
    >
      <Stack gap="lg">
        <Checkbox.Group
          label="Service Lines"
          description="The claim's service lines to move to the new claim"
          withAsterisk
          value={selected}
          onChange={changeSelected}
        >
          <Stack gap="xs" mt="xs">
            {lines.map((line) => (
              <ServiceLineOption key={line.sequence} line={line} />
            ))}
          </Stack>
        </Checkbox.Group>

        {takesAll && (
          <Text size="sm" c="var(--mantine-color-orange-7)" mt={-8}>
            Leave at least one service line on the claim you&apos;re splitting.
          </Text>
        )}

        {unpointed.length > 0 && !takesAll && (
          <Text size="sm" c="var(--mantine-color-orange-7)" mt={-8}>
            {unpointed.map((l) => l.productOrService?.coding?.[0]?.code).join(', ')}{' '}
            {unpointed.length === 1 ? 'has' : 'have'} no diagnosis pointers. Check the diagnoses to bill below.
          </Text>
        )}

        <Checkbox.Group
          label="Diagnoses"
          description="The claim's diagnoses to bill on the new claim. Those the picked lines point to are checked."
          value={diagnosisSequences}
          onChange={setDiagnosisSequences}
        >
          <Stack gap={6} mt="xs">
            {diagnoses.length === 0 && (
              <Text size="sm" c="dimmed">
                This claim has no diagnoses.
              </Text>
            )}
            {diagnoses.map((d) => {
              const coding = d.diagnosisCodeableConcept?.coding?.[0];
              return (
                <Checkbox
                  key={d.sequence}
                  value={String(d.sequence)}
                  label={
                    <Text size="sm" span>
                      <Text span fw={600} size="sm">
                        {coding?.code}
                      </Text>
                      {coding?.display ? ` ${coding.display}` : ''}
                    </Text>
                  }
                />
              );
            })}
          </Stack>
        </Checkbox.Group>

        <Select
          label="Insurance"
          description="The coverage to bill"
          placeholder="Select coverage"
          data={coverages.map((c) => ({ value: c.id, label: getCoveragePickerLabel(c) }))}
          value={coverageId}
          onChange={setCoverageId}
          allowDeselect={false}
          comboboxProps={{ withinPortal: true }}
        />

        <Text size="xs" c="dimmed">
          {`The picked lines move off Claim${claim.created ? ` · ${formatDate(claim.created)}` : ''} onto a new claim as they are, with the same practitioner, billing organization and facility.`}
        </Text>
      </Stack>
    </Modal>
  );
}

function ServiceLineOption(props: { readonly line: ClaimItem }): JSX.Element {
  const { line } = props;
  const coding = line.productOrService?.coding?.[0];
  const units = line.quantity?.value ?? 1;
  const modifiers = (line.modifier ?? []).map((m) => m.coding?.[0]?.code).filter(Boolean);
  const pointers = (line.diagnosisSequence ?? []).map((s) => String.fromCodePoint(64 + s));
  return (
    <Checkbox.Card value={String(line.sequence)} radius="md" className={classes.card}>
      <Group wrap="nowrap" align="flex-start" gap="sm">
        <Checkbox.Indicator mt={2} />
        <Stack gap={2} miw={0} style={{ flex: 1 }}>
          <Group gap={6} wrap="nowrap">
            <Text size="sm" c="dimmed" w="1.25rem" style={{ flex: 'none' }}>
              {line.sequence}
            </Text>
            <Text size="sm" fw={600} style={{ flex: 'none' }}>
              {coding?.code}
            </Text>
            <Text size="sm" truncate>
              {coding?.display ?? line.productOrService?.text}
            </Text>
          </Group>
          <Text size="xs" c="dimmed" pl="calc(1.25rem + 6px)">
            {[
              `${units} ${units === 1 ? 'unit' : 'units'}`,
              modifiers.length ? `Mod ${modifiers.join(', ')}` : undefined,
              pointers.length ? `Dx ${pointers.join(', ')}` : 'No diagnosis pointers',
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </Stack>
        <Text size="sm" fw={500} style={{ flex: 'none' }}>
          {formatMoney({ value: getLineCharge(line), currency: 'USD' })}
        </Text>
      </Group>
    </Checkbox.Card>
  );
}

/**
 * Creates the new claim and takes its lines off the original in one transaction, so a failure can't leave the same
 * lines open on both claims.
 * @param medplum - The Medplum client.
 * @param kept - The original claim, without the lines that move.
 * @param split - The new claim, with the lines that move.
 * @returns The created claim.
 */
async function saveSplitClaim(medplum: MedplumClient, kept: Claim, split: Claim): Promise<WithId<Claim>> {
  const response = await medplum.executeBatch({
    resourceType: 'Bundle',
    type: 'transaction',
    entry: [
      { resource: split, request: { method: 'POST', url: 'Claim' } },
      {
        resource: kept,
        request: {
          method: 'PUT',
          url: `Claim/${kept.id}`,
          ifMatch: kept.meta?.versionId ? `W/"${kept.meta.versionId}"` : undefined,
        },
      },
    ],
  });
  const created = response.entry?.[0]?.resource as WithId<Claim> | undefined;
  const updated = response.entry?.[1]?.resource as WithId<Claim> | undefined;
  if (!created || !updated) {
    throw new OperationOutcomeError(badRequest('The claim was not split'));
  }
  medplum.notifyResourceModified({ resourceType: 'Claim', operation: 'create', id: created.id, resource: created });
  medplum.notifyResourceModified({ resourceType: 'Claim', operation: 'update', id: updated.id, resource: updated });
  return created;
}

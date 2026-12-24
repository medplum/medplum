// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Group, Modal, NumberInput, Stack, Text, Textarea, TextInput } from '@mantine/core';
import type { WithId } from '@medplum/core';
import { formatMoney } from '@medplum/core';
import type { Claim, Invoice } from '@medplum/fhirtypes';
import { ResourceName, useMedplum } from '@medplum/react';
import type { JSX } from 'react';
import { useState } from 'react';
import { showErrorNotification, showSuccessNotification } from '../../utils/notifications';
import { buildPatientInvoice, getDefaultDueDate } from './claimInvoices';

export interface InvoiceTarget {
  readonly claim: WithId<Claim>;
  /** What the patient owes on it. */
  readonly amount: number;
}

export interface CreateInvoiceModalProps {
  /** The claims to invoice; the modal is closed when empty. */
  readonly targets: readonly InvoiceTarget[];
  readonly onClose: () => void;
  readonly onCreated: (invoices: WithId<Invoice>[]) => void;
}

/**
 * Creates invoices for patients' balances on claims, one per claim. With one claim the amount can be changed; with
 * several, each patient is invoiced what they owe on theirs. Every invoice gets the same due date and note.
 * @param props - The CreateInvoiceModal React props.
 * @returns The modal.
 */
export function CreateInvoiceModal(props: CreateInvoiceModalProps): JSX.Element {
  const { targets, onClose } = props;
  return (
    <Modal
      opened={targets.length > 0}
      onClose={onClose}
      title={targets.length > 1 ? `Create ${targets.length} Invoices` : 'Create Invoice'}
      centered
    >
      {targets.length > 0 && <InvoiceForm {...props} />}
    </Modal>
  );
}

function InvoiceForm(props: CreateInvoiceModalProps): JSX.Element {
  const { targets, onCreated } = props;
  const medplum = useMedplum();
  const single = targets.length === 1 ? targets[0] : undefined;
  const [amount, setAmount] = useState<number | string>(single?.amount ?? 0);
  const [dueDate, setDueDate] = useState(getDefaultDueDate());
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const total = targets.reduce((sum, t) => sum + t.amount, 0);
  const singleAmount = typeof amount === 'number' ? amount : Number.parseFloat(amount);
  const valid = !!dueDate && (!single || singleAmount > 0);

  const create = async (): Promise<void> => {
    setSaving(true);
    const created: WithId<Invoice>[] = [];
    try {
      for (const target of targets) {
        const value = single ? singleAmount : target.amount;
        created.push(await medplum.createResource(buildPatientInvoice(target.claim, value, { dueDate, note })));
      }
      showSuccessNotification({
        title: 'Done',
        message: created.length > 1 ? `${created.length} invoices created` : 'Invoice created',
      });
      onCreated(created);
    } catch (err) {
      showErrorNotification(err);
      // Report the invoices already made, so a retry doesn't bill those claims twice.
      if (created.length > 0) {
        onCreated(created);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        create().catch(showErrorNotification);
      }}
    >
      <Stack gap="md">
        {single ? (
          <>
            <Text size="sm">
              Bill <ResourceName value={single.claim.patient} inherit /> for their share of this claim after the payer's
              adjudication.
            </Text>
            <NumberInput
              label="Amount"
              required
              min={0.01}
              decimalScale={2}
              fixedDecimalScale
              prefix="$"
              thousandSeparator=","
              value={amount}
              onChange={setAmount}
            />
          </>
        ) : (
          <Text size="sm">
            Bill each patient for their share of their claim, {formatMoney({ value: total, currency: 'USD' })} in all.
          </Text>
        )}
        <TextInput
          type="date"
          label="Due date"
          required
          value={dueDate}
          onChange={(e) => setDueDate(e.currentTarget.value)}
        />
        <Textarea
          label="Note to patient"
          autosize
          minRows={2}
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
        <Group justify="flex-end">
          <Button type="submit" loading={saving} disabled={!valid}>
            {targets.length > 1 ? `Create ${targets.length} Invoices` : 'Create Invoice'}
          </Button>
        </Group>
      </Stack>
    </form>
  );
}

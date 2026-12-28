// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Stack, TextInput } from '@mantine/core';
import { createReference, isEmpty } from '@medplum/core';
import type { Goal, Patient } from '@medplum/fhirtypes';
import { IconTrash } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import { CodeInput } from '../CodeInput/CodeInput';
import { SubmitButton } from '../Form/SubmitButton';
import { Modal } from '../Modal/Modal';
import { SummaryDateInput } from './SummaryDateInput';

export interface GoalDialogProps {
  readonly patient: Patient;
  readonly goal?: Goal;
  readonly opened: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (goal: Goal) => void;
  /** When editing an existing goal, called to delete it. */
  readonly onDelete?: () => void;
}

const GOAL_STATUS_VALUESET = 'http://hl7.org/fhir/ValueSet/goal-status';

function updateTargetDate(targets: Goal['target'], dueDate: string | undefined): Goal['target'] {
  const [first, ...others] = targets ?? [];
  if (dueDate === first?.dueDate) {
    return targets;
  }
  const updated = { ...first };
  if (dueDate) {
    updated.dueDate = dueDate;
  } else {
    delete updated.dueDate;
  }
  if (!isEmpty(updated)) {
    others.unshift(updated);
  }
  return others.length ? others : undefined;
}

export function GoalDialog(props: GoalDialogProps): JSX.Element {
  const { patient, goal, opened, onClose, onSubmit, onDelete } = props;
  const [lifecycleStatus, setLifecycleStatus] = useState<Goal['lifecycleStatus']>(goal?.lifecycleStatus ?? 'active');
  const [description, setDescription] = useState(goal?.description?.text);

  const handleSubmit = useCallback(
    (formData: Record<string, string>) => {
      onSubmit({
        ...goal,
        resourceType: 'Goal',
        lifecycleStatus: lifecycleStatus ?? 'active',
        description: goal && description === goal.description?.text ? goal.description : { text: description },
        subject: goal?.subject ?? createReference(patient),
        startDate: formData.startDate || undefined,
        target: updateTargetDate(goal?.target, formData.dueDate || undefined),
      });
    },
    [patient, goal, lifecycleStatus, description, onSubmit]
  );

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={goal ? 'Edit Goal' : 'Add Goal'}
      size="md"
      onSubmit={handleSubmit}
      actions={
        <>
          <SubmitButton>Save</SubmitButton>
          {goal?.id && onDelete && (
            <Button variant="light" color="red" leftSection={<IconTrash size={16} />} onClick={onDelete}>
              Delete
            </Button>
          )}
        </>
      }
    >
      <Stack gap="md">
        <TextInput
          name="description"
          label="Goal"
          data-autofocus={true}
          required={!goal?.description?.coding?.length || !!goal.description.text}
          defaultValue={goal?.description?.text}
          onChange={(event) => setDescription(event.currentTarget.value || undefined)}
        />
        <CodeInput
          name="lifecycleStatus"
          label="Status"
          binding={GOAL_STATUS_VALUESET}
          maxValues={1}
          defaultValue={goal?.lifecycleStatus ?? 'active'}
          onChange={(value) => setLifecycleStatus((value as Goal['lifecycleStatus']) ?? undefined)}
        />
        <SummaryDateInput
          type="date"
          name="startDate"
          label="Start Date"
          defaultValue={goal?.startDate}
          disabled={!!goal?.startCodeableConcept}
        />
        <SummaryDateInput
          type="date"
          name="dueDate"
          label="Target Date"
          defaultValue={goal?.target?.[0]?.dueDate}
          disabled={!!goal?.target?.[0]?.dueDuration}
        />
      </Stack>
    </Modal>
  );
}

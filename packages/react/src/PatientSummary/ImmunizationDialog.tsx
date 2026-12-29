// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Radio, Stack } from '@mantine/core';
import { createReference } from '@medplum/core';
import type { Encounter, Immunization, Patient } from '@medplum/fhirtypes';
import { IconTrash } from '@tabler/icons-react';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import { CodeableConceptInput } from '../CodeableConceptInput/CodeableConceptInput';
import { SubmitButton } from '../Form/SubmitButton';
import { Modal } from '../Modal/Modal';
import { formatStatusLabel } from './PatientSummary.utils';
import { SummaryDateInput } from './SummaryDateInput';

export interface ImmunizationDialogProps {
  readonly patient: Patient;
  readonly encounter?: Encounter;
  readonly immunization?: Immunization;
  readonly opened: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (immunization: Immunization) => void;
  /** When editing an existing immunization, called to delete it. */
  readonly onDelete?: () => void;
}

const statusValues: Immunization['status'][] = ['completed', 'not-done'];

export function ImmunizationDialog(props: ImmunizationDialogProps): JSX.Element {
  const { patient, encounter, immunization, opened, onClose, onSubmit, onDelete } = props;
  const [vaccineCode, setVaccineCode] = useState(immunization?.vaccineCode);
  const [occurrenceDateTime, setOccurrenceDateTime] = useState(immunization?.occurrenceDateTime);

  const handleSubmit = useCallback(
    (formData: Record<string, string>) => {
      const base: Immunization = immunization ?? {
        resourceType: 'Immunization',
        status: 'completed',
        vaccineCode: { text: '' },
        patient: createReference(patient),
        encounter: encounter && createReference(encounter),
      };
      onSubmit({
        ...base,
        status: (formData.status as Immunization['status']) ?? base.status,
        vaccineCode: vaccineCode ?? base.vaccineCode,
        occurrenceDateTime: immunization?.occurrenceString ? undefined : occurrenceDateTime || undefined,
      });
    },
    [patient, encounter, immunization, vaccineCode, occurrenceDateTime, onSubmit]
  );

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={immunization ? 'Edit Immunization' : 'Add Immunization'}
      size="md"
      onSubmit={handleSubmit}
      actions={
        <>
          <SubmitButton>Save</SubmitButton>
          {immunization?.id && onDelete && (
            <Button variant="light" color="red" leftSection={<IconTrash size={16} />} onClick={onDelete}>
              Delete
            </Button>
          )}
        </>
      }
    >
      <Stack gap="md">
        <CodeableConceptInput
          name="vaccineCode"
          label="Vaccine"
          path="Immunization.vaccineCode"
          data-autofocus={true}
          binding="http://hl7.org/fhir/ValueSet/vaccine-code"
          maxValues={1}
          defaultValue={immunization?.vaccineCode}
          onChange={(value) => setVaccineCode(value)}
          outcome={undefined}
        />
        <SummaryDateInput
          type="dateTime"
          name="occurrenceDateTime"
          label="Date Given"
          defaultValue={immunization?.occurrenceDateTime}
          onChange={setOccurrenceDateTime}
          disabled={!!immunization?.occurrenceString}
          required={!immunization || !!immunization.occurrenceDateTime}
        />
        <Radio.Group name="status" label="Status" required defaultValue={immunization?.status ?? 'completed'}>
          {statusValues.map((sv) => (
            <Radio key={sv} value={sv} label={formatStatusLabel(sv)} my="xs" required />
          ))}
        </Radio.Group>
      </Stack>
    </Modal>
  );
}

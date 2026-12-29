// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, Stack } from '@mantine/core';
import { HTTP_HL7_ORG, HTTP_TERMINOLOGY_HL7_ORG, addProfileToResource, createReference } from '@medplum/core';
import type { Condition, Encounter, Patient } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import { CodeableConceptInput } from '../CodeableConceptInput/CodeableConceptInput';
import { Form } from '../Form/Form';
import { SubmitButton } from '../Form/SubmitButton';
import { SummaryDateInput } from './SummaryDateInput';

export interface ConditionDialogProps {
  readonly patient: Patient;
  readonly encounter?: Encounter;
  readonly condition?: Condition;
  readonly onSubmit: (condition: Condition) => void;
}

export function ConditionDialog(props: ConditionDialogProps): JSX.Element {
  const { patient, encounter, condition, onSubmit } = props;
  const [code, setCode] = useState(condition?.code);
  const [clinicalStatus, setClinicalStatus] = useState(condition?.clinicalStatus);
  const [onsetDateTime, setOnsetDateTime] = useState(condition?.onsetDateTime);

  const handleSubmit = useCallback(() => {
    const base =
      condition ??
      addProfileToResource<Condition>(
        {
          resourceType: 'Condition',
          category: [
            {
              coding: [
                {
                  system: HTTP_TERMINOLOGY_HL7_ORG + '/CodeSystem/condition-category',
                  code: 'problem-list-item',
                  display: 'Problem List Item',
                },
              ],
              text: 'Problem List Item',
            },
          ],
          subject: createReference(patient),
          encounter: encounter && createReference(encounter),
        },
        HTTP_HL7_ORG + '/fhir/us/core/StructureDefinition/us-core-condition-problems-health-concerns'
      );
    onSubmit({ ...base, code, clinicalStatus, onsetDateTime: onsetDateTime || undefined });
  }, [patient, encounter, condition, code, clinicalStatus, onsetDateTime, onSubmit]);

  return (
    <Form key={condition?.id} onSubmit={handleSubmit}>
      <Stack>
        <CodeableConceptInput
          name="code"
          label="Problem"
          path="Condition.code"
          data-autofocus={true}
          binding={HTTP_HL7_ORG + '/fhir/us/core/ValueSet/us-core-condition-code'}
          defaultValue={condition?.code}
          onChange={(code) => setCode(code)}
          outcome={undefined}
        />
        <CodeableConceptInput
          name="clinicalStatus"
          label="Status"
          path="Condition.clinicalStatus"
          binding={HTTP_HL7_ORG + '/fhir/ValueSet/condition-clinical'}
          defaultValue={condition?.clinicalStatus}
          onChange={(clinicalStatus) => setClinicalStatus(clinicalStatus)}
          outcome={undefined}
        />
        <SummaryDateInput
          type="dateTime"
          name="onsetDateTime"
          label="Dx Date"
          defaultValue={condition?.onsetDateTime}
          onChange={setOnsetDateTime}
          disabled={
            !!(condition?.onsetAge || condition?.onsetPeriod || condition?.onsetRange || condition?.onsetString)
          }
          required={!condition || !!condition.onsetDateTime}
        />
        <Group justify="flex-end" gap={4} mt="md">
          <SubmitButton>Save</SubmitButton>
        </Group>
      </Stack>
    </Form>
  );
}

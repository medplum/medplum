// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Group, Stack, TextInput } from '@mantine/core';
import { HTTP_HL7_ORG, addProfileToResource, createReference, isEmpty } from '@medplum/core';
import type { AllergyIntolerance, Encounter, Patient } from '@medplum/fhirtypes';
import type { JSX } from 'react';
import { useCallback, useState } from 'react';
import { CodeableConceptInput } from '../CodeableConceptInput/CodeableConceptInput';
import { Form } from '../Form/Form';
import { SubmitButton } from '../Form/SubmitButton';
import { SummaryDateInput } from './SummaryDateInput';

export interface AllergyDialogProps {
  readonly patient: Patient;
  readonly encounter?: Encounter;
  readonly allergy?: AllergyIntolerance;
  readonly onSubmit: (allergy: AllergyIntolerance) => void;
}

const HTTP = 'http://';

const PATIENT_ALLERGY_PROFILE = HTTP_HL7_ORG + '/fhir/us/core/StructureDefinition/us-core-allergyintolerance';

function updateReaction(
  reactions: AllergyIntolerance['reaction'],
  text: string | undefined
): AllergyIntolerance['reaction'] {
  const [first, ...others] = reactions ?? [];
  const [original, ...manifestation] = first?.manifestation ?? [];
  if (text === original?.text) {
    return reactions;
  }

  const { text: _text, ...details } = original ?? {};
  if (text || !isEmpty(details)) {
    manifestation.unshift({ ...details, text });
  }
  // A reaction needs at least one manifestation, even when the visible text was cleared.
  if (manifestation.length) {
    others.unshift({ ...first, manifestation });
  }
  return others.length ? others : undefined;
}

export function AllergyDialog(props: AllergyDialogProps): JSX.Element {
  const { patient, encounter, allergy, onSubmit } = props;
  const [code, setCode] = useState(allergy?.code);
  const [clinicalStatus, setClinicalStatus] = useState(allergy?.clinicalStatus);
  const [onsetDateTime, setOnsetDateTime] = useState(allergy?.onsetDateTime);
  const firstReaction = allergy?.reaction?.[0];
  const firstManifestation = firstReaction?.manifestation?.[0];
  const [reactionText, setReactionText] = useState(firstManifestation?.text);
  // Clearing the only manifestation would discard hidden reaction details such as severity or notes.
  const requireReactionText =
    !!firstManifestation?.text &&
    !firstManifestation.coding?.length &&
    firstReaction?.manifestation?.length === 1 &&
    Object.keys(firstReaction).some((key) => key !== 'manifestation');

  const handleSubmit = useCallback(() => {
    const base =
      allergy ??
      addProfileToResource<AllergyIntolerance>(
        {
          resourceType: 'AllergyIntolerance',
          patient: createReference(patient),
          encounter: encounter && createReference(encounter),
        },
        PATIENT_ALLERGY_PROFILE
      );
    onSubmit({
      ...base,
      code,
      clinicalStatus,
      onsetDateTime: onsetDateTime || undefined,
      reaction: updateReaction(base.reaction, reactionText),
    });
  }, [patient, encounter, allergy, code, clinicalStatus, onsetDateTime, reactionText, onSubmit]);

  return (
    <Form key={allergy?.id} onSubmit={handleSubmit}>
      <Stack>
        <CodeableConceptInput
          name="allergy"
          label="Code"
          path="AllergyIntolerance.code"
          data-autofocus={true}
          binding={HTTP + 'cts.nlm.nih.gov/fhir/ValueSet/2.16.840.1.113762.1.4.1186.8'}
          maxValues={1}
          defaultValue={allergy?.code}
          onChange={(code) => setCode(code)}
          outcome={undefined}
        />
        <TextInput
          name="reaction"
          label="Reaction"
          defaultValue={firstManifestation?.text}
          required={requireReactionText}
          onChange={(event) => setReactionText(event.currentTarget.value || undefined)}
        />
        <CodeableConceptInput
          name="clinicalStatus"
          label="Clinical Status"
          path="AllergyIntolerance.clinicalStatus"
          binding={HTTP_HL7_ORG + '/fhir/ValueSet/allergyintolerance-clinical'}
          maxValues={1}
          defaultValue={allergy?.clinicalStatus}
          onChange={(clinicalStatus) => setClinicalStatus(clinicalStatus)}
          outcome={undefined}
        />
        <SummaryDateInput
          type="dateTime"
          name="onsetDateTime"
          label="Onset"
          defaultValue={allergy?.onsetDateTime}
          onChange={setOnsetDateTime}
          disabled={!!(allergy?.onsetAge || allergy?.onsetPeriod || allergy?.onsetRange || allergy?.onsetString)}
        />
        <Group justify="flex-end" gap={4} mt="md">
          <SubmitButton>Save</SubmitButton>
        </Group>
      </Stack>
    </Form>
  );
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Patient } from '@medplum/fhirtypes';
import { useResource } from '@medplum/react';
import { useParams } from 'react-router';

type Options = {
  ignoreMissingPatientId?: boolean;
};

export function usePatient(options?: Options): ReturnType<typeof useResource<Patient>> {
  const { patientId } = useParams();
  if (!patientId && !options?.ignoreMissingPatientId) {
    throw new Error('Patient ID not found');
  }
  return useResource<Patient>(patientId ? { reference: `Patient/${patientId}` } : undefined);
}

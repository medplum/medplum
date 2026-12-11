// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { SchedulingRequirement, WithId } from '@medplum/core';
import {
  deepEquals,
  getExtension,
  getExtensionValue,
  REQUIRES_DIAGNOSIS_CODE,
  REQUIRES_MEDICAL_NECESSITY_CODE,
  REQUIRES_PROCEDURE_CODE,
  SchedulingMedicalNecessityURI,
  ServiceTypeReferenceURI,
} from '@medplum/core';
import type { Appointment } from '@medplum/fhirtypes';
import type { BookingRequirementValues } from '../../AppointmentFinder/AppointmentFinder.requirements';
import { partitionServiceTypes } from '../../serviceTypes';

/**
 * Reads back what the booking form recorded for the visit type's requirements.
 * @param appointment - The appointment being edited.
 * @returns The procedure codes, diagnosis codes, and medical necessity attestation on file.
 */
export function readRequirementValues(appointment: Appointment): BookingRequirementValues {
  return {
    procedure: partitionServiceTypes(appointment).procedures,
    diagnosis: appointment.reasonCode ?? [],
    medicalNecessity: getExtensionValue(appointment, SchedulingMedicalNecessityURI) === true,
  };
}

/**
 * Whether the fields hold anything other than what the appointment has on file.
 * @param appointment - The appointment being edited.
 * @param values - What the requirement fields hold.
 * @param requirements - What the visit type requires. A value it does not ask for is not weighed.
 * @returns True when saving would change the appointment.
 */
export function isEdited(
  appointment: Appointment,
  values: BookingRequirementValues,
  requirements: ReadonlySet<SchedulingRequirement>
): boolean {
  const saved = readRequirementValues(appointment);
  return (
    (requirements.has(REQUIRES_PROCEDURE_CODE) && !deepEquals(values.procedure, saved.procedure)) ||
    (requirements.has(REQUIRES_DIAGNOSIS_CODE) && !deepEquals(values.diagnosis, saved.diagnosis)) ||
    (requirements.has(REQUIRES_MEDICAL_NECESSITY_CODE) && values.medicalNecessity !== saved.medicalNecessity)
  );
}

/**
 * Carries the fields as edited onto a newer version of the appointment.
 *
 * A field left as it was loaded takes the newer version's value, so saving it doesn't undo a
 * change made elsewhere: notes edited here leave the diagnosis codes someone else changed meanwhile.
 * A field edited here keeps the edit.
 *
 * @param loaded - The appointment as the fields were filled from it.
 * @param latest - The appointment as it is now stored.
 * @param values - What the requirement fields hold.
 * @returns The requirement values to write onto `latest`.
 */
export function rebaseRequirementValues(
  loaded: Appointment,
  latest: Appointment,
  values: BookingRequirementValues
): BookingRequirementValues {
  const before = readRequirementValues(loaded);
  const after = readRequirementValues(latest);
  return {
    procedure: deepEquals(values.procedure, before.procedure) ? after.procedure : values.procedure,
    diagnosis: deepEquals(values.diagnosis, before.diagnosis) ? after.diagnosis : values.diagnosis,
    medicalNecessity:
      values.medicalNecessity === before.medicalNecessity ? after.medicalNecessity : values.medicalNecessity,
  };
}

/**
 * Writes the requirement values onto the appointment.
 *
 * As at booking, a value is recorded only where the visit type asks for it. The visit
 * type's own `serviceType` entries are kept, and only the procedure codes beside them replaced.
 *
 * @param appointment - The appointment being edited.
 * @param values - What the requirement fields hold.
 * @param requirements - What the visit type requires.
 * @returns The appointment to write.
 */
export function buildAppointmentUpdate(
  appointment: WithId<Appointment>,
  values: BookingRequirementValues,
  requirements: ReadonlySet<SchedulingRequirement>
): WithId<Appointment> {
  const updated: WithId<Appointment> = { ...appointment };
  if (requirements.has(REQUIRES_PROCEDURE_CODE)) {
    // Preserve referenced entries even when the UI only uses the first one.
    const referenced = (appointment.serviceType ?? []).filter((concept) =>
      getExtension(concept, ServiceTypeReferenceURI)
    );
    updated.serviceType = [...referenced, ...values.procedure];
  }
  if (requirements.has(REQUIRES_DIAGNOSIS_CODE)) {
    updated.reasonCode = values.diagnosis.length > 0 ? [...values.diagnosis] : undefined;
  }
  if (requirements.has(REQUIRES_MEDICAL_NECESSITY_CODE)) {
    updated.extension = [
      ...(appointment.extension ?? []).filter((extension) => extension.url !== SchedulingMedicalNecessityURI),
      { url: SchedulingMedicalNecessityURI, valueBoolean: values.medicalNecessity },
    ];
  }
  return updated;
}

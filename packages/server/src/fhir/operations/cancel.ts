// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

import { allOk, arrayify, badRequest, OperationOutcomeError, preconditionFailed } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import { parseIfMatchHeader } from '@medplum/fhir-router';
import type { Appointment, CodeableConcept } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { withPaths } from '../../util/withpath';
import { makeOperationDefinition } from './definitions';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';
import { assertAllLoaded } from './utils/scheduling';

const cancelOperation = makeOperationDefinition(
  { scope: 'instance', resource: 'Appointment' },
  {
    name: 'cancel',
    code: 'cancel',
    parameter: [
      { use: 'in', name: 'cancelationReason', type: 'CodeableConcept', min: 0, max: '1' },
      { use: 'in', name: 'comment', type: 'string', min: 0, max: '1' },
      { use: 'in', name: 'remove', type: 'code', min: 0, max: '*' },
      { use: 'out', name: 'return', type: 'Appointment', min: 1, max: '1' },
    ],
  }
);

type CancelParameters = {
  cancelationReason?: CodeableConcept;
  comment?: string;
  remove?: string | string[];
};

// FHIR has no empty strings, so clearing an element takes `remove` rather than a blank value.
const REMOVABLE = ['comment'];

/**
 * Handles HTTP requests for the Appointment $cancel operation.
 *
 * Endpoints:
 *   [fhir base]/Appointment/:id/$cancel
 *
 * @experimental - Scheduling Beta API
 * @param req - The FHIR request.
 * @returns The FHIR response.
 */
export async function appointmentCancelHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  const params = parseInputParameters<CancelParameters>(cancelOperation, req);
  const remove = arrayify(params.remove) ?? [];
  const unremovable = remove.findIndex((element) => !REMOVABLE.includes(element));
  if (unremovable !== -1) {
    throw new OperationOutcomeError(
      badRequest(
        `Cannot remove '${remove[unremovable]}'; remove must be one of ${REMOVABLE.join(', ')}`,
        'Parameters.remove'
      )
    );
  }
  if (params.comment !== undefined && remove.includes('comment')) {
    throw new OperationOutcomeError(
      badRequest('Cannot both set and remove comment', ['Parameters.comment', 'Parameters.remove'])
    );
  }
  const appointmentId = req.params.id;
  const ifMatch = parseIfMatchHeader(req.headers?.['if-match']);

  const updatedAppointment = await ctx.repo.withTransaction(
    async (txRepo) => {
      const appointment = await txRepo.readResource<Appointment>('Appointment', appointmentId);
      if (ifMatch && appointment.meta?.versionId !== ifMatch) {
        throw new OperationOutcomeError(preconditionFailed);
      }
      const slots = await txRepo
        .readReferences(appointment.slot ?? [])
        .then((slots) => withPaths(slots, 'appointment.slot'));
      assertAllLoaded(slots, 'Loading slots failed');

      if (appointment.status !== 'pending' && appointment.status !== 'booked') {
        throw new OperationOutcomeError(badRequest(`Appointment cannot be canceled in '${appointment.status}' status`));
      }

      appointment.status = 'cancelled';
      if (params.cancelationReason) {
        appointment.cancelationReason = params.cancelationReason;
      }
      if (params.comment !== undefined) {
        appointment.comment = params.comment;
      } else if (remove.includes('comment')) {
        delete appointment.comment;
      }

      const updatedAppointment = await txRepo.updateResource(appointment);
      await Promise.all(slots.map((slot) => txRepo.deleteResource('Slot', slot.id)));
      return updatedAppointment;
    },
    {
      resourceTypes: ['Appointment', 'Slot'],
      source: 'appointmentCancelHandler',
      serializable: true,
    }
  );

  return [allOk, buildOutputParameters(cancelOperation, updatedAppointment)];
}

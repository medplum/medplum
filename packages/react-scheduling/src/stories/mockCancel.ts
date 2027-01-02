// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient, MedplumRequestOptions } from '@medplum/core';
import { badRequest, OperationOutcomeError, preconditionFailed, resolveId } from '@medplum/core';
import type { Appointment, CodeableConcept, Parameters } from '@medplum/fhirtypes';

/**
 * Answers `Appointment/[id]/$cancel` against the stored resources.
 *
 * `MockClient` has no scheduling operations, so a story or test that cancels has to
 * stand in for the server. It does what the operation does: refuses an `If-Match` that
 * is not the stored version, refuses a status the operation refuses, sets the appointment to `cancelled`, records the `cancelationReason`
 * and `comment` it was given, clears the comment when told to `remove` it, and deletes
 * every Slot it was holding.
 *
 * @param medplum - The client to patch. Other requests are passed through.
 * @returns A function restoring the client's own `post`.
 */
export function installCancelStub(medplum: MedplumClient): () => void {
  const original = medplum.post.bind(medplum);

  medplum.post = async function stubbedPost<T>(
    url: string | URL,
    body?: unknown,
    contentType?: string,
    options?: MedplumRequestOptions
  ): Promise<T> {
    const asString = url.toString();
    const match = /Appointment\/([^/]+)\/(?:%24|\$)cancel$/.exec(asString);
    if (!match) {
      return original(url, body, contentType, options);
    }
    return cancelAppointment(medplum, match[1], readInputs(body, options)) as Promise<T>;
  } as MedplumClient['post'];

  return () => {
    medplum.post = original;
  };
}

interface CancelInputs {
  readonly cancelationReason?: CodeableConcept;
  readonly comment?: string;
  readonly removeComment: boolean;
  readonly ifMatch: string | null;
}

/**
 * Reads the inputs out of the request, as the operation's input parameters carry them.
 * @param body - What was posted to `$cancel`.
 * @param options - The request options, carrying any `If-Match` header.
 * @returns What the caller sent.
 */
function readInputs(body: unknown, options: MedplumRequestOptions | undefined): CancelInputs {
  const parameters = (body as Parameters | undefined)?.parameter ?? [];
  return {
    cancelationReason: parameters.find((parameter) => parameter.name === 'cancelationReason')?.valueCodeableConcept,
    comment: parameters.find((parameter) => parameter.name === 'comment')?.valueString,
    removeComment: parameters.some((parameter) => parameter.name === 'remove' && parameter.valueCode === 'comment'),
    ifMatch: new Headers(options?.headers).get('If-Match'),
  };
}

async function cancelAppointment(medplum: MedplumClient, id: string, inputs: CancelInputs): Promise<Appointment> {
  const appointment = await medplum.readResource('Appointment', id);
  if (inputs.ifMatch && inputs.ifMatch !== `W/"${appointment.meta?.versionId}"`) {
    throw new OperationOutcomeError(preconditionFailed);
  }
  if (appointment.status !== 'pending' && appointment.status !== 'booked') {
    throw new OperationOutcomeError(badRequest(`Appointment cannot be canceled in '${appointment.status}' status`));
  }

  const cancelled = await medplum.updateResource<Appointment>({
    ...appointment,
    status: 'cancelled',
    cancelationReason: inputs.cancelationReason ?? appointment.cancelationReason,
    comment: inputs.comment ?? (inputs.removeComment ? undefined : appointment.comment),
  });
  for (const slot of appointment.slot ?? []) {
    const slotId = resolveId(slot);
    if (slotId) {
      await medplum.deleteResource('Slot', slotId);
    }
  }
  return cancelled;
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, allOk, badRequest, forbidden, notFound, OperationOutcomeError } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { ClientApplication } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { generateSecret } from '../../oauth/keys';
import { makeOperationDefinition } from './definitions';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';

const operation = makeOperationDefinition(
  { scope: 'instance', resource: 'ClientApplication' },
  {
    name: 'clientapplication-rotate-secret',
    code: 'rotate-secret',
    parameter: [
      { use: 'in', name: 'secret', type: 'string', min: 0, max: '1' },
      { use: 'in', name: 'retiringSecret', type: 'string', min: 0, max: '1' },
      { use: 'out', name: 'return', type: 'ClientApplication', min: 1, max: '1' },
    ],
  }
);

type RotateSecretParameters = {
  secret?: string;
  retiringSecret?: string;
};

/**
 * Handles a request to import codes and their properties into a CodeSystem.
 *
 * Endpoint - ClientApplication resource type
 *   [fhir base]/ClientApplication/:id/$rotate-secret
 *
 * @param req - The FHIR request.
 * @returns The FHIR response.
 */
export async function rotateSecretHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  if (!ctx.repo.isSuperAdmin() && !ctx.repo.isProjectAdmin()) {
    return [forbidden];
  }

  const params = parseInputParameters<RotateSecretParameters>(operation, req);
  if (!params.secret && !params.retiringSecret) {
    return [badRequest('Secret to rotate must be provided')];
  }
  if (params.secret && params.retiringSecret) {
    return [badRequest('Only one secret can be rotated at a time')];
  }

  // Patch using system repo since the secret fields should not generally be user-writeable
  const systemRepo = ctx.systemRepo;
  const clientApp = await systemRepo.withTransaction(
    async (txRepo) => {
      let clientApp = await txRepo.readResource<ClientApplication>('ClientApplication', req.params.id);
      // The system repo is not limited to any Project: ensure the user's repo can read and update this client as well
      if (!ctx.repo.canPerformInteraction(AccessPolicyInteraction.READ, clientApp)) {
        throw new OperationOutcomeError(notFound);
      }
      if (!ctx.repo.canPerformInteraction(AccessPolicyInteraction.UPDATE, clientApp)) {
        throw new OperationOutcomeError(forbidden);
      }
      if (params.secret && params.secret === clientApp.secret) {
        clientApp = await txRepo.updateResource({
          ...clientApp,
          secret: generateSecret(32), // Generate new secret
          retiringSecret: clientApp.secret, // Rotate existing secret to "retiring" slot
        });
      } else if (params.retiringSecret && params.retiringSecret === clientApp.retiringSecret) {
        clientApp = await txRepo.updateResource({
          ...clientApp,
          retiringSecret: undefined, // Remove rotated secret after it's been retired
        });
      } else {
        throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
      }

      return clientApp;
    },
    { resourceTypes: 'ClientApplication', source: 'rotateSecretHandler' }
  );

  // The client was written by the system repo, so apply the caller's access policy before returning it
  return [allOk, buildOutputParameters(operation, ctx.repo.removeHiddenFields(clientApp))];
}

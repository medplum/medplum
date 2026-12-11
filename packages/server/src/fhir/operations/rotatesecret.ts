// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, allOk, badRequest, forbidden, notFound, OperationOutcomeError } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { ClientApplication } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { hasClientSecret, RETIRING_SECRET_LIFETIME_MS } from '../../oauth/clients';
import { generateHashedSecret, verifySecret } from '../../oauth/secrets';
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
 * Handles a request to rotate a client secret.
 *
 * With no input, or with the current secret, generates a new secret and moves the current one to the retiring slot,
 * where it keeps working until `retiringSecretExpires`. With the retiring secret, removes it early. The new secret is
 * stored only as a hash, so the returned client carries it this once.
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
  if (params.secret && params.retiringSecret) {
    return [badRequest('Only one secret can be rotated at a time')];
  }

  // Patch using system repo since the secret fields should not generally be user-writeable
  const systemRepo = ctx.systemRepo;
  let newSecret: string | undefined;
  const clientApp = await systemRepo.withTransaction(
    async (txRepo) => {
      const clientApp = await txRepo.readResource<ClientApplication>('ClientApplication', req.params.id);
      // The system repo is not limited to any Project: ensure the user's repo can read and update this client as well
      if (!ctx.repo.canPerformInteraction(AccessPolicyInteraction.READ, clientApp)) {
        throw new OperationOutcomeError(notFound);
      }
      if (!ctx.repo.canPerformInteraction(AccessPolicyInteraction.UPDATE, clientApp)) {
        throw new OperationOutcomeError(forbidden);
      }

      if (params.retiringSecret) {
        const retiring = { hash: clientApp.retiringSecretHash, plaintext: clientApp.retiringSecret };
        if (!verifySecret(params.retiringSecret, retiring, 'ClientApplication.retiringSecret')) {
          throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
        }
        return txRepo.updateResource({
          ...clientApp,
          retiringSecret: undefined,
          retiringSecretHash: undefined,
          retiringSecretExpires: undefined,
        });
      }

      const current = { hash: clientApp.secretHash, plaintext: clientApp.secret };
      if (params.secret && !verifySecret(params.secret, current, 'ClientApplication.secret')) {
        throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
      }

      const generated = generateHashedSecret(32);
      newSecret = generated.secret;
      return txRepo.updateResource({
        ...clientApp,
        secret: undefined,
        secretHash: generated.hash,
        // A legacy plaintext secret stays plaintext while it retires
        retiringSecret: clientApp.secretHash ? undefined : clientApp.secret,
        retiringSecretHash: clientApp.secretHash,
        retiringSecretExpires: hasClientSecret(clientApp)
          ? new Date(Date.now() + RETIRING_SECRET_LIFETIME_MS).toISOString()
          : undefined,
      });
    },
    { resourceTypes: 'ClientApplication', source: 'rotateSecretHandler' }
  );

  // The client was written by the system repo, so apply the caller's access policy before returning it
  const result = ctx.repo.removeHiddenFields(clientApp);
  return [allOk, buildOutputParameters(operation, newSecret ? { ...result, secret: newSecret } : result)];
}

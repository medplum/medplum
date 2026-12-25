// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, allOk, badRequest, deepClone, forbidden, OperationOutcomeError } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { ClientApplication } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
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
      { use: 'in', name: 'reset', type: 'boolean', min: 0, max: '1' },
      { use: 'out', name: 'return', type: 'ClientApplication', min: 1, max: '1' },
    ],
  }
);

type RotateSecretParameters = {
  secret?: string;
  retiringSecret?: string;
  reset?: boolean;
};

/**
 * Handles a request to rotate a client secret.
 *
 * With the current secret, generates a new secret and moves the current one to the retiring slot, where it keeps
 * working until it is removed with the retiring secret.
 * With `reset`, resets the secret: generates a new one and revokes the current and retiring secrets immediately.
 * This returns a working credential for the client without proof of the current one, so the caller's access policy
 * must not hide the client's secret fields.
 * The new secret is stored only as a hash, so the returned client carries it this once.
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
  if (!params.secret && !params.retiringSecret && !params.reset) {
    return [badRequest('Secret to rotate must be provided')];
  }
  if ((params.secret && params.retiringSecret) || (params.reset && (params.secret || params.retiringSecret))) {
    return [badRequest('Only one secret can be rotated at a time')];
  }

  // Authorize before the system repository touches the id
  const authorized = await ctx.repo.readCompleteResource<ClientApplication>(
    'ClientApplication',
    req.params.id,
    AccessPolicyInteraction.UPDATE
  );
  if (params.reset) {
    const visible = ctx.repo.removeHiddenFields(deepClone({ ...authorized, secret: '-', secretHash: '-' }));
    if (!visible.secret || !visible.secretHash) {
      return [forbidden];
    }
  }

  // Patch using system repo since the secret fields should not generally be user-writeable
  const systemRepo = ctx.systemRepo;
  let newSecret: string | undefined;
  const clientApp = await systemRepo.withTransaction(
    async (txRepo) => {
      const clientApp = await txRepo.readResource<ClientApplication>('ClientApplication', req.params.id);

      if (params.retiringSecret) {
        if (
          !verifySecret(params.retiringSecret, {
            hash: clientApp.retiringSecretHash,
            plaintext: clientApp.retiringSecret,
          })
        ) {
          throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
        }
        return txRepo.updateResource({ ...clientApp, retiringSecret: undefined, retiringSecretHash: undefined });
      }

      if (params.secret && !verifySecret(params.secret, { hash: clientApp.secretHash, plaintext: clientApp.secret })) {
        throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
      }

      const generated = generateHashedSecret(32);
      newSecret = generated.secret;
      return txRepo.updateResource({
        ...clientApp,
        secret: undefined,
        secretHash: generated.hash,
        // A legacy plaintext secret stays plaintext while it retires
        retiringSecret: params.secret && !clientApp.secretHash ? clientApp.secret : undefined,
        retiringSecretHash: params.secret ? clientApp.secretHash : undefined,
      });
    },
    { resourceTypes: 'ClientApplication', source: 'rotateSecretHandler' }
  );

  // The client was written by the system repo, so apply the caller's access policy before returning it
  const result = ctx.repo.removeHiddenFields(clientApp);
  return [allOk, buildOutputParameters(operation, newSecret ? { ...result, secret: newSecret } : result)];
}

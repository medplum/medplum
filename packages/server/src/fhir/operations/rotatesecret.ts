// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { AccessPolicyInteraction, allOk, badRequest, deepClone, forbidden, OperationOutcomeError } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { ClientApplication } from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import { hasActiveRetiringSecret, hasClientSecret, RETIRING_SECRET_LIFETIME_MS } from '../../oauth/clients';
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
      { use: 'in', name: 'force', type: 'boolean', min: 0, max: '1' },
      { use: 'in', name: 'revokeRetiring', type: 'boolean', min: 0, max: '1' },
      { use: 'out', name: 'return', type: 'ClientApplication', min: 1, max: '1' },
    ],
  }
);

type RotateSecretParameters = {
  secret?: string;
  retiringSecret?: string;
  force?: boolean;
  revokeRetiring?: boolean;
};

/**
 * Handles a request to rotate a client secret.
 *
 * With no input, generates a new secret and moves the current one to the retiring slot, where it keeps working until
 * `retiringSecretExpires`. This is refused while a retiring secret still works, unless `force` is set, because it would
 * revoke that secret immediately, for example when a timed-out request is retried.
 * With the current secret, rotates as before hashing: the retiring secret works until it is removed.
 * With the retiring secret, or with `revokeRetiring`, removes the retiring secret.
 * Without a secret, the caller gets a working credential for the client, so the caller's access policy must not hide
 * the client's secret fields.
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
  if ((params.secret && params.retiringSecret) || (params.revokeRetiring && (params.secret || params.retiringSecret))) {
    return [badRequest('Only one secret can be rotated at a time')];
  }

  // Authorize before the system repository touches the id
  const authorized = await ctx.repo.readCompleteResource<ClientApplication>(
    'ClientApplication',
    req.params.id,
    AccessPolicyInteraction.UPDATE
  );
  if (!params.secret && !params.retiringSecret) {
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

      if (params.retiringSecret || params.revokeRetiring) {
        const retiring = { hash: clientApp.retiringSecretHash, plaintext: clientApp.retiringSecret };
        if (params.retiringSecret && !verifySecret(params.retiringSecret, retiring, undefined)) {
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
      if (params.secret) {
        if (!verifySecret(params.secret, current, undefined)) {
          throw new OperationOutcomeError(badRequest('Provided secret does not match client'));
        }
      } else if (hasActiveRetiringSecret(clientApp) && !params.force) {
        throw new OperationOutcomeError(
          badRequest('Client has a retiring secret that still works; set force to rotate again and revoke it')
        );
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
        retiringSecretExpires:
          hasClientSecret(clientApp) && !params.secret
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

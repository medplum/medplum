// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  allOk,
  badRequest,
  businessRule,
  forbidden,
  isGone,
  isNotFound,
  isString,
  normalizeErrorString,
  notFound,
  OperationOutcomeError,
  preconditionFailed,
  serverError,
} from '@medplum/core';
import type { FhirRepository, FhirRequest, FhirResponse } from '@medplum/fhir-router';
import { parseIfMatchHeader } from '@medplum/fhir-router';
import type { EncryptedSecret, OperationOutcome, Reference } from '@medplum/fhirtypes';
import assert from 'node:assert';
import { AuthenticatedRequestContext, tryGetRequestContext } from '../../context';
import { AuditEventOutcome } from '../../util/auditevent';
import type { EncryptionContext } from '../../util/secret-encryption';
import { isSecretEncryptionConfigured, open, seal } from '../../util/secret-encryption';
import type { Repository } from '../repo';
import { makeOperationDefinition } from './definitions';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';

const MAX_VALUE_BYTES = 64 * 1024;

// A missing server setting is a 4xx, not a 500
const notConfigured = badRequest('EncryptedSecret value operations require the encryptedSecretKeys server setting');

// Async jobs store their output, which would persist the plaintext
const asyncNotAllowed = badRequest('EncryptedSecret value operations cannot run asynchronously');

export const setValueOperation = makeOperationDefinition(
  { scope: 'instance', resource: 'EncryptedSecret' },
  {
    id: 'EncryptedSecret-set-value',
    name: 'encryptedsecret-set-value',
    code: 'set-value',
    parameter: [
      { use: 'in', name: 'value', type: 'string', min: 1, max: '1' },
      { use: 'out', name: 'return', type: 'EncryptedSecret', min: 0, max: '1' },
    ],
  }
);

export const getValueOperation = makeOperationDefinition(
  { scope: 'instance', resource: 'EncryptedSecret' },
  {
    id: 'EncryptedSecret-get-value',
    name: 'encryptedsecret-get-value',
    code: 'get-value',
    parameter: [{ use: 'out', name: 'value', type: 'string', min: 1, max: '1' }],
  }
);

/**
 * Handles EncryptedSecret $set-value: encrypts the value and saves it as a new version of the secret.
 * Requires an access policy entry that names the `set-value` operation; update access alone is not enough.
 * The plaintext is never returned.
 * @param req - The FHIR request.
 * @param fhirRepo - The repository from the router; inside a transaction bundle, the transaction-scoped one.
 * @returns The updated EncryptedSecret, or no output if the caller cannot read it.
 */
export async function encryptedSecretSetValueHandler(
  req: FhirRequest,
  fhirRepo: FhirRepository
): Promise<FhirResponse> {
  const refused = getRefusedOutcome();
  if (refused) {
    return [refused];
  }
  const repo = fhirRepo as Repository;
  const { value } = parseInputParameters<{ value: string }>(setValueOperation, req);
  // parseInputParameters does not type-check a plain JSON body
  if (!isString(value)) {
    return [badRequest('Value must be a string')];
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
    return [badRequest(`Value must be at most ${MAX_VALUE_BYTES} bytes`)];
  }

  using unrestrictedRepo = getUnrestrictedRepo(repo);
  const secret = await readAuthorizedSecret(repo, unrestrictedRepo, 'set-value', req.params.id);
  if (secret.status === 'revoked') {
    return [businessRule('revoked', 'Cannot set the value of a revoked secret')];
  }
  const versionId = secret.meta?.versionId;
  assert(versionId);
  const ifMatch = parseIfMatchHeader(req.headers?.['if-match']);
  if (ifMatch && ifMatch !== versionId) {
    return [preconditionFailed];
  }

  try {
    // encryptedValue is readonly in every access policy, so only a repository without one can write it.
    // Pinning the version checked above keeps a concurrent revoke or edit from slipping in before the write.
    await unrestrictedRepo.patchResource<EncryptedSecret>(
      'EncryptedSecret',
      secret.id,
      [{ op: 'add', path: '/encryptedValue', value: seal(getEncryptionContext(secret), value) }],
      { ifMatch: versionId }
    );
  } catch (err) {
    logSecretEvent(repo, AuditEventOutcome.MinorFailure, secret, 'set-value failed');
    throw err;
  }
  logSecretEvent(repo, AuditEventOutcome.Success, secret, 'set-value');
  // Return the secret as the caller's own access policy presents it, or without its fields if the caller can't read it
  const updated = repo.canPerformInteraction(AccessPolicyInteraction.READ, secret)
    ? await repo.readResource<EncryptedSecret>('EncryptedSecret', secret.id)
    : undefined;
  return updated ? [allOk, buildOutputParameters(setValueOperation, updated)] : [allOk];
}

/**
 * Handles EncryptedSecret $get-value: decrypts and returns the current value of the secret.
 * Requires an access policy entry that names the `get-value` operation; read access alone is not enough.
 * @param req - The FHIR request.
 * @param fhirRepo - The repository from the router; inside a transaction bundle, the transaction-scoped one.
 * @returns Parameters with the plaintext `value`.
 */
export async function encryptedSecretGetValueHandler(
  req: FhirRequest,
  fhirRepo: FhirRepository
): Promise<FhirResponse> {
  const refused = getRefusedOutcome();
  if (refused) {
    return [refused];
  }
  const repo = fhirRepo as Repository;
  using unrestrictedRepo = getUnrestrictedRepo(repo);
  const secret = await readAuthorizedSecret(repo, unrestrictedRepo, 'get-value', req.params.id);

  const unavailable = getUnavailableReason(secret);
  if (unavailable) {
    logSecretEvent(repo, AuditEventOutcome.MinorFailure, secret, `get-value failed: ${unavailable}`);
    return [businessRule('unavailable', `Secret value is unavailable: ${unavailable}`)];
  }

  let value: string;
  try {
    value = open(getEncryptionContext(secret), secret.encryptedValue as string);
  } catch (err) {
    // A server-side integrity failure: the reason goes to the audit event, not to the caller
    logSecretEvent(repo, AuditEventOutcome.SeriousFailure, secret, `get-value failed: ${normalizeErrorString(err)}`);
    return [serverError(new Error('Unable to decrypt secret value'))];
  }
  logSecretEvent(repo, AuditEventOutcome.Success, secret, 'get-value');
  return [allOk, buildOutputParameters(getValueOperation, { value })];
}

/**
 * Returns a repository with the caller's identity, project scope, connection, and transaction, but no access policy.
 * Callers must check the caller's own access before using or revealing anything it returns.
 * @param repo - The caller's repository.
 * @returns The unrestricted repository, in extended mode so reads keep `meta.project`.
 */
function getUnrestrictedRepo(repo: Repository): Repository {
  return repo.withOverrideConfig({ accessPolicy: undefined, extendedMode: true });
}

/**
 * Reads the complete stored secret and checks that the caller is granted the operation on it, auditing a denial.
 * @param repo - The caller's repository.
 * @param unrestrictedRepo - A repository without an access policy.
 * @param operation - The operation name.
 * @param id - The EncryptedSecret ID.
 * @returns The stored secret.
 */
async function readAuthorizedSecret(
  repo: Repository,
  unrestrictedRepo: Repository,
  operation: string,
  id: string
): Promise<WithId<EncryptedSecret>> {
  let secret: WithId<EncryptedSecret> | undefined;
  try {
    // An authorization lookup: no read AuditEvent for a caller who may be denied
    secret = await unrestrictedRepo.readCompleteResource<EncryptedSecret>('EncryptedSecret', id);
  } catch (err) {
    if (!(err instanceof OperationOutcomeError && (isNotFound(err.outcome) || isGone(err.outcome)))) {
      throw err;
    }
  }
  if (secret && repo.canPerformOperation(operation, secret)) {
    return secret;
  }
  // Only the requested id, so a denial does not record the secret's code
  logSecretEvent(repo, AuditEventOutcome.MinorFailure, { reference: `EncryptedSecret/${id}` }, `${operation} denied`);
  // Callers who cannot read the secret cannot learn that it exists
  const canRead = secret && repo.canPerformInteraction(AccessPolicyInteraction.READ, secret);
  throw new OperationOutcomeError(canRead ? forbidden : notFound);
}

function getUnavailableReason(secret: EncryptedSecret): string | undefined {
  if (secret.status !== 'active') {
    return `status is ${secret.status}`;
  }
  if (secret.expires && new Date(secret.expires) <= new Date()) {
    return 'expired';
  }
  if (!secret.encryptedValue) {
    return 'no value set';
  }
  return undefined;
}

function getEncryptionContext(secret: WithId<EncryptedSecret>): EncryptionContext {
  const projectId = secret.meta?.project;
  if (!projectId) {
    throw new Error('EncryptedSecret has no project');
  }
  return {
    projectId,
    resourceType: secret.resourceType,
    id: secret.id,
    owner: secret.owner?.reference ?? '',
    code: secret.code,
  };
}

function logSecretEvent(
  repo: Repository,
  outcome: AuditEventOutcome,
  secret: EncryptedSecret | Reference,
  description: string
): void {
  repo.logOperationEvent(outcome, secret, {
    description,
    entityDetail: 'code' in secret && secret.code ? [{ type: 'code', valueString: secret.code }] : undefined,
  });
}

function getRefusedOutcome(): OperationOutcome | undefined {
  if (!isSecretEncryptionConfigured()) {
    return notConfigured;
  }
  const ctx = tryGetRequestContext();
  if (ctx instanceof AuthenticatedRequestContext && ctx.isAsync) {
    return asyncNotAllowed;
  }
  return undefined;
}

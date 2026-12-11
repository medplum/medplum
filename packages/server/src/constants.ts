// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import type { Project, UserSecurityRequest } from '@medplum/fhirtypes';

/**
 * The hardcoded ID for the base FHIR R4 Project.
 *
 * This is a UUIDv5 of the string "R4" in the nil UUID namespace.
 *
 *     r4ProjectId = v5('R4', nullUuid)
 */
export const r4ProjectId = '161452d9-43b7-5c29-aa7b-c85680fa45c6';

export const syntheticR4Project: WithId<Project> = {
  resourceType: 'Project',
  id: r4ProjectId,
  name: 'FHIR R4',
  exportedResourceType: ['StructureDefinition', 'ValueSet', 'CodeSystem', 'SearchParameter', 'OperationDefinition'],
};

/**
 * The hardcoded ID used in `projectId` columns in the database for system resources,
 * that is, resources that are not associated with a specific project.
 *
 * This is a UUIDv5 of the string "systemResource" in the nil UUID namespace.
 *
 *     systemResourceProjectId = v5('systemResource', nullUuid)
 */
export const systemResourceProjectId = '65897e4f-7add-55f3-9b17-035b5a4e6d52';

export const WEBSOCKET_SUB_PUBLISH_CHANNEL = 'medplum:subscriptions:r4:websockets';

/**
 * How long a single-use email MFA code remains valid before it expires, in milliseconds.
 */
export const EMAIL_MFA_CODE_EXPIRATION_MS = 20 * 60 * 1000; // 20 minutes

/** How long a login can confirm the authenticator (TOTP) secret offered to it for enrollment. */
export const TOTP_ENROLLMENT_EXPIRATION_MS = 20 * 60 * 1000; // 20 minutes

/** Maximum age and failed-attempt window for a password login awaiting MFA. */
export const MFA_LOGIN_EXPIRATION_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Maximum age of an authorization code, measured from the Login's last update, before the
 * authorization_code grant rejects it. RFC 6749 section 4.1.2 recommends at most ten minutes.
 */
export const AUTH_CODE_EXPIRATION_MS = 10 * 60 * 1000; // 10 minutes

/** Maximum MFA attempts accepted for one login and one user during the MFA window. */
export const MFA_LOGIN_ATTEMPT_LIMIT = 5;
export const MFA_USER_ATTEMPT_LIMIT = 20;

/**
 * How long a UserSecurityRequest remains valid before it expires, in milliseconds, by request type.
 *
 * Password reset links get a short window because they hand over control of the account.
 * Invite and email verification links are mailed to people who may not act on them right away,
 * so they get a longer one.
 */
export const USER_SECURITY_REQUEST_EXPIRATION_MS: Record<NonNullable<UserSecurityRequest['type']>, number> = {
  reset: 60 * 60 * 1000, // 1 hour
  invite: 7 * 24 * 60 * 60 * 1000, // 7 days
  'verify-email': 7 * 24 * 60 * 60 * 1000, // 7 days
};

/**
 * Minimum accepted password length, in bytes.
 */
export const MIN_PASSWORD_LENGTH = 8;

/**
 * Maximum accepted password length, in bytes.
 *
 * bcrypt only consumes the first 72 bytes of its input and silently ignores the
 * rest, so anything longer provides a false sense of security (and needlessly
 * hashes/copies data). We cap at 72 bytes so the truncation is explicit rather
 * than silent, and to bound work on the hashing path.
 */
export const MAX_PASSWORD_LENGTH = 72;

/**
 * Extension on the `Login` of a bot that runs marketplace package code, or that package code executed.
 *
 * The code runs as its caller, but is not trusted with the caller's administration of the project: the login never
 * has project-admin rights, even when its membership is an admin's, and `getAccessPolicyForLogin` keeps it from the
 * credentials of other clients and the code of other bots, which would let it act as them.
 */
export const LoginPackageCodeUrl = 'https://medplum.com/fhir/StructureDefinition/login-package-code';

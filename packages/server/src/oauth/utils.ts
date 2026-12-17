// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { Filter, JWTPayload, Operation, ProfileResource, SearchRequest, WithId } from '@medplum/core';
import {
  badRequest,
  ContentType,
  createReference,
  DEFAULT_MAX_SEARCH_COUNT,
  escapeSearchValue,
  forbidden,
  getDateProperty,
  getReferenceString,
  getStatus,
  isJwt,
  isString,
  isUUID,
  notFound,
  OperationOutcomeError,
  Operator,
  parseJWTPayload,
  parseReference,
  parseSearchRequest,
  resolveId,
  tooManyRequests,
} from '@medplum/core';
import type {
  AccessPolicy,
  Bot,
  ClientApplication,
  IdentityProvider,
  Login,
  Project,
  ProjectMembership,
  Reference,
  ResourceType,
  SmartAppLaunch,
  User,
} from '@medplum/fhirtypes';
import bcrypt from 'bcrypt';
import type { Request } from 'express';
import type { VerifyOptions } from 'jose';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import assert from 'node:assert/strict';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { getUserConfiguration } from '../auth/me';
import { hasExternalAuth } from '../auth/method';
import { assertMfaLoginActive, reserveMfaAttempt, tryReleaseMfaAttempt, verifyTotpToken } from '../auth/mfalimit';
import { enrollTotp, getEnrolledMfaMethods } from '../auth/utils';
import { getConfig } from '../config/loader';
import { MFA_LOGIN_ATTEMPT_LIMIT } from '../constants';
import { getAccessPolicyForLogin, getRepoForLogin } from '../fhir/accesspolicy';
import { getInactiveReason, membershipProfileTypes, readMembershipReference } from '../fhir/projectmembership';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo, getProjectSystemRepo, getShardSystemRepo } from '../fhir/repo';
import { TODO_SHARD_ID } from '../fhir/sharding';
import type { SmartScope } from '../fhir/smart';
import { parseSmartScopes, parseSmartScopeString } from '../fhir/smart';
import { getLogger } from '../logger';
import { getCacheRedis } from '../redis';
import {
  AuditEventOutcome,
  createAuditEvent,
  logAuditEvent,
  LoginEvent,
  UserAuthenticationEvent,
} from '../util/auditevent';
import { isNotFoundOrGone, readIfPresent } from '../util/not-found';
import {
  getNormalizedPath,
  getProjectIdFromUrl,
  getProjectScopedUrl,
  matchesIpAccessRule,
  safeFetch,
} from '../util/url';
import { getClientRedirectUri, getStandardClientById } from './clients';
import type { MedplumAccessTokenClaims } from './keys';
import { generateAccessToken, generateIdToken, generateRefreshToken, generateSecret, verifyJwt } from './keys';
import type { AuthenticationResult, AuthState } from './middleware';
import { isExtendedMode } from './middleware';

const INVALID_CREDENTIALS_MESSAGE = 'Email or password is invalid';

export type CodeChallengeMethod = 'plain' | 'S256';

export interface LoginRequest {
  readonly email?: string;
  readonly externalId?: string;
  readonly authMethod: Login['authMethod'];
  readonly password?: string;
  readonly scope: string;
  readonly nonce: string;
  readonly resourceType?: ResourceType;
  readonly projectId?: string;
  readonly membershipId?: string;
  readonly clientId?: string;
  readonly launchId?: string;
  readonly codeChallenge?: string;
  readonly codeChallengeMethod?: CodeChallengeMethod;
  readonly redirectUri?: string;
  readonly googleCredentials?: GoogleCredentialClaims;
  readonly remoteAddress?: string;
  readonly userAgent?: string;
  readonly allowNoMembership?: boolean;
  readonly origin?: string;
  readonly pictureUrl?: string;
  readonly forceUseFirstMembership?: boolean;
  /** @deprecated Use "offline_access" scope instead. */
  readonly remember?: boolean;
}

export interface TokenResult {
  readonly idToken: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
}

/**
 * The decoded payload of Google Credentials.
 */
export interface GoogleCredentialClaims extends JWTPayload {
  /**
   * If present, the host domain of the user's GSuite email address.
   */
  readonly hd: string;

  /**
   * The user's email address.
   */
  readonly email: string;

  /**
   * True if Google has verified the email address.
   */
  readonly email_verified: boolean;

  /**
   * The user's full name.
   */
  readonly name: string;
  readonly given_name: string;
  readonly family_name: string;

  /**
   * If present, a URL to the user's profile picture.
   */
  readonly picture: string;
}

/**
 * Returns the client application by ID.
 * Handles special cases for "built-in" clients.
 * @param clientId - The client ID.
 * @returns The client application.
 */
export async function getClientApplication(clientId: string): Promise<ClientApplication> {
  const standardClient = getStandardClientById(clientId);
  if (standardClient) {
    return standardClient;
  }
  const systemRepo = getGlobalSystemRepo();
  try {
    return await systemRepo.readResource<ClientApplication>('ClientApplication', clientId);
  } catch (err) {
    // A deleted client answers like a missing one
    if (isNotFoundOrGone(err)) {
      throw new OperationOutcomeError(notFound);
    }
    throw err;
  }
}

export async function tryLogin(request: LoginRequest): Promise<WithId<Login>> {
  validateLoginRequest(request);

  let client: ClientApplication | undefined;
  if (request.clientId) {
    client = await getClientApplication(request.clientId);
    if (client.allowedOrigin && request.origin) {
      if (!client.allowedOrigin.includes(request.origin)) {
        throw new OperationOutcomeError(badRequest('Invalid origin'));
      }
    }
    if (request.redirectUri && !getClientRedirectUri(client, request.redirectUri)) {
      throw new OperationOutcomeError(badRequest('Invalid redirect URI'));
    }
  }

  validatePkce(request, client);

  const systemRepo = getGlobalSystemRepo();

  // Domain-level identity providers apply to every sign-in from the domain, not only clients that call /auth/method.
  // Checked before the user lookup and password check, so the response reveals neither.
  if (request.password && request.email && (await hasExternalAuth(request.email))) {
    throw new OperationOutcomeError(
      badRequest('Cannot sign in with password for external auth. Use your identity provider.')
    );
  }

  const user = await findLoginUser(systemRepo, request);

  if (!user) {
    getLogger().warn('tryLogin User not found', { ...request, password: undefined, codeChallenge: undefined });
    if (request.password) {
      // Spend the same bcrypt time as a real check, so the response does not reveal whether the email exists
      await verifyPassword(request.password, undefined);
      throw new OperationOutcomeError(badRequest(INVALID_CREDENTIALS_MESSAGE));
    }
    throw new OperationOutcomeError(badRequest('User not found'));
  }

  await authenticate(request, user);

  const refreshSecret = includeRefreshToken(request, client) ? generateSecret(32) : undefined;

  const login = await systemRepo.createResource<Login>({
    resourceType: 'Login',
    client: client && createReference(client),
    // Only stored here, so nothing before the credentials check reveals whether the launch exists;
    // `setLoginMembership` validates it.
    launch: request.launchId ? { reference: 'SmartAppLaunch/' + request.launchId } : undefined,
    project: request.projectId ? { reference: 'Project/' + request.projectId } : undefined,
    profileType: request.resourceType,
    user: createReference(user),
    authMethod: request.authMethod,
    authTime: new Date().toISOString(),
    code: generateSecret(16),
    cookie: generateSecret(16),
    refreshSecret,
    scope: request.scope,
    nonce: request.nonce,
    codeChallenge: request.codeChallenge,
    codeChallengeMethod: request.codeChallengeMethod,
    remoteAddress: request.remoteAddress,
    userAgent: request.userAgent,
    pictureUrl: request.pictureUrl,
  });

  if (request.password) {
    // The password was checked against `user` as read above. A password change commits the new hash
    // and then revokes the logins it finds (see setPassword). This re-read must come after the login
    // is stored, so that either the change is visible here or this login is visible to its
    // revocation; checked before, a change committing in between would be seen by neither.
    // Until it is revoked below, the login is unusable: its code, cookie and refresh secret are only
    // returned on success. Searched rather than read, so it comes from the database, not the cache.
    const current = await systemRepo.searchOne<User>({
      resourceType: 'User',
      filters: [{ code: '_id', operator: Operator.EQUALS, value: user.id }],
    });
    if (current?.passwordHash !== user.passwordHash) {
      await systemRepo.patchResource<Login>('Login', login.id, [{ op: 'add', path: '/revoked', value: true }]);
      throw new OperationOutcomeError(badRequest(INVALID_CREDENTIALS_MESSAGE));
    }
  }

  // Try to get user memberships
  // If they only have one membership, set it now
  // Otherwise the application will need to prompt the user
  let memberships = await getMembershipsForLogin(login);

  if (request.membershipId) {
    memberships = memberships.filter((m) => m.id === request.membershipId);
  }

  if (memberships.length === 0 && !request.allowNoMembership) {
    throw new OperationOutcomeError(badRequest('User not found'));
  }

  if (memberships.length === 1 || request.forceUseFirstMembership) {
    return setLoginMembership(login, memberships[0]);
  } else {
    return login;
  }
}

export function validateLoginRequest(request: LoginRequest): void {
  if (request.projectId && request.projectId !== 'new' && !isUUID(request.projectId)) {
    throw new OperationOutcomeError(badRequest('Invalid projectId', 'projectId'));
  }
  if (request.launchId && !isUUID(request.launchId)) {
    throw new OperationOutcomeError(badRequest('Invalid launch', 'launch'));
  }
  if (request.authMethod === 'external' || request.authMethod === 'exchange') {
    if (!request.externalId && !request.email) {
      throw new OperationOutcomeError(badRequest('Missing email or externalId', 'externalId'));
    } else if (request.externalId && !request.projectId) {
      throw new OperationOutcomeError(badRequest('Project ID is required for external ID', 'projectId'));
    }
  } else if (!request.email) {
    throw new OperationOutcomeError(badRequest('Invalid email', 'email'));
  } else if (!request.authMethod) {
    throw new OperationOutcomeError(badRequest('Invalid authentication method', 'authMethod'));
  } else if (request.authMethod === 'password' && !request.password) {
    throw new OperationOutcomeError(badRequest('Invalid password', 'password'));
  } else if (request.authMethod === 'google' && !request.googleCredentials) {
    throw new OperationOutcomeError(badRequest('Invalid google credentials', 'googleCredentials'));
  } else if (!request.scope) {
    throw new OperationOutcomeError(badRequest('Invalid scope', 'scope'));
  }
}

export function validatePkce(request: LoginRequest, client: ClientApplication | undefined): void {
  if (client?.pkceOptional) {
    return;
  }

  if (!request.codeChallenge && request.codeChallengeMethod) {
    throw new OperationOutcomeError(badRequest('Invalid code challenge', 'code_challenge'));
  }

  if (request.codeChallenge && !request.codeChallengeMethod) {
    throw new OperationOutcomeError(badRequest('Invalid code challenge method', 'code_challenge_method'));
  }

  if (
    request.codeChallengeMethod &&
    request.codeChallengeMethod !== 'plain' &&
    request.codeChallengeMethod !== 'S256'
  ) {
    throw new OperationOutcomeError(badRequest('Invalid code challenge method', 'code_challenge_method'));
  }
}

/**
 * Verifies a password against a bcrypt hash using timing-safe comparison.
 * @param password - The password provided by the client.
 * @param passwordHash - The user's bcrypt password hash, if any.
 * @returns True if the password matches the user's hash.
 */
async function verifyPassword(password: string, passwordHash: string | undefined): Promise<boolean> {
  const hash = passwordHash || bcrypt.genSaltSync(getConfig().bcryptHashSalt) + '.'.repeat(31);
  const matches = await bcrypt.compare(password, hash);
  return Boolean(matches && passwordHash?.length);
}

async function authenticate(request: LoginRequest, user: User): Promise<void> {
  if (request.password) {
    if (!(await verifyPassword(request.password, user.passwordHash))) {
      throw new OperationOutcomeError(badRequest(INVALID_CREDENTIALS_MESSAGE));
    }
    return;
  }

  if (request.googleCredentials) {
    // Verify Google user id
    return;
  }

  if (request.authMethod === 'external' || request.authMethod === 'exchange') {
    // Verified by external auth provider
    return;
  }

  throw new OperationOutcomeError(badRequest('Invalid authentication method'));
}

/**
 * Verifies the MFA token for a login.
 * Ensures that the login is valid.
 * Ensures that the token is valid.
 * On success, enrolls the user in TOTP if `enrollSecret` is given, then updates the login with the MFA status.
 * On error, throws an error.
 * @param login - The login resource.
 * @param token - The user supplied MFA token.
 * @param enrollSecret - The authenticator (TOTP) secret offered to this login, when the token confirms an enrollment.
 * @returns The updated login resource.
 */
export async function verifyMfaToken(login: Login, token: string, enrollSecret?: string): Promise<Login> {
  assertMfaLoginActive(login);

  // A code that confirms an enrollment must be for the offered secret, not an emailed code
  const emailMfa = enrollSecret ? undefined : login.emailMfa;
  if (emailMfa && new Date(emailMfa.expiresAt).getTime() < Date.now()) {
    throw new OperationOutcomeError(badRequest('MFA code expired'));
  }

  const systemRepo = getGlobalSystemRepo();
  const user = await systemRepo.readReference(login.user as Reference<User>);
  if (enrollSecret && user.mfaEnrolled) {
    throw new OperationOutcomeError(badRequest('Already enrolled'));
  }

  // The stored authenticator secret is only a factor once TOTP is enrolled
  const secret = enrollSecret ?? (getEnrolledMfaMethods(user).includes('totp') ? user.mfaSecret : undefined);
  if (!emailMfa && !secret) {
    throw new OperationOutcomeError(badRequest('User not enrolled in MFA'));
  }

  const loginAttempts = await reserveMfaAttempt(login);
  let emailCodeVerified = false;
  let verified = false;

  // Email-based MFA: the token is the 6-digit code that was emailed to the
  // user. login.emailMfa holds a bcrypt hash of that code and its expiration;
  // clear it on success.

  if (emailMfa) {
    emailCodeVerified = await bcrypt.compare(token, emailMfa.codeHash);
    verified = emailCodeVerified;
  }

  // TOTP authenticator application
  if (!verified && secret) {
    verified = await verifyTotpToken(user.id, secret, token);
  }

  if (!verified) {
    if (loginAttempts >= MFA_LOGIN_ATTEMPT_LIMIT) {
      await systemRepo.patchResource<Login>('Login', login.id as string, [
        { op: 'add', path: '/revoked', value: true },
      ]);
    }
    throw new OperationOutcomeError(badRequest('Invalid MFA token'));
  }

  if (emailCodeVerified && !user.emailVerified) {
    await systemRepo.patchResource<User>('User', user.id, [{ op: 'add', path: '/emailVerified', value: true }]);
  }

  if (enrollSecret) {
    // Enroll before verifying the login, so a login whose enrollment lost a race is not verified
    await enrollTotp(login, user, enrollSecret);
  }

  // Patched rather than written from `login`, so that a revocation since it was read is kept
  const patch: Operation[] = [{ op: 'add', path: '/mfaVerified', value: true }];
  if (emailCodeVerified) {
    // The emailed code is single-use
    patch.push({ op: 'remove', path: '/emailMfa' });
  }
  const result = await systemRepo.patchResource<Login>('Login', login.id as string, patch);
  await tryReleaseMfaAttempt(getLogger(), login);
  return result;
}

/**
 * Returns a list of profiles that the user has access to.
 * When a user logs in, gather all the available profiles.
 * If there is only one profile, then automatically select it.
 * Otherwise, the user must select a profile.
 * @param login - The login resource.
 * @returns Array of profile resources that the user has access to.
 */
export async function getMembershipsForLogin(login: Login): Promise<WithId<ProjectMembership>[]> {
  if (login.project?.reference === 'Project/new') {
    return [];
  }

  if (!login.user?.reference) {
    throw new OperationOutcomeError(badRequest('User reference is missing'));
  }

  const filters: Filter[] = [
    {
      code: 'user',
      operator: Operator.EQUALS,
      value: login.user.reference,
    },
    {
      code: 'active',
      operator: Operator.NOT,
      value: 'false',
    },
  ];

  if (login.project?.reference) {
    filters.push({
      code: 'project',
      operator: Operator.EQUALS,
      value: login.project.reference,
    });
  }

  const systemRepo = getGlobalSystemRepo();
  let memberships = await systemRepo.searchResources<ProjectMembership>({
    resourceType: 'ProjectMembership',
    count: 100,
    filters,
  });

  const profileType = login.profileType;
  if (profileType) {
    memberships = memberships.filter((m) => m.profile?.reference?.startsWith(profileType));
  }

  const projects = await systemRepo.readReferences<Project>(memberships.map((m) => m.project));
  const activeMemberships = memberships.filter((_, i) => {
    const project = projects[i];
    return project instanceof Error || !getInactiveReason(project);
  });
  if (memberships.length > 0 && activeMemberships.length === 0) {
    throw new OperationOutcomeError(badRequest('Project not active'));
  }
  return activeMemberships;
}

/**
 * Returns the project membership for the client application.
 * @param systemRepo - The system repository.
 * @param client - The client application.
 * @param projectId - Optional project ID (e.g. from a project-scoped URL); defaults to the client's own project.
 * @returns The project membership for the client application if found; otherwise undefined.
 */
export function getClientApplicationMembership(
  systemRepo: SystemRepository,
  client: WithId<ClientApplication>,
  projectId?: string
): Promise<WithId<ProjectMembership> | undefined> {
  const filters: Filter[] = [
    {
      code: 'user',
      operator: Operator.EQUALS,
      value: getReferenceString(client),
    },
  ];
  // Without a project-scoped URL, only the client's own Project can sign it in
  const membershipProjectId = projectId ?? client.meta?.project;
  if (membershipProjectId) {
    filters.push({ code: 'project', operator: Operator.EQUALS, value: 'Project/' + membershipProjectId });
  }
  return systemRepo.searchOne<ProjectMembership>({ resourceType: 'ProjectMembership', filters });
}

/**
 * Sets the login membership.
 * Ensures that the login satisfies the project requirements.
 * Most users will only have one membership, so this happens immediately after login.
 * Some users have multiple memberships, so this happens after choosing a profile.
 * @param login - The login before the membership is set.
 * @param membership - The membership to set.
 * @returns The updated login.
 */
export async function setLoginMembership(
  login: WithId<Login>,
  membership: WithId<ProjectMembership>
): Promise<WithId<Login>> {
  // Checked first, so a membership of another user answers the same in every login state
  if (membership.user?.reference !== login.user?.reference) {
    throw new OperationOutcomeError(badRequest('Profile not found'));
  }

  if (login.revoked) {
    throw new OperationOutcomeError(badRequest('Login revoked'));
  }

  if (login.granted) {
    throw new OperationOutcomeError(badRequest('Login granted'));
  }

  if (login.membership) {
    throw new OperationOutcomeError(badRequest('Login profile already set'));
  }

  // A login that was started for a specific project (i.e., via that project's client or identity provider)
  // can only be completed with a membership in that project
  if (
    login.project?.reference &&
    login.project.reference !== 'Project/new' &&
    membership.project?.reference !== login.project.reference
  ) {
    throw new OperationOutcomeError(badRequest('Invalid profile'));
  }

  // Get the project
  const globalSystemRepo = getGlobalSystemRepo();
  const project = await globalSystemRepo.readReference<Project>(membership.project);
  const inactiveReason = getInactiveReason(project, membership);
  if (inactiveReason) {
    throw new OperationOutcomeError(badRequest(inactiveReason));
  }
  const projectSystemRepo = await getProjectSystemRepo(project);

  // Make sure the membership satisfies the project requirements
  if (project.features?.includes('google-auth-required') && login.authMethod !== 'google') {
    throw new OperationOutcomeError(badRequest('Google authentication is required'));
  }

  // Optionally update the profile picture from Google
  if (
    login.authMethod === 'google' &&
    login.pictureUrl &&
    project.setting?.find((s) => s.name === 'googleAuthProfilePictures' && s.valueBoolean)
  ) {
    try {
      const profile = await readMembershipReference(
        projectSystemRepo,
        membership.project,
        membership.profile,
        membershipProfileTypes
      );
      await projectSystemRepo.patchResource(profile.resourceType, profile.id, [
        { op: 'test', path: '/photo', value: undefined },
        { op: 'add', path: '/photo', value: [{ url: login.pictureUrl, contentType: 'image/jpeg' }] },
      ]);
    } catch (err) {
      getLogger().warn('Failed to update profile picture', { err });
    }
  }

  // Check IP Access Rules
  // TODO: Do we really need to check IP access rules inside this method?
  // Or could this be done closer to call site?
  // This method is used internally in a bunch of places that do not need to check IP access rules
  const userConfig = await getUserConfiguration(projectSystemRepo, project, membership);
  // Include the SMART App Launch context, which patient scopes in the login require to build a policy
  const launchReference = login.launch;
  const smartAppLaunch = launchReference
    ? await readIfPresent(() => projectSystemRepo.readReference<SmartAppLaunch>(launchReference))
    : undefined;
  if (launchReference && (!smartAppLaunch || !isValidLaunchForMembership(smartAppLaunch, membership))) {
    throw new OperationOutcomeError(badRequest('Invalid launch'));
  }
  const accessPolicy = await getAccessPolicyForLogin({ project, login, membership, userConfig, smartAppLaunch });
  await checkIpAccessRules(login, accessPolicy);

  const auditEvent = createAuditEvent(
    UserAuthenticationEvent,
    LoginEvent,
    project,
    membership.profile,
    login.remoteAddress,
    AuditEventOutcome.Success
  );
  logAuditEvent(auditEvent);

  // Everything checks out, update the login
  const updatedLogin: Login = {
    ...login,
    project: createReference(project),
    membership: createReference(membership),
  };

  if (project.superAdmin) {
    // Disable refresh tokens for super admins
    updatedLogin.refreshSecret = undefined;
  }

  try {
    // `ifMatch` makes this a compare-and-swap: all of the checks above were made on `login`,
    // so of several concurrent requests for the same login, exactly one gets to set the membership
    return await globalSystemRepo.updateResource(updatedLogin, { ifMatch: login.meta?.versionId });
  } catch (err) {
    if (err instanceof OperationOutcomeError && getStatus(err.outcome) === 412) {
      throw new OperationOutcomeError(badRequest('Login profile already set'));
    }
    throw err;
  }
}

/**
 * Returns true if a SMART App Launch context can be used to sign in with a project membership.
 * The launch must be in the membership's project, and either started by the membership's profile
 * (directly or on behalf of) or for the membership's profile as the patient.
 * @param launch - The SMART App Launch context.
 * @param membership - The project membership of the user that is signing in.
 * @returns True if the launch can be used with the membership; false otherwise.
 */
export function isValidLaunchForMembership(launch: SmartAppLaunch, membership: ProjectMembership): boolean {
  const profile = membership.profile?.reference;
  const launchedBy = (launch.meta?.onBehalfOf ?? launch.meta?.author)?.reference;
  return (
    !!profile &&
    launch.meta?.project === resolveId(membership.project) &&
    (launchedBy === profile || launch.patient?.reference === profile)
  );
}

/**
 * Checks a login against the IP Access Rules for a project.
 * Returns successfully if the login first matches an "allow" rule.
 * Returns successfully if the login does not match any rules.
 * Throws an error if the login matches a "block" rule.
 * @param login - The candidate login.
 * @param accessPolicy - The access policy for the login.
 */
export async function checkIpAccessRules(login: Login, accessPolicy: AccessPolicy | undefined): Promise<void> {
  if (!login.remoteAddress || !accessPolicy?.ipAccessRule) {
    return;
  }
  for (const rule of accessPolicy.ipAccessRule) {
    if (matchesIpAccessRule(login.remoteAddress, rule.value)) {
      if (rule.action === 'allow') {
        return;
      }
      if (rule.action === 'block') {
        throw new OperationOutcomeError(badRequest('IP address not allowed'));
      }
    }
  }
}

function matchesScope(existing: SmartScope, candidate: SmartScope, hasPatientContext = false): boolean {
  if (!matchesPermissionType(existing.permissionType, candidate.permissionType, hasPatientContext)) {
    return false;
  }
  // An existing wildcard resource type covers any resource type
  if (existing.resourceType !== '*' && candidate.resourceType !== existing.resourceType) {
    return false;
  }
  // Scopes granted must be a non-empty subset; an empty permission is not narrower than any other
  if (
    !candidate.scope ||
    candidate.scope.length > existing.scope.length ||
    candidate.scope.split('').some((s) => !existing.scope.includes(s))
  ) {
    return false;
  }
  if (
    existing.params &&
    (existing.params.length !== candidate.params?.length ||
      existing.params.some(([key, value], i) => candidate.params?.[i][0] !== key || candidate.params[i][1] !== value))
  ) {
    return false;
  }
  return true;
}

/**
 * Returns true if the candidate permission type is the same as or narrower than the existing one.
 * `system/` narrows to `user/`, and either narrows to `patient/` when there is a patient context to scope it to.
 * @param existing - The permission type already granted.
 * @param candidate - The permission type being requested.
 * @param hasPatientContext - True if a patient context is available to scope `patient/` access.
 * @returns True if the candidate permission type is covered by the existing one.
 */
function matchesPermissionType(
  existing: SmartScope['permissionType'],
  candidate: SmartScope['permissionType'],
  hasPatientContext: boolean
): boolean {
  if (candidate === existing) {
    return true;
  }
  if (candidate === 'user') {
    return existing === 'system';
  }
  return candidate === 'patient' && hasPatientContext;
}

/**
 * Returns true if the requested scope grants no more SMART resource access than the existing scope.
 * A scope without SMART scopes is unrestricted, so a restricted existing scope requires at least one requested SMART scope.
 * @param existingScope - The scope already granted.
 * @param requestedScope - The scope being requested.
 * @param hasPatientContext - True if the requested scope will have a patient context, allowing `patient/` scopes.
 * @returns True if every requested SMART scope is covered by an existing SMART scope.
 */
export function isSmartScopeSubset(
  existingScope: string | undefined,
  requestedScope: string,
  hasPatientContext = false
): boolean {
  const existingScopes = parseSmartScopes(existingScope);
  if (existingScopes.length === 0) {
    return true;
  }
  const requestedScopes = parseSmartScopes(requestedScope);
  return (
    requestedScopes.length > 0 &&
    requestedScopes.every((candidate) =>
      existingScopes.some((existing) => matchesScope(existing, candidate, hasPatientContext))
    )
  );
}

/**
 * Returns true if every non-SMART term in the requested scope, other than `openid`, is in the existing scope.
 * @param existingScope - The scope already granted.
 * @param requestedScope - The scope being requested.
 * @returns True if the requested scope adds no non-SMART terms.
 */
export function isNonSmartScopeSubset(existingScope: string | undefined, requestedScope: string): boolean {
  const existingTerms = existingScope?.split(' ') ?? [];
  return requestedScope
    .split(' ')
    .every((term) => !term || term === 'openid' || parseSmartScopeString(term) || existingTerms.includes(term));
}

/**
 * Sets the login scope.
 * Ensures that the scope is the same or a subset of the originally requested scope.
 * @param systemRepo - The system repository.
 * @param login - The login before the membership is set.
 * @param scope - The scope to set.
 * @returns The updated login.
 */
export async function setLoginScope(systemRepo: SystemRepository, login: Login, scope: string): Promise<Login> {
  if (login.revoked) {
    throw new OperationOutcomeError(badRequest('Login revoked'));
  }
  if (login.granted) {
    throw new OperationOutcomeError(badRequest('Login granted'));
  }
  if (!login.membership) {
    throw new OperationOutcomeError(badRequest('Login profile not set'));
  }

  const existingScopes = parseSmartScopes(login.scope);
  const submittedScopes = parseSmartScopes(scope);

  // A scope without SMART scopes is unrestricted, so a restricted login cannot drop all of them
  if (existingScopes.length > 0 && submittedScopes.length === 0) {
    throw new OperationOutcomeError(badRequest('Invalid scope'));
  }

  if (!isNonSmartScopeSubset(login.scope, scope)) {
    throw new OperationOutcomeError(badRequest('Invalid scope'));
  }

  // If user requests any scope that is not in existing scope, then reject
  for (const candidate of submittedScopes) {
    if (!existingScopes.some((existing) => matchesScope(existing, candidate))) {
      throw new OperationOutcomeError(badRequest('Invalid scope'));
    }
  }

  // Patched rather than written from `login`, so that a revocation since it was read is kept
  return systemRepo.patchResource<Login>('Login', login.id as string, [{ op: 'add', path: '/scope', value: scope }]);
}

export async function getAuthTokens(
  user: WithId<User | ClientApplication | Bot>,
  login: WithId<Login>,
  profile: ProjectMembership['profile'],
  options?: {
    accessLifetime?: string;
    refreshLifetime?: string;
    issuer?: string;
  }
): Promise<TokenResult> {
  assert.equal(getReferenceString(user), login.user?.reference);

  const clientId = login.client && resolveId(login.client);

  if (!login.membership) {
    throw new OperationOutcomeError(badRequest('Login missing profile'));
  }

  if (!login.granted) {
    const systemRepo = getGlobalSystemRepo();
    await systemRepo.updateResource<Login>({
      ...login,
      granted: true,
    });
  }

  const idToken = await generateIdToken(
    {
      client_id: clientId,
      login_id: login.id,
      fhirUser: profile.reference,
      email: login.scope?.includes('email') && user.resourceType === 'User' ? user.email : undefined,
      aud: clientId,
      sub: user.id,
      nonce: login.nonce as string,
      auth_time: (getDateProperty(login.authTime) as Date).getTime() / 1000,
    },
    options?.issuer
  );

  const accessToken = await generateAccessToken(
    {
      client_id: clientId,
      login_id: login.id,
      sub: user.id,
      username: user.id,
      scope: login.scope as string,
      profile: profile.reference as string,
      email: login.scope?.includes('email') && user.resourceType === 'User' ? user.email : undefined,
    },
    { lifetime: options?.accessLifetime, issuer: options?.issuer }
  );

  const refreshToken = login.refreshSecret
    ? await generateRefreshToken(
        {
          client_id: clientId,
          login_id: login.id,
          refresh_secret: login.refreshSecret,
        },
        options?.refreshLifetime,
        options?.issuer
      )
    : undefined;

  return {
    idToken,
    accessToken,
    refreshToken,
  };
}

export async function revokeLogin(systemRepo: SystemRepository, login: Login): Promise<void> {
  await systemRepo.updateResource<Login>({
    ...login,
    revoked: true,
  });
}

/**
 * Finds the User a sign-in names: by external ID within the project, or else by email.
 * @param systemRepo - The system repository.
 * @param request - The identity and project of the sign-in.
 * @param request.email - The email address.
 * @param request.externalId - The external ID.
 * @param request.projectId - The project ID.
 * @returns The user if found; otherwise, undefined.
 */
export async function findLoginUser(
  systemRepo: SystemRepository,
  request: { email?: string; externalId?: string; projectId?: string }
): Promise<WithId<User> | undefined> {
  if (request.externalId) {
    return getUserByExternalId(systemRepo, request.externalId, request.projectId as string);
  }
  if (request.email) {
    return getUserByEmail(request.email, request.projectId);
  }
  return undefined;
}

/**
 * Searches for a user by externalId and project.
 * External ID users are explicitly associated with the project.
 * @param systemRepo - The system repository.
 * @param externalId - The external ID.
 * @param projectId - The project ID.
 * @returns The user if found; otherwise, undefined.
 */
export async function getUserByExternalId(
  systemRepo: SystemRepository,
  externalId: string,
  projectId: string
): Promise<WithId<User> | undefined> {
  const membership = await systemRepo.searchOne<ProjectMembership>({
    resourceType: 'ProjectMembership',
    filters: [
      {
        code: 'external-id',
        operator: Operator.EXACT,
        value: escapeSearchValue(externalId),
      },
      {
        code: 'project',
        operator: Operator.EQUALS,
        value: 'Project/' + projectId,
      },
    ],
  });
  if (membership) {
    return systemRepo.readReference(membership.user as Reference<User>);
  }

  // Deprecated: Support legacy User.externalId
  return systemRepo.searchOne<User>({
    resourceType: 'User',
    filters: [
      {
        code: 'external-id',
        operator: Operator.EXACT,
        value: escapeSearchValue(externalId),
      },
      {
        code: 'project',
        operator: Operator.EQUALS,
        value: 'Project/' + projectId,
      },
    ],
  });
}

/**
 * Searches for user by email.
 * @param email - The email string.
 * @param projectId - Optional project ID.
 * @returns The user if found; otherwise, undefined.
 */
export async function getUserByEmail(email: string, projectId: string | undefined): Promise<WithId<User> | undefined> {
  if (projectId && projectId !== 'new') {
    // If a project is specified, then try to find a user account only in that project.
    const userWithProject = await getUserByEmailInProject(email, projectId);
    if (userWithProject) {
      return userWithProject;
    }
  }
  return getUserByEmailWithoutProject(email);
}

/**
 * Searches for a user by email and project.
 * This will only return users that are explicitly associated with the project.
 * @param email - The email string.
 * @param projectId - The project ID.
 * @returns The user if found; otherwise, undefined.
 */
export async function getUserByEmailInProject(email: string, projectId: string): Promise<WithId<User> | undefined> {
  const systemRepo = getGlobalSystemRepo();
  const bundle = await systemRepo.search<User>({
    resourceType: 'User',
    filters: [
      {
        code: 'email',
        operator: Operator.EXACT,
        value: escapeSearchValue(email.toLowerCase()),
      },
      {
        code: 'project',
        operator: Operator.EQUALS,
        value: 'Project/' + projectId,
      },
    ],
  });
  return bundle.entry && bundle.entry.length > 0 ? bundle.entry[0].resource : undefined;
}

/**
 * Searches for a user by email without a project.
 * This returns users that are not explicitly associated with a project.
 * @param email - The email string.
 * @returns The user if found; otherwise, undefined.
 */
export async function getUserByEmailWithoutProject(email: string): Promise<WithId<User> | undefined> {
  const systemRepo = getGlobalSystemRepo();
  const bundle = await systemRepo.search<User>({
    resourceType: 'User',
    filters: [
      {
        code: 'email',
        operator: Operator.EXACT,
        value: escapeSearchValue(email.toLowerCase()),
      },
      {
        code: 'project',
        operator: Operator.MISSING,
        value: 'true',
      },
    ],
  });
  return bundle.entry && bundle.entry.length > 0 ? bundle.entry[0].resource : undefined;
}

/**
 * Performs constant time comparison of two strings.
 * Returns true if a is equal to b, without leaking timing information
 * that would allow an attacker to guess one of the values.
 *
 * The built-in function timingSafeEqual requires that buffers are equal length.
 * Per the discussion here: https://github.com/nodejs/node/issues/17178
 * That is considered ok, and does not invalidate the protection from timing attack.
 * @param a - First string.
 * @param b - Second string.
 * @returns True if the strings are equal.
 */
export function timingSafeEqualStr(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined && b === undefined) {
    return true;
  } else if (a === undefined || b === undefined) {
    return false;
  }
  const buf1 = Buffer.from(a);
  const buf2 = Buffer.from(b);
  return buf1.length === buf2.length && timingSafeEqual(buf1, buf2);
}

/**
 * Determines if the login request should include a refresh token.
 * @param request - The login request.
 * @param client - The client application.
 * @returns True if the login should include a refresh token.
 */
function includeRefreshToken(request: LoginRequest, client: ClientApplication | undefined): boolean {
  // Deprecated legacy "remember" flag
  if (request.remember) {
    getLogger().warn('LoginRequest.remember is deprecated, use "offline_access" instead');
    return true;
  }

  const scopeArray = request.scope?.split(' ');
  if (scopeArray?.includes('offline')) {
    // Historically, we supported "offline" as the scope for refresh tokens, but that is not the standard.
    // Google called it "offline": https://developers.google.com/identity/protocols/oauth2/web-server#offline
    getLogger().warn('Scope "offline" is deprecated, use "offline_access" instead');
    return true;
  }

  // There are two ways that a client can indicate that it wants refresh tokens:
  // 1. Include "offline_access" in the scope of the authorization request
  // 2. Include "refresh_token" in the grant types of the client application registration
  return !!(client?.grantType?.includes('refresh_token') || scopeArray?.includes('offline_access'));
}

/**
 * Returns the external identity provider user info for an access token.
 * This can be used to verify the access token and get the user's email address.
 * @param userInfoUrl - The user info URL from the identity provider configuration.
 * @param externalAccessToken - The external identity provider access token.
 * @param idp - Optional identity provider configuration.
 * @returns The user info claims.
 */
export async function getExternalUserInfo(
  userInfoUrl: string,
  externalAccessToken: string,
  idp?: IdentityProvider
): Promise<JWTPayload> {
  const log = getLogger();

  const request = buildExternalUserInfoRequest(userInfoUrl, externalAccessToken, idp);

  let response;
  try {
    response = await safeFetch(request.url, request.init);
  } catch (err: any) {
    log.warn('Error while verifying external auth code', err);
    throw new OperationOutcomeError(badRequest('Failed to verify code - check your identity provider configuration'));
  }

  if (response.status === 429) {
    log.warn('Auth rate limit exceeded', { url: request.url, clientId: idp?.clientId });
    throw new OperationOutcomeError(tooManyRequests);
  }

  if (response.status !== 200) {
    log.warn('Failed to verify external authorization code', { status: response.status });
    throw new OperationOutcomeError(badRequest('Failed to verify code - check your identity provider configuration'));
  }

  const contentType = response.headers.get('content-type');
  try {
    if (contentType?.includes(ContentType.JSON)) {
      return normalizeExternalUserInfo(await response.json(), idp);
    } else if (contentType?.includes(ContentType.JWT)) {
      return parseJWTPayload(await response.text());
    }
  } catch (err: any) {
    if (err instanceof OperationOutcomeError) {
      throw err;
    }
    log.warn('Failed to verify external authorization code', { err, userInfoUrl, contentType });
    throw new OperationOutcomeError(badRequest('Failed to verify code - check your identity provider configuration'));
  }

  throw new OperationOutcomeError(badRequest(`Failed to verify code - unsupported content type: ${contentType}`));
}

function buildExternalUserInfoRequest(
  userInfoUrl: string,
  externalAccessToken: string,
  idp: IdentityProvider | undefined
): { url: string; init: RequestInit } {
  if (idp?.userInfoMode === 'gcip') {
    const apiKey = idp.userInfoApiKey;
    if (!apiKey) {
      throw new OperationOutcomeError(
        badRequest('Missing user info API key - check your identity provider configuration')
      );
    }

    const url = new URL(userInfoUrl);
    url.searchParams.set('key', apiKey);

    return {
      url: url.toString(),
      init: {
        method: 'POST',
        headers: {
          Accept: ContentType.JSON,
          'Accept-Encoding': 'identity',
          'Content-Type': ContentType.JSON,
        },
        body: JSON.stringify({ idToken: externalAccessToken }),
      },
    };
  }

  return {
    url: userInfoUrl,
    init: {
      method: 'GET',
      headers: {
        Accept: ContentType.JSON,
        'Accept-Encoding': 'identity',
        Authorization: `Bearer ${externalAccessToken}`,
      },
    },
  };
}

function normalizeExternalUserInfo(body: Record<string, unknown>, idp?: IdentityProvider): Record<string, unknown> {
  if (idp?.userInfoMode !== 'gcip') {
    return body;
  }

  const users = body.users;
  if (!Array.isArray(users) || users.length === 0 || !users[0] || typeof users[0] !== 'object') {
    throw new OperationOutcomeError(badRequest('Failed to verify code - invalid user info response'));
  }

  const user = users[0] as Record<string, unknown>;
  if (!user.localId) {
    throw new OperationOutcomeError(badRequest('Failed to verify code - missing localId in user info response'));
  }
  return {
    ...user,
    sub: user.localId,
    email_verified: user.emailVerified,
  };
}

/**
 * Returns true if the external identity provider reports the user's email address as unverified.
 * The `email_verified` claim is optional, so a missing claim is not treated as unverified.
 * @param userInfo - The user info or ID token claims from the external identity provider.
 * @returns True if the email address is reported as unverified.
 */
export function isExternalEmailUnverified(userInfo: Record<string, unknown>): boolean {
  // Some identity providers send the claim as a string
  return userInfo.email_verified === false || userInfo.email_verified === 'false';
}

/**
 * Verifies an external token against the identity provider's JWKS, issuer and audience,
 * or against its user info endpoint when no JWKS URL is configured.
 * @param idp - The external identity provider.
 * @param token - The external token.
 * @param audience - The accepted audience(s). Defaults to the identity provider's configured audience.
 */
export async function verifyExternalToken(
  idp: IdentityProvider,
  token: string,
  audience: string | string[] | undefined = idp.audience
): Promise<void> {
  if (!idp.jwksUrl) {
    if (!idp.userInfoUrl) {
      throw new OperationOutcomeError(badRequest('Missing user info URL - check your identity provider configuration'));
    }
    await getExternalUserInfo(idp.userInfoUrl, token, idp);
    return;
  }
  if (!idp.issuer) {
    throw new OperationOutcomeError(badRequest('Missing issuer - check your identity provider configuration'));
  }
  const jwks = createRemoteJWKSet(new URL(idp.jwksUrl), { [customFetch]: safeFetch });
  await jwtVerify(token, jwks, { issuer: idp.issuer, audience });
}

/**
 * Returns the public URL of the request, without its query string or optional `/api` mount prefix.
 * It is built from the configured base URL, never from the Host header.
 * @param req - The incoming HTTP request.
 * @returns The request URL.
 */
function getExternalRequestUrl(req: Request): string {
  let path = req.originalUrl.split('?', 1)[0];
  if (path === '/api' || path.startsWith('/api/')) {
    path = path.substring('/api'.length);
  }
  // Plain concatenation: the URL must keep the literal request path, without normalization
  return getConfig().baseUrl.replace(/\/+$/, '') + path;
}

/**
 * Returns the audiences an identity-less external bearer token may carry on this request.
 *
 * The configured audience is always accepted. When it is a URL on this server, the URL of a request at
 * or under it is also accepted. CDS Hooks clients address each token to the service endpoint they call
 * (`aud` = the service URL), so one client configured with the project's `cds-services` URL accepts
 * a token only on the endpoint that token was issued for.
 *
 * @param audience - The audience configured on the client application.
 * @param req - The incoming HTTP request.
 * @returns The accepted audiences, or undefined if no audience is configured.
 */
export function getExternalBearerAudiences(
  audience: string | undefined,
  req: Request | undefined
): string[] | undefined {
  if (!audience) {
    return undefined;
  }
  if (!req) {
    return [audience];
  }
  const requestUrl = getExternalRequestUrl(req);
  const base = audience.endsWith('/') ? audience.slice(0, -1) : audience;
  if (requestUrl === base || requestUrl === base + '/') {
    return [audience, requestUrl];
  }
  if (!requestUrl.startsWith(base + '/')) {
    return [audience];
  }
  // Only plain path segments below the audience: no dot segments, empty segments, or percent-encoding
  const segments = requestUrl.substring(base.length + 1).split('/');
  if (segments.every((segment) => /^[\w~-][\w.~-]*$/.test(segment))) {
    return [audience, requestUrl];
  }
  return [audience];
}

function audienceMatches(aud: JWTPayload['aud'], accepted: string[] | undefined): boolean {
  if (!accepted || aud === undefined) {
    return false;
  }
  return Array.isArray(aud) ? aud.some((a) => accepted.includes(a)) : accepted.includes(aud);
}

interface ValidationAssertion {
  clientId?: string;
  clientSecret?: string;
  error?: string;
}
export async function verifyMultipleMatchingException(
  publicKeys: AsyncIterableIterator<any>,
  clientId: string,
  clientAssertion: string,
  verifyOptions: VerifyOptions,
  client: ClientApplication
): Promise<ValidationAssertion> {
  for await (const publicKey of publicKeys) {
    try {
      await jwtVerify(clientAssertion, publicKey, verifyOptions);
      // If we validate successfully inside the catch we can validate the client assertion
      return { clientId, clientSecret: client.secret };
    } catch (innerError: any) {
      if (innerError?.code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') {
        continue;
      }
      return { error: innerError.code };
    }
  }
  return { error: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' };
}

/**
 * Verifies the access token and returns the corresponding login, membership, and project.
 * Handles "on behalf of" requests if the "x-medplum-on-behalf-of" header is present.
 * @param req - The incoming HTTP request.
 * @param accessToken - The access token as provided by the client.
 * @param options - Optional verification options.
 * @param options.audience - The expected audience, for tokens issued to a specific endpoint. Defaults to the (project-scoped) issuer.
 * @returns On success, returns the login, membership, and project. On failure, throws an error.
 */
export async function getLoginForAccessToken(
  req: Request | undefined,
  accessToken: string,
  options?: { audience?: string }
): Promise<AuthenticationResult | undefined> {
  const globalSystemRepo = getGlobalSystemRepo();
  let verifyResult: Awaited<ReturnType<typeof verifyJwt>>;
  try {
    const config = getConfig();
    const expectedIssuer = req ? getProjectScopedUrl(req.originalUrl, config.issuer) : config.issuer;
    verifyResult = await verifyJwt(accessToken, expectedIssuer);
  } catch {
    const externalAuthState = await tryExternalAuth(globalSystemRepo, req, accessToken);
    if (!externalAuthState) {
      return undefined;
    }
    const { login, project, membership } = externalAuthState;
    const systemRepo = await getProjectSystemRepo(project);
    return makeAuthResult(systemRepo, req, login, project, membership, { accessToken, remoteAddress: req?.ip });
  }

  const claims = verifyResult.payload as MedplumAccessTokenClaims;

  // A valid signature only proves that this server minted the token, not that it minted an access token.
  // ID tokens are audienced to the client rather than to the issuer, and refresh tokens carry a refresh secret.
  // Without these checks, either one is accepted as an access token. See RFC 8725 sections 3.9 and 3.12.
  const config = getConfig();
  const expectedAudience =
    options?.audience ?? (req ? getProjectScopedUrl(req.originalUrl, config.issuer) : config.issuer);
  if (claims.aud !== expectedAudience || claims.refresh_secret !== undefined) {
    return undefined;
  }

  let login = undefined;
  try {
    login = await globalSystemRepo.readResource<Login>('Login', claims.login_id);
  } catch {
    return undefined;
  }

  if (!login?.membership || login.revoked) {
    return undefined;
  }

  const membership = await globalSystemRepo.readReference<ProjectMembership>(login.membership);
  const project = await globalSystemRepo.readReference<Project>(membership.project);
  if (getInactiveReason(project, membership)) {
    return undefined;
  }
  const systemRepo = await getProjectSystemRepo(project);
  return makeAuthResult(systemRepo, req, login, project, membership, { accessToken, remoteAddress: req?.ip });
}

/**
 * Verifies the basic auth token and returns the corresponding login, membership, and project.
 * Handles "on behalf of" requests if the "x-medplum-on-behalf-of" header is present.
 * @param req - The incoming HTTP request.
 * @param token - The basic auth token as provided by the client.
 * @returns On success, returns the login, membership, and project. On failure, throws an error.
 */
export async function getLoginForBasicAuth(req: Request, token: string): Promise<AuthenticationResult | undefined> {
  const credentials = Buffer.from(token, 'base64').toString('ascii');
  const [username, password] = credentials.split(':');
  if (!username || !password) {
    return undefined;
  }

  const systemRepo = getGlobalSystemRepo();
  let client: WithId<ClientApplication>;
  try {
    client = await systemRepo.readResource<ClientApplication>('ClientApplication', username);
  } catch {
    return undefined;
  }

  if (!timingSafeEqualStr(client.secret, password)) {
    return undefined;
  }

  if (client.status && client.status !== 'active') {
    return undefined;
  }

  const membership = await getClientApplicationMembership(systemRepo, client, getProjectIdFromUrl(req.originalUrl));
  if (!membership) {
    return undefined;
  }

  const project = await systemRepo.readReference<Project>(membership.project);
  if (getInactiveReason(project, membership)) {
    return undefined;
  }

  const login: Login = {
    resourceType: 'Login',
    user: createReference(client),
    authMethod: 'client',
    authTime: new Date().toISOString(),
    remoteAddress: req.ip,
  };

  // Basic auth has no login step, so the checks that the token endpoint performs once
  // when issuing a token must be performed here on every request instead.
  const userConfig = await getUserConfiguration(systemRepo, project, membership);
  const accessPolicy = await getAccessPolicyForLogin({ login, project, membership, userConfig });
  try {
    await checkIpAccessRules(login, accessPolicy);
  } catch {
    return undefined;
  }

  return makeAuthResult(systemRepo, req, login, project, membership, { profile: client, remoteAddress: req.ip });
}

async function makeAuthResult(
  systemRepo: SystemRepository,
  req: Request | IncomingMessage | undefined,
  login: Login,
  project: WithId<Project>,
  membership: WithId<ProjectMembership>,
  opts?: {
    profile?: WithId<ProfileResource | Bot | ClientApplication>;
    accessToken?: string;
    remoteAddress?: string;
  }
): Promise<AuthenticationResult> {
  const extendedMode = req ? isExtendedMode(req) : true;
  const userConfig = await getUserConfiguration(systemRepo, project, membership);
  let smartAppLaunch: WithId<SmartAppLaunch> | undefined;
  if (login.launch) {
    smartAppLaunch = await systemRepo.readReference(login.launch);
  }
  const authState: AuthState = {
    login,
    smartAppLaunch,
    project,
    membership,
    userConfig,
    accessToken: opts?.accessToken,
    profile: opts?.profile,
  };
  // Resolve "on behalf of" before building the repository, so that the access policy is built from
  // the effective membership.  Resolving it afterwards would require a repository to already exist,
  // which cannot be built for a login whose scopes depend on the on-behalf-of membership.
  try {
    await tryAddOnBehalfOf(systemRepo, req, authState);
    const repo = await getRepoForLogin(authState, extendedMode, opts?.remoteAddress);
    return { authState, repo };
  } catch (err) {
    // The caller is known here, but the "Authentication error" log line does not include it
    getLogger().warn('Authentication failed for known caller', {
      login: login.id,
      project: project.id,
      membership: membership.id,
      profile: membership.profile?.reference,
      onBehalfOf: req?.headers?.['x-medplum-on-behalf-of'],
    });
    throw err;
  }
}

/**
 * Tries to add the "on behalf of" user to the auth state.
 * @param systemRepo - The system repository.  Project isolation is enforced explicitly below,
 *   since the system repository does not apply the caller's access policy.
 * @param req - The incoming HTTP request.
 * @param authState - The existing auth state.
 */
async function tryAddOnBehalfOf(
  systemRepo: SystemRepository,
  req: IncomingMessage | undefined,
  authState: AuthState
): Promise<void> {
  const onBehalfOfHeader = req?.headers?.['x-medplum-on-behalf-of'];
  if (!onBehalfOfHeader || !isString(onBehalfOfHeader)) {
    return;
  }

  // OAuth routes act on the caller's own login. Log On-Behalf-Of use there before rejecting it.
  const path = getNormalizedPath(req?.url ?? '').toLowerCase();
  if (path.startsWith('/oauth2/')) {
    getLogger().warn('On-Behalf-Of used on OAuth route', {
      path,
      project: authState.project.id,
      membership: authState.membership.id,
      onBehalfOf: onBehalfOfHeader,
    });
  }

  if (!authState.membership.admin && !authState.project.superAdmin) {
    throw new OperationOutcomeError(forbidden);
  }

  let onBehalfOfMembership: WithId<ProjectMembership> | undefined = undefined;

  if (onBehalfOfHeader.startsWith('ProjectMembership/')) {
    try {
      onBehalfOfMembership = await systemRepo.readReference<ProjectMembership>({ reference: onBehalfOfHeader });
    } catch {
      throw new OperationOutcomeError(forbidden);
    }
    if (
      !authState.project.superAdmin &&
      onBehalfOfMembership.project.reference !== getReferenceString(authState.project)
    ) {
      throw new OperationOutcomeError(forbidden);
    }
  } else {
    onBehalfOfMembership = await systemRepo.searchOne({
      resourceType: 'ProjectMembership',
      filters: [
        { code: 'profile', operator: Operator.EQUALS, value: onBehalfOfHeader },
        { code: 'project', operator: Operator.EQUALS, value: getReferenceString(authState.project) },
      ],
    });
    if (!onBehalfOfMembership) {
      throw new OperationOutcomeError(forbidden);
    }
  }

  let onBehalfOfProject = authState.project;
  if (resolveId(onBehalfOfMembership.project) !== authState.project.id) {
    try {
      onBehalfOfProject = await systemRepo.readReference<Project>(onBehalfOfMembership.project);
    } catch {
      throw new OperationOutcomeError(forbidden);
    }
  }
  if (getInactiveReason(onBehalfOfProject, onBehalfOfMembership)) {
    throw new OperationOutcomeError(forbidden);
  }

  let onBehalfOf: WithId<ProfileResource>;
  try {
    onBehalfOf = await readMembershipReference<ProfileResource>(
      systemRepo,
      onBehalfOfMembership.project,
      onBehalfOfMembership.profile as Reference<ProfileResource>,
      membershipProfileTypes,
      { allowLinkedProjects: true }
    );
  } catch {
    throw new OperationOutcomeError(forbidden);
  }
  authState.onBehalfOf = onBehalfOf;
  authState.onBehalfOfMembership = onBehalfOfMembership;
}

/**
 * Tries to authenticate the user using an external authentication provider.
 * This function checks if the access token is a valid JWT and corresponds to an external authentication provider.
 * If the token is valid, it retrieves the user's profile and project membership.
 * If successful, it returns the login, project, and membership.
 * If the token is invalid or does not correspond to an external provider, it returns undefined.
 *
 * @param systemRepo - The system repository.
 * @param req - The incoming HTTP request.
 * @param accessToken - The access token as provided by the client.
 * @returns The login, project, and membership if the access token is valid and corresponds to an external authentication provider; otherwise, undefined.
 */
async function tryExternalAuth(
  systemRepo: SystemRepository,
  req: Request | undefined,
  accessToken: string
): Promise<Pick<AuthState, 'login' | 'project' | 'membership'> | undefined> {
  const externalAuthProviders = getConfig().externalAuthProviders;
  if (!isJwt(accessToken)) {
    // Not a JWT, so we cannot verify it
    return undefined;
  }

  let claims: JWTPayload;
  try {
    claims = parseJWTPayload(accessToken);
  } catch {
    return undefined;
  }
  if (!hasIssuer(claims)) {
    return undefined;
  }
  const issuer = claims.iss;
  const projectId = req ? getProjectIdFromUrl(req.originalUrl) : undefined;
  const externalAuthConfig = externalAuthProviders?.find(
    (provider) => (provider.identityProvider?.issuer ?? provider.issuer) === issuer
  );
  let client: WithId<ClientApplication> | undefined;
  let idp: IdentityProvider | undefined;
  if (externalAuthConfig?.identityProvider) {
    idp = { issuer, userInfoUrl: externalAuthConfig.userInfoUrl, ...externalAuthConfig.identityProvider };
  } else if (externalAuthConfig?.userInfoUrl) {
    idp = { issuer, userInfoUrl: externalAuthConfig.userInfoUrl };
  }
  if (!idp && projectId) {
    client = await getExternalBearerClient(projectId, issuer);
    idp = client?.identityProvider;
  }
  if (!idp) {
    // Not a configured external auth provider
    return undefined;
  }

  // The token is only verified on a cache miss, so the cached login must not outlive the token.
  // The cache key hashes the whole token, so on a cache hit this `exp` is the one that was verified.
  let cacheSeconds = 3600;
  if (typeof claims.exp === 'number') {
    cacheSeconds = Math.min(cacheSeconds, Math.ceil(claims.exp - Date.now() / 1000));
  }
  if (cacheSeconds <= 0) {
    return undefined;
  }

  const redis = getCacheRedis();
  // A token addressed to this request URL may have been accepted for that URL alone (see getExternalBearerAudiences),
  // so its cached login must not be found by a request to any other URL.
  const requestUrl = req ? getExternalRequestUrl(req) : undefined;
  const urlKey = requestUrl && audienceMatches(claims.aud, [requestUrl]) ? hashCode(requestUrl) + ':' : '';
  const redisKey = `medplum:ext-auth:${issuer}:${projectId ?? ''}:${urlKey}${hashCode(accessToken)}`;
  const cachedValue = await redis.get(redisKey);
  let login: Login;
  let project: WithId<Project> | undefined;
  let membership: WithId<ProjectMembership> | undefined;

  if (cachedValue) {
    // Use cached login if available
    login = JSON.parse(cachedValue) as Login;
    membership = await systemRepo.readReference<ProjectMembership>(login.membership as Reference<ProjectMembership>);
    project = await systemRepo.readReference<Project>(membership.project);
  } else {
    // If not cached, try to authenticate the user with the external auth provider
    const externalAuthState = await tryExternalAuthLogin(systemRepo, req, accessToken, claims, idp, client);
    if (!externalAuthState) {
      return undefined;
    }
    ({ login, project, membership } = externalAuthState);
    await redis.set(redisKey, JSON.stringify(login), 'EX', cacheSeconds);
  }

  return { login, project, membership };
}

async function tryExternalAuthLogin(
  systemRepo: SystemRepository,
  req: Request | undefined,
  accessToken: string,
  claims: JWTPayload & { iss: string },
  idp: IdentityProvider,
  client: WithId<ClientApplication> | undefined
): Promise<Pick<AuthState, 'login' | 'project' | 'membership'> | undefined> {
  const extensions = claims.ext as Record<string, unknown> | undefined;
  const profileString = claims.fhirUser ?? extensions?.fhirUser;
  const projectId = req ? getProjectIdFromUrl(req.originalUrl) : undefined;
  if (!isString(profileString) && !isString(claims.sub) && !projectId) {
    return undefined;
  }

  // Verify the token against the external IDP.
  try {
    await verifyExternalToken(idp, accessToken, client ? getExternalBearerAudiences(idp.audience, req) : idp.audience);
  } catch (err: any) {
    getLogger().warn('Failed to verify external token', err);
    return undefined;
  }

  let membership: WithId<ProjectMembership> | undefined;
  if (client) {
    membership = await getClientApplicationMembership(systemRepo, client, projectId);
    if (!isClientSubjectAllowed(membership, claims)) {
      return undefined;
    }
  } else if (isString(profileString)) {
    // Path A: fhirUser claim present - look up profile, then find membership
    // Profile string can be either a reference or a search string
    let searchRequest: SearchRequest<ProfileResource>;
    const queryIndex = profileString.indexOf('?');
    if (queryIndex > -1) {
      // Search string can be either relative (e.g. `Patient?identifier=foo`),
      // or absolute (e.g. `https://idp.example.com/fhir/Patient?identifier=bar`)
      // Isolate the resource type and query string from any preceding URL parts
      const startIndex = profileString.lastIndexOf('/', queryIndex);
      searchRequest = parseSearchRequest(profileString.substring(startIndex + 1));
    } else {
      const [resourceType, id] = profileString.split('/');
      searchRequest = {
        resourceType: resourceType as ProfileResource['resourceType'],
        filters: [{ code: '_id', operator: Operator.EQUALS, value: id }],
      };
    }

    // Search for the profile
    // SHARDING there's no project context here and feels like a legitimate gap in
    // the current external auth flow. Will need to require projectId be in the request path
    const projectSystemRepo = getShardSystemRepo(TODO_SHARD_ID);
    const profile = await projectSystemRepo.searchOne<ProfileResource>(searchRequest);
    if (!profile) {
      return undefined;
    }

    // Search for a ProjectMembership for the profile
    membership = await systemRepo.searchOne<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [{ code: 'profile', operator: Operator.EQUALS, value: getReferenceString(profile) }],
    });
  } else if (!isString(claims.sub)) {
    if (!projectId) {
      return undefined;
    }
    client = await getExternalBearerClient(projectId, claims.iss);
    // The server-wide provider verified the token; the client's audience binds it to this project.
    if (client && !audienceMatches(claims.aud, getExternalBearerAudiences(client.identityProvider?.audience, req))) {
      getLogger().warn('External token audience does not match ClientApplication', {
        issuer: claims.iss,
        projectId,
        clientId: client.id,
      });
      return undefined;
    }
    membership = client ? await getClientApplicationMembership(systemRepo, client, projectId) : undefined;
    if (!isClientSubjectAllowed(membership, claims)) {
      return undefined;
    }
  } else {
    // Path B: sub claim fallback - look up ProjectMembership by externalId
    // Fetch at most 2 to detect duplicates efficiently; if 2+ exist, the externalId is ambiguous
    const bundle = await systemRepo.search<ProjectMembership>({
      resourceType: 'ProjectMembership',
      filters: [
        {
          code: 'external-id',
          operator: Operator.EXACT,
          value: escapeSearchValue(claims.sub),
        },
      ],
      count: 2,
    });

    const entries = bundle.entry;
    if (entries && entries.length > 1) {
      getLogger().warn('Multiple ProjectMemberships found for external ID', { sub: claims.sub });
      return undefined;
    }

    membership = entries?.[0]?.resource;
  }

  if (!membership) {
    return undefined;
  }

  const project = await systemRepo.readReference<Project>(membership.project);
  if (getInactiveReason(project, membership)) {
    return undefined;
  }

  const [profileType] = parseReference(membership.profile);

  const login = await systemRepo.createResource<Login>({
    resourceType: 'Login',
    authMethod: 'external',
    project: membership.project,
    membership: createReference(membership),
    user: membership.user,
    profileType,
    authTime: new Date().toISOString(),
    granted: true,
    scope: isString(claims.scope) ? claims.scope : undefined,
    nonce: isString(claims.nonce) ? claims.nonce : undefined,
    remoteAddress: req?.ip,
    userAgent: req?.get('User-Agent'),
  });

  logAuditEvent(
    createAuditEvent(
      UserAuthenticationEvent,
      LoginEvent,
      project,
      membership.profile,
      login.remoteAddress,
      AuditEventOutcome.Success
    )
  );

  return { login, project, membership };
}

// An allow-list, not a deny-list: a new IdentityProvider setting must never make a client eligible for bearer tokens.
const externalBearerIdpFields = ['issuer', 'jwksUrl', 'audience'];

function isExternalBearerIdentityProvider(idp: IdentityProvider | undefined): boolean {
  return (
    !!idp?.issuer &&
    !!idp.jwksUrl &&
    !!idp.audience &&
    Object.keys(idp).every((key) => externalBearerIdpFields.includes(key))
  );
}

/**
 * A client membership that names an externalId admits only tokens whose `sub` equals it, so a
 * workload-identity issuer can be trusted for one principal rather than for everything it signs.
 * A membership without an externalId keeps the issuer-only behavior.
 * @param membership - The client application membership, if found.
 * @param claims - The verified external token claims.
 * @returns True if the token subject is allowed for the membership.
 */
function isClientSubjectAllowed(membership: WithId<ProjectMembership> | undefined, claims: JWTPayload): boolean {
  if (!membership?.externalId || membership.externalId === claims.sub) {
    return true;
  }
  getLogger().warn('External token subject does not match client membership externalId', {
    sub: claims.sub,
    iss: claims.iss,
    membership: membership.id,
    externalId: membership.externalId,
  });
  return false;
}

/**
 * Resolves an identity-less external bearer token to the client application configured for its issuer.
 * The project-scoped URL supplies the tenant, while the issuer identifies the client within that project.
 * Ambiguous configurations fail closed.
 *
 * @param projectId - Project ID from the request URL.
 * @param issuer - Issuer presented by the external token.
 * @returns The matching client application, or undefined unless exactly one client matches.
 */
async function getExternalBearerClient(
  projectId: string,
  issuer: string
): Promise<WithId<ClientApplication> | undefined> {
  const projectRepo = await getProjectSystemRepo(projectId);
  const clients = await projectRepo.searchResources<ClientApplication>({
    resourceType: 'ClientApplication',
    filters: [
      { code: '_project', operator: Operator.EQUALS, value: projectId },
      { code: 'identity-provider-issuer', operator: Operator.EXACT, value: escapeSearchValue(issuer) },
    ],
    // Server max; projects normally have one or two clients per issuer, so this only bounds pathological configs
    count: DEFAULT_MAX_SEARCH_COUNT,
  });
  // Eligibility is filtered after the search, so a full page may hide clients and the decision would be unsound
  if (clients.length === DEFAULT_MAX_SEARCH_COUNT) {
    getLogger().warn('Too many ClientApplications found for external auth issuer in project', { issuer, projectId });
    return undefined;
  }
  const bearerClients = clients.filter((client) => isExternalBearerIdentityProvider(client.identityProvider));
  if (bearerClients.length !== 1) {
    if (bearerClients.length > 1) {
      getLogger().warn('Multiple ClientApplications found for external auth issuer in project', { issuer, projectId });
    } else if (clients.length > 0) {
      getLogger().warn('External auth issuer matched ClientApplication not configured for bearer tokens', {
        issuer,
        projectId,
        clientIds: clients.map((client) => client.id),
      });
    }
    return undefined;
  }

  return bearerClients[0];
}

/**
 * Returns the base64-url-encoded SHA256 hash of the code.
 * The details around '+', '/', and '=' are important for compatibility.
 * See: https://auth0.com/docs/flows/call-your-api-using-the-authorization-code-flow-with-pkce
 * See: packages/client/src/crypto.ts
 * @param code - The input code.
 * @returns The base64-url-encoded SHA256 hash.
 */
export function hashCode(code: string): string {
  return createHash('sha256')
    .update(code)
    .digest()
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function hasIssuer(claims: JWTPayload): claims is JWTPayload & { iss: string } {
  return isString(claims.iss);
}

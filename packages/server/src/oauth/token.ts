// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { JWTPayload, Operation, WithId } from '@medplum/core';
import {
  ContentType,
  OAuthClientAssertionType,
  OAuthGrantType,
  OAuthSigningAlgorithm,
  OAuthTokenType,
  OperationOutcomeError,
  Operator,
  assert,
  badRequest,
  concatUrls,
  createReference,
  getReferenceString,
  getStatus,
  isJwt,
  isString,
  normalizeErrorString,
  normalizeOperationOutcome,
  parseJWTPayload,
  resolveId,
} from '@medplum/core';
import type { ClientApplication, IdentityProvider, Login, ProjectMembership, User } from '@medplum/fhirtypes';
import type { Request, RequestHandler, Response } from 'express';
import type { JWTVerifyOptions } from 'jose';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { createHash, randomUUID } from 'node:crypto';
import type { ExternalLoginIdentity } from '../auth/external';
import { resolveExternalLoginIdentity } from '../auth/external';
import { getUserConfiguration } from '../auth/me';
import { getProjectIdByClientId } from '../auth/utils';
import { getConfig } from '../config/loader';
import { AUTH_CODE_EXPIRATION_MS } from '../constants';
import { getAccessPolicyForLogin } from '../fhir/accesspolicy';
import { getInactiveReason } from '../fhir/projectmembership';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo } from '../fhir/repo';
import { getTopicForUser } from '../fhircast/utils';
import { getLogger } from '../logger';
import { LogThrottle } from '../util/logthrottle';
import { isNotFoundOrGone, readIfPresent } from '../util/not-found';
import { getProjectIdFromUrl, getProjectScopedUrl, safeFetch } from '../util/url';
import { validateClientCert } from './cert';
import type { MedplumRefreshTokenClaims } from './keys';
import { generateSecret, verifyJwt } from './keys';
import {
  checkIpAccessRules,
  findLoginUser,
  getAuthTokens,
  getClientApplication,
  getClientApplicationMembership,
  getExternalUserInfo,
  getIdentityProviderAudiences,
  hashCode,
  isExternalEmailUnverified,
  revokeLogin,
  timingSafeEqualStr,
  tryLogin,
  verifyExternalToken,
  verifyMultipleMatchingException,
} from './utils';

type TokenEndpointAuthMethod =
  'private_key_jwt' | 'client_secret_basic' | 'tls_client_auth' | 'client_secret_post' | 'none';
type ClientIdAndSecret = {
  error?: string;
  clientId?: string;
  clientSecret?: string;
  authMethod?: TokenEndpointAuthMethod;
};

type FhircastProps = { 'hub.topic': string; 'hub.url': string };

const pkceOptionalLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

/**
 * How long after a rotation the previous refresh token is still accepted from the same IP address,
 * so that a retry after a lost response, or a concurrent refresh with the same token, does not
 * revoke the login.
 */
const REFRESH_GRACE_PERIOD_MS = 30_000;

/**
 * Handles the OAuth/OpenID Token Endpoint.
 *
 * Implements the following authorization flows:
 *  1) Client Credentials - for server-to-server access
 *  2) Authorization Code - for user access
 *  3) Refresh - for "remember me" long term access
 *
 * See: https://openid.net/specs/openid-connect-core-1_0.html#TokenEndpoint
 * @param req - The request object
 * @param res - The response object
 */
export const tokenHandler: RequestHandler = async (req: Request, res: Response): Promise<void> => {
  if (!req.is(ContentType.FORM_URL_ENCODED)) {
    res.status(400).send('Unsupported content type');
    return;
  }

  const grantType = req.body.grant_type as OAuthGrantType;
  if (!grantType) {
    sendTokenError(res, 'invalid_request', 'Missing grant_type');
    return;
  }

  switch (grantType) {
    case OAuthGrantType.ClientCredentials:
      await handleClientCredentials(req, res);
      break;
    case OAuthGrantType.AuthorizationCode:
      await handleAuthorizationCode(req, res);
      break;
    case OAuthGrantType.RefreshToken:
      await handleRefreshToken(req, res);
      break;
    case OAuthGrantType.TokenExchange:
      await handleTokenExchange(req, res);
      break;
    case OAuthGrantType.PreAuthorizedCode:
      await handlePreAuthorizedCode(req, res);
      break;
    default:
      sendTokenError(res, 'invalid_request', 'Unsupported grant_type');
  }
};

/**
 * Handles the "Client Credentials" OAuth flow.
 * See: https://datatracker.ietf.org/doc/html/rfc6749#section-4.4
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
async function handleClientCredentials(req: Request, res: Response): Promise<void> {
  const { clientId, clientSecret, error } = await getClientIdAndSecret(req);
  if (error) {
    sendTokenError(res, 'invalid_request', error);
    return;
  }

  if (!clientId) {
    sendTokenError(res, 'invalid_request', 'Missing client_id');
    return;
  }

  if (!clientSecret) {
    sendTokenError(res, 'invalid_request', 'Missing client_secret');
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  let client: WithId<ClientApplication>;
  try {
    client = await systemRepo.readResource<ClientApplication>('ClientApplication', clientId);
  } catch {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  if (client.status && client.status !== 'active') {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  if (!(await validateClientIdAndSecret(res, client, clientSecret))) {
    return;
  }

  const membership = await getClientApplicationMembership(systemRepo, client, getProjectIdFromUrl(req.originalUrl));
  if (!membership) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  const project = await systemRepo.readReference(membership.project);
  const inactiveReason = getInactiveReason(project, membership);
  if (inactiveReason) {
    sendTokenError(res, 'access_denied', inactiveReason);
    return;
  }

  const scope = (req.body.scope || 'openid') as string;

  if (scope.includes('patient/')) {
    throw new OperationOutcomeError(badRequest('Cannot use client credentials with patient scope'));
  }

  const login = await systemRepo.createResource<Login>({
    resourceType: 'Login',
    authMethod: 'client',
    user: createReference(client),
    client: createReference(client),
    project: membership.project,
    membership: createReference(membership),
    authTime: new Date().toISOString(),
    granted: true,
    scope,
    remoteAddress: req.ip,
    userAgent: req.get('User-Agent'),
  });

  // TODO: build full AuthState object, including on-behalf-of

  try {
    const userConfig = await getUserConfiguration(systemRepo, project, membership);
    const accessPolicy = await getAccessPolicyForLogin({ project, login, membership, userConfig });
    await checkIpAccessRules(login, accessPolicy);
  } catch (err) {
    sendTokenError(res, 'invalid_request', normalizeErrorString(err));
    return;
  }

  await sendTokenResponse(req, res, login, client);
}

/**
 * Handles the "Authorization Code Grant" flow.
 * See: https://datatracker.ietf.org/doc/html/rfc6749#section-4.1
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
async function handleAuthorizationCode(req: Request, res: Response): Promise<void> {
  const { clientId, clientSecret, authMethod, error } = await getClientIdAndSecret(req);
  if (error) {
    sendTokenError(res, 'invalid_request', error);
    return;
  }

  const code = req.body.code;
  if (!code) {
    sendTokenError(res, 'invalid_request', 'Missing code');
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  const searchResult = await systemRepo.search({
    resourceType: 'Login',
    filters: [
      {
        code: 'code',
        operator: Operator.EQUALS,
        value: code,
      },
    ],
  });

  if (!searchResult.entry || searchResult.entry.length === 0) {
    sendTokenError(res, 'invalid_request', 'Invalid code');
    return;
  }

  const login = searchResult.entry[0].resource as WithId<Login>;

  if (clientId && login.client?.reference !== 'ClientApplication/' + clientId) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  if (!login.membership) {
    sendTokenError(res, 'invalid_request', 'Invalid profile');
    return;
  }

  if (login.granted) {
    await revokeLogin(systemRepo, login);
    sendTokenError(res, 'invalid_grant', 'Token already granted');
    return;
  }

  if (login.revoked) {
    sendTokenError(res, 'invalid_grant', 'Token revoked');
    return;
  }

  const issuedAt = Date.parse(login.meta?.lastUpdated ?? '');
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt >= AUTH_CODE_EXPIRATION_MS) {
    sendTokenError(res, 'invalid_grant', 'Authorization code expired');
    return;
  }

  let client: ClientApplication | undefined;
  try {
    if (clientId) {
      client = await getClientApplication(clientId);
    } else if (login.client) {
      client = await getClientApplication(resolveId(login.client) as string);
    }
  } catch {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  if (!client?.pkceOptional) {
    if (login.codeChallenge) {
      const codeVerifier = req.body.code_verifier;
      if (!codeVerifier) {
        sendTokenError(res, 'invalid_request', 'Missing code verifier');
        return;
      }

      if (!verifyCode(login.codeChallenge, login.codeChallengeMethod as string, codeVerifier)) {
        sendTokenError(res, 'invalid_request', 'Invalid code verifier');
        return;
      }
    } else {
      sendTokenError(res, 'invalid_request', 'Missing verification context');
      return;
    }
  } else if (clientSecret) {
    if (!(await validateClientIdAndSecret(res, client, clientSecret))) {
      return;
    }
  }

  if (client?.pkceOptional) {
    logPkceOptionalCodeRedemption(req, client, login, authMethod, clientId, clientSecret);
  }

  await sendTokenResponse(req, res, login, client);
}

/**
 * Handles the "Refresh" flow.
 * See: https://datatracker.ietf.org/doc/html/rfc6749#section-6
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
async function handleRefreshToken(req: Request, res: Response): Promise<void> {
  const refreshToken = req.body.refresh_token;
  if (!refreshToken) {
    sendTokenError(res, 'invalid_request', 'Invalid refresh token');
    return;
  }

  let claims: MedplumRefreshTokenClaims;
  try {
    claims = (await verifyJwt(refreshToken, getProjectScopedUrl(req.originalUrl, getConfig().issuer)))
      .payload as MedplumRefreshTokenClaims;
  } catch {
    sendTokenError(res, 'invalid_request', 'Invalid refresh token');
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  const login = await systemRepo.readResource<Login>('Login', claims.login_id);

  if (login.refreshSecret === undefined || !claims.refresh_secret) {
    // This token does not have a refresh available
    sendTokenError(res, 'invalid_request', 'Invalid refresh token');
    return;
  }

  if (login.revoked) {
    sendTokenError(res, 'invalid_grant', 'Token revoked');
    return;
  }

  if (login.membership) {
    const membership = await systemRepo.readReference<ProjectMembership>(login.membership);
    const project = await systemRepo.readReference(membership.project);
    const inactiveReason = getInactiveReason(project, membership);
    if (inactiveReason) {
      sendTokenError(res, 'access_denied', inactiveReason);
      return;
    }
  }

  let client: ClientApplication | undefined;
  if (login.client) {
    const clientId = resolveId(login.client) ?? '';
    try {
      client = await getClientApplication(clientId);
    } catch {
      sendTokenError(res, 'invalid_request', 'Invalid client');
      return;
    }
  }

  const authHeader = req.headers.authorization;
  if (authHeader) {
    if (!authHeader.startsWith('Basic ')) {
      sendTokenError(res, 'invalid_request', 'Invalid authorization header');
      return;
    }
    const base64Credentials = authHeader.split(' ')[1];
    const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
    const [clientId, clientSecret] = credentials.split(':');
    if (clientId !== resolveId(login.client)) {
      sendTokenError(res, 'invalid_grant', 'Incorrect client');
      return;
    }
    if (!clientSecret) {
      sendTokenError(res, 'invalid_grant', 'Incorrect client secret');
      return;
    }
    if (!(await validateClientIdAndSecret(res, client, clientSecret))) {
      return;
    }
  }

  // Use a timing-safe-equal here so that we don't expose timing information which could be
  // used to infer the secret value. A mismatch skips the rotation and goes straight to the
  // grace period and reuse checks below.
  const updatedLogin = timingSafeEqualStr(login.refreshSecret, claims.refresh_secret)
    ? await rotateLoginRefreshSecret(login, claims.refresh_secret, {
        remoteAddress: req.ip,
        userAgent: req.get('User-Agent'),
      })
    : undefined;

  if (updatedLogin) {
    await sendTokenResponse(req, res, updatedLogin, client);
    return;
  }

  // Re-read, because `login` is stale if this request lost a race with a concurrent refresh.
  const currentLogin = await systemRepo.readResource<Login>('Login', login.id);
  if (isWithinRefreshGracePeriod(currentLogin, claims.refresh_secret, req.ip)) {
    // The secret was rotated moments ago from the same IP, so this is most likely a retry after a
    // lost response or a concurrent refresh. Issue tokens for the current secret without rotating.
    await sendTokenResponse(req, res, currentLogin, client);
    return;
  }

  // `verifyJwt` proved this server minted the token for this login, so a stale secret outside the
  // grace period is treated as reuse. See the OAuth 2.0 Security BCP, 4.14.2.
  //
  // Patched rather than `revokeLogin`, which writes back the caller's snapshot and could restore a
  // superseded secret along with `revoked`.
  await systemRepo.patchResource<Login>('Login', login.id, [{ op: 'add', path: '/revoked', value: true }]);
  getLogger().warn('Refresh token reuse detected, login revoked', {
    login: login.id,
    remoteAddress: req.ip,
  });
  sendTokenError(res, 'invalid_grant', 'Token revoked');
}

/**
 * Returns true if the presented secret is the one replaced by the most recent rotation, and that
 * rotation happened within the grace period, from the same IP address as this request.
 * @param login - The current login, read after the rotation attempt failed.
 * @param presentedSecret - The refresh secret presented by the caller.
 * @param remoteAddress - The IP address of this request.
 * @returns True if the refresh should succeed with the current secret.
 */
function isWithinRefreshGracePeriod(login: Login, presentedSecret: string, remoteAddress: string | undefined): boolean {
  if (login.revoked || !login.refreshSecret || !login.previousRefreshSecret || !login.refreshSecretRotatedAt) {
    return false;
  }
  // The rotation records the IP it came from, so a replay from anywhere else is treated as reuse
  if (!remoteAddress || remoteAddress !== login.remoteAddress) {
    return false;
  }
  if (!timingSafeEqualStr(login.previousRefreshSecret, presentedSecret)) {
    return false;
  }
  const elapsed = Date.now() - new Date(login.refreshSecretRotatedAt).getTime();
  return elapsed >= 0 && elapsed < REFRESH_GRACE_PERIOD_MS;
}

/**
 * Consumes a login's refresh secret and rotates it, as one atomic step.
 *
 * The `test` operation makes this a compare-and-swap: `patchResource` reads the login from the
 * database inside its own transaction, so the test runs against the committed secret and the whole
 * patch is rejected if it has moved on. A concurrent caller writing the same row raises a
 * serialization failure, which `withTransaction` retries by re-running the callback; the retry
 * re-reads, fails the test, and so takes the same path as any other replay.
 *
 * The replaced secret and the rotation time are recorded so that a retry with the previous token
 * can be recognized within the grace period.
 *
 * The rotation is applied via `patchResource` rather than a full
 * `updateResource` of a `{ ...login }` snapshot. `patchResource` re-reads the
 * login inside its own transaction and mutates only the patched fields, so it
 * cannot drop fields that a concurrent request set after the caller's read — in
 * particular the single-use email-MFA challenge code on `login.emailMfa`, which
 * is written by `/send-email-challenge` and read by `/enroll`. A full overwrite
 * of a stale snapshot would clobber it, making the user's subsequent code
 * submission fail with a spurious "Invalid token" while enrolling in email MFA.
 *
 * @param login - The login to rotate; only its `id` is authoritative.
 * @param expectedSecret - The refresh secret presented by the caller.
 * @param details - Request metadata to record on the login.
 * @param details.remoteAddress - The client IP address to record, if any.
 * @param details.userAgent - The client user agent to record, if any.
 * @returns The updated login, or undefined if the presented secret was not the current one.
 */
export async function rotateLoginRefreshSecret(
  login: WithId<Login>,
  expectedSecret: string,
  details?: { remoteAddress?: string; userAgent?: string }
): Promise<WithId<Login> | undefined> {
  const systemRepo = getGlobalSystemRepo();
  const patch: Operation[] = [
    { op: 'test', path: '/refreshSecret', value: expectedSecret },
    { op: 'replace', path: '/refreshSecret', value: generateSecret(32) },
    { op: 'add', path: '/previousRefreshSecret', value: expectedSecret },
    { op: 'add', path: '/refreshSecretRotatedAt', value: new Date().toISOString() },
  ];
  if (details?.remoteAddress !== undefined) {
    patch.push({ op: 'add', path: '/remoteAddress', value: details.remoteAddress });
  }
  if (details?.userAgent !== undefined) {
    patch.push({ op: 'add', path: '/userAgent', value: details.userAgent });
  }

  try {
    return await systemRepo.patchResource<Login>('Login', login.id, patch);
  } catch (err) {
    // A 400 means the test operation failed, unless the presented secret is still current, in which
    // case the patch was rejected for some other reason. That, like a connection loss or an
    // exhausted retry, says nothing about reuse.
    if (err instanceof OperationOutcomeError && getStatus(err.outcome) === 400) {
      const current = await systemRepo.readResource<Login>('Login', login.id);
      if (!timingSafeEqualStr(current.refreshSecret, expectedSecret)) {
        return undefined;
      }
    }
    throw err;
  }
}

/**
 * Handles the "Exchange" flow.
 * See: https://datatracker.ietf.org/doc/html/rfc8693
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 * @returns Promise to complete.
 */
async function handleTokenExchange(req: Request, res: Response): Promise<void> {
  return exchangeExternalAuthToken(
    req,
    res,
    req.body.client_id,
    req.body.subject_token,
    req.body.subject_token_type,
    req.body.membership_id
  );
}

/**
 * Exchanges an existing token for a new set of tokens.
 * See: https://datatracker.ietf.org/doc/html/rfc8693
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 * @param clientId - The client application ID.
 * @param subjectToken - The subject token. Only access tokens are currently supported.
 * @param subjectTokenType - The subject token type as defined in Section 3.  Only "urn:ietf:params:oauth:token-type:access_token" is currently supported.
 * @param membershipId - Optional membership ID to restrict the exchange to.
 */
async function exchangeExternalAuthToken(
  req: Request,
  res: Response,
  clientId: string,
  subjectToken: string,
  subjectTokenType: OAuthTokenType,
  membershipId?: string
): Promise<void> {
  if (!validateExternalAuthTokenExchangeRequest(res, clientId, subjectToken, subjectTokenType)) {
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  let client: ClientApplication | undefined;
  // Server external auth providers are selected before ClientApplication lookup.
  let idp = resolveExternalAuthProvider(clientId);
  const useServerExternalAuth = !!idp;

  if (!idp) {
    client = await tryReadTokenExchangeClient(systemRepo, clientId);
    if (!client) {
      sendTokenError(res, 'invalid_request', 'Invalid client');
      return;
    }

    idp = resolveExternalAuthProvider(clientId, client);
  }

  if (!idp) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  const userInfo = await tryGetExternalUserInfo(res, idp, subjectToken);
  if (!userInfo) {
    return;
  }

  const identity = await tryResolveExternalLoginIdentity(res, idp, userInfo);
  if (!identity) {
    return;
  }

  let projectId: string | undefined;
  if (useServerExternalAuth) {
    if (membershipId) {
      // Checked after the subject token, with one error for every rejection
      projectId = await getTokenExchangeMembershipProjectId(systemRepo, membershipId, identity);
      if (!projectId) {
        sendTokenError(res, 'invalid_request', 'Invalid membership');
        return;
      }
    }
  } else {
    projectId = await getProjectIdByClientId(clientId, undefined);
  }

  if (identity.email && isExternalEmailUnverified(userInfo)) {
    getLogger().warn('External identity provider reported unverified email', {
      clientId,
      projectId,
      userInfoMode: idp.userInfoMode,
    });
  }

  const login = await tryLogin({
    authMethod: 'exchange',
    email: identity.email,
    externalId: identity.externalId,
    projectId,
    clientId: client?.id,
    scope: req.body.scope || 'openid offline_access',
    nonce: req.body.nonce || randomUUID(),
    remoteAddress: req.ip,
    userAgent: req.get('User-Agent'),
    forceUseFirstMembership: true,
    membershipId,
  });

  // Token exchange carries the same proof as the external auth callback, so verify on the
  // same terms.
  await systemRepo.patchResource<User>('User', resolveId(login.user) as string, [
    { op: 'add', path: '/emailVerified', value: true },
  ]);

  await sendTokenResponse(req, res, login, client);
}

function validateExternalAuthTokenExchangeRequest(
  res: Response,
  clientId: string,
  subjectToken: string,
  subjectTokenType: OAuthTokenType
): boolean {
  if (!clientId) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return false;
  }

  if (!subjectToken) {
    sendTokenError(res, 'invalid_request', 'Invalid subject_token');
    return false;
  }

  if (subjectTokenType !== OAuthTokenType.AccessToken) {
    sendTokenError(res, 'invalid_request', 'Invalid subject_token_type');
    return false;
  }

  return true;
}

async function tryReadTokenExchangeClient(
  systemRepo: ReturnType<typeof getGlobalSystemRepo>,
  clientId: string
): Promise<ClientApplication | undefined> {
  try {
    return await systemRepo.readResource<ClientApplication>('ClientApplication', clientId);
  } catch {
    return undefined;
  }
}

/**
 * Resolves the project of a membership named in a token exchange.
 * @param systemRepo - The system repository.
 * @param membershipId - The requested membership ID.
 * @param identity - The identity resolved from the subject token.
 * @returns The membership's project ID, or undefined unless the membership is active and belongs to the identity's user.
 */
async function getTokenExchangeMembershipProjectId(
  systemRepo: SystemRepository,
  membershipId: string,
  identity: ExternalLoginIdentity
): Promise<string | undefined> {
  const membership = await readIfPresent(() =>
    systemRepo.readResource<ProjectMembership>('ProjectMembership', membershipId)
  );
  const projectId = resolveId(membership?.project);
  if (!membership || !projectId || membership.active === false) {
    return undefined;
  }
  const user = await findLoginUser(systemRepo, { ...identity, projectId });
  return user && membership.user?.reference === getReferenceString(user) ? projectId : undefined;
}

async function tryGetExternalUserInfo(
  res: Response,
  idp: IdentityProvider,
  subjectToken: string
): Promise<JWTPayload | undefined> {
  if (!idp.userInfoUrl) {
    sendTokenError(res, 'invalid_request', 'Missing user info URL', 400);
    return undefined;
  }
  if (getIdentityProviderAudiences(idp) && idp.jwksUrl) {
    try {
      await verifyExternalToken(idp, subjectToken);
    } catch (err) {
      sendTokenError(res, 'invalid_request', 'Invalid subject_token: ' + normalizeErrorString(err), 400);
      return undefined;
    }
  }
  try {
    return await getExternalUserInfo(idp.userInfoUrl, subjectToken, idp);
  } catch (err: any) {
    const outcome = normalizeOperationOutcome(err);
    sendTokenError(res, 'invalid_request', normalizeErrorString(err), getStatus(outcome));
    return undefined;
  }
}

async function tryResolveExternalLoginIdentity(
  res: Response,
  idp: IdentityProvider,
  userInfo: JWTPayload
): Promise<ExternalLoginIdentity | undefined> {
  try {
    return await resolveExternalLoginIdentity(idp, userInfo);
  } catch (err) {
    if (err instanceof OperationOutcomeError) {
      sendTokenError(res, 'invalid_request', normalizeErrorString(err), getStatus(err.outcome));
      return undefined;
    }
    throw err;
  }
}

function resolveExternalAuthProvider(clientId: string, client?: ClientApplication): IdentityProvider | undefined {
  const externalAuthConfig = getConfig().externalAuthProviders?.find(
    (provider) => (provider.clientId ?? provider.identityProvider?.clientId) === clientId
  );
  if (externalAuthConfig) {
    if (externalAuthConfig.identityProvider) {
      return { issuer: externalAuthConfig.issuer, ...externalAuthConfig.identityProvider };
    }

    const userInfoUrl = externalAuthConfig.userInfoUrl;
    if (userInfoUrl) {
      return { userInfoUrl };
    }
  }

  return client?.identityProvider;
}

/**
 * Handles the "Pre-Authorized Code Grant" flow.
 * See: https://openid.net/specs/openid-4-verifiable-credential-issuance-1_0.html#name-urnietfparamsoauthgrant-typ
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
async function handlePreAuthorizedCode(req: Request, res: Response): Promise<void> {
  const clientId = req.body.client_id;
  if (!isString(clientId)) {
    sendTokenError(res, 'invalid_request', 'Missing client_id');
    return;
  }

  const preAuthorizedCode = req.body['pre-authorized_code'];
  if (!isString(preAuthorizedCode)) {
    sendTokenError(res, 'invalid_request', 'Missing pre-authorized_code');
    return;
  }

  let client;
  try {
    client = await getClientApplication(clientId);
  } catch {
    sendTokenError(res, 'invalid_client', 'Invalid client');
    return;
  }
  if (client.status && client.status !== 'active') {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  const searchResult = await systemRepo.search<Login>({
    resourceType: 'Login',
    filters: [
      {
        code: 'pre-authorized-code-hash',
        operator: Operator.EQUALS,
        value: createHash('sha256').update(preAuthorizedCode).digest('hex'),
      },
    ],
  });

  const login = searchResult?.entry?.[0]?.resource;
  if (login?.authMethod !== 'pre-authorized') {
    sendTokenError(res, 'invalid_request', 'Invalid pre-authorized_code');
    return;
  }

  if (login.client?.reference !== `ClientApplication/${clientId}`) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return;
  }

  if (!login.membership) {
    sendTokenError(res, 'invalid_request', 'Invalid profile');
    return;
  }

  if (!login.expiresAt || new Date(login.expiresAt) < new Date()) {
    sendTokenError(res, 'invalid_grant', 'Pre-authorized code expired');
    return;
  }

  if (login.granted) {
    await revokeLogin(systemRepo, login);
    sendTokenError(res, 'invalid_grant', 'Token already granted');
    return;
  }

  if (login.revoked) {
    sendTokenError(res, 'invalid_grant', 'Token revoked');
    return;
  }

  login.remoteAddress = req.ip;
  login.userAgent = req.get('User-Agent');

  try {
    const membership = await systemRepo.readReference(login.membership);
    const project = await systemRepo.readReference(membership.project);
    const userConfig = await getUserConfiguration(systemRepo, project, membership);
    const accessPolicy = await getAccessPolicyForLogin({ project, login, membership, userConfig });
    await checkIpAccessRules(login, accessPolicy);
  } catch (err) {
    sendTokenError(res, 'invalid_request', normalizeErrorString(err));
    return;
  }

  await sendTokenResponse(req, res, login, client);
}

/**
 * Tries to extract the client ID and secret from the request.
 *
 * Possible methods:
 * 1. Client assertion (private_key_jwt)
 * 2. Basic auth header (client_secret_basic)
 * 3. Form body (client_secret_post)
 *
 * See SMART "token_endpoint_auth_methods_supported"
 * @param req - The HTTP request.
 * @returns The client ID and secret on success, or an error message on failure.
 */
async function getClientIdAndSecret(req: Request): Promise<ClientIdAndSecret> {
  if (req.body.client_assertion_type) {
    return {
      ...(await parseClientAssertion(req, req.body.client_assertion_type, req.body.client_assertion)),
      authMethod: 'private_key_jwt',
    };
  }

  const authHeader = req.headers.authorization;
  if (authHeader) {
    return { ...(await parseAuthorizationHeader(authHeader)), authMethod: 'client_secret_basic' };
  }

  const mtlsHeaderName = getConfig().mtlsCertHeader;
  if (mtlsHeaderName) {
    const mtlsHeader = req.headers[mtlsHeaderName];
    if (mtlsHeader) {
      return { ...(await parseMtlsClientCertificate(req, mtlsHeader)), authMethod: 'tls_client_auth' };
    }
  }

  return {
    clientId: req.body.client_id,
    clientSecret: req.body.client_secret,
    authMethod: req.body.client_secret ? 'client_secret_post' : 'none',
  };
}

/**
 * Diagnostic logging for an authorization code redeemed by a `pkceOptional` client in a way that would be
 * rejected if PKCE or client authentication were required: no valid `code_verifier` and no client authentication,
 * or a `code_verifier` that does not match the code challenge. Behavior is otherwise unchanged.
 * @param req - The token request.
 * @param client - The `pkceOptional` client application.
 * @param login - The login being redeemed.
 * @param authMethod - How the client presented credentials to the token endpoint.
 * @param clientId - The client ID presented in the request, if any.
 * @param clientSecret - The client secret, if one was presented and validated.
 */
function logPkceOptionalCodeRedemption(
  req: Request,
  client: ClientApplication,
  login: WithId<Login>,
  authMethod: TokenEndpointAuthMethod | undefined,
  clientId: string | undefined,
  clientSecret: string | undefined
): void {
  // Log-only: must never affect the response
  try {
    const verifierPresented = !!req.body.code_verifier;
    const codeVerifier = typeof req.body.code_verifier === 'string' ? req.body.code_verifier : undefined;
    const verifierValid =
      !!login.codeChallenge &&
      !!codeVerifier &&
      verifyCode(login.codeChallenge, login.codeChallengeMethod as string, codeVerifier);

    // authMethod is how credentials were presented, not whether they were verified.
    // JWT and mTLS are verified in getClientIdAndSecret; secret-based methods only count if a secret was checked.
    const clientAuthenticated = authMethod === 'private_key_jwt' || authMethod === 'tls_client_auth' || !!clientSecret;

    let reason: string;
    if (verifierPresented && !verifierValid) {
      reason = 'invalid-code-verifier';
    } else if (!verifierValid && !clientAuthenticated) {
      reason = 'no-pkce-no-client-auth';
    } else {
      return;
    }

    pkceOptionalLogThrottle.maybeLog([client.id, reason].join('|'), (suppressed) => {
      getLogger().warn('Authorization code redeemed by pkceOptional client without verification', {
        reason,
        clientId: client.id,
        clientIdPresented: !!clientId,
        projectId: client.meta?.project,
        loginId: login.id,
        authMethod,
        hasCodeChallenge: !!login.codeChallenge,
        codeChallengeMethod: login.codeChallengeMethod,
        hasCodeVerifier: verifierPresented,
        userAgent: req.get('User-Agent'),
        suppressed,
      });
    });
  } catch (err) {
    getLogger().debug('Failed to log pkceOptional code redemption', { err });
  }
}

/**
 * Parses a client assertion credential.
 *
 * Client assertion works like this:
 * 1. Client creates a self signed JWT with required fields.
 * 2. Client must have a configured JWK Set URL.
 * 3. Server first parses the JWT to get the client ID.
 * 4. Server looks up the client by ID.
 * 5. Server verifies the JWT signature using the JWK Set URL.
 *
 * References:
 * 1. https://www.rfc-editor.org/rfc/rfc7523
 * 2. https://www.hl7.org/fhir/smart-app-launch/example-backend-services.html#step-2-discovery
 * 3. https://docs.oracle.com/en/cloud/get-started/subscriptions-cloud/csimg/obtaining-access-token-using-self-signed-client-assertion.html
 * 4. https://darutk.medium.com/oauth-2-0-client-authentication-4b5f929305d4
 * @param req - The HTTP request.
 * @param clientAssertionType - The client assertion type.
 * @param clientAssertion - The client assertion JWT.
 * @returns The parsed client ID and secret on success, or an error message on failure.
 */
async function parseClientAssertion(
  req: Request,
  clientAssertionType: OAuthClientAssertionType,
  clientAssertion: string
): Promise<ClientIdAndSecret> {
  if (clientAssertionType !== OAuthClientAssertionType.JwtBearer) {
    return { error: 'Unsupported client assertion type' };
  }

  if (!clientAssertion || !isJwt(clientAssertion)) {
    return { error: 'Invalid client assertion' };
  }

  const config = getConfig();
  const tokenUrl = getProjectScopedUrl(req.originalUrl, config.baseUrl, config.tokenUrl);
  let claims: JWTPayload;
  try {
    claims = parseJWTPayload(clientAssertion);
  } catch {
    return { error: 'Invalid client assertion' };
  }

  if (claims.aud !== tokenUrl) {
    return { error: 'Invalid client assertion audience' };
  }

  if (claims.iss !== claims.sub) {
    return { error: 'Invalid client assertion issuer' };
  }

  const systemRepo = getGlobalSystemRepo();
  const clientId = claims.iss as string;
  let client: ClientApplication;
  try {
    client = await systemRepo.readResource<ClientApplication>('ClientApplication', clientId);
  } catch {
    return { error: 'Client not found' };
  }

  if (!client.jwksUri) {
    return { error: 'Client must have a JWK Set URL' };
  }

  const JWKS = createRemoteJWKSet(new URL(client.jwksUri), { [customFetch]: safeFetch });

  const verifyOptions: JWTVerifyOptions = {
    issuer: clientId,
    algorithms: [
      OAuthSigningAlgorithm.RS256,
      OAuthSigningAlgorithm.RS384,
      OAuthSigningAlgorithm.RS512,
      OAuthSigningAlgorithm.ES256,
      OAuthSigningAlgorithm.ES384,
      OAuthSigningAlgorithm.ES512,
    ],
    audience: tokenUrl,
  };

  try {
    await jwtVerify(clientAssertion, JWKS, verifyOptions);
  } catch (error: any) {
    // There are some edge cases where there are multiple matching JWKS
    // and we need to iterate through the JWKSMultipleMatchingKeys error
    // and return the first verified match
    if (error?.code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS') {
      return verifyMultipleMatchingException(error, clientId, clientAssertion, verifyOptions, client);
    }
    return { error: 'Invalid client assertion signature' };
  }

  // Successfully validated the client assertion
  return { clientId, clientSecret: client.secret };
}

/**
 * Tries to parse the client ID and secret from the Authorization header.
 * @param authHeader - The Authorizaiton header string.
 * @returns Client ID and secret on success, or an error message on failure.
 */
async function parseAuthorizationHeader(authHeader: string): Promise<ClientIdAndSecret> {
  if (!authHeader.startsWith('Basic ')) {
    return { error: 'Invalid authorization header' };
  }
  const base64Credentials = authHeader.split(' ')[1];
  const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
  const [clientId, clientSecret] = credentials.split(':');
  return { clientId, clientSecret };
}

/**
 * Tries to parse the client ID and secret from the mTLS client certificate header.
 * @param req - The HTTP request with the mTLS client certificate header.
 * @param encodedHeader - The URL encoded mTLS client certificate header.
 * @returns Client ID and secret on success, or an error message on failure.
 */
async function parseMtlsClientCertificate(req: Request, encodedHeader: string | string[]): Promise<ClientIdAndSecret> {
  if (Array.isArray(encodedHeader)) {
    return { error: 'Invalid mTLS client certificate header' };
  }

  const systemRepo = getGlobalSystemRepo();
  const clientId = req.body.client_id;
  let client: ClientApplication;
  try {
    client = await systemRepo.readResource<ClientApplication>('ClientApplication', clientId);
  } catch (err) {
    if (isNotFoundOrGone(err)) {
      return { error: 'Invalid client' };
    }
    return { error: `Error reading client: ${normalizeErrorString(err)}` };
  }

  if (!client.certificateTrustStore) {
    return { error: 'Client does not have a configured certificate trust store' };
  }

  try {
    const decodedCert = decodeURIComponent(encodedHeader);
    validateClientCert(decodedCert, client.certificateTrustStore);
  } catch (err) {
    return { error: `Invalid client certificate: ${normalizeErrorString(err)}` };
  }

  return {
    clientId,
    clientSecret: client.secret,
  };
}

async function validateClientIdAndSecret(
  res: Response,
  client: ClientApplication | undefined,
  clientSecret: string
): Promise<boolean> {
  if (!client?.secret) {
    sendTokenError(res, 'invalid_request', 'Invalid client');
    return false;
  }

  let failed = false;

  // Use a timing-safe-equal here so that we don't expose timing information which could be
  // used to infer the secret value
  if (!timingSafeEqualStr(client.secret, clientSecret)) {
    failed = true;
  }
  // Always perform a second comparison, in order to not leak timing information about the presence or absence of
  // a retiring secret
  const secondarySecret = client.retiringSecret ?? client.secret;
  if (timingSafeEqualStr(secondarySecret, clientSecret)) {
    failed = false;
  }

  if (failed) {
    sendTokenError(res, 'invalid_request', 'Invalid secret');
    return false;
  } else {
    return true;
  }
}

/**
 * Sends a successful token response.
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 * @param login - The user login.
 * @param client - The client application. Optional.
 */
async function sendTokenResponse(
  req: Request,
  res: Response,
  login: WithId<Login>,
  client?: ClientApplication
): Promise<void> {
  const config = getConfig();

  if (!login.membership) {
    sendTokenError(res, 'invalid_request', 'Invalid profile');
    return;
  }

  const systemRepo = getGlobalSystemRepo();
  const user = await systemRepo.readReference(login.user);
  const membership = await systemRepo.readReference(login.membership);

  const tokens = await getAuthTokens(user, login, membership.profile, {
    accessLifetime: client?.accessTokenLifetime,
    refreshLifetime: client?.refreshTokenLifetime,
    issuer: getProjectScopedUrl(req.originalUrl, config.issuer),
  });
  let patient = undefined;
  let encounter = undefined;
  let fhirContext = undefined;

  if (login.launch) {
    const launch = await systemRepo.readReference(login.launch);
    // Prefer identifier.value if present (for SMART apps that need a specific external identifier),
    // otherwise fall back to the FHIR resource ID
    patient = launch.patient?.identifier?.value ?? resolveId(launch.patient);
    encounter = launch.encounter?.identifier?.value ?? resolveId(launch.encounter);
    fhirContext = launch.fhirContext;
  }

  if (membership.profile?.reference?.startsWith('Patient/')) {
    patient = membership.profile.reference.replace('Patient/', '');
  }

  let fhircastProps: FhircastProps | undefined;
  if (login.scope?.includes('fhircast/')) {
    try {
      const projectId = resolveId(membership.project);
      assert(projectId, 'Membership has no project');
      fhircastProps = {
        // TODO: Figure out how to handle the split between STU2 and STU3...
        'hub.url': concatUrls(getProjectScopedUrl(req.originalUrl, config.baseUrl), 'fhircast/STU3'),
        'hub.topic': await getTopicForUser(projectId, user.id),
      };
    } catch (err: unknown) {
      // A FHIRcast scope grant must come with the hub URL and topic, so no tokens are issued without them
      getLogger().error('Failed to get FHIRcast topic for token response', {
        loginId: login.id,
        err: normalizeErrorString(err),
      });
      sendTokenError(res, normalizeErrorString(err));
      return;
    }
  }

  const { exp, iat } = parseJWTPayload(tokens.accessToken);

  res.status(200).json({
    token_type: 'Bearer',
    expires_in: (exp ?? 0) - (iat ?? 0),
    scope: login.scope,
    id_token: tokens.idToken,
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    project: membership.project,
    profile: membership.profile,
    patient,
    encounter,
    fhirContext,
    smart_style_url: config.baseUrl + 'fhir/R4/.well-known/smart-styles.json',
    need_patient_banner: !!patient,
    ...fhircastProps, // Spreads no props when FHIRcast scopes not present
  });
}

/**
 * Sends an OAuth2 response.
 * @param res - The HTTP response.
 * @param error - The error code.  See: https://datatracker.ietf.org/doc/html/rfc6749#appendix-A.7
 * @param description - The error description.  See: https://datatracker.ietf.org/doc/html/rfc6749#appendix-A.8
 * @param status - The HTTP status code.
 * @returns Reference to the HTTP response.
 */
function sendTokenError(res: Response, error: string, description?: string, status = 400): Response {
  return res.status(status).json({
    error,
    error_description: description,
  });
}

/**
 * Verifies the code challenge and verifier.
 * @param challenge - The code_challenge from the authorization.
 * @param method - The code_challenge_method from the authorization.
 * @param verifier - The code_verifier from the token request.
 * @returns True if the verifier succeeds; false otherwise.
 */
function verifyCode(challenge: string, method: string, verifier: string): boolean {
  if (method === 'plain' && challenge === verifier) {
    return true;
  }

  if (method === 'S256' && challenge === hashCode(verifier)) {
    return true;
  }

  return false;
}

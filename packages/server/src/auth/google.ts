// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { badRequest, isString, isUUID, OAuthSigningAlgorithm, Operator } from '@medplum/core';
import type { Project, ResourceType, User } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import type { JWTVerifyOptions } from 'jose';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import { getConfig } from '../config/loader';
import { sendOutcome } from '../fhir/outcomes';
import { getGlobalSystemRepo } from '../fhir/repo';
import { getLogger } from '../logger';
import type { GoogleCredentialClaims } from '../oauth/utils';
import { getUserByEmail, tryLogin } from '../oauth/utils';
import { makeValidationMiddleware, optionalStringFields, stringField } from '../util/validator';
import { isExternalAuth } from './method';
import { sendVerificationEmail } from './newuser';
import { getProjectIdByClientId, sendLoginResult } from './utils';

/*
 * Integrating Google Sign-In into your web app
 * https://developers.google.com/identity/sign-in/web/sign-in
 */

/**
 * Google JSON Web Key Set.
 * These are public certs that are used to verify Google JWTs.
 */
const JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

/**
 * Google authentication validators.
 * A request to the /auth/google endpoint is expected to satisfy these validators.
 * These values are obtained from the Google Sign-in button.
 */
export const googleValidator = makeValidationMiddleware([
  stringField('googleClientId', 'Missing googleClientId').notEmpty(),
  stringField('googleCredential', 'Missing googleCredential').notEmpty(),
  ...optionalStringFields([
    'projectId',
    'redirectUri',
    'clientId',
    'scope',
    'nonce',
    'codeChallenge',
    'codeChallengeMethod',
    'launch',
    'resourceType',
  ]),
]);

/**
 * Google authentication request handler.
 * This handles POST requests to /auth/google.
 * @param req - The request.
 * @param res - The response.
 */
export async function googleHandler(req: Request, res: Response): Promise<void> {
  // Resource type can optionally be specified.
  // If specified, only memberships of that type will be returned.
  // If not specified, all memberships will be considered.
  const resourceType = req.body.resourceType as ResourceType | undefined;

  // Project ID can come from one of three sources
  // 1) Passed in explicitly as projectId
  // 2) Implicit with clientId
  // 3) Implicit with googleClientId
  // The only rule is that they have to match
  let projectId = validateProjectId(req.body.projectId);
  const clientId = req.body.clientId;
  projectId = await getProjectIdByClientId(clientId, projectId);

  const googleClientId = req.body.googleClientId;
  if (googleClientId !== getConfig().googleClientId) {
    // If the Google Client ID is not the main Medplum Client ID,
    // then it must be associated with a Project.
    // The user can only authenticate with that project.
    const projects = await getProjectsByGoogleClientId(googleClientId, projectId);
    if (projects.length === 0) {
      sendOutcome(res, badRequest('Invalid googleClientId'));
      return;
    }

    if (projects.length > 1) {
      getLogger().warn('Google client ID matches multiple projects', {
        googleClientId,
        projectIds: projects.map((p) => p.id),
      });
      sendOutcome(res, badRequest('projectId or clientId is required'));
      return;
    }

    projectId = projects[0].id;
  }

  const googleJwt = req.body.googleCredential as string;

  const verifyOptions: JWTVerifyOptions = {
    issuer: 'https://accounts.google.com',
    algorithms: [OAuthSigningAlgorithm.RS256],
    audience: googleClientId,
  };

  let result;
  try {
    result = await jwtVerify(googleJwt, JWKS, verifyOptions);
  } catch (err) {
    sendOutcome(res, badRequest((err as Error).message));
    return;
  }

  const claims = result.payload as GoogleCredentialClaims;
  const email = claims.email.toLowerCase();

  const externalAuth = await isExternalAuth(email);
  if (externalAuth) {
    res.status(200).json(externalAuth);
    return;
  }

  let user = await getUserByEmail(email, projectId);
  if (!user) {
    if (!req.body.createUser) {
      sendOutcome(res, badRequest('User not found'));
      return;
    }
    if (getConfig().registerEnabled === false && (!projectId || projectId === 'new')) {
      // Explicitly check for "false" because the config value may be undefined
      sendOutcome(res, badRequest('Registration is disabled'));
      return;
    }
    if (getConfig().newProjectRegistrationEnabled === false && (!projectId || projectId === 'new')) {
      sendOutcome(res, badRequest('New project registration is disabled'));
      return;
    }
    const systemRepo = getGlobalSystemRepo();
    user = await systemRepo.createResource<User>({
      resourceType: 'User',
      firstName: claims.given_name,
      lastName: claims.family_name,
      email,
      // Google has already established that the user owns this address, so accept its
      // assertion rather than asking for a second proof. Anything but a verified claim
      // is falsy here and falls through to the email verification below.
      emailVerified: claims.email_verified,
      project: projectId && projectId !== 'new' ? { reference: 'Project/' + projectId } : undefined,
      meta: projectId && projectId !== 'new' ? { project: projectId } : undefined,
    });
  } else if (claims.email_verified && !user.emailVerified) {
    // Accept Google's assertion for accounts that predate it too, so a user invited or
    // provisioned before this is not left permanently unverified. Only ever upgrades: a
    // user who verified with Medplum is never downgraded by a false or missing claim.
    user = await getGlobalSystemRepo().patchResource<User>('User', user.id, [
      { op: 'add', path: '/emailVerified', value: true },
    ]);
  }

  const login = await tryLogin({
    authMethod: 'google',
    email,
    googleCredentials: claims,
    projectId,
    clientId,
    resourceType,
    scope: req.body.scope ?? 'openid offline_access',
    nonce: req.body.nonce || randomUUID(),
    launchId: req.body.launch,
    codeChallenge: req.body.codeChallenge,
    codeChallengeMethod: req.body.codeChallengeMethod,
    redirectUri: req.body.redirectUri,
    remoteAddress: req.ip,
    userAgent: req.get('User-Agent'),
    allowNoMembership: req.body.createUser || projectId === 'new',
    pictureUrl: claims.picture,
  });

  if (
    getConfig().requireVerifiedEmailForProjectCreation &&
    req.body.createUser &&
    projectId === 'new' &&
    !user.emailVerified
  ) {
    await sendVerificationEmail(user, login);
    res.status(200).json({ login: login.id, emailVerificationRequired: true });
    return;
  }

  await sendLoginResult(res, login);
}

function validateProjectId(inputProjectId: unknown): string | undefined {
  return isString(inputProjectId) && (isUUID(inputProjectId) || inputProjectId === 'new') ? inputProjectId : undefined;
}

function getProjectsByGoogleClientId(
  googleClientId: string,
  projectId: string | undefined
): Promise<WithId<Project>[]> {
  const filters = [
    {
      code: 'google-client-id',
      operator: Operator.EQUALS,
      value: googleClientId,
    },
  ];

  if (projectId) {
    filters.push({
      code: '_id',
      operator: Operator.EQUALS,
      value: projectId,
    });
  }

  const systemRepo = getGlobalSystemRepo();
  return systemRepo.searchResources<Project>({ resourceType: 'Project', filters });
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { ProfileResource, WithId } from '@medplum/core';
import { concatUrls, forbidden, isUUID, OperationOutcomeError, unauthorized } from '@medplum/core';
import type {
  Bot,
  ClientApplication,
  Login,
  Project,
  ProjectMembership,
  SmartAppLaunch,
  UserConfiguration,
} from '@medplum/fhirtypes';
import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'node:http';
import { getConfig } from '../config/loader';
import { AuthenticatedRequestContext, getRequestContext } from '../context';
import type { Repository } from '../fhir/repo';
import { getNormalizedPath, getProjectIdFromUrl } from '../util/url';
import { getLoginForAccessToken, getLoginForBasicAuth } from './utils';

export type AuthState = {
  login: Login;
  project: WithId<Project>;
  membership: WithId<ProjectMembership>;
  profile?: WithId<ProfileResource | Bot | ClientApplication>;
  userConfig: UserConfiguration;
  accessToken?: string;
  smartAppLaunch?: WithId<SmartAppLaunch>;

  onBehalfOf?: WithId<ProfileResource>;
  onBehalfOfMembership?: WithId<ProjectMembership>;
};

export type AuthenticationResult = {
  authState: AuthState;
  repo: Repository;
};

export const PROMPT_BASIC_AUTH_PARAM = '_medplum-prompt-basic-auth';

export function authenticateRequest(req: Request, res: Response, next: NextFunction): void {
  const ctx = getRequestContext();
  if (ctx instanceof AuthenticatedRequestContext) {
    const projectId = getProjectIdFromUrl(req.originalUrl);
    if (projectId && projectId !== ctx.project.id) {
      next(new OperationOutcomeError(forbidden));
      return;
    }
    next();
  } else {
    const requestAuthScheme = req.headers.authorization?.split(' ')[0] ?? 'Bearer';
    const responseAuthScheme = res.req.query[PROMPT_BASIC_AUTH_PARAM] ? 'Basic' : requestAuthScheme;
    const { baseUrl } = getConfig();
    let challenge = `${responseAuthScheme} realm="${baseUrl}"`;
    if (responseAuthScheme.toLowerCase() === 'bearer') {
      challenge += `, resource_metadata="${getResourceMetadataUrl(req.originalUrl, baseUrl)}"`;
    }
    res.set('WWW-Authenticate', challenge);
    next(new OperationOutcomeError(unauthorized));
  }
}

/**
 * Returns the RFC 9728 protected resource metadata URL for a request.
 * Uses the path-inserted form (RFC 9728 section 3.1), so that the metadata's resource is identical
 * to the requested URL, as section 3.3 requires when clients follow the WWW-Authenticate challenge.
 * @param originalUrl - The request URL, including any `/api` and `/projects/{projectId}` prefixes.
 * @param baseUrl - The server base URL.
 * @returns The protected resource metadata URL.
 */
function getResourceMetadataUrl(originalUrl: string, baseUrl: string): string {
  const projectId = getProjectIdFromUrl(originalUrl);
  const scoped = !!projectId && isUUID(projectId);
  const metadataBaseUrl = scoped ? concatUrls(baseUrl, `projects/${projectId}/`) : baseUrl;
  const resourcePath = scoped
    ? getNormalizedPath(originalUrl)
    : originalUrl.split('?', 1)[0].replace(/^\/api(?=\/)/, '');
  const suffix = resourcePath === '/' ? '' : resourcePath;
  // Round-trip through URL to percent-encode characters such as quotes that cannot appear in the header
  return new URL(concatUrls(metadataBaseUrl, '.well-known/oauth-protected-resource' + suffix)).href;
}

export async function authenticateTokenImpl(req: Request): Promise<AuthenticationResult | undefined> {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return undefined;
  }

  const [tokenType, token] = authHeader.split(' ');
  if (!tokenType || !token) {
    return undefined;
  }

  if (tokenType === 'Bearer') {
    return getLoginForAccessToken(req, token);
  }

  if (tokenType === 'Basic') {
    return getLoginForBasicAuth(req, token);
  }

  return undefined;
}

export function isExtendedMode(req: Request | IncomingMessage): boolean {
  return req.headers['x-medplum'] === 'extended';
}

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { concatUrls, OAuthGrantType, OAuthSigningAlgorithm, OAuthTokenAuthMethod } from '@medplum/core';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { apiCatalogHandler } from './api-catalog';
import { getConfig } from './config/loader';
import { smartConfigurationHandler, smartStylingHandler } from './fhir/smart';
import { aiCatalogHandler } from './mcp/server-card';
import { getJwks } from './oauth/keys';
import { getProjectScopedUrl } from './util/url';

export const wellKnownRouter = Router();

wellKnownRouter.get('/jwks.json', (_req: Request, res: Response) => {
  res.status(200).json(getJwks());
});

function handleOAuthConfig(req: Request, res: Response): void {
  const config = getConfig();
  res.status(200).json({
    issuer: getProjectScopedUrl(req.originalUrl, config.issuer),
    authorization_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.authorizeUrl),
    token_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.tokenUrl),
    userinfo_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.userInfoUrl),
    jwks_uri: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.jwksUrl),
    introspection_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.introspectUrl),
    registration_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.registerUrl),
    id_token_signing_alg_values_supported: [
      OAuthSigningAlgorithm.ES256,
      OAuthSigningAlgorithm.ES384,
      OAuthSigningAlgorithm.HS256,
      OAuthSigningAlgorithm.RS256,
    ],
    grant_types_supported: [
      OAuthGrantType.ClientCredentials,
      OAuthGrantType.AuthorizationCode,
      OAuthGrantType.RefreshToken,
      OAuthGrantType.TokenExchange,
    ],
    response_types_supported: ['code', 'id_token', 'token id_token'],
    subject_types_supported: ['pairwise', 'public'],
    scopes_supported: ['openid', 'profile', 'email', 'phone', 'address'],
    token_endpoint_auth_methods_supported: [
      OAuthTokenAuthMethod.ClientSecretBasic,
      OAuthTokenAuthMethod.ClientSecretPost,
      OAuthTokenAuthMethod.PrivateKeyJwt,
    ],
    request_object_signing_alg_values_supported: ['none'],
    code_challenge_methods_supported: ['S256', 'plain'],
  });
}

const PROTECTED_RESOURCE_PATH = '/oauth-protected-resource';

function handleOauthProtectedResource(req: Request, res: Response): void {
  const config = getConfig();
  const baseUrl = getProjectScopedUrl(req.originalUrl, config.baseUrl);

  // RFC 9728 section 3.1: path-inserted form, e.g. /.well-known/oauth-protected-resource/mcp/stream
  const pathSuffix = req.path.substring(PROTECTED_RESOURCE_PATH.length + 1);
  let resource = pathSuffix ? concatUrls(baseUrl, pathSuffix) : baseUrl;

  const requestedResource = req.query.resource;
  if (requestedResource) {
    if (typeof requestedResource !== 'string' || !requestedResource.startsWith(baseUrl)) {
      res.status(400).send('Invalid resource URL');
      return;
    }
    resource = requestedResource;
  }

  res.status(200).json({
    resource,
    issuer: getProjectScopedUrl(req.originalUrl, config.issuer),
    authorization_servers: [getProjectScopedUrl(req.originalUrl, config.issuer)],
    scopes_supported: ['openid', 'profile', 'email', 'phone', 'address'],
    bearer_methods_supported: ['header'],
    introspection_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.introspectUrl),
  });
}

// RFC 9727 API catalog
// Express routes HEAD requests to the GET handler, which is how HEAD support is provided.
wellKnownRouter.get('/api-catalog', apiCatalogHandler);

// MCP AI Catalog, which points at the MCP Server Card.
// Always served, but lists the card only when MCP is enabled, which is also when app.ts registers the card route.
wellKnownRouter.get('/ai-catalog.json', aiCatalogHandler);

wellKnownRouter.get('/oauth-authorization-server', handleOAuthConfig);
wellKnownRouter.get('/openid-configuration', handleOAuthConfig);
wellKnownRouter.get(PROTECTED_RESOURCE_PATH, handleOauthProtectedResource);
wellKnownRouter.get(`${PROTECTED_RESOURCE_PATH}/*path`, handleOauthProtectedResource);

// SMART-on-FHIR configuration
// Medplum hosts the SMART well-known both at the root and at the /fhir/R4 paths.
// See: https://build.fhir.org/ig/HL7/smart-app-launch/conformance.html#sample-request
wellKnownRouter.get('/smart-configuration', smartConfigurationHandler);
wellKnownRouter.get('/smart-styles.json', smartStylingHandler);

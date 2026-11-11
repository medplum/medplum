// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type cors from 'cors';
import type { Request } from 'express';
import { getConfig } from './config/loader';
import { getNormalizedPath } from './util/url';

const exposedHeaders = [
  'Content-Location',
  'ETag',
  'Last-Modified',
  'Location',
  'RateLimit',
  // Lets browser clients read RFC 9728 resource_metadata from 401 challenges
  'WWW-Authenticate',
  'X-Request-Id',
  'X-Trace-Id',
];

/**
 * CORS configuration.
 * @param req - The express request.
 * @param callback - The cors plugin callback.
 */
export const corsOptions: cors.CorsOptionsDelegate<Request> = (req, callback) => {
  const origin = req.header('Origin');
  const allow = isOriginAllowed(origin) && isPathAllowed(getNormalizedPath(req.path));
  if (allow) {
    callback(null, { origin, credentials: true, exposedHeaders, maxAge: 600 });
  } else {
    callback(null, { origin: false });
  }
};

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }

  const config = getConfig();
  if (origin === new URL(config.appBaseUrl).origin || config.allowedOrigins === '*') {
    return true;
  }

  if (config.allowedOrigins) {
    const whitelist = config.allowedOrigins.split(',');
    return whitelist.some((item) => item.trim() === origin);
  }

  return false;
}

const prefixes = [
  '/.well-known/',
  '/admin/',
  '/ai/',
  '/auth/',
  '/cds-services',
  '/dicomweb/',
  '/email/',
  '/fhir/',
  '/fhircast/',
  // The `/api` variant is spelled out because subscribers pointed at the FHIRcast alias
  // send preflights to `/api/hub` rather than the root-mounted `/hub`.
  '/hub',
  '/api/hub',
  '/oauth2/',
  '/keyvalue/',
  '/mcp/',
  '/shl/',
  '/storage/',
];

function isPathAllowed(path: string): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix));
}

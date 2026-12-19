// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { concatUrls } from '@medplum/core';
import ipaddr from 'ipaddr.js';
import dns from 'node:dns';
import type { Dispatcher } from 'undici';
import { Agent, buildConnector, Dispatcher1Wrapper } from 'undici';
import { getConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';

export interface OutboundUrlValidationOptions {
  readonly allowHttp?: boolean;
  readonly allowUnsafeHostname?: boolean;
}

const connector = buildConnector({});

// The DOM RequestInit type used by built-in fetch does not include Undici's
// dispatcher option, even though Node's fetch accepts it.
type FetchInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

/**
 * Returns the project ID from a project-scoped API path.
 * @param url - Request URL, optionally including a query string.
 * @returns The project ID, or undefined if the URL is not project scoped.
 */
export function getProjectIdFromUrl(url: string): string | undefined {
  const segments = url.split('?', 1)[0].split('/');
  const index = segments[1] === 'api' ? 2 : 1;
  return segments[index] === 'projects' ? segments[index + 1] : undefined;
}

/**
 * Checks a project against the project in a request URL, as `authenticateRequest` does for the caller of HTTP requests.
 * @param url - The HTTP or WebSocket upgrade request URL.
 * @param projectId - The project of the caller, or of the resource being accessed.
 * @returns True if the URL is not project scoped, or is scoped to the given project.
 */
export function isProjectAllowedByUrl(url: string | undefined, projectId: string | undefined): boolean {
  const urlProjectId = getProjectIdFromUrl(url ?? '');
  return !urlProjectId || urlProjectId === projectId;
}

/**
 * Removes the optional `/api` and `/projects/{projectId}` mount prefixes from a request URL.
 * @param url - Request URL, optionally including a query string.
 * @returns The normalized request path.
 */
export function getNormalizedPath(url: string): string {
  const path = url.split('?', 1)[0];
  const segments = path.split('/');
  let index = 1;

  if (segments[index] === 'api') {
    index++;
  }
  if (segments[index] === 'projects' && segments[index + 1]) {
    index += 2;
  }

  return '/' + segments.slice(index).join('/');
}

/**
 * Adds the request's project scope to an internal server URL.
 * @param requestUrl - The incoming request URL.
 * @param baseUrl - The configured base URL for the target URL.
 * @param targetUrl - The URL to scope. Defaults to the base URL.
 * @returns The target URL with the request's project scope, if present.
 */
export function getProjectScopedUrl(requestUrl: string, baseUrl: string, targetUrl = baseUrl): string {
  const projectId = getProjectIdFromUrl(requestUrl);
  if (!projectId || !targetUrl.startsWith(baseUrl)) {
    return targetUrl;
  }

  const projectBaseUrl = concatUrls(baseUrl, `projects/${projectId}/`);
  return concatUrls(projectBaseUrl, targetUrl.substring(baseUrl.length));
}

export function createSafeConnect(connect: buildConnector.connector = connector): buildConnector.connector {
  return (options, callback) => {
    if (options.protocol !== 'https:') {
      callback(new Error('Outbound request blocked: HTTPS is required'), null);
      return;
    }

    if (isUnsafeHostname(options.hostname)) {
      callback(new Error(`Outbound request to unsafe hostname ${options.hostname} is blocked`), null);
      return;
    }

    dns.lookup(options.hostname, { all: true }, (err, addresses) => {
      if (err) {
        callback(err, null);
        return;
      }

      if (addresses.some(({ address }) => isUnsafeIpAddress(address))) {
        callback(new Error(`Outbound request to unsafe address ${options.hostname} is blocked`), null);
        return;
      }

      const [{ address }] = addresses;
      connect({ ...options, hostname: address, servername: options.hostname }, callback);
    });
  };
}

// Node's built-in fetch uses the legacy (v1) dispatcher handler API, so the undici 8 Agent must be wrapped.
// Dispatcher1Wrapper already forces HTTP/1.1 for v1 consumers. allowH2: false keeps that explicit in case the wrapper changes.
export const safeAgent = new Dispatcher1Wrapper(
  new Agent({
    allowH2: false,
    connect: createSafeConnect(),
  })
);

// Without SSRF checks, but still on undici 8 rather than Node's bundled undici.
const unsafeAgent = new Dispatcher1Wrapper(new Agent({ allowH2: false }));

/**
 * Performs an outbound fetch with SSRF-safe connection handling unless unsafe outbound requests are explicitly allowed.
 * @param input - Fetch input.
 * @param init - Fetch options.
 * @returns Fetch response.
 */
export function safeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const dispatcher = getConfig().allowUnsafeOutbound ? unsafeAgent : safeAgent;
  return fetch(input, { ...init, dispatcher } as FetchInitWithDispatcher);
}

/**
 * Performs static outbound URL checks before enqueueing async jobs.
 * This prevents known-bad jobs from consuming retry attempts while leaving DNS and redirect safety to safeAgent.
 * @param value - URL string.
 * @param config - Server configuration.
 * @returns True if the URL should be queued for outbound fetch.
 */
export function isAllowedOutboundUrlForQueue(
  value: string,
  config: Pick<ServerConfig, 'allowUnsafeOutbound'>
): boolean {
  try {
    validateOutboundUrl(value, {
      allowHttp: config.allowUnsafeOutbound,
      allowUnsafeHostname: config.allowUnsafeOutbound,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses and validates an outbound URL without making network calls.
 *
 * @param value - URL string or URL instance.
 * @param options - Validation options.
 * @returns Parsed URL.
 */
export function validateOutboundUrl(value: string | URL, options: OutboundUrlValidationOptions = {}): URL {
  let url: URL;
  try {
    url = value instanceof URL ? value : new URL(value);
  } catch {
    throw new Error('Invalid URL: must be an absolute URL');
  }

  if (url.protocol !== 'https:') {
    if (!(options.allowHttp && url.protocol === 'http:')) {
      throw new Error('Invalid URL: HTTPS is required');
    }
  }

  if (!options.allowUnsafeHostname && isUnsafeHostname(url.hostname)) {
    throw new Error('Invalid URL: unsafe hostname');
  }

  return url;
}

/**
 * Checks whether a hostname should be rejected for outbound requests.
 *
 * @param hostname - URL hostname.
 * @returns True when the hostname is localhost or an unsafe literal IP address.
 */
export function isUnsafeHostname(hostname: string): boolean {
  const normalizedHostname = stripIpv6Brackets(hostname).toLowerCase();
  if (
    normalizedHostname === 'localhost' ||
    normalizedHostname === 'localhost.localdomain' ||
    normalizedHostname.endsWith('.localhost')
  ) {
    return true;
  }
  return isUnsafeIpAddress(normalizedHostname);
}

/**
 * Checks whether an IP address is not globally routable and should be rejected for outbound requests.
 *
 * @param address - IPv4 or IPv6 address.
 * @returns True when the IP address is loopback, private, link-local, multicast, or reserved.
 */
export function isUnsafeIpAddress(address: string): boolean {
  const normalizedAddress = stripIpv6Brackets(address).toLowerCase();
  if (!ipaddr.isValid(normalizedAddress)) {
    return false;
  }
  const parsedAddress = ipaddr.process(normalizedAddress);
  if (parsedAddress.kind() === 'ipv4' && parsedAddress.match(ipaddr.parse('198.18.0.0'), 15)) {
    return true;
  }
  return parsedAddress.range() !== 'unicast';
}

/**
 * Returns true if the remote address matches the rule value.
 * @param remoteAddress - The login remote address.
 * @param ruleValue - The IP Access Rule value.
 * @returns True if the remote address matches the rule value; otherwise false.
 */
export function matchesIpAccessRule(remoteAddress: string, ruleValue: string): boolean {
  const prefix = ruleValue.endsWith('.') ? ruleValue : ruleValue + '.';
  return ruleValue === '*' || ruleValue === remoteAddress || remoteAddress.startsWith(prefix);
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

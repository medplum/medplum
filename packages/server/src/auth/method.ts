// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { OperationOutcomeError, Operator, badRequest, escapeSearchValue } from '@medplum/core';
import type { DomainConfiguration } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { getConfig } from '../config/loader';
import { getGlobalSystemRepo } from '../fhir/repo';
import { globalLogger } from '../logger';
import { emailField, makeValidationMiddleware } from '../util/validator';

/*
 * The method handler is used to determine available login methods.
 * This is an unauthorized endpoint that does not require a login.
 * We do not leak the existence of a user account, but we do leak the existince of domain configurations.
 * For example, an unauthenticated user could determine if "foo.com" has a domain configuration.
 */

export const methodValidator = makeValidationMiddleware([emailField()]);

export async function methodHandler(req: Request, res: Response): Promise<void> {
  const externalAuth = await isExternalAuth(req.body.email);
  if (externalAuth) {
    // Return the authorization URL
    // This indicates the client should redirect to the authorization URL
    res.status(200).json(externalAuth);
    return;
  }

  // Send empty response indication no information available
  // This indicates the client should proceed with the default login flow
  res.status(200).json({});
}

/**
 * Checks if the given email address is configured for external authentication.
 * @param email - The user email address.
 * @returns External auth url if available. Otherwise undefined.
 */
export async function isExternalAuth(email: string): Promise<{ domain: string; authorizeUrl: string } | undefined> {
  const domain = getEmailDomain(email);
  const domainConfig = await getDomainConfiguration(domain);
  if (!domainConfig) {
    return undefined;
  }

  const idp = domainConfig.identityProvider;
  if (!idp?.authorizeUrl || !idp.clientId) {
    return undefined;
  }

  try {
    const url = new URL(idp.authorizeUrl);
    url.searchParams.set('client_id', idp.clientId);
    url.searchParams.set('redirect_uri', getConfig().baseUrl + 'auth/external');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid profile email');
    return { domain, authorizeUrl: url.toString() };
  } catch (err) {
    globalLogger.error(`Error constructing URL for domain ${domain}: ${err}`);
    throw new OperationOutcomeError(badRequest('Failed to construct URL for the domain'));
  }
}

/**
 * Returns true if the email address's domain signs in through an external identity provider.
 * Unlike isExternalAuth, this does not build the authorize URL, so a malformed URL does not throw.
 * @param email - The user email address.
 * @returns True if password sign-in is not allowed for the email address.
 */
export async function hasExternalAuth(email: string): Promise<boolean> {
  const idp = (await getDomainConfiguration(getEmailDomain(email)))?.identityProvider;
  return Boolean(idp?.authorizeUrl && idp.clientId);
}

function getEmailDomain(email: string): string {
  // The local part of an email address can contain a quoted "@", so the domain starts after the last one.
  // Domain names are case-insensitive, so normalize to lowercase. The returned domain is carried in the
  // external auth state and compared against the (lowercased) email from the identity provider.
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/**
 * Returns the domain configuration for the given domain name.
 * @param domain - The domain name.
 * @returns The domain configuration for the domain name if available.
 */
export async function getDomainConfiguration(domain: string): Promise<DomainConfiguration | undefined> {
  const systemRepo = getGlobalSystemRepo();
  const results = await systemRepo.search<DomainConfiguration>({
    resourceType: 'DomainConfiguration',
    filters: [
      {
        code: 'domain',
        operator: Operator.EQUALS,
        value: escapeSearchValue(domain.toLowerCase()),
      },
    ],
  });
  return results.entry?.[0]?.resource;
}

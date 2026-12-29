// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

/*
 * Parse HL7 SMART scope strings.
 * https://build.fhir.org/ig/HL7/smart-app-launch/scopes-and-launch-context.html
 */

import {
  AccessPolicyInteraction,
  badRequest,
  ContentType,
  deepClone,
  EMPTY,
  getSearchParameters,
  OAuthGrantType,
  OAuthSigningAlgorithm,
  OAuthTokenAuthMethod,
  OperationOutcomeError,
  projectAdminResourceTypes,
  readInteractions,
  splitN,
} from '@medplum/core';
import type { AccessPolicy, AccessPolicyResource, Reference } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { getConfig } from '../config/loader';
import { getLogger } from '../logger';
import type { AuthState } from '../oauth/middleware';
import { LogThrottle } from '../util/logthrottle';
import { getProjectScopedUrl } from '../util/url';
import type { PopulatedAccessPolicy } from './accesspolicy';

export const SMART_SCOPES_SUPPORTED = [
  'patient/*.cruds',
  'user/*.cruds',
  'system/*.cruds',
  'openid',
  'fhirUser',
  'launch',
  'launch/patient',
  'offline_access',
  'online_access',
];

const smartScopeFormat = /^(patient|user|system)\/(\w+|\*)\.(read|write|c?r?u?d?s?|\*)$/;

const missingPatientContext = 'Missing patient context for patient/ scope';

const scopeParamsLogThrottle = new LogThrottle(10 * 60 * 1000); // 10 minute window

/**
 * Resource types whose access is granted by `ImagingStudy` scopes.
 * There are no SMART scopes for DICOM, so an `ImagingStudy` scope also covers the DICOMweb resources that hold
 * the study's content, as narrowed by the access policy.
 */
const imagingStudyScopedResourceTypes = ['DicomStudy', 'DicomSeries', 'DicomInstance'];

// `Type/id`, with the FHIR id format; excludes search syntax such as `,` (OR) and `\` (escape)
const literalReferenceFormat = /^[A-Z][A-Za-z]*\/[A-Za-z0-9\-.]{1,64}$/;

export interface SmartScope {
  readonly permissionType: 'patient' | 'user' | 'system';
  readonly resourceType: string;
  readonly scope: string;
  readonly params?: [string, string][];
}

/**
 * Handles requests for the SMART configuration.
 * See: https://build.fhir.org/ig/HL7/smart-app-launch/conformance.html
 * See: https://build.fhir.org/ig/HL7/smart-app-launch/scopes-and-launch-context.html
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 */
export function smartConfigurationHandler(req: Request, res: Response): void {
  const config = getConfig();
  res
    .status(200)
    .contentType(ContentType.JSON)
    .json({
      issuer: getProjectScopedUrl(req.originalUrl, config.issuer),
      jwks_uri: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.jwksUrl),
      authorization_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.authorizeUrl),
      grant_types_supported: [
        OAuthGrantType.ClientCredentials,
        OAuthGrantType.AuthorizationCode,
        OAuthGrantType.RefreshToken,
        OAuthGrantType.TokenExchange,
      ],
      token_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.tokenUrl),
      token_endpoint_auth_methods_supported: [
        OAuthTokenAuthMethod.ClientSecretBasic,
        OAuthTokenAuthMethod.ClientSecretPost,
        OAuthTokenAuthMethod.PrivateKeyJwt,
      ],
      token_endpoint_auth_signing_alg_values_supported: [
        OAuthSigningAlgorithm.RS256,
        OAuthSigningAlgorithm.RS384,
        OAuthSigningAlgorithm.ES384,
      ],
      scopes_supported: SMART_SCOPES_SUPPORTED,
      response_types_supported: ['code'],
      introspection_endpoint: getProjectScopedUrl(req.originalUrl, config.baseUrl, config.introspectUrl),
      capabilities: [
        'authorize-post',
        'permission-v1',
        'permission-v2',
        'client-confidential-asymmetric',
        'client-confidential-symmetric',
        'client-public',
        'context-banner',
        'context-ehr-patient',
        'context-ehr-encounter',
        'context-standalone-patient',
        'context-style',
        'launch-ehr',
        'launch-standalone',
        'permission-offline',
        'permission-patient',
        'permission-user',
        'sso-openid-connect',
        // SMART Imaging Access: https://build.fhir.org/ig/argonautproject/smart-imaging/en/
        'smart-imaging-access',
      ],
      code_challenge_methods_supported: ['S256'],
    });
}

/**
 * Handles requests for the SMART App Styling.
 * See: https://build.fhir.org/ig/HL7/smart-app-launch/scopes-and-launch-context.html#styling
 * @param _req - The HTTP request.
 * @param res - The HTTP response.
 */
export function smartStylingHandler(_req: Request, res: Response): void {
  res.status(200).contentType(ContentType.JSON).json({
    color_background: '#edeae3',
    color_error: '#9e2d2d',
    color_highlight: '#69b5ce',
    color_modal_backdrop: '',
    color_success: '#498e49',
    color_text: '#303030',
    dim_border_radius: '6px',
    dim_font_size: '13px',
    dim_spacing_size: '20px',
    font_family_body: "Georgia, Times, 'Times New Roman', serif",
    font_family_heading: "'HelveticaNeue-Light', Helvetica, Arial, 'Lucida Grande', sans-serif;",
  });
}

/**
 * Parses an OAuth scope string into a list of SMART scopes.
 * Only includes SMART scopes, all other scopes are ignored.
 * @param scope - The OAuth scope string.
 * @returns Array of SMART scopes.
 */
export function parseSmartScopes(scope: string | undefined): SmartScope[] {
  const result: SmartScope[] = [];

  for (const scopeTerm of scope?.split(' ') ?? EMPTY) {
    const parsed = parseSmartScopeString(scopeTerm);
    if (parsed) {
      result.push(parsed);
    }
  }

  return result;
}

export function parseSmartScopeString(scope: string): SmartScope | undefined {
  const [baseScope, query] = splitN(scope, '?', 2);
  const match = smartScopeFormat.exec(baseScope);

  if (!match) {
    return undefined;
  }

  const params = query ? [...new URLSearchParams(query)] : [];

  return {
    permissionType: match[1] as 'patient' | 'user' | 'system',
    resourceType: match[2],
    scope: normalizeV2ScopeString(match[3]),
    params: params.length > 0 ? params : undefined,
  };
}

function normalizeV2ScopeString(str: string): string {
  switch (str) {
    case '*':
      return 'cruds';
    case 'read':
      return 'rs';
    case 'write':
      return 'cud';
    default:
      return str;
  }
}

/**
 * Applies SMART scopes to an AccessPolicy.
 * If there are no SMART scopes, the AccessPolicy is returned unmodified.
 * Otherwise, each resource entry of the AccessPolicy is narrowed by each matching SMART scope,
 * producing one output entry per (entry, scope) pair; entries matching no SMART scope are removed.
 * Narrowing only adds search filters or removes interactions, so it never widens access.
 * @param accessPolicy - The original access policy.
 * @param authState - The user's authentication state.
 * @returns Updated access policy with the OAuth scope(s) applied.
 */
export function applySmartScopes(accessPolicy: PopulatedAccessPolicy, authState: AuthState): PopulatedAccessPolicy {
  const scope = authState.login.scope;
  const smartScopes = parseSmartScopes(scope);
  if (smartScopes.length === 0) {
    // No SMART scopes, so no changes to the access policy
    return accessPolicy;
  }
  const context = getPatientContext(authState);
  if (!context && smartScopes.some((scope) => scope.permissionType === 'patient')) {
    // `patient/` scopes are scoped to a single patient compartment, which cannot be resolved without a context
    throw new OperationOutcomeError(badRequest(missingPatientContext));
  }
  checkScopeParams(smartScopes, authState);

  // Build an access policy that is the intersection of the existing access policy and the SMART scopes
  return intersectSmartScopes(accessPolicy, addImagingStudyScopedTypes(smartScopes), context);
}

/**
 * Modifiers that the in-memory access policy check evaluates, by search parameter type.
 * A resource the database returns for a scope parameter must also match in memory, or hidden fields are not removed.
 * The in-memory check may match more than the database (e.g. `string` matches substrings, not prefixes).
 */
const scopeParamModifiers: Record<string, string[]> = {
  reference: ['', 'not', 'missing'],
  string: ['', 'not', 'missing'],
  token: ['', 'not', 'missing'],
  uri: ['', 'not', 'missing'],
  date: ['', 'missing'],
};

/**
 * Rejects SMART scope search parameters that the access policy cannot evaluate in memory, and logs the rest.
 * @param scopes - The parsed SMART scopes.
 * @param authState - The user's authentication state.
 */
function checkScopeParams(scopes: SmartScope[], authState: AuthState): void {
  const scopesWithParams: string[] = [];
  for (const s of scopes) {
    if (!s.params) {
      continue;
    }
    const searchParams = s.resourceType === '*' ? undefined : getSearchParameters(s.resourceType);
    const keys: string[] = [];
    for (const [key] of s.params) {
      const [code, modifier = ''] = splitN(key, ':', 2);
      const searchParam = searchParams?.[code];
      if (!searchParam || !scopeParamModifiers[searchParam.type]?.includes(modifier)) {
        throw new OperationOutcomeError(badRequest(`Unsupported search parameter in SMART scope: ${key}`));
      }
      keys.push(key);
    }
    scopesWithParams.push(`${s.permissionType}/${s.resourceType}.${s.scope}?${keys.join('&')}`);
  }
  if (scopesWithParams.length === 0) {
    return;
  }
  const { project, login } = authState;
  scopeParamsLogThrottle.maybeLog(`${project.id}|${login.id}`, (suppressed) =>
    getLogger().warn('SMART scope with search parameters', {
      project: project.id,
      login: login.id,
      client: login.client?.reference,
      scopes: scopesWithParams,
      suppressed,
    })
  );
}

/**
 * Adds a scope for each resource type that `ImagingStudy` scopes grant access to.
 * Scopes with search parameters are not added, because the parameters are defined for `ImagingStudy` only.
 * @param scopes - The parsed SMART scopes.
 * @returns The scopes, plus the added scopes.
 */
function addImagingStudyScopedTypes(scopes: SmartScope[]): SmartScope[] {
  let expanded: SmartScope[] | undefined;
  for (const s of scopes) {
    if (s.resourceType === 'ImagingStudy' && !s.params) {
      expanded ??= scopes.slice();
      for (const resourceType of imagingStudyScopedResourceTypes) {
        expanded.push({ ...s, resourceType });
      }
    }
  }
  return expanded ?? scopes;
}

/**
 * Resolves the Patient context for the login, from the SMART App Launch context or the user's own profile.
 * @param authState - The user's authentication state.
 * @returns The Patient context reference string, if a valid one is available.
 */
function getPatientContext(authState: AuthState): string | undefined {
  const membership = authState.onBehalfOfMembership ?? authState.membership;
  for (const candidate of [authState.smartAppLaunch?.patient, membership.profile]) {
    const reference = getLiteralReference(candidate);
    if (reference?.startsWith('Patient/')) {
      return reference;
    }
  }
  return undefined;
}

/**
 * Returns the reference string if it is a single literal `Type/id` reference, which is safe to use as a search value.
 * Any other string could be parsed as search syntax, e.g. `Patient/a,Patient/b` would match either Patient.
 * @param reference - The reference to check.
 * @returns The reference string, or undefined if it is not a single literal reference.
 */
function getLiteralReference(reference: Reference | undefined): string | undefined {
  const value = reference?.reference;
  return value && literalReferenceFormat.test(value) ? value : undefined;
}

function intersectSmartScopes(
  accessPolicy: AccessPolicy,
  smartScopes: SmartScope[],
  context?: string
): PopulatedAccessPolicy {
  const result: PopulatedAccessPolicy = { ...accessPolicy, resource: [] };
  for (const entry of accessPolicy.resource ?? EMPTY) {
    const isWildcard = entry.resourceType === '*';
    // A wildcard entry is expanded to each scope's resource type; it never covers project admin resource types
    const scopes = isWildcard
      ? smartScopes.filter((s) => !projectAdminResourceTypes.includes(s.resourceType))
      : getScopesForResourceType(smartScopes, entry.resourceType);
    for (const scope of scopes) {
      const narrowed = narrowEntry(entry, isWildcard ? scope.resourceType : entry.resourceType, scope, context);
      if (narrowed) {
        result.resource.push(narrowed);
      }
    }
  }
  return result;
}

/**
 * FHIR interactions granted by each SMART v2 permission letter.
 * See: https://hl7.org/fhir/smart-app-launch/STU2.2/scopes-and-launch-context.html#scopes-for-requesting-fhir-resources
 */
const scopePermissionInteractions = {
  c: [AccessPolicyInteraction.CREATE],
  r: [AccessPolicyInteraction.READ, AccessPolicyInteraction.VREAD, AccessPolicyInteraction.HISTORY],
  u: [AccessPolicyInteraction.UPDATE],
  d: [AccessPolicyInteraction.DELETE],
  s: [AccessPolicyInteraction.SEARCH],
} satisfies Record<'c' | 'r' | 'u' | 'd' | 's', AccessPolicyInteraction[]>;
const allInteractions = Object.values(AccessPolicyInteraction);

/**
 * Narrows an AccessPolicy resource entry by a single SMART scope.
 * @param entry - The original AccessPolicy resource entry.
 * @param resourceType - The resource type of the narrowed entry.
 * @param scope - The SMART scope to apply.
 * @param context - The Patient context, required for `patient/` scopes.
 * @returns The narrowed entry, or undefined if the scope grants no access within the entry.
 */
function narrowEntry(
  entry: AccessPolicyResource,
  resourceType: string,
  scope: SmartScope,
  context?: string
): AccessPolicyResource | undefined {
  if (!scope.scope) {
    // A scope with no permissions grants no access
    return undefined;
  }
  const params = getEntryParams(entry);
  if (!params) {
    return undefined;
  }
  for (const [key, value] of scope.params ?? []) {
    params.append(key, value);
  }
  if (scope.permissionType === 'patient') {
    if (!context) {
      // Should be unreachable: applySmartScopes rejects `patient/` scopes without a context
      throw new OperationOutcomeError(badRequest(missingPatientContext));
    }
    params.append('_compartment', context);
  }

  const result = deepClone(entry);
  delete result.compartment;
  result.resourceType = resourceType;
  if (params.size > 0) {
    result.criteria = `${resourceType}?${params.toString()}`;
  } else {
    delete result.criteria;
  }

  // Restrict the entry to what it already permits and the scope's permission letters grant
  const granted = Object.entries(scopePermissionInteractions)
    .filter(([letter]) => scope.scope.includes(letter))
    .flatMap(([, interactions]) => interactions);
  const permitted = entry.interaction ?? (entry.readonly ? readInteractions : allInteractions);
  result.interaction = permitted.filter((interaction) => granted.includes(interaction));
  if (result.interaction.length === 0) {
    return undefined;
  }
  return result;
}

/**
 * Returns the search filters already enforced by an AccessPolicy resource entry.
 * @param entry - The AccessPolicy resource entry.
 * @returns The entry's filters, or undefined if the entry cannot be safely narrowed.
 */
function getEntryParams(entry: AccessPolicyResource): URLSearchParams | undefined {
  if (entry.criteria && !entry.criteria.startsWith(entry.resourceType + '?')) {
    // Rejected by the repository; must not be repaired into usable criteria
    return undefined;
  }
  // Same segment parseSearchRequest() reads; anything after a second '?' is ignored there too
  const params = new URLSearchParams(entry.criteria?.split('?')[1]);
  if (entry.compartment) {
    // The repository ignores criteria on an entry with the deprecated compartment, so it must become a filter
    const compartment = getLiteralReference(entry.compartment);
    if (!compartment) {
      return undefined;
    }
    params.append('_compartment', compartment);
  }
  return params;
}

function getScopesForResourceType(scopes: SmartScope[], resourceType: string): SmartScope[] {
  // Project admin resource types are only covered by scopes that name them
  const wildcardMatches = !projectAdminResourceTypes.includes(resourceType);
  return scopes.filter((s) => s.resourceType === resourceType || (wildcardMatches && s.resourceType === '*'));
}

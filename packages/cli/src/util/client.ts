// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { LoginState, MedplumClientOptions } from '@medplum/core';
import { MEDPLUM_VERSION, MedplumClient, parseJWTPayload } from '@medplum/core';
import { FileSystemStorage } from '../storage';
import type { Profile } from '../utils';
import { getProfileName } from '../utils';

export const CLI_USER_AGENT = `medplum-cli/${MEDPLUM_VERSION}`;

export type CliClientOptions = MedplumClientOptions & { profile?: string; authType?: string };

export async function createMedplumClient(options: CliClientOptions, setupCredentials = true): Promise<MedplumClient> {
  const profileName = getProfileName(options);

  const storage = new FileSystemStorage(profileName);
  const profile = storage.getObject<Profile>('options');
  if (profileName !== 'default' && !profile) {
    throw new Error(`Profile "${profileName}" does not exist`);
  }

  const { baseUrl, fhirUrlPath, accessToken, tokenUrl, authorizeUrl, clientId, clientSecret, authType } =
    getClientValues(options, profile);
  const fetchApi = options.fetch ?? fetch;

  // Validate base URL if non-default is specified
  if (options.baseUrl && options.baseUrl !== 'https://api.medplum.com/') {
    await validateBaseUrl(options.baseUrl, fetchApi);
  }

  // When logging in, discard any stored session so MedplumClient does not try to resume it.
  // Resuming an expired session fails in the background and clears the profile storage.
  // A caller-provided storage is never resumed from, so the stored session is left alone.
  if (!setupCredentials && !options.storage) {
    storage.setObject('activeLogin', undefined);
  }

  // MedplumClient resumes a stored login by fetching auth/me, which no command needs.
  // Passing the token instead skips that call; an expired token still refreshes before the next request.
  const activeLogin = setupCredentials ? (options.storage ?? storage).getObject<LoginState>('activeLogin') : undefined;

  const medplumClient = new MedplumClient({
    accessToken: activeLogin?.accessToken,
    fetch: fetchApi,
    baseUrl,
    tokenUrl,
    fhirUrlPath,
    authorizeUrl,
    storage: options.storage ?? storage,
    onUnauthenticated: options.onUnauthenticated ?? onUnauthenticated,
    verbose: options.verbose,
    defaultHeaders: { 'User-Agent': CLI_USER_AGENT },
  });

  if (activeLogin) {
    medplumClient.setAccessToken(activeLogin.accessToken, activeLogin.refreshToken);
  }

  // In most commands, we want to automatically set up credentials.
  // However, in some cases such as "login", we don't want to do that.
  // Setup credentials if the user does not explicitly disable it.
  if (setupCredentials) {
    if (accessToken) {
      // If the access token is provided, use it.
      medplumClient.setAccessToken(accessToken);
    } else if (clientId && clientSecret) {
      // If the client ID and secret are provided, use them.
      medplumClient.setBasicAuth(clientId, clientSecret);
      // Unless the user explicitly specified basic auth, start the client login.
      // Reuse a stored token this client minted, if it is still valid.
      if (authType !== 'basic' && !(medplumClient.isAuthenticated() && getTokenClientId(activeLogin) === clientId)) {
        await medplumClient.startClientLogin(clientId, clientSecret);
      }
    }
  }

  return medplumClient;
}

function getTokenClientId(login: LoginState | undefined): unknown {
  try {
    return login && parseJWTPayload(login.accessToken).client_id;
  } catch {
    return undefined;
  }
}

/**
 * Resolves each setting from, highest precedence first:
 * 1. Command line flags
 * 2. The profile named with `-p` / `--profile`
 * 3. Environment variables
 * 4. The profile named by `MEDPLUM_PROFILE`, or the `default` profile
 * 5. Built-in defaults
 * @param options - The command line options.
 * @param profile - The saved settings of the selected profile, if any.
 * @returns The resolved client settings.
 */
function getClientValues(options: CliClientOptions, profile: Profile | undefined): CliClientOptions {
  const [explicitProfile, implicitProfile] = options.profile ? [profile, undefined] : [undefined, profile];
  const get = (key: keyof Profile & keyof CliClientOptions, envName?: string): string | undefined =>
    options[key] ?? explicitProfile?.[key] ?? (envName ? process.env[envName] : undefined) ?? implicitProfile?.[key];

  return {
    baseUrl: get('baseUrl', 'MEDPLUM_BASE_URL') ?? 'https://api.medplum.com/',
    fhirUrlPath: get('fhirUrlPath', 'MEDPLUM_FHIR_URL_PATH'),
    accessToken: get('accessToken', 'MEDPLUM_CLIENT_ACCESS_TOKEN'),
    tokenUrl: get('tokenUrl', 'MEDPLUM_TOKEN_URL'),
    authorizeUrl: get('authorizeUrl', 'MEDPLUM_AUTHORIZE_URL'),
    clientId: get('clientId', 'MEDPLUM_CLIENT_ID'),
    clientSecret: get('clientSecret', 'MEDPLUM_CLIENT_SECRET'),
    authType: get('authType'),
  };
}

async function validateBaseUrl(
  baseUrl: string,
  fetchApi: (input: string, init?: RequestInit) => Promise<Response>
): Promise<void> {
  try {
    const url = new URL('healthcheck', baseUrl).toString();
    const response = await fetchApi(url, { headers: { 'User-Agent': CLI_USER_AGENT } });
    if (!response.ok) {
      throw new Error(`Healthcheck returned status ${response.status}`);
    }
    const data = (await response.json()) as { ok?: unknown };
    if (data.ok === true) {
      return;
    }
    throw new Error('Healthcheck response does not have "ok": true');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to validate base URL "${baseUrl}": ${message}`);
  }
}

export function onUnauthenticated(): void {
  console.log('Unauthenticated: run `npx medplum login` to sign in');
}

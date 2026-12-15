// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Button, Stack, Title } from '@mantine/core';
import { Document, useMedplum, useMedplumNavigate } from '@medplum/react';
import { useCallback, useEffect, useRef } from 'react';
import type { JSX } from 'react';

/**
 * Your Medplum project ID.
 * You can find this value on the "Project Admin" page in the Medplum web app.
 */
const MEDPLUM_PROJECT_ID = import.meta.env.MEDPLUM_PROJECT_ID;

/**
 * Your Medplum client ID.
 * You can find this value on the "Project Admin" page in the Medplum web app.
 * Note that the client must have the correct external auth provider configured.
 */
const MEDPLUM_CLIENT_ID = import.meta.env.MEDPLUM_CLIENT_ID;

/**
 * Your web application redirect URL.
 * This value must match the redirect URI in your Medplum client application.
 */
const WEB_APP_REDIRECT_URI = 'http://localhost:8000/signin';

/**
 * External OAuth2 "authorize" endpoint URL.
 * For example, this would be an Auth0, AWS Cognito, or Okta URL.
 * This value is specific to your external auth provider.
 */
const EXTERNAL_AUTHORIZE_URL = import.meta.env.EXTERNAL_AUTHORIZE_URL;

/**
 * External OAuth2 client ID.
 * This value is specific to your external auth provider.
 */
const EXTERNAL_CLIENT_ID = import.meta.env.EXTERNAL_CLIENT_ID;

/**
 * External OAuth2 redirect URI.
 * This must match the redirect URI configured in your external auth provider.
 * If using Medplum's hosted API server, the redirect URI must be "https://api.medplum.com/auth/external/<your Medplum client ID>".
 * If using your own Medplum server, the redirect URI must be "https://<your server>/auth/external/<your Medplum client ID>".
 */
const EXTERNAL_REDIRECT_URI =
  import.meta.env.MEDPLUM_BASE_URL + 'auth/external/' + MEDPLUM_CLIENT_ID;

export function SignInPage(): JSX.Element {
  const medplum = useMedplum();
  const navigate = useMedplumNavigate();

  // The code check
  // If the current URL includes a "code" query string param, then we can exchange it for a token
  const code = new URLSearchParams(window.location.search).get('code');

  // Authorization codes are single-use. React StrictMode (and some re-renders) can run this
  // effect more than once; a second processCode() with the same code fails, and on failure
  // MedplumClient clears the active login and calls onUnauthenticated.
  // Track the processed code so we only exchange it once.
  const processedCodeRef = useRef<string | null>(null);

  useEffect(() => {
    if (code && processedCodeRef.current !== code) {
      processedCodeRef.current = code;
      // Process the code
      // On success, remove the query string parameters
      medplum
        .processCode(code)
        .then(() => navigate('/'))
        .catch(console.error);
    }
  }, [medplum, navigate, code]);

  const handleClick = useCallback(() => {
    medplum
      .signInWithExternalAuth(
        EXTERNAL_AUTHORIZE_URL,
        EXTERNAL_CLIENT_ID,
        EXTERNAL_REDIRECT_URI,
        {
          projectId: MEDPLUM_PROJECT_ID,
          clientId: MEDPLUM_CLIENT_ID,
          redirectUri: WEB_APP_REDIRECT_URI,
        },
        false,
      )
      .catch(console.error);
  }, [medplum]);

  return (
    <div style={{ width: '100%' }}>
      <Document py="1rem" width={300}>
        <Stack align="center">
          <Title order={2}>Welcome!</Title>
          <Button onClick={handleClick}>Sign In</Button>
        </Stack>
      </Document>
    </div>
  );
}

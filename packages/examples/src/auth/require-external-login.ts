// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { MedplumClient } from '@medplum/core';

const MEDPLUM_BASE_URL = 'https://api.medplum.com/';
const MEDPLUM_PROJECT_ID = 'MY_PROJECT_ID';
const MEDPLUM_CLIENT_ID = 'MY_CLIENT_ID';
const WEB_APP_REDIRECT_URI = 'https://app.example.com/signin';
const EXTERNAL_AUTHORIZE_URL = 'https://login.microsoftonline.com/MY_TENANT_ID/oauth2/v2.0/authorize';
const EXTERNAL_CLIENT_ID = 'MY_EXTERNAL_CLIENT_ID';
const EXTERNAL_REDIRECT_URI = MEDPLUM_BASE_URL + 'auth/external/' + MEDPLUM_CLIENT_ID;

const medplum = new MedplumClient({
  baseUrl: MEDPLUM_BASE_URL,
  clientId: MEDPLUM_CLIENT_ID,
});

// start-block requireExternalLogin
// Call this when your sign-in page loads
export async function requireExternalLogin(): Promise<void> {
  const code = new URLSearchParams(window.location.search).get('code');
  if (code) {
    // Returning from the identity provider: exchange the code for a Medplum token
    await medplum.processCode(code);
    window.history.replaceState({}, '', window.location.pathname);
    return;
  }

  if (!medplum.getActiveLogin()) {
    // Do not pass a "domain" here. It adds an email check that "sub" and "oid" matching cannot pass.
    await medplum.signInWithExternalAuth(EXTERNAL_AUTHORIZE_URL, EXTERNAL_CLIENT_ID, EXTERNAL_REDIRECT_URI, {
      projectId: MEDPLUM_PROJECT_ID,
      clientId: MEDPLUM_CLIENT_ID,
      redirectUri: WEB_APP_REDIRECT_URI,
    });
  }
}
// end-block requireExternalLogin

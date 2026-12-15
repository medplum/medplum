// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Title } from '@mantine/core';
import type { GoogleCredentialResponse } from '@medplum/core';
import { allOk, badRequest, locationUtils, MedplumClient, notFound } from '@medplum/core';
import { createFakeJwt } from '@medplum/mock';
import { MedplumProvider } from '@medplum/react-hooks';
import crypto from 'crypto';
import { TextEncoder } from 'util';
import { act, fireEvent, render, screen, waitFor } from '../test-utils/render';
import type { SignInFormProps } from './SignInForm';
import { SignInForm } from './SignInForm';

function mockFetch(url: string, options: any): Promise<any> {
  let status = 404;
  let result: any;

  if (options.method === 'POST' && url.endsWith('/auth/method')) {
    const { email } = JSON.parse(options.body);
    status = 200;
    if (email === 'alice@external.example.com') {
      result = {
        authorizeUrl: 'https://external.example.com/authorize',
        domain: 'external.example.com',
      };
    } else if (email === 'alice@legacy.example.com') {
      result = {
        authorizeUrl: 'https://legacy.example.com/authorize',
        domain: 'legacy.example.com',
      };
    } else {
      result = {};
    }
  } else if (options.method === 'POST' && url.endsWith('/auth/external/start')) {
    const { domain } = JSON.parse(options.body);
    if (domain === 'external.example.com') {
      status = 200;
      result = { url: 'https://external.example.com/authorize?state=server-issued' };
    } else {
      result = notFound;
    }
  } else if (options.method === 'POST' && url.endsWith('/auth/login')) {
    const { email, password } = JSON.parse(options.body);
    if (email === 'admin@example.com' && password === 'admin') {
      status = 200;
      result = {
        login: '1',
        code: '1',
      };
    } else if (email === 'newproject@example.com' && password === 'newproject') {
      status = 200;
      result = {
        login: '1',
      };
    } else if (email === 'multiple@medplum.com' && password === 'admin') {
      status = 200;
      result = {
        login: '2',
        memberships: [
          {
            id: '100',
            profile: {
              reference: 'Practitioner/124',
              display: 'Alice Smith',
            },
            project: {
              reference: 'Project/1',
              display: 'Project 1',
            },
          },
          {
            id: '101',
            profile: {
              reference: 'Practitioner/234',
              display: 'Bob Jones',
            },
            project: {
              reference: 'Project/2',
              display: 'Project 2',
            },
          },
        ],
      };
    } else if (email === 'mfa-required@medplum.com' && password === 'mfa-required') {
      status = 200;
      result = {
        login: '1',
        mfaRequired: true,
      };
    } else if (email === 'mfa-email@medplum.com' && password === 'mfa-email') {
      status = 200;
      result = {
        login: '1',
        mfaRequired: true,
        mfaMethods: ['email'],
        email: 'mfa-email@medplum.com',
      };
    } else if (email === 'mfa-both@medplum.com' && password === 'mfa-both') {
      status = 200;
      result = {
        login: '1',
        mfaRequired: true,
        mfaMethods: ['totp', 'email'],
        email: 'mfa-both@medplum.com',
      };
    } else if (email === 'mfa-enroll@medplum.com' && password === 'mfa-enroll') {
      status = 200;
      result = {
        login: '1',
        mfaEnrollRequired: true,
        enrollQrCode: 'data:image/png;base64,123',
      };
    } else if (email === 'mfa-enroll-choice@medplum.com' && password === 'mfa-enroll-choice') {
      status = 200;
      result = {
        login: '1',
        mfaEnrollRequired: true,
        enrollQrCode: 'data:image/png;base64,123',
        allowedMfaMethods: ['totp', 'email'],
      };
    } else {
      status = 400;
      result = {
        resourceType: 'OperationOutcome',
        issue: [
          {
            details: {
              text: 'Email or password is invalid',
            },
          },
        ],
      };
    }
  } else if (options.method === 'POST' && url.endsWith('auth/google')) {
    const { googleClientId } = JSON.parse(options.body);
    if (googleClientId === 'user-not-found') {
      status = 400;
      result = badRequest('User not found');
    } else {
      status = 200;
      result = {
        login: '1',
        code: '1',
      };
    }
  } else if (options.method === 'POST' && url.endsWith('auth/newproject')) {
    status = 200;
    result = {
      login: '1',
      code: '1',
    };
  } else if (options.method === 'POST' && url.endsWith('auth/profile')) {
    const { profile } = JSON.parse(options.body);
    if (profile === '101') {
      status = 400;
      result = badRequest('Invalid IP address');
    } else {
      status = 200;
      result = {
        login: '1',
        code: '1',
      };
    }
  } else if (options.method === 'POST' && url.endsWith('auth/scope')) {
    status = 200;
    result = {
      login: '1',
      code: '1',
    };
  } else if (options.method === 'POST' && url.endsWith('auth/mfa/verify')) {
    status = 200;
    result = {
      login: '1',
      code: '1',
    };
  } else if (options.method === 'POST' && url.endsWith('auth/mfa/login-enroll')) {
    status = 200;
    if (JSON.parse(options.body)?.method === 'email') {
      // Email enrollment: server sends a magic link and asks for MFA verification
      result = {
        login: '1',
        mfaRequired: true,
        mfaMethods: ['email'],
        email: 'mfa-enroll-choice@medplum.com',
      };
    } else {
      result = {
        login: '1',
        code: '1',
      };
    }
  } else if (options.method === 'POST' && url.endsWith('auth/mfa/send-email')) {
    status = 200;
    result = allOk;
  } else if (options.method === 'GET' && url.endsWith('Practitioner/124')) {
    status = 200;
    result = {
      resourceType: 'Practitioner',
      id: '123',
      name: [{ given: ['Medplum'], family: ['Admin'] }],
    };
  } else if (options.method === 'POST' && url.endsWith('/oauth2/token')) {
    status = 200;
    result = {
      access_token:
        'header.' + window.btoa(JSON.stringify({ client_id: 'my-client-id', login_id: '123' })) + '.signature',
      refresh_token: 'header.' + window.btoa(JSON.stringify({ client_id: 'my-client-id' })) + '.signature',
      expires_in: 1,
      token_type: 'Bearer',
      scope: 'openid',
      project: { reference: 'Project/123' },
      profile: { reference: 'Practitioner/124' },
    };
  } else if (options.method === 'GET' && url.endsWith('auth/me')) {
    status = 200;
    result = {
      profile: {
        resourceType: 'Practitioner',
        id: '123',
        name: [{ given: ['Medplum'], family: ['Admin'] }],
      },
    };
  } else if (url.endsWith('/oauth2/logout')) {
    status = 200;
    result = allOk;
  } else {
    console.log(options.method, url);
  }

  const response: any = {
    request: {
      url,
      options,
    },
    status,
    ...result,
  };

  return Promise.resolve({
    status,
    ok: status < 400,
    headers: { get: () => 'application/fhir+json' },
    json: () => Promise.resolve(response),
  });
}

const medplum = new MedplumClient({
  baseUrl: 'https://example.com/',
  clientId: 'my-client-id',
  fetch: mockFetch,
});

async function setup(args?: SignInFormProps): Promise<void> {
  await medplum.signOut();

  const props = {
    onSuccess: vi.fn(),
    ...args,
  };

  await act(async () => {
    render(
      <MedplumProvider medplum={medplum}>
        <SignInForm {...props}>
          <Title>Sign in to Medplum</Title>
        </SignInForm>
      </MedplumProvider>
    );
  });
}

describe('SignInForm', () => {
  beforeAll(() => {
    Object.defineProperty(global, 'TextEncoder', {
      value: TextEncoder,
    });

    Object.defineProperty(global.self, 'crypto', {
      value: crypto.webcrypto,
    });
  });

  test('Renders', async () => {
    await setup();
    const input = screen.getByText('Sign in to Medplum');
    expect(input.innerHTML).toBe('Sign in to Medplum');
  });

  test('Requests login status only for a login ID', async () => {
    const getSpy = vi.spyOn(medplum, 'get');
    try {
      await setup({ login: '../../fhir/R4/Patient' });
      expect(getSpy).not.toHaveBeenCalled();

      const loginId = crypto.randomUUID();
      await setup({ login: loginId });
      expect(getSpy).toHaveBeenCalledWith('auth/login/' + loginId);
    } finally {
      getSpy.mockRestore();
    }
  });

  test('Does not request login status for the login it is already signed in with', async () => {
    const loginId = crypto.randomUUID();
    await medplum.signOut();
    medplum.setAccessToken(createFakeJwt({ login_id: loginId }));
    const getSpy = vi.spyOn(medplum, 'get');
    try {
      await act(async () => {
        render(
          <MedplumProvider medplum={medplum}>
            <SignInForm login={loginId} projectId="new" />
          </MedplumProvider>
        );
      });
      expect(getSpy).not.toHaveBeenCalledWith('auth/login/' + loginId);
    } finally {
      getSpy.mockRestore();
    }
  });

  test('Submit success', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'admin@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await waitFor(() => expect(medplum.getProfile()).toBeDefined());

    expect(success).toBe(true);
  });

  test('Submit success with onCode', async () => {
    let code: string | undefined = undefined;

    await setup({
      onCode: (c) => (code = c),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'admin@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await waitFor(() => expect(code).toBeDefined());
    expect(code).toBeDefined();
  });

  test('Submit success without callback', async () => {
    await setup({});
    expect(medplum.getProfile()).toBeUndefined();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'admin@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await waitFor(() => expect(medplum.getProfile()).toBeDefined());

    expect(medplum.getProfile()).toBeDefined();
  });

  test('Submit success multiple profiles', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'multiple@medplum.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByText('Choose a Project')).toBeInTheDocument();
    expect(screen.getByText('Alice Smith')).toBeInTheDocument();
    expect(screen.getByText('Bob Jones')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Alice Smith'));
    });

    await waitFor(() => expect(medplum.getProfile()).toBeDefined());

    expect(success).toBe(true);
  });

  test('Multiple profiles invalid IP address', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'multiple@medplum.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByText('Choose a Project')).toBeInTheDocument();
    expect(screen.getByText('Alice Smith')).toBeInTheDocument();
    expect(screen.getByText('Bob Jones')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Bob Jones'));
    });

    expect(await screen.findByText('Invalid IP address')).toBeInTheDocument();

    expect(success).toBe(false);
  });

  test('Choose scope', async () => {
    const successFn = vi.fn();

    await setup({
      chooseScopes: true,
      scope: 'openid profile',
      onSuccess: successFn,
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'admin@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByText('Choose scope')).toBeInTheDocument();
    expect(screen.getByText('openid')).toBeInTheDocument();
    expect(screen.getByText('profile')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Set Scope'));
    });

    expect(successFn).toHaveBeenCalled();
  });

  test('Submit success new project', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
      projectId: 'new',
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'newproject@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'newproject' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByLabelText('Project Name', { exact: false })).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Project Name', { exact: false }), { target: { value: 'My Project' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create Project' }));
    });

    expect(success).toBe(true);
  });

  test('User not found', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'not-found@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByTestId('text-field-error')).toBeInTheDocument();

    expect(screen.getByTestId('text-field-error')).toBeInTheDocument();
    expect(screen.getByText('Email or password is invalid')).toBeInTheDocument();
  });

  test('Incorrect password', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'not-found@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'admin' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    expect(await screen.findByTestId('text-field-error')).toBeInTheDocument();
    expect(screen.getByText('Email or password is invalid')).toBeInTheDocument();
  });

  test('Forgot password', async () => {
    const props = {
      onForgotPassword: vi.fn(),
      onSuccess: vi.fn(),
    };

    await setup(props);

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'forgot@example.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Reset Password'));
    });

    expect(props.onForgotPassword).toHaveBeenCalled();
  });

  test('Register', async () => {
    const props = {
      onRegister: vi.fn(),
      onSuccess: vi.fn(),
    };

    await setup(props);

    await act(async () => {
      fireEvent.click(screen.getByText('Register'));
    });

    expect(props.onRegister).toHaveBeenCalled();
  });

  test('Disable Email', async () => {
    const onSuccess = vi.fn();

    await act(async () => {
      await setup({
        onSuccess,
        disableEmailAuth: true,
        googleClientId: '123',
      });
    });

    expect(screen.queryByText('Email', { exact: false })).toBeNull();
    expect(screen.queryByText('Continue')).toBeNull();
    expect(screen.queryByText('or')).toBeNull();
  });

  test('Disable Google auth', async () => {
    const google = {
      accounts: {
        id: {
          initialize: vi.fn(),
          renderButton: vi.fn(),
        },
      },
    };

    (window as any).google = google;

    const onSuccess = vi.fn();

    await act(async () => {
      await setup({
        onSuccess,
        disableGoogleAuth: true,
        googleClientId: '123',
      });
    });

    expect(await screen.findByLabelText('Email', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('Sign in with Google')).toBeNull();
    expect(google.accounts.id.initialize).not.toHaveBeenCalled();
    expect(google.accounts.id.renderButton).not.toHaveBeenCalled();
  });

  test('Google success', async () => {
    const clientId = '123';
    let callback: ((response: GoogleCredentialResponse) => void) | undefined = undefined;

    const google = {
      accounts: {
        id: {
          initialize: vi.fn((args: any) => {
            callback = args.callback;
          }),
          renderButton: vi.fn((parent: HTMLElement) => {
            const button = document.createElement('div');
            button.innerHTML = 'Sign in with Google';
            button.addEventListener('click', () => google.accounts.id.prompt());
            parent.appendChild(button);
          }),
          prompt: vi.fn(() => {
            if (callback) {
              callback({
                clientId,
                credential: '123123123',
              });
            }
          }),
        },
      },
    };

    (window as any).google = google;

    const onSuccess = vi.fn();

    await act(async () => {
      await setup({
        onSuccess,
        googleClientId: clientId,
      });
    });

    expect(await screen.findByText('Sign in with Google')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Sign in with Google'));
    });

    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(await screen.findByText('Success')).toBeInTheDocument();
    expect(google.accounts.id.initialize).toHaveBeenCalled();
    expect(google.accounts.id.renderButton).toHaveBeenCalled();
    expect(google.accounts.id.prompt).toHaveBeenCalled();
  });

  test('Google user not found', async () => {
    const clientId = 'user-not-found';
    let callback: ((response: GoogleCredentialResponse) => void) | undefined = undefined;

    const google = {
      accounts: {
        id: {
          initialize: vi.fn((args: any) => {
            callback = args.callback;
          }),
          renderButton: vi.fn((parent: HTMLElement) => {
            const button = document.createElement('div');
            button.innerHTML = 'Sign in with Google';
            button.addEventListener('click', () => google.accounts.id.prompt());
            parent.appendChild(button);
          }),
          prompt: vi.fn(() => {
            if (callback) {
              callback({
                clientId,
                credential: '123123123',
              });
            }
          }),
        },
      },
    };

    (window as any).google = google;

    const onSuccess = vi.fn();

    await act(async () => {
      await setup({
        onSuccess,
        googleClientId: clientId,
      });
    });

    expect(await screen.findByText('Sign in with Google')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('Sign in with Google'));
    });

    expect(await screen.findByText('User not found')).toBeInTheDocument();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(google.accounts.id.initialize).toHaveBeenCalled();
    expect(google.accounts.id.renderButton).toHaveBeenCalled();
    expect(google.accounts.id.prompt).toHaveBeenCalled();
  });

  test('Redirect to external auth', async () => {
    const assignSpy = vi.spyOn(locationUtils, 'assign').mockImplementation(() => {});
    try {
      await setup({});

      await act(async () => {
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
          target: { value: 'alice@external.example.com' },
        });
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Continue'));
      });

      await waitFor(() => expect(assignSpy).toHaveBeenCalled());
      expect(assignSpy).toHaveBeenCalledWith('https://external.example.com/authorize?state=server-issued');
    } finally {
      assignSpy.mockRestore();
    }
  });

  test('Redirect to external auth -- server without start endpoint', async () => {
    const assignSpy = vi.spyOn(locationUtils, 'assign').mockImplementation(() => {});
    try {
      await setup({});

      await act(async () => {
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
          target: { value: 'alice@legacy.example.com' },
        });
      });

      await act(async () => {
        fireEvent.click(screen.getByText('Continue'));
      });

      await waitFor(() =>
        expect(assignSpy).toHaveBeenLastCalledWith(expect.stringContaining('https://legacy.example.com/authorize'))
      );
      const url = new URL(assignSpy.mock.lastCall?.[0] as string);
      expect(url.origin + url.pathname).toBe('https://legacy.example.com/authorize');
      expect(JSON.parse(url.searchParams.get('state') as string)).toMatchObject({ domain: 'legacy.example.com' });
    } finally {
      assignSpy.mockRestore();
    }
  });

  test('MFA -- Success', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-required@medplum.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-required' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await expect(screen.findByLabelText(/mfa code*/i)).resolves.toBeInTheDocument();
    expect(screen.getByText('Enter MFA code')).toBeInTheDocument();
    expect(screen.getByText('Enter the code from your authenticator app.')).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText(/mfa code*/i), { target: { value: '1234567890' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /submit code/i }));
    });

    await waitFor(() => expect(medplum.getProfile()).toBeDefined());
    expect(success).toBe(true);
  });

  test('MFA -- Email only shows code entry form', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-email@medplum.com' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-email' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    // Skips the TOTP description and shows the emailed-code entry form
    await expect(screen.findByText('Enter verification code')).resolves.toBeInTheDocument();
    expect(screen.getByText('mfa-email@medplum.com')).toBeInTheDocument();
    expect(screen.getByLabelText(/mfa code*/i)).toBeInTheDocument();
    expect(screen.queryByText('Enter the code from your authenticator app.')).not.toBeInTheDocument();
  });

  test('MFA -- Switch to email code from authenticator', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-both@medplum.com' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-both' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    // Both methods enrolled: default to the TOTP form, with an email fallback link
    await expect(screen.findByLabelText(/mfa code*/i)).resolves.toBeInTheDocument();
    expect(screen.getByText('Enter MFA code')).toBeInTheDocument();
    const emailLink = screen.getByText('Get a code by email instead');
    expect(emailLink).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(emailLink);
    });

    // After requesting the code, the code entry form is shown
    await expect(screen.findByText('Enter verification code')).resolves.toBeInTheDocument();
    expect(screen.getByText('mfa-both@medplum.com')).toBeInTheDocument();
  });

  test('MFA -- Enroll', async () => {
    let success = false;

    await setup({
      onSuccess: () => (success = true),
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-enroll@medplum.com' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-enroll' },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await expect(screen.findByLabelText(/mfa code*/i)).resolves.toBeInTheDocument();
    expect(screen.getByText('Enroll in MFA')).toBeInTheDocument();
    expect(screen.getByText('Scan this QR code with your authenticator app.')).toBeInTheDocument();

    await act(async () => {
      fireEvent.change(screen.getByLabelText(/mfa code*/i), { target: { value: '123456' } });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Enroll' }));
    });

    await waitFor(() => expect(medplum.getProfile()).toBeDefined());
    expect(success).toBe(true);
  });

  test('MFA -- Forced enroll offers method choice', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-enroll-choice@medplum.com' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-enroll-choice' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    // Choice screen: authenticator listed first (recommended), then email
    await expect(
      screen.findByRole('button', { name: 'Use an authenticator app (recommended)' })
    ).resolves.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with email-based MFA' })).toBeInTheDocument();
    // No QR / token form until a method is chosen
    expect(screen.queryByLabelText(/mfa code*/i)).not.toBeInTheDocument();

    // Choosing the authenticator reveals the QR enrollment form
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Use an authenticator app (recommended)' }));
    });
    await expect(screen.findByText('Enroll in MFA')).resolves.toBeInTheDocument();
    expect(screen.getByLabelText(/mfa code*/i)).toBeInTheDocument();
  });

  test('MFA -- Forced enroll with email shows check email', async () => {
    await setup();

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Email', { exact: false }), {
        target: { value: 'mfa-enroll-choice@medplum.com' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Continue'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Password', { exact: false, selector: 'input' }), {
        target: { value: 'mfa-enroll-choice' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Sign In'));
    });

    await expect(screen.findByRole('button', { name: 'Continue with email-based MFA' })).resolves.toBeInTheDocument();

    // Enrolling in email-based MFA sends a code and shows the code entry form
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue with email-based MFA' }));
    });

    await expect(screen.findByText('Enter verification code')).resolves.toBeInTheDocument();
    expect(screen.getByText('mfa-enroll-choice@medplum.com')).toBeInTheDocument();
  });
});

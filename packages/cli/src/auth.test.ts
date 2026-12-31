// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClient } from '@medplum/core';
import { ContentType } from '@medplum/core';
import { MockClient } from '@medplum/mock';
import cp from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { Mock, MockInstance } from 'vitest';
import { main } from '.';
import { FileSystemStorage } from './storage';
import { createMedplumClient } from './util/client';

vi.mock('node:child_process', () => {
  const execMockFn = vi.fn();
  return {
    default: {
      exec: execMockFn,
    },
    exec: execMockFn,
  };
});
vi.mock('node:http');
vi.mock('./util/client');
vi.mock('node:fs', () => {
  const mock = {
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    constants: {
      O_CREAT: 0,
    },
    promises: {
      readFile: vi.fn(async () => '{}'),
    },
  };
  return { default: mock, ...mock };
});

describe('CLI auth', () => {
  const env = process.env;
  let medplum: MedplumClient;
  let processError: MockInstance;

  beforeAll(() => {
    process.exit = vi.fn().mockImplementation(function exit(exitCode?: number): never {
      if (exitCode === 0) {
        return undefined as never;
      }
      throw new Error(`Process exited with exit code ${exitCode}`);
    }) as unknown as typeof process.exit;
    processError = vi.spyOn(process.stderr, 'write').mockImplementation(vi.fn());
  });

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...env };
    medplum = new MockClient();
    console.log = vi.fn();
    console.error = vi.fn();

    (createMedplumClient as unknown as Mock).mockImplementation(async () => medplum);
  });

  afterEach(() => {
    process.env = env;
  });

  test('Login success', async () => {
    (cp.exec as unknown as Mock).mockImplementation(
      (_: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        if (callback) {
          callback(null, '', '');
        }
        return true;
      }
    );
    (http.createServer as unknown as Mock).mockReturnValue({
      listen: () => ({
        close: () => undefined,
      }),
    });

    // Expect no active login to start
    expect(medplum.getActiveLogin()).toBeUndefined();

    // Start the login
    await main(['node', 'index.js', 'login']);

    // Get the handler
    const handler = (http.createServer as unknown as Mock).mock.calls[0][0];

    // Simulate a favicon.ico request, don't crash
    const req1 = { method: 'GET', url: '/favicon.ico' };
    const res1 = { writeHead: vi.fn(), end: vi.fn() };
    await handler(req1, res1);
    expect(res1.writeHead).toHaveBeenCalledWith(404, { 'Content-Type': ContentType.TEXT });
    expect(res1.end).toHaveBeenCalledWith('Not found');

    // Simulate an OPTIONS request, don't process the code
    const req2 = { method: 'OPTIONS', url: '/?code=123' };
    const res2 = { writeHead: vi.fn(), end: vi.fn() };
    await handler(req2, res2);
    expect(res2.writeHead).toHaveBeenCalledWith(200, {
      Allow: 'GET, POST',
      'Content-Type': ContentType.TEXT,
    });
    expect(res2.end).toHaveBeenCalledWith('OK');

    // The authorize URL includes PKCE and state
    const authorizeUrl = new URL(
      ((cp.exec as unknown as Mock).mock.calls[0][0] as string).match(/(https?:\/\/[^\s'"]+)/)?.[1] as string
    );
    const state = authorizeUrl.searchParams.get('state');
    const codeChallenge = authorizeUrl.searchParams.get('code_challenge');
    expect(state).toBeTruthy();
    expect(codeChallenge).toBeTruthy();
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');

    // Simulate a redirect with the wrong state, don't process the code
    const req3 = { method: 'GET', url: '/?code=123&state=wrong' };
    const res3 = { writeHead: vi.fn(), end: vi.fn() };
    await handler(req3, res3);
    expect(res3.writeHead).toHaveBeenCalledWith(400, { 'Content-Type': ContentType.TEXT });
    expect(res3.end).toHaveBeenCalledWith('Error: Invalid state');
    expect(medplum.getActiveLogin()).toBeUndefined();

    // Simulate the redirect
    const fetchTokensSpy = vi.spyOn(medplum as any, 'fetchTokens');
    const req4 = { method: 'GET', url: `/?code=123&state=${state}` };
    const res4 = { writeHead: vi.fn(), end: vi.fn() };
    await handler(req4, res4);
    expect(res4.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': ContentType.TEXT });
    expect(res4.end).toHaveBeenCalledWith('Signed in as Alice Smith. You may close this window.');
    expect(medplum.getActiveLogin()).toBeDefined();

    // The token request sends the verifier for the code challenge
    const codeVerifier = (fetchTokensSpy.mock.calls[0][0] as Record<string, string>).code_verifier;
    expect(createHash('sha256').update(codeVerifier).digest('base64url')).toBe(codeChallenge);
  });

  test('Login with default scope includes offline_access', async () => {
    (cp.exec as unknown as Mock).mockImplementation(
      (cmd: string, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        if (callback) {
          callback(null, '', '');
        }
        return true;
      }
    );
    (http.createServer as unknown as Mock).mockReturnValue({
      listen: () => ({
        close: () => undefined,
      }),
    });

    // Start the login without specifying scope
    await main(['node', 'index.js', 'login']);

    // Verify exec was called with a browser open command
    expect(cp.exec).toHaveBeenCalled();
    const capturedCommand = (cp.exec as unknown as Mock).mock.calls[0][0] as string;

    // Extract and verify the URL from the command
    const urlMatch = capturedCommand.match(/(https?:\/\/[^\s'"]+)/);
    expect(urlMatch).toBeDefined();
    expect(urlMatch).not.toBeNull();
    if (!urlMatch) {
      throw new Error('URL not found in command');
    }
    const url = new URL(urlMatch[1]);
    expect(url.searchParams.get('scope')).toBe('openid offline_access');
  });

  test('Login with custom scope', async () => {
    (cp.exec as unknown as Mock).mockImplementation(
      (cmd: string, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
        if (callback) {
          callback(null, '', '');
        }
        return true;
      }
    );
    (http.createServer as unknown as Mock).mockReturnValue({
      listen: () => ({
        close: () => undefined,
      }),
    });

    // Start the login with custom scope
    await main(['node', 'index.js', 'login', '--scope', 'openid profile']);

    // Verify exec was called with a browser open command
    expect(cp.exec).toHaveBeenCalled();
    const capturedCommand = (cp.exec as unknown as Mock).mock.calls[0][0] as string;

    // Extract and verify the URL from the command
    const urlMatch = capturedCommand.match(/(https?:\/\/[^\s'"]+)/);
    expect(urlMatch).toBeDefined();
    expect(urlMatch).not.toBeNull();
    if (!urlMatch) {
      throw new Error('URL not found in command');
    }
    const url = new URL(urlMatch[1]);
    expect(url.searchParams.get('scope')).toBe('openid profile');
  });

  test('Login unsupported auth type', async () => {
    await expect(main(['node', 'index.js', 'login', '--auth-type', 'foo'])).rejects.toThrow(
      'Process exited with exit code 1'
    );
    expect(processError).toHaveBeenCalledWith(
      expect.stringContaining(
        "error: option '--auth-type <authType>' argument 'foo' is invalid. Allowed choices are basic, client-credentials, authorization-code, jwt-bearer, token-exchange, jwt-assertion"
      )
    );
  });

  test('Login basic auth', async () => {
    expect(medplum.getActiveLogin()).toBeUndefined();
    await main(['node', 'index.js', 'login', '--auth-type', 'basic']);
    expect(processError).not.toHaveBeenCalled();
  });

  test('Login client credentials', async () => {
    expect(medplum.getActiveLogin()).toBeUndefined();
    await main([
      'node',
      'index.js',
      'login',
      '--auth-type',
      'client-credentials',
      '--client-id',
      '123',
      '--client-secret',
      'abc',
    ]);
    expect(processError).not.toHaveBeenCalled();
  });

  test('Login keeps saved profile settings', async () => {
    (fs.existsSync as unknown as Mock).mockReturnValue(true);
    (fs.readFileSync as unknown as Mock).mockReturnValue(
      JSON.stringify({ options: JSON.stringify({ name: 'staging', baseUrl: 'https://api.staging.medplum.dev/' }) })
    );
    await main(['node', 'index.js', 'login', '-p', 'staging', '--auth-type', 'basic']);
    const saved = JSON.parse((fs.writeFileSync as unknown as Mock).mock.calls[0][1]);
    expect(JSON.parse(saved.options)).toMatchObject({
      baseUrl: 'https://api.staging.medplum.dev/',
      authType: 'basic',
    });
  });

  test('Load credentials from disk', async () => {
    medplum = new MockClient({ storage: new FileSystemStorage('default') });

    (fs.existsSync as unknown as Mock).mockReturnValue(true);
    (fs.readFileSync as unknown as Mock).mockReturnValue(
      JSON.stringify({
        activeLogin: JSON.stringify({
          accessToken: 'abc',
          refreshToken: 'xyz',
          profile: {
            reference: 'Practitioner/124',
            display: 'Alice Smith',
          },
          project: {
            reference: 'Project/456',
            display: 'My Project',
          },
        }),
      })
    );

    await main(['node', 'index.js', 'whoami']);

    expect((console.log as unknown as Mock).mock.calls).toStrictEqual([
      ['Server:  https://example.com/'],
      ['Profile: Alice Smith (Practitioner/124)'],
      ['Project: My Project (Project/456)'],
    ]);
  });

  test('Get access token -- logged in', async () => {
    medplum = new MockClient({ storage: new FileSystemStorage('default') });

    (fs.existsSync as unknown as Mock).mockReturnValue(true);
    (fs.readFileSync as unknown as Mock).mockReturnValue(
      JSON.stringify({
        activeLogin: JSON.stringify({
          accessToken: 'abc',
          refreshToken: 'xyz',
          profile: {
            reference: 'Practitioner/124',
            display: 'Alice Smith',
          },
          project: {
            reference: 'Project/456',
            display: 'My Project',
          },
        }),
      })
    );

    await main(['node', 'index.js', 'token']);
    expect((console.log as unknown as Mock).mock.calls).toStrictEqual([[expect.any(String)]]);
  });

  test('Get access token -- needs auth (expired or not logged in)', async () => {
    medplum = new MockClient({ profile: null });
    await expect(main(['node', 'index.js', 'token'])).rejects.toThrow('Process exited with exit code 1');
    expect(processError).toHaveBeenLastCalledWith(expect.stringContaining('Error: Not logged in'));
  });

  describe('Logout', () => {
    const alice = {
      accessToken: 'alice-access',
      refreshToken: 'alice-refresh',
      profile: { reference: 'Practitioner/124', display: 'Alice Smith' },
      project: { reference: 'Project/456', display: 'My Project' },
    };
    const bob = {
      accessToken: 'bob-access',
      refreshToken: 'bob-refresh',
      profile: { reference: 'Practitioner/789', display: 'Bob Jones' },
      project: { reference: 'Project/456', display: 'My Project' },
    };
    let file: string;

    beforeEach(() => {
      file = JSON.stringify({
        options: JSON.stringify({ baseUrl: 'https://example.com/' }),
        activeLogin: JSON.stringify(alice),
        logins: JSON.stringify([alice, bob]),
      });
      (fs.existsSync as unknown as Mock).mockReturnValue(true);
      (fs.readFileSync as unknown as Mock).mockImplementation(() => file);
      (fs.writeFileSync as unknown as Mock).mockImplementation((_path: string, data: string) => {
        file = data;
      });
    });

    function mockSignOutResponse(status: number): void {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(null, { status }))
      );
      vi.spyOn(medplum, 'signOut').mockImplementation(async () => {
        const options = (createMedplumClient as unknown as Mock).mock.calls[0][0];
        await options.fetch('https://example.com/oauth2/token', {});
        throw new Error(`HTTP ${status}`);
      });
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test('Revokes every stored session and keeps profile settings', async () => {
      const signOut = vi.spyOn(medplum, 'signOut');

      await main(['node', 'index.js', 'logout']);

      expect(signOut).toHaveBeenCalledTimes(2);
      expect((console.log as unknown as Mock).mock.calls).toStrictEqual([
        ['Revoked session: Alice Smith (Practitioner/124)'],
        ['Revoked session: Bob Jones (Practitioner/789)'],
        ['Logged out'],
      ]);
      expect(JSON.parse(file)).toStrictEqual({ options: JSON.stringify({ baseUrl: 'https://example.com/' }) });
    });

    test('Treats tokens rejected by the server as already invalid', async () => {
      mockSignOutResponse(400);

      await main(['node', 'index.js', 'logout']);

      expect(console.log).toHaveBeenCalledWith('Session already invalid: Alice Smith (Practitioner/124)');
      expect(console.log).toHaveBeenLastCalledWith('Logged out');
      expect(JSON.parse(file).activeLogin).toBeUndefined();
    });

    test('Keeps stored tokens when the server is unavailable', async () => {
      mockSignOutResponse(503);
      const original = file;

      await expect(main(['node', 'index.js', 'logout'])).rejects.toThrow('Process exited with exit code 1');

      expect(processError).toHaveBeenLastCalledWith(
        expect.stringContaining('Logout failed; stored credentials were kept')
      );
      expect(file).toBe(original);
    });

    test('Not logged in', async () => {
      file = JSON.stringify({});

      await main(['node', 'index.js', 'logout']);

      expect(console.log).toHaveBeenCalledWith('Not logged in');
      expect(createMedplumClient).not.toHaveBeenCalled();
    });
  });
});

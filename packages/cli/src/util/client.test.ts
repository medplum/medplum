// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { MedplumClientOptions } from '@medplum/core';
import { ClientStorage, MEDPLUM_VERSION, MemoryStorage } from '@medplum/core';
import type * as NodeFs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { sep } from 'node:path';
import type { Mock } from 'vitest';
import { FileSystemStorage } from '../storage';
import { CLI_USER_AGENT, createMedplumClient } from './client';

vi.mock('node:os');
vi.mock('fast-glob', () => {
  const mock = { sync: vi.fn(() => []) };
  return { default: mock, ...mock };
});
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof NodeFs>('node:fs');
  const mock = {
    ...actual,
    writeFile: vi.fn((path, data, callback) => {
      callback();
    }),
  };
  return { default: mock, ...mock };
});
const testHomeDir = mkdtempSync(__dirname + sep + 'storage-');

const originalWindow = globalThis.window;

function makeToken(claims: Record<string, unknown>): string {
  return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64') + '.signature';
}

describe('createMedplumClient', () => {
  const env = process.env;

  beforeEach(() => {
    process.env = { ...env };
    console.log = vi.fn();
  });

  afterEach(() => {
    process.env = env;
  });

  beforeAll(async () => {
    Object.defineProperty(globalThis, 'window', { get: () => originalWindow });
    (os.homedir as unknown as Mock).mockReturnValue(testHomeDir);
  });

  afterAll(async () => {
    rmSync(testHomeDir, { recursive: true, force: true });
  });

  test('no options and no env set', async () => {
    const medplumClient = await createMedplumClient({});
    expect(medplumClient.getBaseUrl()).toContain('https://api.medplum.com/');
  });

  test('with optional env set', async () => {
    process.env.MEDPLUM_BASE_URL = 'http://example.com';
    process.env.MEDPLUM_FHIR_URL_PATH = 'fhir/test/path/';
    process.env.MEDPLUM_CLIENT_ACCESS_TOKEN = 'test-access-token';
    process.env.MEDPLUM_TOKEN_URL = 'http://example.com/oauth/token';
    const medplumClient = await createMedplumClient({});

    expect(medplumClient.getBaseUrl()).toContain('http://example.com/');
    expect(medplumClient.getAccessToken()).toBe('test-access-token');
    expect(medplumClient.fhirUrl('test').toString()).toContain('/fhir/test/path/');
  });

  test('with global options set', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('healthcheck')) {
        return {
          status: 200,
          ok: true,
          json: vi.fn(async () => ({ ok: true })),
        };
      }
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({})),
      };
    });
    const options: MedplumClientOptions = {
      baseUrl: 'http://example.com/',
      fhirUrlPath: '/fhir/test/path/',
      tokenUrl: 'http://example.com/oauth/token',
      accessToken: 'test-access-token',
      fetch,
    };
    process.env.MEDPLUM_BASE_URL = 'http://example.com';
    process.env.MEDPLUM_FHIR_URL_PATH = '/fhir/test/path/';
    process.env.MEDPLUM_CLIENT_ACCESS_TOKEN = 'test_token';
    process.env.MEDPLUM_TOKEN_URL = 'http://example.com/oauth/token';
    const medplumClient = await createMedplumClient(options);

    expect(medplumClient.getBaseUrl()).toContain('http://example.com/');
    expect(medplumClient.getAccessToken()).toBe('test-access-token');
    expect(medplumClient.fhirUrl('test').toString()).toContain('/fhir/test/path/');
  });

  test('setBasicAuth and startClientLogin', async () => {
    const testProfile = 'testProfile';
    const accessToken =
      'header.' + Buffer.from(JSON.stringify({ cid: 'testclientid' })).toString('base64') + '.signature';
    const storage = new FileSystemStorage(testProfile);
    storage.setObject('options', { name: testProfile, authType: 'client_credentials' });

    const fetch = vi.fn(async () => {
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({
          access_token: accessToken,
        })),
      };
    });
    process.env.MEDPLUM_CLIENT_ID = 'testclientid';
    process.env.MEDPLUM_CLIENT_SECRET = 'secret123';
    const medplumClient = await createMedplumClient({ fetch, profile: testProfile });

    expect(medplumClient.getAccessToken()).toBeDefined();
  });

  test('Resumes stored login without fetching auth/me', async () => {
    const testProfile = 'resumeProfile';
    const accessToken = makeToken({ client_id: 'testclientid', exp: Date.now() / 1000 + 3600 });
    const storage = new FileSystemStorage(testProfile);
    storage.setObject('options', { name: testProfile });
    storage.setObject('activeLogin', { accessToken, refreshToken: 'refresh' });

    const fetch = vi.fn();
    const medplumClient = await createMedplumClient({ fetch, profile: testProfile });
    await medplumClient.refreshIfExpired();
    expect(medplumClient.getAccessToken()).toBe(accessToken);

    // A client credentials profile reuses a valid token minted by the same client
    await createMedplumClient({ fetch, profile: testProfile, clientId: 'testclientid', clientSecret: 'secret' });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('Profile named with -p beats env vars, which beat the default profile', async () => {
    const options = { baseUrl: 'https://profile.example.com/' };
    new FileSystemStorage('precedence').setObject('options', { name: 'precedence', ...options });
    const defaultProfile = new FileSystemStorage('default');
    defaultProfile.setObject('options', { name: 'default', ...options });
    process.env.MEDPLUM_BASE_URL = 'https://env.example.com/';

    try {
      expect((await createMedplumClient({ profile: 'precedence' })).getBaseUrl()).toBe(options.baseUrl);
      expect((await createMedplumClient({})).getBaseUrl()).toBe('https://env.example.com/');
    } finally {
      defaultProfile.setObject('options', undefined);
    }
  });

  test('MEDPLUM_PROFILE must name an existing profile', async () => {
    process.env.MEDPLUM_PROFILE = 'missing';
    await expect(createMedplumClient({})).rejects.toThrow('Profile "missing" does not exist');
  });

  test('--auth-type flag overrides the profile', async () => {
    const fetch = vi.fn();
    const medplumClient = await createMedplumClient({
      fetch,
      authType: 'basic',
      clientId: 'testclientid',
      clientSecret: 'secret123',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(medplumClient.getAccessToken()).toBeUndefined();
  });

  test('Unauthenticated', async () => {
    const fetch = vi.fn(async () => {
      return {
        status: 401,
      };
    });

    const medplumClient = await createMedplumClient({ fetch });
    try {
      await medplumClient.post('Patient', {});
      throw new Error('testing');
    } catch {
      expect(console.log).toHaveBeenCalledWith('Unauthenticated: run `npx medplum login` to sign in');
    }
  });

  test('Login does not resume expired active login', async () => {
    const testProfile = 'expiredProfile';
    const storage = new FileSystemStorage(testProfile);
    storage.setObject('options', { name: testProfile, baseUrl: 'https://api.medplum.com/' });
    storage.setObject('activeLogin', {
      accessToken:
        'header.' + Buffer.from(JSON.stringify({ login_id: 'login-123', exp: 1 })).toString('base64') + '.signature',
      refreshToken: 'expired-refresh-token',
      profile: { reference: 'Practitioner/123' },
      project: { reference: 'Project/123' },
    });

    const fetch = vi.fn(async () => ({ status: 401 }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const medplumClient = await createMedplumClient({ fetch, profile: testProfile }, false);
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });

    expect(fetch).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalledWith('Unauthenticated: run `npx medplum login` to sign in');
    expect(medplumClient.getActiveLogin()).toBeUndefined();
    expect(storage.getObject('options')).toMatchObject({ name: testProfile });
    errorSpy.mockRestore();
  });

  test('Login keeps active login when base URL validation fails', async () => {
    const testProfile = 'invalidBaseUrlProfile';
    const storage = new FileSystemStorage(testProfile);
    const activeLogin = {
      accessToken: 'test-access-token',
      profile: { reference: 'Practitioner/123' },
      project: { reference: 'Project/123' },
    };
    storage.setObject('options', { name: testProfile });
    storage.setObject('activeLogin', activeLogin);

    const fetch = vi.fn(async () => ({ status: 404, ok: false }));

    await expect(
      createMedplumClient({ fetch, profile: testProfile, baseUrl: 'https://typo.example.com/' }, false)
    ).rejects.toThrow('Failed to validate base URL');
    expect(storage.getObject('activeLogin')).toEqual(activeLogin);
  });

  test('Custom storage keeps the stored active login', async () => {
    const testProfile = 'customStorageProfile';
    const storage = new FileSystemStorage(testProfile);
    const activeLogin = {
      accessToken: 'test-access-token',
      profile: { reference: 'Practitioner/123' },
      project: { reference: 'Project/123' },
    };
    storage.setObject('options', { name: testProfile });
    storage.setObject('activeLogin', activeLogin);

    const medplumClient = await createMedplumClient(
      { profile: testProfile, storage: new ClientStorage(new MemoryStorage()) },
      false
    );

    expect(medplumClient.getActiveLogin()).toBeUndefined();
    expect(storage.getObject('activeLogin')).toEqual(activeLogin);
  });

  test('validates base URL healthcheck on non-default URL', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('healthcheck')) {
        return {
          status: 200,
          ok: true,
          json: vi.fn(async () => ({ ok: true })),
        };
      }
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({})),
      };
    });

    const medplumClient = await createMedplumClient({
      baseUrl: 'http://custom.example.com/',
      fetch,
    });

    expect(medplumClient.getBaseUrl()).toContain('http://custom.example.com/');
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('healthcheck'), expect.anything());
  });

  test('throws error when healthcheck fails', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('healthcheck')) {
        return {
          status: 500,
          ok: false,
          json: vi.fn(async () => ({ ok: false })),
        };
      }
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({})),
      };
    });

    await expect(
      createMedplumClient({
        baseUrl: 'http://custom.example.com/',
        fetch,
      })
    ).rejects.toThrow('Failed to validate base URL');
  });

  test('throws error when healthcheck response missing ok field', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('healthcheck')) {
        return {
          status: 200,
          ok: true,
          json: vi.fn(async () => ({ status: 'ok' })),
        };
      }
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({})),
      };
    });

    await expect(
      createMedplumClient({
        baseUrl: 'http://custom.example.com/',
        fetch,
      })
    ).rejects.toThrow('Healthcheck response does not have "ok": true');
  });

  test('does not validate healthcheck for default URL', async () => {
    const fetch = vi.fn(async () => {
      return {
        status: 200,
        ok: true,
        json: vi.fn(async () => ({})),
      };
    });

    const medplumClient = await createMedplumClient({ fetch });

    expect(medplumClient.getBaseUrl()).toContain('https://api.medplum.com/');
    // Verify healthcheck was not called for default URL
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('healthcheck'));
  });

  test('sends CLI User-Agent header', async () => {
    const fetch = vi.fn(async () => {
      return {
        status: 200,
        ok: true,
        headers: { get: () => 'application/fhir+json' },
        json: vi.fn(async () => ({ ok: true })),
      };
    });

    const medplumClient = await createMedplumClient({ fetch, baseUrl: 'http://example.com/' });
    await medplumClient.get('Patient');

    expect(CLI_USER_AGENT).toBe(`medplum-cli/${MEDPLUM_VERSION}`);
    // Both the healthcheck and the FHIR request should carry the User-Agent
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect((call[1]?.headers as Record<string, string>)['User-Agent']).toBe(CLI_USER_AGENT);
    }
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getReferenceString } from '@medplum/core';
import express from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'superwstest';
import type { AddressInfo } from 'ws';
import { WebSocketServer } from 'ws';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { MedplumExternalAuthConfig } from '../config/types';
import type { ServerConfig } from '../config/utils';
import { addTestClient, createTestProject, initTestAuth, scopeAccessToken, withTestContext } from '../test.setup';
import { mockFetchJson } from '../test.setup.fetch';

describe('AI realtime websocket', () => {
  let app: express.Express;
  let config: ServerConfig;
  let server: Server;

  beforeAll(async () => {
    app = express();
    config = await loadTestConfig();
    server = await initApp(app, config);

    await new Promise<void>((resolve) => {
      server.listen(0, 'localhost', 8523, resolve);
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Rejects non-connect first message', async () => {
    await request(server)
      .ws('/ws/ai-realtime')
      .sendText('not json')
      .expectJson((actual) => {
        expect(actual.type).toBe('ai-realtime:error');
        expect(actual.body).toContain('Invalid connect message');
      })
      .close()
      .expectClosed();
  });

  test('Rejects token without realtime claims', async () => {
    await initTestAuth({
      project: {
        features: ['openai-realtime-transcription'] as any,
        secret: [{ name: 'OPENAI_API_KEY', valueString: 'sk-test-key' }],
      },
    });

    await request(server)
      .ws('/ws/ai-realtime')
      .sendText(JSON.stringify({ type: 'ai-realtime:connect', accessToken: 'not-a-real-token' }))
      .expectJson((actual) => {
        expect(actual.type).toBe('ai-realtime:error');
        expect(actual.body).toBe('Invalid access token');
      })
      .close()
      .expectClosed();
  });

  test('Rejects SMART app login', async () => {
    const { project } = await createTestProject({
      project: {
        features: ['ai-realtime'] as any,
        secret: [{ name: 'OPENAI_API_KEY', valueString: 'sk-test-key' }],
      },
    });
    const { accessToken } = await withTestContext(() =>
      addTestClient(project, { scope: 'openid user/Observation.rs' })
    );

    await request(server)
      .ws('/ws/ai-realtime')
      .sendText(JSON.stringify({ type: 'ai-realtime:connect', accessToken }))
      .expectJson((actual) => {
        expect(actual.type).toBe('ai-realtime:error');
        expect(actual.body).toBe('Forbidden');
      })
      .expectClosed(1008);
  });

  test('Project-scoped URL must match the project of the caller', async () => {
    const own = await createTestProject({ withAccessToken: true });
    const otherId = randomUUID();

    for (const [token, projectId, expected] of [
      // Accepted by the URL check, then stopped by the missing project feature
      [
        await scopeAccessToken(own.accessToken, own.project.id),
        own.project.id,
        'OpenAI realtime transcription is not enabled for this project',
      ],
      [await scopeAccessToken(own.accessToken, otherId), otherId, 'Forbidden'],
      [own.accessToken, own.project.id, 'Invalid access token'],
    ]) {
      await request(server)
        .ws(`/projects/${projectId}/ws/ai-realtime`)
        .sendJson({ type: 'ai-realtime:connect', accessToken: token })
        .expectJson((actual) => {
          expect(actual).toMatchObject({ type: 'ai-realtime:error', body: expected });
        })
        .expectClosed(1008);
    }
  });

  test('External JWT is accepted only on the URL of its own project', async () => {
    const keyPair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(keyPair.publicKey);
    const issuer = 'https://external-auth.example.com';
    const audience = 'https://api.example.com';
    const identityProvider = { issuer, audience, jwksUrl: issuer + '/.well-known/jwks.json' };
    const { client, project } = await createTestProject({ withClient: true, client: { identityProvider } });
    const { project: otherProject } = await createTestProject();
    const jwt = await new SignJWT({ fhirUser: getReferenceString(client) })
      .setProtectedHeader({ alg: 'ES256' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('2h')
      .sign(keyPair.privateKey);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => mockFetchJson({ keys: [publicJwk] }));

    try {
      for (const [projectId, externalAuthProviders, expected] of [
        // Accepted, then stopped by the missing project feature
        [project.id, [], 'OpenAI realtime transcription is not enabled for this project'],
        [otherProject.id, [], 'Invalid access token'],
        // A server-wide provider authenticates the caller whatever the URL
        [otherProject.id, [{ issuer, identityProvider }], 'Forbidden'],
      ] as [string, MedplumExternalAuthConfig[], string][]) {
        config.externalAuthProviders = externalAuthProviders;
        await request(server)
          .ws(`/projects/${projectId}/ws/ai-realtime`)
          .sendJson({ type: 'ai-realtime:connect', accessToken: jwt })
          .expectJson((actual) => {
            expect(actual).toMatchObject({ type: 'ai-realtime:error', body: expected });
          })
          .expectClosed(1008);
      }
    } finally {
      config.externalAuthProviders = undefined;
      fetchSpy.mockRestore();
    }
  });

  test('Proxies messages after connect', async () => {
    const upstreamServer = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => {
      upstreamServer.once('listening', () => resolve());
    });

    config.aiRealtimeTranscriptionUrl = `ws://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;

    upstreamServer.on('connection', (upstreamSocket) => {
      upstreamSocket.on('message', (data, isBinary) => {
        upstreamSocket.send(data, { binary: isBinary });
      });
    });

    const accessToken = await initTestAuth({
      project: {
        features: ['ai-realtime'] as any,
        secret: [{ name: 'OPENAI_API_KEY', valueString: 'sk-test-key' }],
      },
    });

    await request(server)
      .ws('/ws/ai-realtime')
      .sendText(JSON.stringify({ type: 'ai-realtime:connect', accessToken }))
      .expectText('{"type":"ai-realtime:connected"}')
      .sendText('{"type":"session.update","session":{"type":"transcription"}}')
      .expectText('{"type":"session.update","session":{"type":"transcription"}}')
      .close()
      .expectClosed();

    await new Promise<void>((resolve, reject) => {
      upstreamServer.close((err) => (err ? reject(err) : resolve()));
    });
  });
});

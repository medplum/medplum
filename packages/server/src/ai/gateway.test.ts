// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  AccessDeniedException,
  BedrockRuntimeClient,
  InvokeModelCommand,
  InvokeModelWithResponseStreamCommand,
  ThrottlingException,
  ValidationException,
} from '@aws-sdk/client-bedrock-runtime';
import { Logger } from '@medplum/core';
import type { AwsClientStub } from 'aws-sdk-client-mock';
import { mockClient } from 'aws-sdk-client-mock';
import express from 'express';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { vi } from 'vitest';
import { initApp, shutdownApp } from '../app';
import { BEDROCK_ANTHROPIC_VERSION } from '../cloud/aws/bedrock';
import { loadTestConfig } from '../config/loader';
import { addTestClient, addTestUser, createTestProject, withTestContext } from '../test.setup';

const MODEL_ID = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';

const message = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'Hello' }],
  usage: { input_tokens: 10, output_tokens: 2 },
};

const streamEvents = [
  { type: 'message_start', message: { ...message, content: [], usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];

const bedrockProject = {
  features: ['ai' as const],
  systemSetting: [{ name: 'aiProvider', valueString: 'bedrock' }],
};

describe('AI gateway', () => {
  const app = express();
  let accessToken: string;
  let bedrock: AwsClientStub<BedrockRuntimeClient>;

  beforeAll(async () => {
    const config = await loadTestConfig();
    config.aiGatewayEnabled = true;
    await initApp(app, config);
    ({ accessToken } = await createTestProject({ withAccessToken: true, project: bedrockProject }));
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    bedrock = mockClient(BedrockRuntimeClient);
  });

  afterEach(() => {
    bedrock.restore();
  });

  test('Passes a Messages request through to Bedrock', async () => {
    bedrock.on(InvokeModelCommand).resolves({
      body: { transformToString: () => JSON.stringify(message) } as any,
      contentType: 'application/json',
    });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('anthropic-version', '2023-06-01')
      .set('anthropic-beta', 'context-1m-2025-08-07, interleaved-thinking-2025-05-14')
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual(message);

    const input = bedrock.commandCalls(InvokeModelCommand)[0].args[0].input;
    expect(input.modelId).toBe(MODEL_ID);
    expect(JSON.parse(input.body as string)).toStrictEqual({
      anthropic_version: BEDROCK_ANTHROPIC_VERSION,
      anthropic_beta: ['context-1m-2025-08-07', 'interleaved-thinking-2025-05-14'],
      max_tokens: 100,
      messages: [{ role: 'user', content: 'Hi' }],
    });
  });

  test('Re-encodes the Bedrock stream as server-sent events', async () => {
    const encoder = new TextEncoder();
    bedrock.on(InvokeModelWithResponseStreamCommand).resolves({
      body: (async function* () {
        for (const event of streamEvents) {
          yield { chunk: { bytes: encoder.encode(JSON.stringify(event)) } };
        }
      })() as any,
      contentType: 'application/json',
    });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.text).toBe(streamEvents.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    const input = bedrock.commandCalls(InvokeModelWithResponseStreamCommand)[0].args[0].input;
    expect(JSON.parse(input.body as string).stream).toBeUndefined();
  });

  test('Logs cache token usage', async () => {
    const infoSpy = vi.spyOn(Logger.prototype, 'info');
    const usage = { input_tokens: 10, output_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 };
    bedrock.on(InvokeModelCommand).resolves({
      body: { transformToString: () => JSON.stringify({ ...message, usage }) } as any,
      contentType: 'application/json',
    });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(200);
    expect(infoSpy).toHaveBeenCalledWith(
      'AI gateway request',
      expect.objectContaining({
        status: 200,
        inputTokens: 10,
        outputTokens: 2,
        cacheCreationInputTokens: 30,
        cacheReadInputTokens: 40,
      })
    );
    infoSpy.mockRestore();
  });

  test('Reports a mid-stream error as a stream event', async () => {
    const infoSpy = vi.spyOn(Logger.prototype, 'info');
    const encoder = new TextEncoder();
    const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 40 };
    const start = { type: 'message_start', message: { ...message, content: [], usage } };
    bedrock.on(InvokeModelWithResponseStreamCommand).resolves({
      body: (async function* () {
        yield { chunk: { bytes: encoder.encode(JSON.stringify(start)) } };
        throw new ThrottlingException({ message: 'Slow down', $metadata: { httpStatusCode: 429 } });
      })() as any,
      contentType: 'application/json',
    });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] });

    const error = { type: 'error', error: { type: 'rate_limit_error', message: 'Upstream model error' } };
    expect(res.status).toBe(200);
    expect(res.text).toBe(
      `event: message_start\ndata: ${JSON.stringify(start)}\n\nevent: error\ndata: ${JSON.stringify(error)}\n\n`
    );
    expect(infoSpy).toHaveBeenCalledWith(
      'AI gateway request',
      expect.objectContaining({ status: 429, inputTokens: 10, outputTokens: 1, cacheReadInputTokens: 40 })
    );
    infoSpy.mockRestore();
  });

  test('Records a client disconnect as 499', async () => {
    const infoSpy = vi.spyOn(Logger.prototype, 'info');
    const encoder = new TextEncoder();
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    bedrock.on(InvokeModelWithResponseStreamCommand).resolves({
      body: (async function* () {
        yield { chunk: { bytes: encoder.encode(JSON.stringify(streamEvents[0])) } };
        await released;
        throw new Error('Request aborted');
      })() as any,
      contentType: 'application/json',
    });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const client = new AbortController();
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/ai/anthropic/v1/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_ID,
        max_tokens: 100,
        stream: true,
        messages: [{ role: 'user', content: 'Hi' }],
      }),
      signal: client.signal,
    });
    await res.body?.getReader().read();

    const sendArgs: unknown[] = bedrock.commandCalls(InvokeModelWithResponseStreamCommand)[0].args;
    const upstream = (sendArgs[1] as { abortSignal: AbortSignal }).abortSignal;
    const upstreamAborted = new Promise((resolve) => {
      upstream.addEventListener('abort', resolve, { once: true });
    });
    client.abort();
    await upstreamAborted;
    release();

    await vi.waitFor(() =>
      expect(infoSpy).toHaveBeenCalledWith(
        'AI gateway request',
        expect.objectContaining({ status: 499, inputTokens: 10, outputTokens: 1 })
      )
    );
    infoSpy.mockRestore();
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  test('Rejects a project path for another project', async () => {
    const res = await request(app)
      .post(`/projects/${randomUUID()}/ai/anthropic/v1/messages`)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(401);
    expect(res.body).toStrictEqual({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' } });
    expect(bedrock.calls()).toHaveLength(0);
  });

  test('Rejects a request body over the size limit', async () => {
    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'a'.repeat(21 * 1024 * 1024) }] });

    expect(res.status).toBe(413);
    expect(res.body).toStrictEqual({
      type: 'error',
      error: { type: 'request_too_large', message: 'Request body too large' },
    });
    expect(bedrock.calls()).toHaveLength(0);
  });

  test.each([
    [
      new ThrottlingException({ message: 'Slow down', $metadata: { httpStatusCode: 429 } }),
      429,
      { type: 'rate_limit_error', message: 'Upstream model error' },
    ],
    [
      new ValidationException({ message: 'max_tokens: Field required', $metadata: { httpStatusCode: 400 } }),
      400,
      { type: 'invalid_request_error', message: 'max_tokens: Field required' },
    ],
    [
      new ValidationException({
        message: 'Invocation of arn:aws:bedrock:us-east-1:123456789012:inference-profile/x failed',
        $metadata: { httpStatusCode: 400 },
      }),
      400,
      { type: 'invalid_request_error', message: 'Upstream model error' },
    ],
    [
      new AccessDeniedException({ message: 'Not enabled', $metadata: { httpStatusCode: 403 } }),
      404,
      { type: 'not_found_error', message: 'Model not available' },
    ],
    [
      new AccessDeniedException({
        message: 'User: arn:aws:sts::123456789012:assumed-role/x is not authorized',
        $metadata: { httpStatusCode: 403 },
      }),
      404,
      { type: 'not_found_error', message: 'Model not available' },
    ],
    [
      Object.assign(new Error('The security token included in the request is invalid.'), {
        name: 'UnrecognizedClientException',
        $metadata: { httpStatusCode: 403 },
      }),
      500,
      { type: 'api_error', message: 'Upstream model error' },
    ],
    [
      new Error('Could not load credentials from any providers'),
      500,
      { type: 'api_error', message: 'Upstream model error' },
    ],
  ])('Returns Bedrock errors in the Anthropic error shape %#', async (err, status, error) => {
    bedrock.on(InvokeModelCommand).rejects(err);

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(status);
    expect(res.body).toStrictEqual({ type: 'error', error });
  });

  test('Rejects a model that does not answer in the Anthropic format', async () => {
    const completion = JSON.stringify({ object: 'chat.completion', choices: [] });
    bedrock.on(InvokeModelCommand).resolves({
      body: { transformToString: () => completion } as any,
      contentType: 'application/json',
    });
    bedrock.on(InvokeModelWithResponseStreamCommand).resolves({
      body: (async function* () {
        yield { chunk: { bytes: new TextEncoder().encode(completion) } };
      })() as any,
      contentType: 'application/json',
    });
    const error = {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'The model does not support the Anthropic Messages API' },
    };

    for (const stream of [false, true]) {
      const res = await request(app)
        .post('/ai/anthropic/v1/messages')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ model: 'us.amazon.ergo-1.0', max_tokens: 100, stream, messages: [{ role: 'user', content: 'Hi' }] });

      expect(res.status).toBe(400);
      expect(res.body).toStrictEqual(error);
    }
  });

  test('Closes the Bedrock stream when a chunk cannot be read', async () => {
    const encoder = new TextEncoder();
    let closed = false;
    bedrock.on(InvokeModelWithResponseStreamCommand).resolves({
      body: (async function* () {
        try {
          yield { chunk: { bytes: encoder.encode(JSON.stringify(streamEvents[0])) } };
          yield { chunk: { bytes: encoder.encode('not json') } };
          yield { chunk: { bytes: encoder.encode(JSON.stringify(streamEvents[1])) } };
        } finally {
          closed = true;
        }
      })() as any,
      contentType: 'application/json',
    });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(200);
    expect(res.text).toContain('event: error');
    expect(res.text).not.toContain('content_block_delta');
    expect(closed).toBe(true);
  });

  test('Requires authentication', async () => {
    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(401);
    expect(res.body).toStrictEqual({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' } });
  });

  test('Returns body parsing errors in the Anthropic error shape', async () => {
    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', 'application/json')
      .send('{ not json');

    expect(res.status).toBe(400);
    expect(res.body).toStrictEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Content could not be parsed' },
    });
  });

  test('Checks access before parsing the body', async () => {
    const noAi = await createTestProject({ withAccessToken: true });

    const res = await request(app)
      .post('/ai/anthropic/v1/messages')
      .set('Authorization', 'Bearer ' + noAi.accessToken)
      .set('Content-Type', 'application/json')
      .send('{ not json');

    expect(res.status).toBe(403);
    expect(res.body.error.type).toBe('permission_error');
  });

  test('Supported account types', async () => {
    bedrock.on(InvokeModelCommand).resolves({
      body: { transformToString: () => JSON.stringify(message) } as any,
      contentType: 'application/json',
    });
    const { project } = await createTestProject({ project: bedrockProject });
    const noAi = await createTestProject({
      withAccessToken: true,
      project: { systemSetting: bedrockProject.systemSetting },
    });
    const [patient, smartApp, practitioner] = await withTestContext(async () => [
      await addTestUser(project, { resourceType: 'Patient' }),
      await addTestClient(project, { scope: 'openid user/Observation.rs' }),
      await addTestUser(project),
    ]);

    const callAi = (token: string): Promise<request.Response> =>
      request(app)
        .post('/ai/anthropic/v1/messages')
        .set('Authorization', 'Bearer ' + token)
        .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

    expect((await callAi(practitioner.accessToken)).status).toBe(200);
    expect((await callAi(patient.accessToken)).status).toBe(403);
    expect((await callAi(smartApp.accessToken)).status).toBe(403);
    expect((await callAi(noAi.accessToken)).status).toBe(403);
  });

  describe('OpenAI Chat Completions', () => {
    const completion = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } },
    };
    const chatRequest = { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hi' }], temperature: 0.5 };
    let openAiToken: string;

    beforeAll(async () => {
      ({ accessToken: openAiToken } = await createTestProject({
        withAccessToken: true,
        project: {
          features: ['ai'],
          secret: [
            { name: 'OPENAI_API_KEY', valueString: 'sk-project-key' },
            { name: 'LLM_BASE_URL', valueString: 'https://litellm.example.com/v1/' },
          ],
        },
      }));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    test("Passes a request through to the project's OpenAI-compatible API", async () => {
      const infoSpy = vi.spyOn(Logger.prototype, 'info');
      const fetchSpy = vi
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify(completion), { headers: { 'Content-Type': 'application/json' } })
        );

      const res = await request(app)
        .post('/ai/openai/v1/chat/completions')
        .set('Authorization', 'Bearer ' + openAiToken)
        .send(chatRequest);

      expect(res.status).toBe(200);
      expect(res.body).toStrictEqual(completion);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://litellm.example.com/v1/chat/completions');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-project-key');
      expect(JSON.parse(init?.body as string)).toStrictEqual(chatRequest);
      expect(infoSpy).toHaveBeenCalledWith(
        'AI gateway request',
        expect.objectContaining({
          format: 'openai',
          status: 200,
          inputTokens: 10,
          outputTokens: 2,
          cacheReadInputTokens: 4,
        })
      );
    });

    test('Passes a stream through as server-sent events', async () => {
      const infoSpy = vi.spyOn(Logger.prototype, 'info');
      const chunks = [
        { choices: [{ index: 0, delta: { content: 'Hel' } }] },
        { choices: [{ index: 0, delta: { content: 'lo' } }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      ];
      const sse = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
      const encoder = new TextEncoder();
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          new ReadableStream({
            start(controller) {
              // Split mid-event, as the network does
              controller.enqueue(encoder.encode(sse.slice(0, 30)));
              controller.enqueue(encoder.encode(sse.slice(30)));
              controller.close();
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      );

      const res = await request(app)
        .post('/ai/openai/v1/chat/completions')
        .set('Authorization', 'Bearer ' + openAiToken)
        .send({ ...chatRequest, stream: true, stream_options: { include_usage: true } });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      expect(res.text).toBe(sse);
      expect(infoSpy).toHaveBeenCalledWith(
        'AI gateway request',
        expect.objectContaining({ status: 200, inputTokens: 10, outputTokens: 2 })
      );
    });

    test('Returns upstream errors in the OpenAI error shape', async () => {
      vi.spyOn(global, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 })
      );

      const res = await request(app)
        .post('/ai/openai/v1/chat/completions')
        .set('Authorization', 'Bearer ' + openAiToken)
        .send(chatRequest);

      expect(res.status).toBe(500);
      expect(res.body).toStrictEqual({
        error: { message: 'Incorrect API key provided', type: 'server_error', param: null, code: null },
      });
    });

    test('Sends signed requests to Bedrock', async () => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
      const fetchSpy = vi
        .spyOn(global, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify(completion), { headers: { 'Content-Type': 'application/json' } })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { message: "The model doesn't exist or doesn't support this API." } }), {
            status: 404,
          })
        );
      const { awsRegion } = await loadTestConfig();

      const res = await request(app)
        .post('/ai/openai/v1/chat/completions')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ ...chatRequest, model: 'openai.gpt-oss-120b-1:0' });

      expect(res.status).toBe(200);
      expect(res.body).toStrictEqual(completion);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe(`https://bedrock-runtime.${awsRegion}.amazonaws.com/openai/v1/chat/completions`);
      expect((init?.headers as Record<string, string>).authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//
      );

      const unsupported = await request(app)
        .post('/ai/openai/v1/chat/completions')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ ...chatRequest, model: MODEL_ID });

      expect(unsupported.status).toBe(404);
      expect(unsupported.body.error.message).toBe("The model doesn't exist or doesn't support this API.");
    });

    test("Rejects a format the project's provider does not support", async () => {
      const res = await request(app)
        .post('/ai/anthropic/v1/messages')
        .set('Authorization', 'Bearer ' + openAiToken)
        .send({ model: MODEL_ID, max_tokens: 100, messages: [{ role: 'user', content: 'Hi' }] });

      expect(res.status).toBe(400);
      expect(res.body).toStrictEqual({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: "The project's AI provider does not support the Anthropic Messages API",
        },
      });
    });
  });

  test('Rejects a project with no AI provider', async () => {
    const { accessToken: noProvider } = await createTestProject({
      withAccessToken: true,
      project: { features: ['ai'] },
    });

    const res = await request(app)
      .post('/ai/openai/v1/chat/completions')
      .set('Authorization', 'Bearer ' + noProvider)
      .send({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hi' }] });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('No AI provider is configured for this project');
  });

  test('Returns unknown paths in the error shape of their API', async () => {
    const models = await request(app)
      .get('/ai/openai/v1/models')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(models.status).toBe(404);
    expect(models.body).toStrictEqual({
      error: { message: 'Not found', type: 'invalid_request_error', param: null, code: null },
    });

    const countTokens = await request(app)
      .post('/ai/anthropic/v1/messages/count_tokens')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ model: MODEL_ID, messages: [] });
    expect(countTokens.status).toBe(404);
    expect(countTokens.body).toStrictEqual({ type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
  });
});

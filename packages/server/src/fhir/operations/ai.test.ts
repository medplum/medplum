// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { ContentType } from '@medplum/core';
import type { OperationOutcome, Parameters } from '@medplum/fhirtypes';
import express from 'express';
import type { Response } from 'supertest';
import request from 'supertest';
import type { Mock } from 'vitest';
import { onTestFinished, vi } from 'vitest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { addTestClient, addTestUser, createTestProject, initTestAuth, withTestContext } from '../../test.setup';

const app = express();
let accessToken: string;

const fhirTools = [
  {
    type: 'function' as const,
    function: {
      name: 'fhir_request',
      description:
        'Make a FHIR request to the Medplum server. Use this to search, read, create, update, or delete FHIR resources. For POST/PUT/PATCH requests, include the resource data in the "body" parameter.',
      parameters: {
        type: 'object' as const,
        properties: {
          method: {
            type: 'string' as const,
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
            description: 'HTTP method for the FHIR request',
          },
          path: {
            type: 'string' as const,
            description: 'FHIR resource path (e.g., "Patient?phone=718-564-9483" or "Patient/123" or "Task")',
          },
          body: {
            type: 'object' as const,
            description:
              'FHIR resource to create or update. Required for POST, PUT, and PATCH requests. Example: {"resourceType": "Task", "status": "requested", "intent": "order", "description": "Fill up chart note"}',
          },
        },
        required: ['method', 'path'],
        additionalProperties: false,
      },
    },
  },
];

describe('AI Operation', () => {
  beforeAll(async () => {
    const config = await loadTestConfig();
    await initApp(app, config);
    accessToken = await initTestAuth({
      project: {
        features: ['ai'],
        secret: [{ name: 'OPENAI_API_KEY', valueString: 'sk-test-key' }],
      },
    });
  });

  afterAll(async () => {
    await shutdownApp();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('Happy path', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'Here are the matching patients',
              tool_calls: [
                {
                  id: 'call_123',
                  type: 'function',
                  function: {
                    name: 'fhir_request',
                    arguments: JSON.stringify({
                      method: 'GET',
                      path: 'Patient?phone=718-564-9483',
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Find patient with phone 718-564-9483' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('Parameters');
    expect((res.body as Parameters).parameter).toHaveLength(4);
    expect((res.body as Parameters).parameter?.[0]?.name).toBe('content');
    expect((res.body as Parameters).parameter?.[0]?.valueString).toBe('Here are the matching patients');
    expect((res.body as Parameters).parameter?.[1]?.name).toBe('tool_calls');

    // The normalized view is accompanied by the provider's own payload, so a caller can reach
    // what normalizing omits without a second request
    const params = res.body as Parameters;
    expect(params.parameter?.find((p) => p.name === 'provider')?.valueString).toBe('openai');
    const raw = JSON.parse(params.parameter?.find((p) => p.name === 'raw')?.valueString as string);
    expect(raw.choices[0].message.content).toBe('Here are the matching patients');
    expect(raw.choices[0].message.tool_calls[0].function.arguments).toBe(
      JSON.stringify({ method: 'GET', path: 'Patient?phone=718-564-9483' })
    );

    const toolCalls = JSON.parse((res.body as Parameters).parameter?.[1]?.valueString as string);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].id).toBe('call_123');
    expect(toolCalls[0].function.name).toBe('fhir_request');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-test-key',
          'Content-Type': 'application/json',
        },
        body: expect.stringContaining('"tools":'),
      })
    );
  });

  test('Happy path - AI creates a patient', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'I will create a new patient for you.',
              tool_calls: [
                {
                  id: 'call_patient_create',
                  type: 'function',
                  function: {
                    name: 'fhir_request',
                    arguments: JSON.stringify({
                      method: 'POST',
                      path: 'Patient',
                      body: {
                        resourceType: 'Patient',
                        name: [
                          {
                            family: 'Smith',
                            given: ['John'],
                          },
                        ],
                        gender: 'male',
                        birthDate: '1990-01-01',
                      },
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([
              { role: 'user', content: 'Create a new patient named John Smith, male, born 1990-01-01' },
            ]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('Parameters');

    const params = res.body as Parameters;
    const contentParam = params.parameter?.find((p) => p.name === 'content');
    const toolCallsParam = params.parameter?.find((p) => p.name === 'tool_calls');

    expect(contentParam).toBeDefined();
    expect(contentParam?.valueString).toBe('I will create a new patient for you.');

    expect(toolCallsParam).toBeDefined();
    const toolCalls = JSON.parse(toolCallsParam?.valueString as string);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].id).toBe('call_patient_create');
    expect(toolCalls[0].function.name).toBe('fhir_request');

    const functionArgs = toolCalls[0].function.arguments;
    expect(functionArgs.method).toBe('POST');
    expect(functionArgs.path).toBe('Patient');
    expect(functionArgs.body.resourceType).toBe('Patient');
    expect(functionArgs.body.name[0].family).toBe('Smith');
    expect(functionArgs.body.name[0].given[0]).toBe('John');
    expect(functionArgs.body.gender).toBe('male');
    expect(functionArgs.body.birthDate).toBe('1990-01-01');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-test-key',
          'Content-Type': 'application/json',
        },
        body: expect.stringContaining('"tools":'),
      })
    );
  });

  test('Happy path without tool calls', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'I can help you with FHIR queries.',
              tool_calls: null,
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'What can you do?' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('Parameters');
    expect((res.body as Parameters).parameter?.[0]?.valueString).toBe('I can help you with FHIR queries.');
    // When there are no tool calls, the implementation doesn't return a tool_calls parameter
  });

  test('AI feature not enabled', async () => {
    // Create a project without AI feature
    const noAiProject = await createTestProject({
      withRepo: true,
      project: {
        name: 'No AI Project',
        features: ['bots'], // AI feature not included
      },
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + noAiProject.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(403);
  });

  test('Supported account types', async () => {
    const { project } = await createTestProject({
      project: {
        features: ['ai'],
        secret: [{ name: 'OPENAI_API_KEY', valueString: 'sk-test-key' }],
      },
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ choices: [{ message: { content: 'Hello' } }] }),
    });

    const [patient, smartApp, practitioner] = await withTestContext(async () => [
      await addTestUser(project, { resourceType: 'Patient' }),
      await addTestClient(project, { scope: 'openid user/Observation.rs' }),
      await addTestUser(project),
    ]);

    const callAi = (token: string): Promise<Response> =>
      request(app)
        .post(`/fhir/R4/$ai`)
        .set('Authorization', 'Bearer ' + token)
        .set('Content-Type', ContentType.FHIR_JSON)
        .send({
          resourceType: 'Parameters',
          parameter: [
            { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]) },
            { name: 'model', valueString: 'gpt-4' },
          ],
        });

    expect(await callAi(practitioner.accessToken)).toHaveStatus(200);
    expect(await callAi(patient.accessToken)).toHaveStatus(403);
    expect(await callAi(smartApp.accessToken)).toHaveStatus(403);
  });

  test('Missing API key in project settings', async () => {
    const noKeyProject = await createTestProject({
      withAccessToken: true,
      project: {
        features: ['ai'],
        // No OPENAI_API_KEY secret
      },
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + noKeyProject.accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe(
      'No AI provider is configured for this project'
    );
  });

  test("Calls the project's Bedrock provider", async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIDEXAMPLE');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const bedrockToken = await initTestAuth({
      project: { features: ['ai'], systemSetting: [{ name: 'aiProvider', valueString: 'bedrock' }] },
    });
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ choices: [{ message: { content: 'Hello' } }] }),
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + bedrockToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'Hi' }]) },
          { name: 'model', valueString: 'openai.gpt-oss-120b-1:0' },
        ],
      });

    expect(res).toHaveStatus(200);
    const [url, init] = (global.fetch as Mock).mock.calls[0];
    expect(url).toMatch(/^https:\/\/bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com\/openai\/v1\/chat\/completions$/);
    expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  test('Missing model', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe(
      'Expected 1 value(s) for input parameter model, but 0 provided'
    );
  });

  test('Missing messages', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe(
      'Expected 1 value(s) for input parameter messages, but 0 provided'
    );
  });

  test('Invalid messages format - not an array', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify({ invalid: 'format' }),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toBe('Messages must be an array');
  });

  test('Invalid messages JSON', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: 'invalid json',
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.severity).toBe('error');
  });

  test('Invalid tools JSON', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: 'invalid json',
          },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.severity).toBe('error');
  });

  test('Works without tools parameter (optional)', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'I can help you with general questions.',
              tool_calls: null,
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'What can you do?' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.body.resourceType).toBe('Parameters');
    expect((res.body as Parameters).parameter?.[0]?.valueString).toBe('I can help you with general questions.');

    const fetchCall = (global.fetch as Mock).mock.calls[0];
    const bodyParam = JSON.parse(fetchCall[1].body);
    expect(bodyParam.tools).toBeUndefined();
    expect(bodyParam.tool_choice).toBeUndefined();
  });

  test('Passes through temperature', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [{ message: { content: 'ok', tool_calls: null } }],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'hi' }]),
          },
          { name: 'model', valueString: 'gpt-4' },
          { name: 'temperature', valueDecimal: 0.3 },
        ],
      });

    expect(res).toHaveStatus(200);
    const fetchCall = (global.fetch as Mock).mock.calls[0];
    const bodyParam = JSON.parse(fetchCall[1].body);
    expect(bodyParam.temperature).toBe(0.3);
  });

  test('Passes through reasoning_effort', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [{ message: { content: 'ok', tool_calls: null } }],
      }),
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'hi' }]),
          },
          { name: 'model', valueString: 'gpt-6-astra' },
          { name: 'reasoning_effort', valueString: 'none' },
        ],
      });

    expect(res).toHaveStatus(200);
    const fetchCall = (global.fetch as Mock).mock.calls[0];
    const bodyParam = JSON.parse(fetchCall[1].body);
    expect(bodyParam.reasoning_effort).toBe('none');
  });

  test('Routes tools with a reasoning effort to the Responses API', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        output: [
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'fhir_request',
            arguments: '{"method":"GET","path":"Patient"}',
          },
        ],
      }),
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'find patients' }]) },
          { name: 'model', valueString: 'gpt-6-astra' },
          { name: 'tools', valueString: JSON.stringify(fhirTools) },
          { name: 'reasoning_effort', valueString: 'xhigh' },
        ],
      });

    expect(res).toHaveStatus(200);
    const [url, init] = (global.fetch as Mock).mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/responses');
    const body = JSON.parse(init.body);
    expect(body.reasoning).toStrictEqual({ effort: 'xhigh' });
    expect(body.input).toStrictEqual([{ role: 'user', content: 'find patients' }]);
    expect(body.tools[0].name).toBe('fhir_request');

    const params = res.body as Parameters;
    expect(params.parameter?.find((p) => p.name === 'provider')?.valueString).toBe('openai-responses');
    const toolCalls = JSON.parse(params.parameter?.find((p) => p.name === 'tool_calls')?.valueString as string);
    expect(toolCalls[0].id).toBe('call_1');
    expect(toolCalls[0].function.arguments).toStrictEqual({ method: 'GET', path: 'Patient' });
  });

  test('Honors an explicit api parameter', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi
        .fn()
        .mockResolvedValue({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }),
    });

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'gpt-6-astra' },
          { name: 'api', valueCode: 'responses' },
        ],
      });

    expect(res).toHaveStatus(200);
    expect((global.fetch as Mock).mock.calls[0][0]).toBe('https://api.openai.com/v1/responses');
    expect((res.body as Parameters).parameter?.find((p) => p.name === 'content')?.valueString).toBe('ok');
  });

  test('Rejects an unknown reasoning_effort', async () => {
    global.fetch = vi.fn();

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'gpt-6-astra' },
          { name: 'reasoning_effort', valueString: 'maximum' },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toContain('Unsupported reasoning_effort');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Rejects an unknown api parameter', async () => {
    global.fetch = vi.fn();

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'gpt-4' },
          { name: 'api', valueCode: 'completions' },
        ],
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toContain('Unsupported api');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Defaults to OpenAI when no base URL secret is set', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [{ message: { content: 'ok', tool_calls: null } }],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'gpt-4' },
        ],
      });

    expect(res).toHaveStatus(200);
    expect((global.fetch as Mock).mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
  });

  test('Uses custom base URL secret (LiteLLM proxy)', async () => {
    const litellmAccessToken = await initTestAuth({
      project: {
        features: ['ai'],
        secret: [
          { name: 'OPENAI_API_KEY', valueString: 'sk-litellm-key' },
          { name: 'LLM_BASE_URL', valueString: 'https://litellm.example.com/v1' },
        ],
      },
    });

    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [{ message: { content: 'ok', tool_calls: null } }],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + litellmAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'claude-3-5-sonnet' },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://litellm.example.com/v1/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-litellm-key',
          'Content-Type': 'application/json',
        },
      })
    );
  });

  test('Normalizes trailing slash on base URL secret', async () => {
    const litellmAccessToken = await initTestAuth({
      project: {
        features: ['ai'],
        secret: [
          { name: 'OPENAI_API_KEY', valueString: 'sk-litellm-key' },
          { name: 'LLM_BASE_URL', valueString: 'https://litellm.example.com/v1/' },
        ],
      },
    });

    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [{ message: { content: 'ok', tool_calls: null } }],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + litellmAccessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'hi' }]) },
          { name: 'model', valueString: 'gpt-4' },
        ],
      });

    expect(res).toHaveStatus(200);
    expect((global.fetch as Mock).mock.calls[0][0]).toBe('https://litellm.example.com/v1/chat/completions');
  });

  test('Unsupported content type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.TEXT)
      .send('hello');

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toContain(
      'Expected at least 1 value(s) for required input parameter'
    );
  });

  test('Incorrect parameters type', async () => {
    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Patient',
      });

    expect(res).toHaveStatus(400);
    expect((res.body as OperationOutcome).issue?.[0]?.details?.text).toContain(
      'Expected at least 1 value(s) for required input parameter'
    );
  });

  test('OpenAI API error', async () => {
    const mockFetchResponse = {
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: vi.fn().mockResolvedValue({
        error: {
          message: 'Incorrect API key provided',
        },
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(400);
  });

  test('Handles multiple messages in conversation', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'Based on our conversation...',
              tool_calls: null,
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const messages = [
      { role: 'user', content: 'First message' },
      { role: 'assistant', content: 'First response' },
      { role: 'user', content: 'Follow up question' },
    ];

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify(messages),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);

    const fetchCall = (global.fetch as Mock).mock.calls[0];
    const bodyParam = JSON.parse(fetchCall[1].body);
    expect(bodyParam.messages).toEqual(messages);
  });

  test('Handles null content in response', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_456',
                  type: 'function',
                  function: {
                    name: 'fhir_request',
                    arguments: '{}',
                  },
                },
              ],
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);
    const params = res.body as Parameters;

    const contentParam = params.parameter?.find((p) => p.name === 'content');
    const toolCallsParam = params.parameter?.find((p) => p.name === 'tool_calls');

    expect(contentParam).toBeUndefined();
    expect(toolCallsParam).toBeDefined();
    expect(toolCallsParam?.valueString).toBeDefined();
  });

  test('Handles different OpenAI models', async () => {
    const mockFetchResponse = {
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              content: 'Response from GPT-3.5',
              tool_calls: null,
            },
          },
        ],
      }),
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test message' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-3.5-turbo',
          },
          {
            name: 'tools',
            valueString: JSON.stringify(fhirTools),
          },
        ],
      });

    expect(res).toHaveStatus(200);

    const fetchCall = (global.fetch as Mock).mock.calls[0];
    const bodyParam = JSON.parse(fetchCall[1].body);
    expect(bodyParam.model).toBe('gpt-3.5-turbo');
  });

  test('Supports streaming through $ai operation', async () => {
    const mockStreamResponse = {
      ok: true,
      status: 200,
      body: {
        pipeThrough: vi.fn().mockReturnValue({
          getReader: () => ({
            read: vi
              .fn()
              .mockResolvedValueOnce({
                done: false,
                value: 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
              })
              .mockResolvedValueOnce({
                done: false,
                value: 'data: {"choices":[{"delta":{"content":"!"}}]}\n\n',
              })
              .mockResolvedValueOnce({
                done: true,
                value: undefined,
              }),
            releaseLock: vi.fn(),
          }),
        }),
      },
    };

    global.fetch = vi.fn().mockResolvedValue(mockStreamResponse);

    const res = await request(app)
      .post(`/fhir/R4/$ai`)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Accept', 'text/event-stream')
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Say hello' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('text/event-stream');

    // Parse SSE format - should not be Parameters format
    // SSE responses don't have JSON body (res.body is empty object for text responses)
    expect(res.body).toEqual({});
    expect(res.text).toBeDefined();

    // Verify SSE data chunks
    const sseLines = res.text.split('\n\n').filter((line: string) => line.startsWith('data: '));
    expect(sseLines.length).toBeGreaterThan(0);

    const contentChunks: string[] = [];
    for (const line of sseLines) {
      if (line.includes('[DONE]')) {
        continue;
      }
      try {
        const data = JSON.parse(line.slice(6).trim());
        if (data.content) {
          contentChunks.push(data.content);
        }
      } catch (_e) {
        // Skip malformed lines
      }
    }

    expect(contentChunks).toContain('Hello');
    expect(contentChunks).toContain('!');
  });

  test('Simulates actual progressive streaming behavior', async () => {
    // Create a mock stream with intentional delays
    const streamChunks = [
      'data: {"choices":[{"delta":{"content":"Progressive"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" streaming"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" test"}}]}\n\n',
    ];

    let chunkIndex = 0;
    const mockReadableStream = {
      pipeThrough: vi.fn().mockReturnValue({
        getReader: vi.fn().mockReturnValue({
          read: vi.fn().mockImplementation(async () => {
            if (chunkIndex < streamChunks.length) {
              // Simulate network delay between chunks
              await new Promise<void>((resolve) => {
                setTimeout(() => resolve(), 10);
              });
              const chunk = streamChunks[chunkIndex];
              chunkIndex++;
              return { done: false, value: chunk };
            }
            return { done: true };
          }),
          releaseLock: vi.fn(),
        }),
      }),
    };

    const mockFetchResponse = {
      ok: true,
      status: 200,
      body: mockReadableStream,
    };

    global.fetch = vi.fn().mockResolvedValue(mockFetchResponse);

    // Make a real request to the endpoint and check the progressive streaming
    const res = await request(app)
      .post('/fhir/R4/$ai')
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Accept', 'text/event-stream')
      .send({
        resourceType: 'Parameters',
        parameter: [
          {
            name: 'messages',
            valueString: JSON.stringify([{ role: 'user', content: 'Test' }]),
          },
          {
            name: 'model',
            valueString: 'gpt-4',
          },
        ],
      });

    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('text/event-stream');

    // Verify response is SSE format, not Parameters format
    // SSE responses don't have JSON body (res.body is empty object for text responses)
    expect(res.body).toEqual({});
    expect(res.text).toBeDefined();

    // Parse SSE format explicitly
    const sseLines = res.text.split('\n\n').filter((line: string) => line.startsWith('data: '));
    expect(sseLines.length).toBeGreaterThan(0);

    const contentChunks: string[] = [];
    for (const line of sseLines) {
      if (line.includes('[DONE]')) {
        continue;
      }
      try {
        const data = JSON.parse(line.slice(6).trim());
        if (data.content) {
          contentChunks.push(data.content);
        }
      } catch (_e) {
        // Skip malformed lines
      }
    }

    expect(contentChunks).toEqual(['Progressive', ' streaming', ' test']);

    // Verify no OpenAI metadata leaked (no chatcmpl-, finish_reason, role, etc.)
    expect(res.text).not.toContain('chatcmpl-');
    expect(res.text).not.toContain('finish_reason');
    expect(res.text).not.toContain('"role"');

    // Verify no Parameters format in response
    expect(res.text).not.toContain('"resourceType":"Parameters"');
    expect(res.text).not.toContain('"parameter"');
  });

  describe('Streaming with tool calls', () => {
    /**
     * Builds a mock fetch response that yields `chunks` from the SSE reader, one read at a time.
     * @param chunks - Raw SSE text to emit, in order
     * @returns A mock fetch response shaped like the one `callAI` returns for streams
     */
    function mockSseStream(chunks: string[]): object {
      let index = 0;
      return {
        ok: true,
        status: 200,
        body: {
          pipeThrough: vi.fn().mockReturnValue({
            getReader: vi.fn().mockReturnValue({
              read: vi.fn().mockImplementation(async () => {
                if (index < chunks.length) {
                  return { done: false, value: chunks[index++] };
                }
                return { done: true, value: undefined };
              }),
              releaseLock: vi.fn(),
            }),
          }),
        },
      };
    }

    /**
     * Splits an SSE response body into its `data:` payloads.
     * @param text - The raw response body
     * @returns The payloads verbatim, and the subset parsed as JSON (excluding `[DONE]`)
     */
    function parseSse(text: string): { payloads: string[]; frames: Record<string, unknown>[] } {
      const payloads = text
        .split('\n\n')
        .filter((line: string) => line.startsWith('data: '))
        .map((line: string) => line.slice(6).trim());
      const frames: Record<string, unknown>[] = [];
      for (const payload of payloads) {
        if (payload === '[DONE]') {
          continue;
        }
        frames.push(JSON.parse(payload) as Record<string, unknown>);
      }
      return { payloads, frames };
    }

    /**
     * Selects the frames of one kind, since every frame carries exactly one key.
     * @param frames - The parsed frames
     * @param key - The frame key to keep, e.g. `content` or `tool_calls`
     * @returns The values carried under `key`, in order
     */
    function framesOfKind(frames: Record<string, unknown>[], key: string): unknown[] {
      return frames.filter((frame) => key in frame).map((frame) => frame[key]);
    }

    /**
     * Sends a streaming `$ai` request.
     * @param params - Parameters to send, beyond the required messages and model
     * @returns The supertest response
     */
    async function postStreaming(params: { name: string; valueString: string }[] = []): Promise<Response> {
      return request(app)
        .post('/fhir/R4/$ai')
        .set('Authorization', 'Bearer ' + accessToken)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Accept', 'text/event-stream')
        .send({
          resourceType: 'Parameters',
          parameter: [
            { name: 'messages', valueString: JSON.stringify([{ role: 'user', content: 'Find Frodo' }]) },
            { name: 'model', valueString: 'gpt-4' },
            ...params,
          ],
        });
    }

    test('Sends tools and stream together', async () => {
      global.fetch = vi.fn().mockResolvedValue(mockSseStream([]));

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      // Regression guard: tools used to be dropped whenever stream was set, which made
      // streaming and tool calling mutually exclusive.
      const body = JSON.parse((global.fetch as Mock).mock.calls[0][1].body);
      expect(body.stream).toBe(true);
      expect(body.tools).toStrictEqual(fhirTools);
      expect(body.tool_choice).toBe('auto');
    });

    test('Reassembles a tool call split across chunks', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          mockSseStream([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_abc","type":"function","function":{"name":"fhir_request","arguments":""}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"method\\":\\"GET\\","}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"path\\":\\"Patient?name=Frodo\\"}"}}]}}]}\n\n',
          ])
        );

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      const { payloads, frames } = parseSse(res.text);
      const toolCallFrames = framesOfKind(frames, 'tool_calls');
      expect(toolCallFrames).toHaveLength(1);
      expect(toolCallFrames[0]).toStrictEqual([
        {
          id: 'call_abc',
          type: 'function',
          function: { name: 'fhir_request', arguments: { method: 'GET', path: 'Patient?name=Frodo' } },
        },
      ]);

      // The client needs the completed call before it stops reading
      expect(payloads[payloads.length - 1]).toBe('[DONE]');
    });

    test('Streams content and tool calls in the same turn', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          mockSseStream([
            'data: {"choices":[{"delta":{"content":"Looking"}}]}\n\n',
            'data: {"choices":[{"delta":{"content":" that up"}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"fhir_request","arguments":"{\\"method\\":\\"GET\\",\\"path\\":\\"Patient\\"}"}}]}}]}\n\n',
          ])
        );

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      const { frames } = parseSse(res.text);
      // Content forwards as it arrives; the tool call can only be sent once complete
      expect(framesOfKind(frames, 'content')).toStrictEqual(['Looking', ' that up']);
      expect(framesOfKind(frames, 'tool_calls')).toStrictEqual([
        [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fhir_request', arguments: { method: 'GET', path: 'Patient' } },
          },
        ],
      ]);
    });

    test('Reassembles parallel tool calls independently', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          mockSseStream([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"fhir_request","arguments":"{\\"path\\":"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"fhir_request","arguments":"{\\"path\\":"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"\\"Task\\"}"}},{"index":0,"function":{"arguments":"\\"Patient\\"}"}}]}}]}\n\n',
          ])
        );

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      const { frames } = parseSse(res.text);
      const toolCallFrames = framesOfKind(frames, 'tool_calls');
      expect(toolCallFrames).toHaveLength(1);
      // Interleaved fragments must land on the call matching their index, not the latest one
      expect(toolCallFrames[0]).toStrictEqual([
        { id: 'call_a', type: 'function', function: { name: 'fhir_request', arguments: { path: 'Patient' } } },
        { id: 'call_b', type: 'function', function: { name: 'fhir_request', arguments: { path: 'Task' } } },
      ]);
    });

    test('Passes through arguments that never became valid JSON', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          mockSseStream([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_cut","type":"function","function":{"name":"fhir_request","arguments":"{\\"method\\":\\"GET\\""}}]}}]}\n\n',
          ])
        );

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      const { frames } = parseSse(res.text);
      // A truncated fragment is handed to the client as-is rather than throwing away the call
      expect(framesOfKind(frames, 'tool_calls')).toStrictEqual([
        [{ id: 'call_cut', type: 'function', function: { name: 'fhir_request', arguments: '{"method":"GET"' } }],
      ]);
    });

    test('Forwards a chunk that carries no choices as raw only', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          mockSseStream([
            'data: {"choices":[{"delta":{"content":"before"}}]}\n\n',
            'data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
            'data: {"choices":[{"delta":{"content":"after"}}]}\n\n',
          ])
        );

      const res = await postStreaming();
      expect(res).toHaveStatus(200);

      // A usage-only chunk must not abort the stream, and it produces no content frame. It does
      // reach the client as raw: token usage is exactly what a caller cannot get any other way.
      const { frames } = parseSse(res.text);
      expect(framesOfKind(frames, 'content')).toStrictEqual(['before', 'after']);
      expect(framesOfKind(frames, 'raw')).toContainEqual({ usage: { prompt_tokens: 10, completion_tokens: 2 } });
    });

    test('Reports an upstream failure in-band and still closes the stream', async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: vi.fn().mockResolvedValue({ error: { message: 'Incorrect API key provided' } }),
      });

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);

      // The 200 and SSE headers are already committed, so the failure cannot become an HTTP
      // error status — it has to arrive as a frame, and the stream must still terminate.
      expect(res).toHaveStatus(200);

      const { payloads, frames } = parseSse(res.text);
      expect(frames).toHaveLength(1);
      expect(frames[0].error).toContain('401');
      expect(payloads[payloads.length - 1]).toBe('[DONE]');
    });

    test('Sends no tool_calls frame when the model requests none', async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(mockSseStream(['data: {"choices":[{"delta":{"content":"Just prose"}}]}\n\n']));

      const res = await postStreaming([{ name: 'tools', valueString: JSON.stringify(fhirTools) }]);
      expect(res).toHaveStatus(200);

      const { payloads, frames } = parseSse(res.text);
      expect(frames).toStrictEqual([
        { content: 'Just prose' },
        { raw: { choices: [{ delta: { content: 'Just prose' } }] } },
      ]);
      // A turn that requested no tools ends without a tool_calls frame at all, rather than an empty one
      expect(framesOfKind(frames, 'tool_calls')).toStrictEqual([]);
      expect(payloads[payloads.length - 1]).toBe('[DONE]');
    });
  });
});

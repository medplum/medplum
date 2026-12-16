// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { AgentLogsRequest, AgentLogsResponse, LogMessage, WithId } from '@medplum/core';
import { badRequest, ContentType } from '@medplum/core';
import type { Agent, Bundle, BundleEntry, OperationOutcome, Parameters, ParametersParameter } from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Response } from 'supertest';
import request from 'supertest';
import { initApp, shutdownApp } from '../../app';
import { loadTestConfig } from '../../config/loader';
import { initTestAuth } from '../../test.setup';
import type { MockAgentResponseHandle } from './utils/agenttestutils';
import {
  cleanupMockAgents,
  configMockAgents,
  createAgentAccessFixture,
  mockAgentResponse,
} from './utils/agenttestutils';

const NUM_DEFAULT_AGENTS = 2;

describe('Agent/$fetch-logs', () => {
  const app = express();
  const agents = [] as WithId<Agent>[];
  let server: Server;
  let port: number;
  let accessToken: string;

  beforeAll(async () => {
    const config = await loadTestConfig();
    server = await initApp(app, config);
    accessToken = await initTestAuth({ membership: { admin: true } });

    await new Promise<void>((resolve) => {
      server.listen(0, 'localhost', 8513, () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });

    const promises: Promise<Response>[] = Array.from({ length: NUM_DEFAULT_AGENTS });
    for (let i = 0; i < NUM_DEFAULT_AGENTS; i++) {
      promises[i] = request(app)
        .post('/fhir/R4/Agent')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          resourceType: 'Agent',
          identifier: [{ system: 'https://example.com/agent', value: randomUUID() }],
          name: `Test Agent ${i + 1}`,
          status: 'active',
        });
    }

    const responses = await Promise.all(promises);
    for (let i = 0; i < NUM_DEFAULT_AGENTS; i++) {
      expect(responses[i]).toHaveStatus(201);
      agents[i] = responses[i].body;
    }

    configMockAgents(port);
  });

  afterAll(async () => {
    cleanupMockAgents();
    await shutdownApp();
  });

  test('Fetch logs for all agents', async () => {
    const handlePromises = [] as Promise<MockAgentResponseHandle>[];
    const logs: LogMessage[] = [
      { level: 'INFO', timestamp: new Date().toISOString(), msg: 'Test 1' },
      { level: 'INFO', timestamp: new Date().toISOString(), msg: 'Test 2' },
      {
        level: 'ERROR',
        timestamp: new Date().toISOString(),
        msg: 'An error occurred',
        error: new Error('This is an error').toString(),
      },
    ];
    for (let i = 0; i < agents.length; i++) {
      handlePromises[i] = mockAgentResponse<AgentLogsRequest, AgentLogsResponse>(
        agents[i],
        accessToken,
        'agent:logs:request',
        {
          type: 'agent:logs:response',
          statusCode: 200,
          logs,
          hasMore: false,
        }
      );
    }
    const handles = await Promise.all(handlePromises);

    const res = await request(app)
      .get('/fhir/R4/Agent/$fetch-logs')
      .set('Authorization', 'Bearer ' + accessToken);

    expect(res).toHaveStatus(200);
    const bundle = res.body as Bundle<Parameters>;

    for (const agent of agents) {
      expectBundleToContainLogsEntry(bundle, agent, logs);
    }

    for (const handle of handles) {
      handle.cleanup();
    }
  });

  test('Fetch logs for Agent by ID', async () => {
    const logs: LogMessage[] = [
      { level: 'INFO', timestamp: new Date().toISOString(), msg: 'Test 1' },
      { level: 'INFO', timestamp: new Date().toISOString(), msg: 'Test 2' },
      {
        level: 'ERROR',
        timestamp: new Date().toISOString(),
        msg: 'An error occurred',
        error: new Error('This is an error').toString(),
      },
    ];

    const { cleanup } = await mockAgentResponse<AgentLogsRequest, AgentLogsResponse>(
      agents[0],
      accessToken,
      'agent:logs:request',
      { type: 'agent:logs:response', statusCode: 200, logs, hasMore: false }
    );

    const res = await request(app)
      .get(`/fhir/R4/Agent/${agents[0].id}/$fetch-logs`)
      .set('Authorization', 'Bearer ' + accessToken);

    expect(res).toHaveStatus(200);
    const params = res.body as Parameters;

    expect(params).toMatchObject<Parameters>({
      resourceType: 'Parameters',
      parameter: expect.arrayContaining<ParametersParameter>([
        expect.objectContaining<ParametersParameter>({
          name: 'logs',
          valueString: logs.map((msg) => JSON.stringify(msg)).join('\n'),
        }),
      ]),
    });

    cleanup();
  });

  test('Fetch logs -- paginates with before cursor and returns hasMore/nextBefore', async () => {
    const logs: LogMessage[] = [
      { level: 'INFO', timestamp: '2020-01-02T00:00:01.000Z', msg: 'Older 1' },
      { level: 'INFO', timestamp: '2020-01-02T00:00:00.000Z', msg: 'Older 2' },
    ];

    let receivedRequest: AgentLogsRequest | undefined;
    const { cleanup } = await mockAgentResponse<AgentLogsRequest, AgentLogsResponse>(
      agents[0],
      accessToken,
      'agent:logs:request',
      { type: 'agent:logs:response', statusCode: 200, logs, hasMore: true, nextBefore: '2020-01-02T00:00:00.000Z' },
      (req) => {
        receivedRequest = req;
      }
    );

    const res = await request(app)
      .get(`/fhir/R4/Agent/${agents[0].id}/$fetch-logs`)
      .query({ limit: 2, before: '2020-01-02T00:00:02.000Z' })
      .set('Authorization', 'Bearer ' + accessToken);

    expect(res).toHaveStatus(200);
    const params = res.body as Parameters;

    expect(params).toMatchObject<Parameters>({
      resourceType: 'Parameters',
      parameter: expect.arrayContaining<ParametersParameter>([
        expect.objectContaining<ParametersParameter>({
          name: 'logs',
          valueString: logs.map((msg) => JSON.stringify(msg)).join('\n'),
        }),
        expect.objectContaining<ParametersParameter>({ name: 'hasMore', valueBoolean: true }),
        expect.objectContaining<ParametersParameter>({ name: 'nextBefore', valueString: '2020-01-02T00:00:00.000Z' }),
      ]),
    });

    // The `before` cursor and limit should be forwarded to the agent.
    expect(receivedRequest?.before).toBe('2020-01-02T00:00:02.000Z');
    expect(receivedRequest?.limit).toBe(2);

    cleanup();
  });

  test('Fetch logs -- non-integer limit', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Agent/${agents[0].id}/$fetch-logs`)
      .query({ limit: 'true' })
      .set('Authorization', 'Bearer ' + accessToken);

    expect(res).toHaveStatus(400);
    const outcome = res.body as OperationOutcome;

    expect(outcome).toMatchObject(badRequest("Invalid value 'true' provided for integer parameter 'limit'"));
  });

  test('Read access to the Agent is sufficient', async () => {
    const { adminToken, writableAgent, readonlyAgent, readonlyTokens, linkedProjectToken } =
      await createAgentAccessFixture();
    // Linked projects can read the Agent, but operations do not find it
    for (const [path, status] of [
      [`Agent/${readonlyAgent.id}/$fetch-logs`, 403],
      [`Agent/$fetch-logs?_id=${readonlyAgent.id}`, 400],
    ] as const) {
      const res = await request(app)
        .get(`/fhir/R4/${path}`)
        .set('Authorization', 'Bearer ' + linkedProjectToken);
      expect(res).toHaveStatus(status);
    }

    const logs: LogMessage[] = [{ level: 'INFO', timestamp: new Date().toISOString(), msg: 'Test' }];
    const handles = await Promise.all(
      [writableAgent, readonlyAgent].map((agent) =>
        mockAgentResponse<AgentLogsRequest, AgentLogsResponse>(agent, adminToken, 'agent:logs:request', {
          type: 'agent:logs:response',
          statusCode: 200,
          logs,
          hasMore: false,
        })
      )
    );

    for (const token of readonlyTokens) {
      let res = await request(app)
        .get(`/fhir/R4/Agent/${readonlyAgent.id}/$fetch-logs`)
        .set('Authorization', 'Bearer ' + token);
      expect(res).toHaveStatus(200);

      res = await request(app)
        .get('/fhir/R4/Agent/$fetch-logs')
        .set('Authorization', 'Bearer ' + token);
      expect(res).toHaveStatus(200);
      expectBundleToContainLogsEntry(res.body as Bundle<Parameters>, writableAgent, logs);
      expectBundleToContainLogsEntry(res.body as Bundle<Parameters>, readonlyAgent, logs);
    }

    for (const handle of handles) {
      handle.cleanup();
    }
  });
});

function expectBundleToContainLogsEntry(bundle: Bundle<Parameters>, agent: Agent, logs: LogMessage[]): void {
  const entries = bundle.entry as BundleEntry<Parameters>[];
  expect(entries).toContainEqual({
    resource: expect.objectContaining<Parameters>({
      resourceType: 'Parameters',
      parameter: expect.arrayContaining<ParametersParameter>([
        expect.objectContaining<ParametersParameter>({
          name: 'agent',
          resource: expect.objectContaining(agent),
        }),
        expect.objectContaining<ParametersParameter>({
          name: 'result',
          resource: expect.objectContaining<Parameters>({
            resourceType: 'Parameters',
            parameter: expect.arrayContaining<ParametersParameter>([
              expect.objectContaining<ParametersParameter>({
                name: 'logs',
                valueString: logs.map((msg) => JSON.stringify(msg)).join('\n'),
              }),
            ]),
          }),
        }),
      ]),
    }),
  });
}

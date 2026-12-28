// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  allOk,
  ContentType,
  createReference,
  getReferenceString,
  Hl7Message,
  Logger,
  MEDPLUM_VERSION,
  parseJWTPayload,
  sleep,
} from '@medplum/core';
import type { Agent, Bot, Device } from '@medplum/fhirtypes';
import { randomUUID } from 'crypto';
import express from 'express';
import type { Server } from 'http';
import request from 'superwstest';
import { vi } from 'vitest';
import type { AgentInfo } from '../agent/utils';
import { AgentConnectionState } from '../agent/utils';
import { initApp, shutdownApp } from '../app';
import * as executeBotModule from '../bots/execute';
import type { BotExecutionResult } from '../bots/types';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import * as agentCallbackModule from '../fhir/operations/utils/agentcallback';
import { heartbeat } from '../heartbeat';
import { globalLogger } from '../logger';
import * as redisModule from '../redis';
import { getCacheRedis } from '../redis';
import { addTestClient, createTestProject, initTestAuth, withTestContext } from '../test.setup';

const app = express();
let config: ServerConfig;
let server: Server;
let accessToken: string;
let projectId: string;
let bot: Bot;
let agent: Agent;
let device: Device;

describe('Agent WebSockets', () => {
  beforeAll(async () => {
    config = await loadTestConfig();
    config.vmContextBotsEnabled = true;
    config.heartbeatMilliseconds = 5000;

    server = await initApp(app, config);
    const testProject = await createTestProject({ membership: { admin: true }, withAccessToken: true });
    accessToken = testProject.accessToken;
    projectId = testProject.project.id;

    await new Promise<void>((resolve) => {
      server.listen(0, 'localhost', 8512, resolve);
    });

    // Create a test bot
    const res1 = await request(server)
      .post(`/admin/projects/${projectId}/bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
      });
    bot = res1.body as Bot;

    // Deploy the bot
    // This is a simple HL7 ack bot
    // Note that the code is actually run inside a vmcontext
    await request(server)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        code: `
          exports.handler = async function (medplum, event) {
            return event.input.buildAck().toString();
          };
      `,
      });

    // Create an agent
    const res2 = await request(server)
      .post('/fhir/R4/Agent')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Agent',
        name: 'Test Agent',
        status: 'active',
        channel: [
          {
            name: 'test',
            endpoint: { reference: 'Endpoint/123' },
            targetReference: { reference: 'Bot/' + bot.id },
          },
        ],
      });
    agent = res2.body as Agent;

    const res3 = await request(server)
      .post(`/fhir/R4/Device`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Device',
        url: 'mllp://192.168.50.10:56001',
      });
    device = res3.body as Device;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Success', async () => {
    const callback = randomUUID();

    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      // Now transmit, should succeed
      .sendText(
        JSON.stringify({
          type: 'agent:transmit:request',
          accessToken,
          channel: 'test',
          remote: '0.0.0.0:57000',
          contentType: ContentType.HL7_V2,
          body:
            'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
            'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
            'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
            'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          callback,
        })
      )
      .expectJson((actual) => {
        expect(actual).toMatchObject({
          type: 'agent:transmit:response',
          channel: 'test',
          remote: '0.0.0.0:57000',
          contentType: ContentType.HL7_V2,
          statusCode: 200,
          body: expect.stringMatching(/^MSH[^"]+ACK[^"]+/),
          callback,
        });
      })
      .close()
      .expectClosed();
  });

  test('Transmit by a caller with SMART scopes is logged', async () => {
    const { project, accessToken: adminToken } = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
    });

    const res1 = await request(server)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ resourceType: 'Bot', name: 'Scope Bot', runtimeVersion: 'vmcontext' });
    expect(res1.status).toBe(201);
    const bot = res1.body as WithId<Bot>;

    const res2 = await request(server)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + adminToken)
      .send({ code: `exports.handler = async (medplum) => medplum.getAccessToken();` });
    expect(res2.status).toBe(200);

    const res3 = await request(server)
      .post('/fhir/R4/Agent')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + adminToken)
      .send({
        resourceType: 'Agent',
        name: 'Scope Agent',
        status: 'active',
        channel: [{ name: 'test', endpoint: { reference: 'Endpoint/123' }, targetReference: createReference(bot) }],
      });
    expect(res3.status).toBe(201);

    const scope = 'openid user/Agent.rs user/Bot.rs';
    const caller = await withTestContext(() => addTestClient(project, { scope }));

    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    try {
      await request(server)
        .ws('/ws/agent')
        .sendText(
          JSON.stringify({ type: 'agent:connect:request', accessToken: caller.accessToken, agentId: res3.body.id })
        )
        .expectText('{"type":"agent:connect:response"}')
        .sendText(
          JSON.stringify({
            type: 'agent:transmit:request',
            accessToken: caller.accessToken,
            channel: 'test',
            remote: '0.0.0.0:57000',
            contentType: ContentType.TEXT,
            body: 'input',
          })
        )
        .expectJson((actual) => {
          expect(actual).toMatchObject({ type: 'agent:transmit:response', statusCode: 200 });
          expect(parseJWTPayload(actual.body).scope).toBe('openid');
        })
        .close()
        .expectClosed();

      const calls = warnSpy.mock.calls.filter(([msg]) => msg === 'Bot ran as a caller with SMART scopes');
      expect(calls.map(([, data]) => data)).toStrictEqual([
        {
          botId: bot.id,
          runAsProject: project.id,
          callerMembership: getReferenceString(caller.membership),
          callerProfile: getReferenceString(caller.client),
          scope,
          launch: undefined,
          entryPoint: 'agent',
          suppressed: 0,
        },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('Send non-JSON', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText('<html></html>')
      .expectText(/{"type":"agent:error","body":"Unexpected token/)
      .close()
      .expectClosed();
  });

  test('Connect missing access token', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:error","body":"Missing access token"}')
      .close()
      .expectClosed();
  });

  test('Connect missing agentId', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
        })
      )
      .expectText('{"type":"agent:error","body":"Missing agent ID"}')
      .close()
      .expectClosed();
  });

  test('Transmit not connected', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'transmit',
          accessToken,
          channel: 'test',
          remote: '0.0.0.0:57000',
          body: 'MSH|...',
        })
      )
      .expectText('{"type":"agent:error","body":"Not connected"}')
      .close()
      .expectClosed();
  });

  test('Transmit missing access token', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(
        JSON.stringify({
          type: 'transmit',
          channel: 'test',
          remote: '0.0.0.0:57000',
          body: 'MSH|...',
        })
      )
      .expectText('{"type":"agent:error","body":"Missing access token"}')
      .close()
      .expectClosed();
  });

  test('Transmit missing channel', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(
        JSON.stringify({
          type: 'transmit',
          accessToken,
          remote: '0.0.0.0:57000',
          body: 'MSH|...',
        })
      )
      .expectText('{"type":"agent:error","body":"Missing channel"}')
      .close()
      .expectClosed();
  });

  test('Transmit channel not found', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(
        JSON.stringify({
          type: 'transmit',
          accessToken,
          channel: 'notfound',
          remote: '0.0.0.0:57000',
          body: 'MSH|...',
        })
      )
      .expectText('{"type":"agent:error","body":"Channel not found"}')
      .close()
      .expectClosed();
  });

  test('Transmit missing body', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(
        JSON.stringify({
          type: 'transmit',
          accessToken,
          channel: 'test',
          remote: '0.0.0.0:57000',
        })
      )
      .expectText('{"type":"agent:error","body":"Missing body"}')
      .close()
      .expectClosed();
  });

  test('Agent push', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .exec(async () => {
        const res = await request(server)
          .post(`/fhir/R4/Agent/${agent.id}/$push`)
          .set('Content-Type', ContentType.JSON)
          .set('Authorization', 'Bearer ' + accessToken)
          .send({
            destination: getReferenceString(device),
            contentType: ContentType.HL7_V2,
            body:
              'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
              'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
              'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
              'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          });
        expect(res).toHaveStatus(200);
        expect(res.headers['content-type']).toBe('application/fhir+json; charset=utf-8');
        expect(res.body).toMatchObject(allOk);
      })
      .expectText(/{"type":"agent:transmit:request",.+,"body":"MSH[^"]+ADT1[^"]+"}/)
      .close()
      .expectClosed();
  });

  test('Push and wait for response timeout', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .exec(async () => {
        // Send a message that will never be responded to
        // Wait for the timeout
        const res = await request(server)
          .post(`/fhir/R4/Agent/${agent.id}/$push`)
          .set('Content-Type', ContentType.JSON)
          .set('Authorization', 'Bearer ' + accessToken)
          .send({
            waitForResponse: true,
            waitTimeout: 500,
            destination: getReferenceString(device),
            contentType: ContentType.HL7_V2,
            body:
              'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
              'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
              'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
              'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          });
        expect(res).toHaveStatus(400);
        expect(res.body.issue[0].details.text).toBe('Timeout');
      })
      .close()
      .expectClosed();
  });

  test('Push and wait for response success', async () => {
    let pushRequest: any = undefined;
    let pushResponse: any = undefined;

    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .exec(async () => {
        // Send the request but do not wait for the response
        pushRequest = request(server)
          .post(`/fhir/R4/Agent/${agent.id}/$push`)
          .set('Content-Type', ContentType.JSON)
          .set('Authorization', 'Bearer ' + accessToken)
          .send({
            waitForResponse: true,
            channel: 'test',
            destination: getReferenceString(device),
            contentType: ContentType.HL7_V2,
            body:
              'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
              'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
              'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
              'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          });
        pushRequest.then(() => undefined);
      })
      .expectText((str) => {
        const message = JSON.parse(str);
        expect(message.type).toBe('agent:transmit:request');
        expect(message.remote).toBe(device.url);
        expect(message.callback).toBeDefined();
        pushResponse = JSON.stringify({
          type: 'agent:transmit:response',
          callback: message.callback,
          contentType: ContentType.HL7_V2,
          body: Hl7Message.parse(message.body).buildAck().toString(),
        });
        return true;
      })
      .exec((ws) => ws.send(pushResponse))
      .exec(async () => {
        const res = await pushRequest;
        expect(res).toHaveStatus(200);
        expect(res.headers['content-type']).toBe('x-application/hl7-v2+er7; charset=utf-8');
        expect(res.text).toMatch(/MSH.*ACK.*\r/);
      })
      .close()
      .expectClosed();
  });

  test('Heartbeat', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectJson({ type: 'agent:connect:response' })
      .exec(() => heartbeat.dispatchEvent({ type: 'heartbeat' }))
      .expectJson({ type: 'agent:heartbeat:request' })
      // Send a ping
      .sendJson({ type: 'agent:heartbeat:request' })
      .expectJson({ type: 'agent:heartbeat:response', version: MEDPLUM_VERSION })
      // Simulate a ping response
      .sendJson({ type: 'agent:heartbeat:response', version: MEDPLUM_VERSION })
      .close()
      .expectClosed();

    let info: AgentInfo = { status: AgentConnectionState.UNKNOWN, version: 'unknown' };
    for (let i = 0; i < 5; i++) {
      await sleep(50);
      const infoStr = (await getCacheRedis().get(`medplum:agent:${agent.id}:info`)) as string;
      info = JSON.parse(infoStr) as AgentInfo;
      if (info.status === AgentConnectionState.DISCONNECTED) {
        break;
      }
    }
    expect(info).toMatchObject<AgentInfo>({
      status: AgentConnectionState.DISCONNECTED,
      version: MEDPLUM_VERSION,
      lastUpdated: expect.any(String),
    });
  });

  test('Heartbeat version survives slow status update on connect', async () => {
    // Regression test: the connect handler updates the agent status with a non-atomic
    // read-modify-write (GET last info, SET merged status). It must complete before the
    // server sends "agent:connect:response" -- when it ran after, a slow GET reply meant
    // the merged write could land after the agent's heartbeat response was recorded,
    // clobbering the reported version with stale info.
    // Simulate a loaded Redis by delaying the reply of the first agent info GET.
    const realRedis = getCacheRedis();
    let delayedOnce = false;
    const delayedRedis = new Proxy(realRedis, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return async (key: string): Promise<string | null> => {
            const result = await target.get(key);
            if (!delayedOnce && key.includes('medplum:agent:')) {
              delayedOnce = true;
              await sleep(300);
            }
            return result;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const cacheSpy = vi.spyOn(redisModule, 'getCacheRedis').mockReturnValue(delayedRedis);

    try {
      await request(server)
        .ws('/ws/agent')
        .sendText(JSON.stringify({ type: 'agent:connect:request', accessToken, agentId: agent.id }))
        .expectText('{"type":"agent:connect:response"}')
        // Report the agent version via a heartbeat response
        .sendText(JSON.stringify({ type: 'agent:heartbeat:response', version: MEDPLUM_VERSION }))
        // Give any (buggy) in-flight status update time to land before closing
        .exec(() => sleep(400))
        .close()
        .expectClosed();
    } finally {
      cacheSpy.mockRestore();
    }

    let info: AgentInfo = { status: AgentConnectionState.UNKNOWN, version: 'unknown' };
    for (let i = 0; i < 5; i++) {
      await sleep(50);
      const infoStr = (await getCacheRedis().get(`medplum:agent:${agent.id}:info`)) as string;
      info = JSON.parse(infoStr) as AgentInfo;
      if (info.status === AgentConnectionState.DISCONNECTED) {
        break;
      }
    }
    expect(info).toMatchObject<AgentInfo>({
      status: AgentConnectionState.DISCONNECTED,
      version: MEDPLUM_VERSION,
      lastUpdated: expect.any(String),
    });
  });

  test('Logs when updating agent status fails on disconnect', async () => {
    const errorSpy = vi.spyOn(globalLogger, 'error').mockImplementation(() => undefined);
    // Simulate Redis being unavailable (e.g. closing during shutdown) so the disconnect
    // status update rejects -- the close handler must catch it, not leak the rejection
    const cacheSpy = vi.spyOn(redisModule, 'getCacheRedis').mockReturnValue({
      get: vi.fn().mockRejectedValue(new Error('Connection is closed.')),
      set: vi.fn(),
    } as any);

    try {
      await request(server).ws('/ws/agent').close().expectClosed();

      // The close handler updates status asynchronously; wait for the failure to be logged
      for (let i = 0; i < 10; i++) {
        if (errorSpy.mock.calls.some((call) => call[0] === '[Agent]: Failed to update agent status on disconnect')) {
          break;
        }
        await sleep(20);
      }
      expect(errorSpy).toHaveBeenCalledWith(
        '[Agent]: Failed to update agent status on disconnect',
        expect.objectContaining({ error: 'Connection is closed.' })
      );
    } finally {
      cacheSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('Ping IP', async () => {
    let pushRequest: any = undefined;
    let pushResponse: any = undefined;

    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .exec(async () => {
        // Send the request but do not wait for the response
        pushRequest = request(server)
          .post(`/fhir/R4/Agent/${agent.id}/$push`)
          .set('Content-Type', ContentType.JSON)
          .set('Authorization', 'Bearer ' + accessToken)
          .send({
            waitForResponse: true,
            channel: 'test',
            destination: '8.8.8.8',
            contentType: ContentType.PING,
            body: 'PING',
          });
        pushRequest.then(() => undefined);
      })
      .expectText((str) => {
        const message = JSON.parse(str);
        expect(message.type).toBe('agent:transmit:request');
        expect(message.remote).toBe('8.8.8.8');
        expect(message.callback).toBeDefined();
        pushResponse = JSON.stringify({
          type: 'agent:transmit:response',
          callback: message.callback,
          contentType: ContentType.PING,
          body: 'PING',
        });
        return true;
      })
      .exec((ws) => ws.send(pushResponse))
      .exec(async () => {
        const res = await pushRequest;
        expect(res).toHaveStatus(200);
        expect(res.headers['content-type']).toBe('x-application/ping; charset=utf-8');
      })
      .close()
      .expectClosed();
  });

  describe('Linked projects', () => {
    let sharedAccessToken: string;
    let sharedAgent: WithId<Agent>;
    let linkingAccessToken: string;

    beforeAll(async () => {
      const shared = await createTestProject({ withAccessToken: true, project: { exportedResourceType: ['Agent'] } });
      sharedAccessToken = shared.accessToken;
      linkingAccessToken = await initTestAuth({
        project: { link: [{ project: createReference(shared.project) }] },
      });

      const res1 = await request(server)
        .post('/fhir/R4/Agent')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + sharedAccessToken)
        .send({
          resourceType: 'Agent',
          name: 'Shared Agent',
          status: 'active',
          channel: [
            {
              name: 'test',
              endpoint: { reference: 'Endpoint/123' },
              targetReference: { reference: 'Bot/' + randomUUID() },
            },
          ],
        } satisfies Agent);
      expect(res1).toHaveStatus(201);
      sharedAgent = res1.body as WithId<Agent>;

      // The agent of the linked project is readable
      const res2 = await request(server)
        .get(`/fhir/R4/Agent/${sharedAgent.id}`)
        .set('Authorization', 'Bearer ' + linkingAccessToken);
      expect(res2).toHaveStatus(200);
    });

    test('Agent connection is limited to agents in own project', async () => {
      await request(server)
        .ws('/ws/agent')
        .sendJson({ type: 'agent:connect:request', accessToken: linkingAccessToken, agentId: sharedAgent.id })
        .expectJson({ type: 'agent:error', body: 'Forbidden' })
        .sendJson({ type: 'agent:heartbeat:response', version: MEDPLUM_VERSION })
        .close()
        .expectClosed();

      await sleep(100);
      expect(await getCacheRedis().get(`medplum:agent:${sharedAgent.id}:info`)).toBeNull();
    });

    test('Rejected connection does not update agent status', async () => {
      await request(server)
        .ws('/ws/agent')
        .sendJson({ type: 'agent:connect:request', accessToken: 'invalid', agentId: sharedAgent.id })
        .expectJson((msg) => msg.type === 'agent:error')
        .close()
        .expectClosed();

      await sleep(100);
      expect(await getCacheRedis().get(`medplum:agent:${sharedAgent.id}:info`)).toBeNull();
    });

    test('Transmit is limited to agents in own project', async () => {
      await request(server)
        .ws('/ws/agent')
        .sendJson({ type: 'agent:connect:request', accessToken: sharedAccessToken, agentId: sharedAgent.id })
        .expectJson({ type: 'agent:connect:response' })
        .sendJson({
          type: 'agent:transmit:request',
          accessToken: linkingAccessToken,
          channel: 'test',
          remote: '0.0.0.0:57000',
          contentType: ContentType.HL7_V2,
          body: 'MSH|...',
        })
        .expectJson({ type: 'agent:error', body: 'Forbidden' })
        .close()
        .expectClosed();
    });
  });

  test('Unknown message type', async () => {
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(JSON.stringify({ type: 'asdfasdf' }))
      .expectText('{"type":"agent:error","body":"Unknown message type: asdfasdf"}')
      .close()
      .expectClosed();
  });

  test.each(['agent:transmit:response', 'agent:error'])('Received %s before connect', async (type) => {
    const publishSpy = vi.spyOn(agentCallbackModule, 'publishAgentCallback');
    await request(server)
      .ws('/ws/agent')
      .sendText(JSON.stringify({ type, callback: `${projectId}:my-topic:x`, body: 'MSH|...' }))
      .expectText('{"type":"agent:error","body":"Not connected"}')
      .close()
      .expectClosed();
    expect(publishSpy).not.toHaveBeenCalled();
    publishSpy.mockRestore();
  });

  test('Received agent:error without callback', async () => {
    const writeSpy = vi.spyOn(globalLogger, 'write' as any).mockImplementation(() => undefined);
    await request(server)
      .ws('/ws/agent')
      .sendText(
        JSON.stringify({
          type: 'agent:connect:request',
          accessToken,
          agentId: agent.id,
        })
      )
      .expectText('{"type":"agent:connect:response"}')
      .sendText(
        JSON.stringify({
          type: 'agent:error',
          body: 'Something bad happened',
        })
      )
      .wait(100)
      .close()
      .expectClosed();
    expect(writeSpy).toHaveBeenLastCalledWith(
      expect.stringMatching(/"level":"ERROR".*\[Agent\]: Error received from agent/)
    );
    writeSpy.mockRestore();
  });

  describe('Bot failures', () => {
    let agent: Agent;
    let bot: Bot;

    beforeAll(async () => {
      // Create a test bot
      const res1 = await request(server)
        .post(`/admin/projects/${projectId}/bot`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          name: 'Test Bot 2',
          runtimeVersion: 'vmcontext',
        });
      bot = res1.body as Bot;

      // Deploy the bot
      // This bot throws an error
      await request(server)
        .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          code: `
          exports.handler = async function (medplum, event) {
            throw new Error('Something is broken');
          };
      `,
        });

      // Create an agent
      const res2 = await request(server)
        .post('/fhir/R4/Agent')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          resourceType: 'Agent',
          name: 'Test Agent 2',
          status: 'active',
          channel: [
            {
              name: 'test',
              endpoint: { reference: 'Endpoint/123' },
              targetReference: { reference: 'Bot/' + bot.id },
            },
          ],
        });
      agent = res2.body as Agent;

      const res3 = await request(server)
        .post(`/fhir/R4/Device`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          resourceType: 'Device',
          url: 'mllp://192.168.50.10:56001',
        });
      device = res3.body as Device;
    });

    test('Bot failure -- no returnValue', async () => {
      await request(server)
        .ws('/ws/agent')
        .sendText(
          JSON.stringify({
            type: 'agent:connect:request',
            accessToken,
            agentId: agent.id,
          })
        )
        .expectText('{"type":"agent:connect:response"}')
        // Now transmit, should succeed
        .sendText(
          JSON.stringify({
            type: 'agent:transmit:request',
            accessToken,
            channel: 'test',
            remote: '0.0.0.0:57000',
            contentType: ContentType.HL7_V2,
            body:
              'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
              'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
              'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
              'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          })
        )
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            type: 'agent:transmit:response',
            channel: 'test',
            remote: '0.0.0.0:57000',
            contentType: ContentType.JSON,
            statusCode: 400,
            body: expect.stringContaining('Something is broken'),
          });
        })
        .close()
        .expectClosed();
    });

    test('Bot failure -- Error during Lambda execution, error in returnValue', async () => {
      vi.spyOn(executeBotModule, 'executeBot').mockImplementationOnce(
        async () =>
          ({
            success: false,
            logResult: '',
            returnValue: {
              errorType: 'Error',
              errorMessage: 'Something is broken',
              trace: [
                'Error: Something is broken',
                '    at Object.handler (/var/task/user.js:22:15)',
                '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
                '    at async exports.handler (/var/task/index.js:24:18)',
              ],
            },
          }) satisfies BotExecutionResult
      );

      await request(server)
        .ws('/ws/agent')
        .sendText(
          JSON.stringify({
            type: 'agent:connect:request',
            accessToken,
            agentId: agent.id,
          })
        )
        .expectText('{"type":"agent:connect:response"}')
        // Now transmit, should succeed
        .sendText(
          JSON.stringify({
            type: 'agent:transmit:request',
            accessToken,
            channel: 'test',
            remote: '0.0.0.0:57000',
            contentType: ContentType.HL7_V2,
            body:
              'MSH|^~\\&|ADT1|MCM|LABADT|MCM|198808181126|SECURITY|ADT^A01|MSG00001|P|2.2\r' +
              'PID|||PATID1234^5^M11||JONES^WILLIAM^A^III||19610615|M-\r' +
              'NK1|1|JONES^BARBARA^K|SPO|||||20011105\r' +
              'PV1|1|I|2000^2012^01||||004777^LEBAUER^SIDNEY^J.|||SUR||-||1|A0-',
          })
        )
        .expectJson((actual) => {
          expect(actual).toMatchObject({
            type: 'agent:transmit:response',
            channel: 'test',
            remote: '0.0.0.0:57000',
            contentType: ContentType.JSON,
            statusCode: 400,
            body: expect.stringContaining('Something is broken'),
          });
        })
        .close()
        .expectClosed();
    });
  });
});

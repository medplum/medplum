// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  ContentType,
  Logger,
  Operator,
  badRequest,
  createReference,
  getReferenceString,
  notFound,
  parseJWTPayload,
} from '@medplum/core';
import type {
  AsyncJob,
  AuditEvent,
  Binary,
  Bot,
  Parameters,
  ParametersParameter,
  Project,
  ProjectMembership,
} from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { inviteUser } from '../../admin/invite';
import { initApp, shutdownApp } from '../../app';
import { registerNew } from '../../auth/register';
import { clearBotAccessTokenCache } from '../../bots/utils';
import { getConfig, loadTestConfig } from '../../config/loader';
import * as oathKeysModule from '../../oauth/keys';
import { getLoginForAccessToken } from '../../oauth/utils';
import { getBinaryStorage } from '../../storage/loader';
import {
  addTestClient,
  createBotMembership,
  createTestProject,
  waitForAsyncJob,
  withTestContext,
} from '../../test.setup';
import { getProjectSystemRepo } from '../repo';

const botCodes = [
  [
    `
export async function handler(medplum, event) {
  console.log(JSON.stringify(event));
  return event.input;
}
  `,
    `
exports.handler = async function (medplum, event) {
  console.log(JSON.stringify(event));
  return event.input;
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  console.log('input', event.input);
  if (event.input === 'input: true') {
    return true;
  } else if (event.input === 'input: false') {
    return false;
  } else {
    throw new Error('Invalid boolean');
  }
}
  `,
    `
exports.handler = async function (medplum, event) {
  console.log('input', event.input);
  if (event.input === 'input: true') {
    return true;
  } else if (event.input === 'input: false') {
    return false;
  } else {
    throw new Error('Invalid boolean');
  }
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  return {
    resourceType: 'Binary',
    contentType: 'text/plain',
    data: '${Buffer.from('Hello, world!').toString('base64')}'
  };
}
  `,
    `
exports.handler = async function (medplum, event) {
  return {
    resourceType: 'Binary',
    contentType: 'text/plain',
    data: '${Buffer.from('Hello, world!').toString('base64')}'
  };
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  const { responseStream } = event;
  responseStream.startStreaming(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  responseStream.write('data: Hello \\n\\n');
  responseStream.write('data: World!\\n\\n');
  responseStream.end();
  return 'done';
}
  `,
    `
exports.handler = async function (medplum, event) {
  const { responseStream } = event;
  responseStream.startStreaming(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  responseStream.write('data: Hello \\n\\n');
  responseStream.write('data: World!\\n\\n');
  responseStream.end();
  return 'done';
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  throw new Error('Streaming error test');
}
  `,
    `
exports.handler = async function (medplum, event) {
  throw new Error('Streaming error test');
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  const { input, responseStream } = event;
  responseStream.startStreaming(input.statusCode, input.headers);
  responseStream.write('data: Hello\\n\\n');
  responseStream.end();
}
  `,
    `
exports.handler = async function (medplum, event) {
  const { input, responseStream } = event;
  responseStream.startStreaming(input.statusCode, input.headers);
  responseStream.write('data: Hello\\n\\n');
  responseStream.end();
};
`,
  ],
  [
    `
export async function handler(medplum, event) {
  return event.headers;
}
  `,
    `
exports.handler = async function (medplum, event) {
  return event.headers;
};
`,
  ],
] as [string, string][];

type BotName =
  | 'echoBot'
  | 'systemEchoBot'
  | 'rawBodyEchoBot'
  | 'booleanBot'
  | 'binaryBot'
  | 'streamingBot'
  | 'streamingErrorBot'
  | 'streamingHeadersBot'
  | 'headersBot';
const botDefinitions: {
  name: BotName;
  system: boolean;
  code: [string, string];
  streaming?: boolean;
  rawBody?: boolean;
}[] = [
  { name: 'systemEchoBot', system: true, code: botCodes[0] },
  { name: 'rawBodyEchoBot', system: false, code: botCodes[0], rawBody: true },
  { name: 'echoBot', system: false, code: botCodes[0] },
  { name: 'booleanBot', system: false, code: botCodes[1] },
  { name: 'binaryBot', system: false, code: botCodes[2] },
  { name: 'streamingBot', system: false, code: botCodes[3], streaming: true },
  { name: 'streamingErrorBot', system: false, code: botCodes[4], streaming: true },
  { name: 'streamingHeadersBot', system: false, code: botCodes[5], streaming: true },
  { name: 'headersBot', system: false, code: botCodes[6] },
];

describe('Execute', () => {
  let app: express.Express;
  let project1: WithId<Project>;
  let accessToken1: string;
  let smartCaller: Awaited<ReturnType<typeof addTestClient>>;
  const smartScope = 'openid user/Bot.rs';
  const bots = {} as Record<BotName, WithId<Bot>>;

  beforeAll(async () => {
    app = express();
    const config = await loadTestConfig();
    config.vmContextBotsEnabled = true;
    config.storeBotInput = true;
    await initApp(app, config);

    const testSetup = await createTestProject({
      project: {
        exportedResourceType: ['Bot'],
        systemSecret: [
          { name: 'secret1', valueString: 'proj1systemValue1' },
          { name: 'secret2', valueString: 'proj1systemValue2' },
        ],
        secret: [
          { name: 'secret2', valueString: 'proj1value2' },
          { name: 'secret3', valueString: 'proj1value3' },
        ],
      },
      withAccessToken: true,
      membership: { admin: true },
    });
    project1 = testSetup.project;
    accessToken1 = testSetup.accessToken;
    smartCaller = await withTestContext(() => addTestClient(project1, { scope: smartScope }));

    async function setupBot(
      name: string,
      system: boolean,
      esmCode: string,
      cjsCode: string,
      streaming?: boolean,
      rawBody?: boolean
    ): Promise<WithId<Bot>> {
      const res1 = await request(app)
        .post('/fhir/R4/Bot')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken1)
        .send({
          resourceType: 'Bot',
          identifier: [{ system: 'https://example.com/bot', value: randomUUID() }],
          name: `${name} Test Bot`,
          runtimeVersion: 'vmcontext',
          code: esmCode,
          ...(streaming && { streamingEnabled: true }),
          ...(rawBody && { rawBody: true }),
        });

      expect(res1).toHaveStatus(201);
      const bot = res1.body as WithId<Bot>;

      if (system) {
        // Only super admins can set Bot.system
        const systemRepo = await getProjectSystemRepo(project1);
        await systemRepo.patchResource('Bot', bot.id, [{ op: 'add', path: '/system', value: true }]);
      }

      const res2 = await request(app)
        .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken1)
        .send({
          code: cjsCode,
        });

      expect(res2).toHaveStatus(200);

      return bot;
    }

    for (const { name, system, code, streaming, rawBody } of botDefinitions) {
      bots[name] = await setupBot(name, system, code[0], code[1], streaming, rawBody);
      await createBotMembership(project1, bots[name]);
    }
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Submit plain text', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
      .set('Content-Type', ContentType.TEXT)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send('input');
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.text).toStrictEqual('input');
  });

  test('Request headers passed to bot without Authorization', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.headersBot.id}/$execute`)
      .set('Content-Type', ContentType.JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .set('Cookie', 'session=abc')
      .set('X-Test', 'test')
      .send({});
    expect(res).toHaveStatus(200);
    expect(res.body['x-test']).toBe('test');
    expect(res.body.authorization).toBeUndefined();
    expect(res.body.cookie).toBe('session=abc');
  });

  test('Submit FHIR with content type returns non-FHIR JSON', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        name: [{ given: ['John'], family: ['Doe'] }],
        identifier: [],
      });
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.body.identifier).toStrictEqual([]);
  });

  test('Submit FHIR without content type return JSON content', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        name: [{ given: ['John'], family: ['Doe'] }],
        identifier: [],
      });
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.body.identifier).toStrictEqual([]);
  });

  test('Bot.rawBody selects raw or parsed JSON input', async () => {
    const rawBody = '{ "value": 1.00 }\n';
    for (const [botName, output] of [
      ['echoBot', '{"value":1}'],
      ['rawBodyEchoBot', rawBody],
    ] as const) {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots[botName].id}/$execute`)
        .set('Content-Type', ContentType.JSON)
        .set('Authorization', 'Bearer ' + accessToken1)
        .send(rawBody);
      expect(res).toHaveStatus(200);
      // Check the wire text: superagent re-parses JSON responses, so res.body can't tell raw from parsed
      expect(res.text).toStrictEqual(output);
    }
  });

  test('Falls back to parsed body when rawBody is enabled but content type is not JSON', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.rawBodyEchoBot.id}/$execute`)
      .set('Content-Type', ContentType.FORM_URL_ENCODED)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send('value=1.00');
    expect(res).toHaveStatus(200);
    expect(res.body).toEqual({ value: '1.00' });
  });

  test('Return non-Resource JSON response', async () => {
    const input = { type: 'not-a-resource', result: [] };
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send(JSON.parse(JSON.stringify(input)));
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.body).toStrictEqual({ type: 'not-a-resource', result: [] });
  });

  test('Submit HL7', async () => {
    const binaryStorage = getBinaryStorage();
    const writeFileSpy = vi.spyOn(binaryStorage, 'writeFile');

    const text =
      'MSH|^~\\&|Main_HIS|XYZ_HOSPITAL|iFW|ABC_Lab|20160915003015||ACK|9B38584D|P|2.6.1|\r' +
      'MSA|AA|9B38584D|Everything was okay dokay!|';

    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
      .set('Content-Type', ContentType.HL7_V2)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send(text);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('x-application/hl7-v2+er7; charset=utf-8');
    expect(writeFileSpy).toHaveBeenCalledTimes(1);

    const args = writeFileSpy.mock.calls[0];
    expect(args.length).toBe(3);
    expect(args[0]).toMatch(/^bot\//);
    expect(args[1]).toBe(ContentType.JSON);

    const row = JSON.parse(args[2] as string);
    expect(row.botId).toStrictEqual(bots.systemEchoBot.id);
    expect(row.hl7MessageType).toStrictEqual('ACK');
    expect(row.hl7Version).toStrictEqual('2.6.1');
    writeFileSpy.mockRestore();
  });

  test('Does not store input when storeBotInput is false', async () => {
    const writeFileSpy = vi.spyOn(getBinaryStorage(), 'writeFile');
    getConfig().storeBotInput = false;
    try {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken1)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(writeFileSpy).not.toHaveBeenCalled();
    } finally {
      getConfig().storeBotInput = true;
      writeFileSpy.mockRestore();
    }
  });

  test('Execute without code', async () => {
    // Create a bot with empty code
    const res1 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        code: '',
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    // Execute the bot
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res2).toHaveStatus(400);
  });

  test('Unsupported runtime version', async () => {
    const res1 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'unsupported',
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    // Step 2: Publish the bot
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
        export async function handler() {
          console.log('input', input);
          return input;
        }
        `,
      });
    expect(res2).toHaveStatus(200);

    // Step 3: Execute the bot
    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res3).toHaveStatus(400);
  });

  test('Bots not enabled', async () => {
    // First, Alice creates a project
    const { project, accessToken } = await withTestContext(() =>
      registerNew({
        firstName: 'Alice',
        lastName: 'Smith',
        projectName: 'Alice Project',
        email: `alice${randomUUID()}@example.com`,
        password: 'password!@#',
      })
    );

    // Next, Alice creates a bot
    const res2 = await request(app)
      .post('/admin/projects/' + project.id + '/bot')
      .set('Authorization', 'Bearer ' + accessToken)
      .type('json')
      .send({
        name: 'Alice personal bot',
        description: 'Alice bot description',
      });
    expect(res2).toHaveStatus(201);
    expect(res2.body.resourceType).toBe('Bot');
    expect(res2.body.id).toBeDefined();
    expect(res2.body.sourceCode).toBeDefined();

    // Try to execute the bot
    // This should fail because bots are not enabled
    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${res2.body.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});
    expect(res3).toHaveStatus(400);
    expect(res3.body.issue[0].details.text).toStrictEqual('Bots not enabled');
  });

  test('VM context bot code must be in the bot project', async () => {
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({ resourceType: 'Bot', name: 'Test Bot', runtimeVersion: 'vmcontext' });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    const { project: otherProject } = await createTestProject();
    const systemRepo = await getProjectSystemRepo(otherProject);
    const code = await withTestContext(() =>
      systemRepo.createResource<Binary>({
        resourceType: 'Binary',
        contentType: ContentType.JAVASCRIPT,
        meta: { project: otherProject.id },
      })
    );

    const res2 = await request(app)
      .put(`/fhir/R4/Bot/${bot.id}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({ ...bot, executableCode: { contentType: ContentType.JAVASCRIPT, url: `Binary/${code.id}` } });
    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res3).toHaveStatus(400);
    expect(res3.body.issue[0].details.text).toStrictEqual('Executable code is not in the bot project');
  });

  test('VM context bot success', async () => {
    // Create a bot with empty code
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
        runAsUser: true,
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as Bot;

    // Try to execute before deploying
    // This should fail
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res2).toHaveStatus(400);
    expect(res2.body.issue[0].details.text).toStrictEqual('No executable code');

    // Update the bot with an invalid code URL
    const res3 = await request(app)
      .put(`/fhir/R4/Bot/${bot.id}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        ...bot,
        executableCode: {
          contentType: ContentType.JAVASCRIPT,
          url: 'https://example.com/invalid.js',
        },
      });
    expect(res3).toHaveStatus(200);

    // Try to execute with invalid code URL
    // This should fail
    const res4 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res4).toHaveStatus(400);
    expect(res4.body.issue[0].details.text).toStrictEqual('Executable code is not a Binary');

    // Deploy the bot
    const res5 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
          const { getReferenceString } = require("@medplum/core");
          exports.handler = async function (medplum, event) {
            return {
              patient: getReferenceString({ resourceType: 'Patient', id: '123' }),
              bot: getReferenceString(event.bot),
              defaultHeaders: medplum.getDefaultHeaders(),
            }
          };
      `,
      });
    expect(res5).toHaveStatus(200);

    // Execute the bot success
    const res6 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .set('Cookie', '__medplum-test-cookie=123')
      .send({});
    expect(res6).toHaveStatus(200);
    expect(res6.body).toMatchObject({
      patient: 'Patient/123',
      bot: 'Bot/' + bot.id,
      defaultHeaders: {
        Cookie: '__medplum-test-cookie=123',
      },
    });

    // Disable VM context bots
    getConfig().vmContextBotsEnabled = false;

    // Try to execute when VM context bots are disabled
    // This should fail
    const res7 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res7).toHaveStatus(400);
    expect(res7.body.issue[0].details.text).toStrictEqual('VM Context bots not enabled on this server');

    getConfig().vmContextBotsEnabled = true;
  });

  test('Handle number response', async () => {
    // Create a bot with empty code
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    // Deploy the bot
    const res5 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
          exports.handler = async function () {
            return 42;
          };
      `,
      });
    expect(res5).toHaveStatus(200);

    // Execute the bot success
    const res6 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res6).toHaveStatus(200);
    expect(res6.body).toStrictEqual(42);
  });

  test('Super admins cannot execute a Bot by identifier', async () => {
    const { accessToken: superAdminToken } = await createTestProject({
      superAdmin: true,
      withAccessToken: true,
      membership: { admin: true },
    });
    const identifier = bots.echoBot.identifier?.[0]?.value;
    expect(identifier).toBeDefined();

    const res1 = await request(app)
      .post(`/fhir/R4/Bot/$execute?identifier=${identifier}`)
      .set('Content-Type', ContentType.TEXT)
      .set('Authorization', 'Bearer ' + superAdminToken)
      .send('input');
    expect(res1).toHaveStatus(403);

    // The Bot's project still executes it by identifier
    const res2 = await request(app)
      .post(`/fhir/R4/Bot/$execute?identifier=${identifier}`)
      .set('Content-Type', ContentType.TEXT)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send('input');
    expect(res2).toHaveStatus(200);
    expect(res2.text).toStrictEqual('input');
  });

  test.each(['$execute?identifier=invalid-identifier', 'invalid-id/$execute'])(
    '404 response with Bot/%s',
    async (urlEnding) => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${urlEnding}`)
        .set('Authorization', 'Bearer ' + accessToken1)
        .send('');
      expect(res).toHaveStatus(404);
      expect(res.headers['content-type']).toBe('application/fhir+json; charset=utf-8');
      expect(res.body).toMatchObject(notFound);
    }
  );

  test('400 response with missing id/identifier', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/$execute`)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send('');
    expect(res).toHaveStatus(400);
    expect(res.headers['content-type']).toBe('application/fhir+json; charset=utf-8');
    expect(res.body).toMatchObject(badRequest('Must specify bot ID or identifier.'));
  });

  test('Binary response', async () => {
    const res = await request(app)
      .get(`/fhir/R4/Bot/${bots.binaryBot.id}/$execute`)
      .set('Authorization', 'Bearer ' + accessToken1);
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.text).toStrictEqual('Hello, world!');
  });

  test('Binary response without data', async () => {
    const res = await request(app)
      .post(`/fhir/R4/Bot/${bots.echoBot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Binary',
        contentType: ContentType.TEXT,
        id: randomUUID(),
        meta: { versionId: randomUUID() },
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toStrictEqual('Bot returned a Binary without data');
  });

  test('runAsUser respects onBehalfOf', async () => {
    const { membership, profile } = await inviteUser({
      resourceType: 'Practitioner',
      project: project1,
      firstName: 'Test',
      lastName: 'User',
    });
    // Create a bot with empty code
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
        runAsUser: true,
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as Bot;

    // Deploy the bot
    const res5 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
          exports.handler = async function (medplum, event) {
            return {
              token: medplum.getAccessToken(),
            }
          };
      `,
      });
    expect(res5).toHaveStatus(200);

    // Execute the bot as self
    const res6 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({});
    expect(res6).toHaveStatus(200);
    const selfToken = parseJWTPayload(res6.body.token);
    expect(selfToken.profile).toMatch(/^ClientApplication\//);

    // Execute the bot with ProjectMembership ID
    const res7 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .set('X-Medplum-On-Behalf-Of', getReferenceString(membership))
      .send({});
    expect(res7).toHaveStatus(200);
    const membershipToken = parseJWTPayload(res7.body.token);
    expect(membershipToken.profile).toEqual(getReferenceString(profile));

    // Execute the bot with profile resource ID
    const res8 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .set('X-Medplum-On-Behalf-Of', getReferenceString(membership))
      .send({});
    expect(res8).toHaveStatus(200);
    const profileToken = parseJWTPayload(res8.body.token);
    expect(profileToken.profile).toEqual(getReferenceString(profile));
  });

  test.each<[string, Partial<Bot>, boolean]>([
    ['runAsUser', { runAsUser: true }, false],
    ['with its own membership', {}, true],
  ])('Bot %s and a caller with SMART scopes', async (_name, botProps, withMembership) => {
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({ resourceType: 'Bot', name: 'Test Bot', runtimeVersion: 'vmcontext', ...botProps });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;

    if (withMembership) {
      await createBotMembership(project1, bot);
    }

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({ code: `exports.handler = async (medplum) => ({ token: medplum.getAccessToken() });` });
    expect(res2).toHaveStatus(200);

    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    try {
      const res3 = await request(app)
        .post(`/fhir/R4/Bot/${bot.id}/$execute`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + smartCaller.accessToken)
        .send({});
      expect(res3).toHaveStatus(200);
      expect(parseJWTPayload(res3.body.token).scope).toBe('openid');

      const res4 = await request(app)
        .get(`/fhir/R4/Patient`)
        .set('Authorization', 'Bearer ' + res3.body.token);
      expect(res4).toHaveStatus(200);

      const calls = warnSpy.mock.calls.filter(([msg]) => msg === 'Bot ran as a caller with SMART scopes');
      expect(calls.map(([, data]) => data)).toStrictEqual(
        withMembership
          ? []
          : [
              {
                botId: bot.id,
                runAsProject: project1.id,
                callerMembership: getReferenceString(smartCaller.membership),
                callerProfile: getReferenceString(smartCaller.client),
                scope: smartScope,
                launch: undefined,
                entryPoint: 'execute',
                suppressed: 0,
              },
            ]
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('Propagates trace ID', async () => {
    // Create a bot with empty code
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    // Deploy the bot
    const res5 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
          exports.handler = async function (medplum, event) {
            return event.traceId;
          };
      `,
      });
    expect(res5).toHaveStatus(200);

    // A UUID is a 128 bit value, so it is normalized to canonical W3C trace ID form.
    const traceId = randomUUID();

    // Execute the bot as self
    const res6 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.TEXT)
      .set('X-Trace-Id', traceId)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send();
    expect(res6.text).toBe(traceId.replaceAll('-', ''));
  });

  test('Propagates trace ID from traceparent', async () => {
    const res1 = await request(app)
      .post(`/fhir/R4/Bot`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        resourceType: 'Bot',
        name: 'Test Bot',
        runtimeVersion: 'vmcontext',
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;
    await createBotMembership(project1, bot);

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send({
        code: `
          exports.handler = async function (medplum, event) {
            return event.traceId;
          };
      `,
      });
    expect(res2).toHaveStatus(200);

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

    // The bot receives the trace ID field, not the whole traceparent header.
    const res3 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$execute`)
      .set('Content-Type', ContentType.TEXT)
      .set('traceparent', `00-${traceId}-3456789012345678-01`)
      .set('Authorization', 'Bearer ' + accessToken1)
      .send();
    expect(res3.text).toBe(traceId);
  });

  describe('linked project', () => {
    let project2: WithId<Project>;
    let accessToken2: string;

    beforeAll(async () => {
      // Create a new project that links to the first project
      const testSetup2 = await createTestProject({
        withAccessToken: true,
        withRepo: true,
        project: {
          name: 'Project 2',
          systemSecret: [
            { name: 'secret2', valueString: 'proj2systemValue2' },
            { name: 'secret3', valueString: 'proj2systemValue3' },
          ],
          secret: [
            { name: 'secret3', valueString: 'proj2value3' },
            { name: 'secret4', valueString: 'proj2value4' },
          ],
          link: [{ project: createReference(project1) }],
        },
        membership: {
          admin: true,
        },
      });
      project2 = testSetup2.project;
      accessToken2 = testSetup2.accessToken;

      const systemRepo = testSetup2.repo.getSystemRepo();
      for (const bot of [bots.echoBot, bots.systemEchoBot]) {
        await systemRepo.createResource<ProjectMembership>({
          resourceType: 'ProjectMembership',
          project: createReference(project2),
          user: createReference(bot),
          profile: createReference(bot),
        });

        // Confirm that we can read our own project
        const res1 = await request(app)
          .get(`/fhir/R4/Project/${project2.id}`)
          .set('Authorization', 'Bearer ' + accessToken2);
        expect(res1).toHaveStatus(200);
        expect(res1.body.resourceType).toBe('Project');
        expect(res1.body.id).toBe(project2.id);

        // Confirm that we can read the linked project
        const res2 = await request(app)
          .get(`/fhir/R4/Project/${project1.id}`)
          .set('Authorization', 'Bearer ' + accessToken2);
        expect(res2).toHaveStatus(200);
        expect(res2.body.resourceType).toBe('Project');
        expect(res2.body.id).toBe(project1.id);

        // Confirm that we can read the bot in the new project
        const res3 = await request(app)
          .get(`/fhir/R4/Bot/${bot.id}`)
          .set('Authorization', 'Bearer ' + accessToken2);
        expect(res3).toHaveStatus(200);
        expect(res3.body.resourceType).toBe('Bot');
        expect(res3.body.id).toBe(bot.id);
      }
    });

    function populateNamesInSecrets(expected: any): void {
      for (const key of Object.keys(expected)) {
        expected[key].name = key;
      }
    }

    test.each<[BotName, 'linking' | 'own', any]>([
      [
        'echoBot',
        'own',
        {
          secret2: { valueString: 'proj1value2' },
          secret3: { valueString: 'proj1value3' },
        },
      ],
      [
        'echoBot',
        'linking',
        {
          secret2: { valueString: 'proj1value2' },
          secret3: { valueString: 'proj2value3' },
          secret4: { valueString: 'proj2value4' },
        },
      ],
      [
        'systemEchoBot',
        'own',
        {
          secret1: { valueString: 'proj1systemValue1' },
          secret2: { valueString: 'proj1value2' },
          secret3: { valueString: 'proj1value3' },
        },
      ],
      [
        'systemEchoBot',
        'linking',
        {
          secret1: { valueString: 'proj1systemValue1' },
          secret2: { valueString: 'proj2systemValue2' },
          secret3: { valueString: 'proj2value3' },
          secret4: { valueString: 'proj2value4' },
        },
      ],
    ])('%s bot in %s project secrets', async (botName, whichProject, expectedSecrets) => {
      const bot = bots[botName];

      // execute the bot in the appropriate project context
      const project = whichProject === 'own' ? project1 : project2;
      const accessToken = whichProject === 'own' ? accessToken1 : accessToken2;
      const systemRepo = await getProjectSystemRepo(project);

      const res = await request(app)
        .post(`/fhir/R4/Bot/${bot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.text).toStrictEqual('input');

      // Get the audit event
      const auditEvent = await systemRepo.searchOne<AuditEvent>({
        resourceType: 'AuditEvent',
        filters: [
          { code: '_project', operator: Operator.EQUALS, value: project.id },
          { code: 'entity', operator: Operator.EQUALS, value: getReferenceString(bot) },
        ],
      });
      expect(auditEvent).toBeDefined();
      expect(auditEvent?.meta?.project).toBe(project.id);

      // verify secrets
      const output = JSON.parse(auditEvent?.outcomeDesc as string);
      populateNamesInSecrets(expectedSecrets);
      expect(output.secrets).toStrictEqual(expectedSecrets);
    });

    test.each<[BotName, 'linking' | 'own']>([
      ['echoBot', 'linking'],
      ['echoBot', 'own'],
      ['systemEchoBot', 'linking'],
      ['systemEchoBot', 'own'],
    ])('Bot %s in %s project executes with correct accessToken', async (botName, whichProject) => {
      clearBotAccessTokenCache();
      const generateAccessTokenSpy = vi.spyOn(oathKeysModule, 'generateAccessToken');
      generateAccessTokenSpy.mockClear();

      // execute the bot in the appropriate project context
      const bot = bots[botName];
      const accessToken = whichProject === 'own' ? accessToken1 : accessToken2;

      const res = await request(app)
        .post(`/fhir/R4/Bot/${bot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.text).toStrictEqual('input');

      expect(generateAccessTokenSpy).toHaveBeenCalledTimes(1);
      const generatedAccessToken = (await generateAccessTokenSpy.mock.results[0].value) as string;
      const authState = (await getLoginForAccessToken(undefined, generatedAccessToken))?.authState;

      const expectedProject = whichProject === 'own' ? project1 : project2;
      expect(authState?.project?.id).toBeDefined();
      expect(authState?.project?.id).toBe(expectedProject.id);
    });

    test('Bot without a membership in the calling project is rejected', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.booleanBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken2)
        .send('input: true');
      expect(res).toHaveStatus(400);
      expect(res.body).toMatchObject(
        badRequest('Bot does not have a ProjectMembership in this project; create one or set Bot.runAsUser')
      );
    });
  });

  describe('bots reached across a project link', () => {
    const identifierSystem = 'https://example.com/marketplace-bot';
    let implAccessToken: string;
    let implProject: WithId<Project>;

    async function createLinkedEchoBot(accessToken: string, identifierValue: string): Promise<WithId<Bot>> {
      const res1 = await request(app)
        .post('/fhir/R4/Bot')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({
          resourceType: 'Bot',
          identifier: [{ system: identifierSystem, value: identifierValue }],
          name: 'Linked Echo Bot',
          runtimeVersion: 'vmcontext',
          runAsUser: true,
          code: botCodes[0][0],
        });
      expect(res1).toHaveStatus(201);
      const bot = res1.body as WithId<Bot>;

      const res2 = await request(app)
        .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ code: botCodes[0][1] });
      expect(res2).toHaveStatus(200);

      return bot;
    }

    beforeAll(async () => {
      const implSetup = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { name: 'Impl Project', exportedResourceType: ['Bot'] },
      });
      implProject = implSetup.project;
      implAccessToken = implSetup.accessToken;

      await createLinkedEchoBot(implAccessToken, 'linked-echo');
    });

    test('Customer executes a linked bot by identifier', async () => {
      const { accessToken } = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { name: 'Customer With Bots', link: [{ project: createReference(implProject) }] },
      });

      const res = await request(app)
        .post(`/fhir/R4/Bot/$execute?identifier=${encodeURIComponent(identifierSystem + '|linked-echo')}`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(res.text).toStrictEqual('input');
    });

    test('Customer without the bots feature cannot execute a linked bot', async () => {
      // The feature must be evaluated against the project the bot runs as, not
      // only the project that owns the Bot row. Otherwise a link to a project
      // that has bots enabled is a way around the feature.
      const { accessToken } = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: {
          name: 'Customer Without Bots',
          features: ['email'],
          link: [{ project: createReference(implProject) }],
        },
      });

      const res = await request(app)
        .post(`/fhir/R4/Bot/$execute?identifier=${encodeURIComponent(identifierSystem + '|linked-echo')}`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(400);
      expect(res.body.issue[0].details.text).toStrictEqual('Bots not enabled');
    });

    test('A linked bot streams to the customer', async () => {
      // The combination that matters for a marketplace package exposing a
      // streaming capability with no customer-side resource: the caller names the
      // bot, resolution crosses the link, and SSE survives the hop. A proxy bot
      // could not do this — it forwards a buffered `executeBot` call.
      const res1 = await request(app)
        .post('/fhir/R4/Bot')
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + implAccessToken)
        .send({
          resourceType: 'Bot',
          identifier: [{ system: identifierSystem, value: 'linked-streaming' }],
          name: 'Linked Streaming Bot',
          runtimeVersion: 'vmcontext',
          runAsUser: true,
          streamingEnabled: true,
          code: botCodes[3][0],
        });
      expect(res1).toHaveStatus(201);
      const streamingBot = res1.body as WithId<Bot>;

      const res2 = await request(app)
        .post(`/fhir/R4/Bot/${streamingBot.id}/$deploy`)
        .set('Content-Type', ContentType.FHIR_JSON)
        .set('Authorization', 'Bearer ' + implAccessToken)
        .send({ code: botCodes[3][1] });
      expect(res2).toHaveStatus(200);

      const { accessToken } = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { name: 'Customer Streaming', link: [{ project: createReference(implProject) }] },
      });

      const res = await request(app)
        .post(`/fhir/R4/Bot/$execute?identifier=${encodeURIComponent(identifierSystem + '|linked-streaming')}`)
        .set('Content-Type', ContentType.TEXT)
        .set('Accept', ContentType.EVENT_STREAM)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toContain(ContentType.EVENT_STREAM);
      expect(res.text).toContain('data: Hello');
      expect(res.text).toContain('data: World!');
    });

    test('An identifier matching bots in two linked projects is rejected', async () => {
      const secondImplSetup = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: { name: 'Second Impl Project', exportedResourceType: ['Bot'] },
      });
      await createLinkedEchoBot(secondImplSetup.accessToken, 'linked-echo');

      const { accessToken } = await createTestProject({
        withAccessToken: true,
        membership: { admin: true },
        project: {
          name: 'Customer With Two Links',
          link: [{ project: createReference(implProject) }, { project: createReference(secondImplSetup.project) }],
        },
      });

      const res = await request(app)
        .post(`/fhir/R4/Bot/$execute?identifier=${encodeURIComponent(identifierSystem + '|linked-echo')}`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken)
        .send('input');
      expect(res).toHaveStatus(412);
      expect(res.body.issue[0].code).toBe('multiple-matches');
    });
  });

  describe('Prefer: respond-async', () => {
    test('Plain text -- Prefer: respond-async', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken1)
        .set('Prefer', 'respond-async')
        .send('input');
      expect(res).toHaveStatus(202);

      const job = await waitForAsyncJob(res.headers['content-location'], app, accessToken1);
      expect(job).toMatchObject<Partial<AsyncJob>>({
        resourceType: 'AsyncJob',
        status: 'completed',
        request: expect.stringContaining('$execute'),
        output: expect.objectContaining<Parameters>({
          resourceType: 'Parameters',
          parameter: expect.arrayContaining<ParametersParameter>([
            expect.objectContaining<ParametersParameter>({
              name: 'responseBody',
              valueString: 'input',
            }),
          ]),
        }),
      });
    });

    test('JSON -- Prefer: respond-async', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.systemEchoBot.id}/$execute`)
        .set('Content-Type', ContentType.JSON)
        .set('Authorization', 'Bearer ' + accessToken1)
        .set('Prefer', 'respond-async')
        .send({ hello: 'medplum' });
      expect(res).toHaveStatus(202);

      const job = await waitForAsyncJob(res.headers['content-location'], app, accessToken1);
      expect(job).toMatchObject<Partial<AsyncJob>>({
        resourceType: 'AsyncJob',
        status: 'completed',
        request: expect.stringContaining('$execute'),
        output: expect.objectContaining<Parameters>({
          resourceType: 'Parameters',
          parameter: expect.arrayContaining<ParametersParameter>([
            expect.objectContaining<ParametersParameter>({
              name: 'responseBody',
              valueString: JSON.stringify({ hello: 'medplum' }),
            }),
          ]),
        }),
      });
    });

    test('Boolean -- Prefer: respond-async', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.booleanBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken1)
        .set('Prefer', 'respond-async')
        .send('input: true');
      expect(res).toHaveStatus(202);

      const job = await waitForAsyncJob(res.headers['content-location'], app, accessToken1);
      expect(job).toMatchObject<Partial<AsyncJob>>({
        resourceType: 'AsyncJob',
        status: 'completed',
        request: expect.stringContaining('$execute'),
        output: expect.objectContaining<Parameters>({
          resourceType: 'Parameters',
          parameter: expect.arrayContaining<ParametersParameter>([
            expect.objectContaining<ParametersParameter>({
              name: 'responseBody',
              valueBoolean: true,
            }),
          ]),
        }),
      });
    });

    test('No Bot ID -- Prefer: respond-async', async () => {
      const res = await request(app)
        .post('/fhir/R4/Bot/$execute')
        .set('Content-Type', ContentType.TEXT)
        .set('Authorization', 'Bearer ' + accessToken1)
        .set('Prefer', 'respond-async')
        .send('input');
      expect(res).toHaveStatus(202);

      const job = await waitForAsyncJob(res.headers['content-location'], app, accessToken1);
      expect(job).toMatchObject<Partial<AsyncJob>>({
        resourceType: 'AsyncJob',
        status: 'error',
        request: expect.stringContaining('$execute'),
        output: expect.objectContaining<Parameters>({
          resourceType: 'Parameters',
          parameter: expect.arrayContaining<ParametersParameter>([
            expect.objectContaining<ParametersParameter>({
              name: 'outcome',
              resource: badRequest('Must specify bot ID or identifier.'),
            }),
          ]),
        }),
      });
    });
  });

  describe('Accept: text/event-stream (SSE streaming)', () => {
    test('Streaming execution with chunks', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.streamingBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Accept', 'text/event-stream')
        .set('Authorization', 'Bearer ' + accessToken1)
        .send('input');
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toBe('text/event-stream');

      const events = res.text.split('\n\n').filter((e) => e.startsWith('data: '));
      expect(events.length).toStrictEqual(2);
      expect(events[0]).toStrictEqual('data: Hello ');
      expect(events[1]).toStrictEqual('data: World!');
    });

    test('Streaming execution with JSON input', async () => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.streamingBot.id}/$execute`)
        .set('Content-Type', ContentType.JSON)
        .set('Accept', 'text/event-stream')
        .set('Authorization', 'Bearer ' + accessToken1)
        .send({ message: 'hello' });
      expect(res).toHaveStatus(200);
      expect(res.headers['content-type']).toBe('text/event-stream');

      const events = res.text.split('\n\n').filter((e) => e.startsWith('data: '));
      expect(events.length).toStrictEqual(2);
      expect(events[0]).toStrictEqual('data: Hello ');
      expect(events[1]).toStrictEqual('data: World!');
    });

    test('Streaming execution error handling', async () => {
      // Errors thrown before writing to responseStream return HTTP 400
      // because headers are not flushed until first write
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.streamingErrorBot.id}/$execute`)
        .set('Content-Type', ContentType.TEXT)
        .set('Accept', 'text/event-stream')
        .set('Authorization', 'Bearer ' + accessToken1)
        .send('input');
      expect(res).toHaveStatus(400);
      expect(res.headers['content-type']).toBe('application/fhir+json; charset=utf-8');
    });

    test.each([{ 'Content-Length': '0' }, { 'content-length': '0' }, { 'Transfer-Encoding': 'identity' }])(
      'Streaming bot cannot set message framing header %j',
      async (framingHeaders) => {
        const res = await request(app)
          .post(`/fhir/R4/Bot/${bots.streamingHeadersBot.id}/$execute`)
          .set('Content-Type', ContentType.JSON)
          .set('Accept', 'text/event-stream')
          .set('Authorization', 'Bearer ' + accessToken1)
          .send({
            statusCode: 200,
            headers: { 'Content-Type': 'text/event-stream', 'X-Test': 'test', ...framingHeaders },
          });
        expect(res).toHaveStatus(200);
        expect(res.headers['content-type']).toBe('text/event-stream');
        expect(res.headers['x-test']).toBe('test');
        expect(res.headers['content-length']).toBeUndefined();
        expect(res.headers['transfer-encoding']).toBe('chunked');
        expect(res.text).toBe('data: Hello\n\n');
      }
    );

    test.each([100, 101, 103, 600, '200'])('Streaming bot cannot set status code %j', async (statusCode) => {
      const res = await request(app)
        .post(`/fhir/R4/Bot/${bots.streamingHeadersBot.id}/$execute`)
        .set('Content-Type', ContentType.JSON)
        .set('Accept', 'text/event-stream')
        .set('Authorization', 'Bearer ' + accessToken1)
        .send({ statusCode, headers: { 'Content-Type': 'text/event-stream' } });
      expect(res).toHaveStatus(400);
      expect(res.headers['content-type']).toBe('application/fhir+json; charset=utf-8');
    });
  });
});

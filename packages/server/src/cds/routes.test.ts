// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { ContentType, getReferenceString, Logger, parseJWTPayload } from '@medplum/core';
import type { Bot, Project } from '@medplum/fhirtypes';
import express from 'express';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { addTestClient, createTestProject, withTestContext } from '../test.setup';

describe('CDS Hooks', () => {
  let app: express.Express;
  let project: WithId<Project>;
  let accessToken: string;
  let cdsHookBot: WithId<Bot>;
  let normalBot: WithId<Bot>;

  beforeAll(async () => {
    app = express();
    const config = await loadTestConfig();
    config.vmContextBotsEnabled = true;
    await initApp(app, config);

    const testSetup = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
    });
    project = testSetup.project;
    accessToken = testSetup.accessToken;

    const res1 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: `CDS Hook Bot`,
        runtimeVersion: 'vmcontext',
        cdsService: {
          hook: 'patient-view',
          title: 'CDS Hook Bot',
          description: 'A bot for CDS Hooks testing',
          usageRequirements: 'For testing purposes only',
          prefetch: [
            {
              key: 'patientToGreet',
              query: 'Patient/{{context.patientId}}',
            },
          ],
        },
      });

    expect(res1).toHaveStatus(201);
    cdsHookBot = res1.body as WithId<Bot>;

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${cdsHookBot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        code: `
        exports.handler = async function (medplum, event) {
          return {
            cards: [
              {
                summary: 'High-Risk: Patient has uncontrolled Diabetes and two documented severe allergies.',
                indicator: 'critical',
                detail:
                  "Patient's last HbA1c (8.9%) was 3 months ago. Severe allergies: Penicillin and Codeine. Review diabetic foot exam status.",
                source: {
                  label: 'Medplum Risk Monitor',
                  url: 'https://api.medplum.com/internal-risk-dashboard',
                },
              },
              {
                summary: 'Launch Comprehensive Patient Dashboard for quick risk review.',
                indicator: 'info',
                source: {
                  label: 'Medplum Care Planner',
                },
                links: [
                  {
                    label: 'Open Care Plan Dashboard',
                    url: 'https://ehr.example.com/fhir/R4/Patient/123/dashboard-app/launch',
                    type: 'smart',
                  },
                ],
              },
            ],
          };
        };
  `,
      });

    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: `Normal Bot`,
        runtimeVersion: 'vmcontext',
      });

    expect(res3).toHaveStatus(201);
    normalBot = res3.body as WithId<Bot>;
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Discovery returns CDS hooks', async () => {
    const res = await request(app)
      .get('/cds-services')
      .set('Authorization', 'Bearer ' + accessToken);
    expect(res).toHaveStatus(200);
    expect(res.body).toEqual({
      services: [
        {
          id: cdsHookBot.id,
          hook: 'patient-view',
          title: 'CDS Hook Bot',
          description: 'A bot for CDS Hooks testing',
          usageRequirements: 'For testing purposes only',
          prefetch: {
            patientToGreet: 'Patient/{{context.patientId}}',
          },
        },
      ],
    });
  });

  test('Discovery returns the CDS Hooks extension', async () => {
    const { accessToken: extensionAccessToken } = await createTestProject({
      withAccessToken: true,
      membership: { admin: true },
    });
    const extension = {
      'davinci-crd.version': '2.2',
      'davinci-crd.configuration-options': [
        {
          code: 'coverage-info',
          type: 'boolean',
          name: 'Coverage Information',
          description: 'Whether coverage information should be returned',
          default: true,
        },
      ],
    };
    const createRes = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + extensionAccessToken)
      .send({
        resourceType: 'Bot',
        name: 'CRD Bot',
        runtimeVersion: 'vmcontext',
        cdsService: {
          hook: 'order-sign',
          title: 'CRD Order Sign',
          description: 'Coverage requirements discovery',
          extensionJson: JSON.stringify(extension),
        },
      });
    expect(createRes).toHaveStatus(201);

    const res = await request(app)
      .get('/cds-services')
      .set('Authorization', 'Bearer ' + extensionAccessToken);
    expect(res).toHaveStatus(200);
    expect(res.body.services).toHaveLength(1);
    expect(res.body.services[0].extension).toStrictEqual(extension);
  });

  test.each(['not json', '[]', '"a string"', '42', 'null'])('Rejects extensionJson %j', async (extensionJson) => {
    const res = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'Invalid extension',
        cdsService: { hook: 'order-sign', title: 'Invalid', description: 'Invalid', extensionJson },
      });
    expect(res).toHaveStatus(400);
    expect(res.body.issue[0].details.text).toContain('extensionJson must be a JSON object');
  });

  test('Super admins cannot discover CDS hooks', async () => {
    const { accessToken: superAdminToken } = await createTestProject({
      superAdmin: true,
      withAccessToken: true,
      membership: { admin: true },
    });
    const res = await request(app)
      .get('/cds-services')
      .set('Authorization', 'Bearer ' + superAdminToken);
    expect(res).toHaveStatus(403);
  });

  test('Call CDS hook bot', async () => {
    const res = await request(app)
      .post(`/cds-services/${cdsHookBot.id}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        hookInstance: 'd1577c69-dfbe-44ad-ba6d-3e05e953b2ea',
        hook: 'patient-view',
        context: {
          userId: 'Practitioner/example',
          patientId: '1288992',
          encounterId: '89284',
        },
        prefetch: {
          patientToGreet: {
            resourceType: 'Patient',
            gender: 'male',
            birthDate: '1925-12-23',
            id: '1288992',
            active: true,
          },
        },
      });
    expect(res).toHaveStatus(200);
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(res.body).toBeDefined();
    expect(res.body.cards).toBeDefined();
  });

  test('CDS hook bot run by a caller with SMART scopes is logged', async () => {
    const res1 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'CDS Hook Scope Bot',
        runtimeVersion: 'vmcontext',
        cdsService: { hook: 'patient-view', title: 'CDS Hook Scope Bot', description: 'Returns its access token' },
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: `exports.handler = async (medplum) => ({ cards: [{ summary: medplum.getAccessToken() }] });` });
    expect(res2).toHaveStatus(200);

    const scope = 'openid user/Bot.rs';
    const caller = await withTestContext(() => addTestClient(project, { scope }));
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    try {
      const res3 = await request(app)
        .post(`/cds-services/${bot.id}`)
        .set('Content-Type', ContentType.JSON)
        .set('Authorization', 'Bearer ' + caller.accessToken)
        .send({ hookInstance: 'd1577c69-dfbe-44ad-ba6d-3e05e953b2ea', hook: 'patient-view', context: {} });
      expect(res3).toHaveStatus(200);
      expect(parseJWTPayload(res3.body.cards[0].summary).scope).toBe('openid');

      const calls = warnSpy.mock.calls.filter(([msg]) => msg === 'Bot ran as a caller with SMART scopes');
      expect(calls.map(([, data]) => data)).toStrictEqual([
        {
          botId: bot.id,
          runAsProject: project.id,
          callerMembership: getReferenceString(caller.membership),
          callerProfile: getReferenceString(caller.client),
          scope,
          launch: undefined,
          entryPoint: 'cds',
          suppressed: 0,
        },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('Cannot call normal bot as CDS service', async () => {
    const res = await request(app)
      .post(`/cds-services/${normalBot.id}`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Patient',
        name: [{ given: ['John'], family: ['Doe'] }],
      });
    expect(res).toHaveStatus(404);
  });

  test('Request headers passed to bot without Authorization', async () => {
    // Separate project so the discovery test only sees the bots above
    const { accessToken } = await createTestProject({ withAccessToken: true, membership: { admin: true } });
    const res1 = await request(app)
      .post('/fhir/R4/Bot')
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({
        resourceType: 'Bot',
        name: 'CDS Headers Bot',
        runtimeVersion: 'vmcontext',
        cdsService: { hook: 'patient-view', title: 'CDS Headers Bot', description: 'Returns headers' },
      });
    expect(res1).toHaveStatus(201);
    const bot = res1.body as WithId<Bot>;

    const res2 = await request(app)
      .post(`/fhir/R4/Bot/${bot.id}/$deploy`)
      .set('Content-Type', ContentType.FHIR_JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: 'exports.handler = async (medplum, event) => ({ cards: [], headers: event.headers });' });
    expect(res2).toHaveStatus(200);

    const res3 = await request(app)
      .post(`/cds-services/${bot.id}`)
      .set('Content-Type', ContentType.JSON)
      .set('Authorization', 'Bearer ' + accessToken)
      .set('Cookie', 'session=abc')
      .set('X-Test', 'test')
      .send({ hookInstance: 'd1577c69-dfbe-44ad-ba6d-3e05e953b2ea', hook: 'patient-view', context: {} });
    expect(res3).toHaveStatus(200);
    expect(res3.body.headers['x-test']).toBe('test');
    expect(res3.body.headers.authorization).toBeUndefined();
    expect(res3.body.headers.cookie).toBe('session=abc');
  });
});

// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { Logger } from '@medplum/core';
import type { Bot } from '@medplum/fhirtypes';
import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { initApp, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import { getProjectSystemRepo } from '../fhir/repo';
import { globalLogger } from '../logger';
import { createTestProject } from '../test.setup';
import { getBotAccessToken } from './utils';

describe('Bot admin caller logging', () => {
  const app = express();

  beforeAll(async () => {
    await initApp(app, await loadTestConfig());
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Logs admin-only access by a Bot running as an admin caller', async () => {
    const { project, membership, accessToken } = await createTestProject({
      withClient: true,
      withAccessToken: true,
      membership: { admin: true, profile: { reference: 'Practitioner/' + randomUUID() } },
    });
    const bot = await (
      await getProjectSystemRepo(project)
    ).createResource<Bot>({
      resourceType: 'Bot',
      meta: { project: project.id },
      name: 'Admin caller bot',
      runAsUser: true,
    });

    const infoSpy = vi.spyOn(globalLogger, 'info');
    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    try {
      // The same admin's own token is not logged
      await request(app)
        .get('/fhir/R4/ProjectMembership')
        .set('Authorization', 'Bearer ' + accessToken);
      expect(warnSpy.mock.calls.filter(([msg]) => msg === 'Bot used admin caller access')).toHaveLength(0);

      const botToken = await getBotAccessToken(bot, membership);
      const loginId = (
        infoSpy.mock.calls.find(([msg]) => msg === 'Bot login created for caller')?.[1] as
          { loginId?: string } | undefined
      )?.loginId;
      expect(loginId).toBeDefined();

      const res1 = await request(app)
        .get('/fhir/R4/ProjectMembership')
        .set('Authorization', 'Bearer ' + botToken);
      expect(res1).toHaveStatus(200);
      const res2 = await request(app)
        .get(`/admin/projects/${project.id}`)
        .set('Authorization', 'Bearer ' + botToken);
      expect(res2).toHaveStatus(200);

      const targets = warnSpy.mock.calls
        .map(([msg, data]) => ({ msg, data: data as { loginId?: string; target?: string } }))
        .filter((call) => call.msg === 'Bot used admin caller access' && call.data.loginId === loginId)
        .map((call) => call.data.target);
      expect(targets).toStrictEqual(
        expect.arrayContaining(['ProjectMembership search', `GET /admin/projects/${project.id}`])
      );
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

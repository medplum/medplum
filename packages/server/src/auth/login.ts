// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { isUUID } from '@medplum/core';
import type { ResourceType } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { lookupIpAddress } from '../geoip';
import { getLogger } from '../logger';
import { tryLogin } from '../oauth/utils';
import {
  emailField,
  makeValidationMiddleware,
  optionalStringFields,
  passwordField,
  stringField,
} from '../util/validator';
import { getProjectIdByClientId, sendLoginResult } from './utils';

export const loginValidator = makeValidationMiddleware([
  emailField(),
  stringField('projectId', 'Invalid projectId')
    .optional({ values: 'falsy' })
    .custom((value) => value === 'new' || isUUID(value)),
  passwordField(),
  ...optionalStringFields([
    'redirectUri',
    'clientId',
    'scope',
    'nonce',
    'codeChallenge',
    'codeChallengeMethod',
    'launch',
    'resourceType',
  ]),
]);

export async function loginHandler(req: Request, res: Response): Promise<void> {
  // Resource type can optionally be specified.
  // If specified, only memberships of that type will be returned.
  // If not specified, all memberships will be considered.
  const resourceType = req.body.resourceType as ResourceType | undefined;

  // Project ID can come from one of two sources
  // 1) Passed in explicitly as projectId
  // 2) Implicit with clientId
  // The only rule is that they have to match
  const clientId = req.body.clientId;
  const projectId = await getProjectIdByClientId(req.body.clientId, req.body.projectId as string | undefined);
  const ipInfo = req.ip ? lookupIpAddress(req.ip) : undefined;

  try {
    const login = await tryLogin({
      authMethod: 'password',
      clientId,
      projectId,
      resourceType,
      scope: req.body.scope || 'openid',
      nonce: req.body.nonce || randomUUID(),
      launchId: req.body.launch,
      codeChallenge: req.body.codeChallenge,
      codeChallengeMethod: req.body.codeChallengeMethod,
      redirectUri: req.body.redirectUri,
      email: req.body.email,
      password: req.body.password,
      remember: req.body.remember,
      remoteAddress: req.ip,
      userAgent: req.get('User-Agent'),
      allowNoMembership: req.body.projectId === 'new',
      origin: req.get('Origin'),
    });
    getLogger().info('Login success', { email: req.body.email, projectId, ...ipInfo });
    await sendLoginResult(res, login);
  } catch (err) {
    getLogger().warn('Login failed', { email: req.body.email, projectId, ...ipInfo });
    throw err;
  }
}

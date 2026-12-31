// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { isOperationOutcome, notFound, resolveId, singularize } from '@medplum/core';
import type { Bot, ProjectMembership } from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { Router } from 'express';
import { executeBot } from '../bots/execute';
import { getBotBodyInput, getBotRequestHeaders, sendBotResponse } from '../bots/utils';
import { getRepoForProject } from '../fhir/accesspolicy';
import { sendOutcome } from '../fhir/outcomes';
import { getGlobalSystemRepo } from '../fhir/repo';
import { getRawBody } from '../response-locals';
import { isNotFoundOrGone } from '../util/not-found';

/**
 * Handles HTTP requests for anonymous webhooks.
 * @param req - The request object
 * @param res - The response object
 */
export const webhookHandler = async (req: Request, res: Response): Promise<void> => {
  const target = await getWebhookTarget(singularize(req.params.id) ?? '');
  if (!target) {
    sendOutcome(res, notFound);
    return;
  }
  const { runAs, bot } = target;

  // The ProjectMembership must have an Access Policy
  if (!runAs.access && !runAs.accessPolicy) {
    res.status(403).send('ProjectMembership must have an Access Policy');
    return;
  }

  // The Bot must have a publicWebhook flag set to true
  if (!bot.publicWebhook) {
    res.status(403).send('Bot is not configured for public webhook access');
    return;
  }

  // Execute the bot
  // If the request is HTTP POST, then the body is the input
  // If the request is HTTP GET, then the query string is the input
  const input = req.method === 'POST' ? getBotBodyInput(bot, req.body, getRawBody(res)) : req.query;

  const result = await executeBot({
    bot,
    runAs,
    input,
    contentType: req.header('content-type') as string,
    // Webhook senders authenticate to the bot with their own Authorization header
    headers: getBotRequestHeaders(req, { keepAuthorization: true }),
  });

  if (isOperationOutcome(result)) {
    sendOutcome(res, result);
    return;
  }

  await sendBotResponse(req, res, result);
};

export const webhookRouter = Router();
webhookRouter.post('/:id', webhookHandler);

/**
 * Resolves the Bot membership and Bot for a webhook URL.
 *
 * One answer for a missing, deleted, or non-Bot membership and for a Bot the membership's project cannot read,
 * so the unauthenticated endpoint does not reveal the state of resources in other projects. The configuration 403s
 * are only reached by the holder of a Bot membership's webhook URL.
 * @param membershipId - The ProjectMembership ID from the URL.
 * @returns The membership and its Bot, or undefined if there is no usable target.
 */
async function getWebhookTarget(
  membershipId: string
): Promise<{ runAs: WithId<ProjectMembership>; bot: WithId<Bot> } | undefined> {
  try {
    const runAs = await getGlobalSystemRepo().readResource<ProjectMembership>('ProjectMembership', membershipId);
    if (!runAs.profile?.reference?.startsWith('Bot/')) {
      return undefined;
    }
    using projectRepo = await getRepoForProject(resolveId(runAs.project) as string);
    const bot = await projectRepo.readCompleteResource<Bot>('Bot', resolveId(runAs.profile) as string);
    return { runAs, bot };
  } catch (err) {
    if (isNotFoundOrGone(err)) {
      return undefined;
    }
    throw err;
  }
}

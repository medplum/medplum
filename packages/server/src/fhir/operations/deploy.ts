// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import {
  AccessPolicyInteraction,
  allOk,
  badRequest,
  ContentType,
  createReference,
  forbidden,
  getReferenceString,
  normalizeOperationOutcome,
  OperationOutcomeError,
} from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type { Attachment, Binary, Bot, OperationOutcome, Project } from '@medplum/fhirtypes';
import { Readable } from 'node:stream';
import { isBotEnabledForProject } from '../../bots/utils';
import { deployLambda, getLambdaTimeoutForBot } from '../../cloud/aws/deploy';
import { deployLambdaStreaming } from '../../cloud/aws/deploystreaming';
import { deployBotMicrovmImage, isMicrovmEnabledForProject } from '../../cloud/aws/microvm';
import { deployFissionBot } from '../../cloud/fission/deploy';
import { getAuthenticatedContext } from '../../context';
import { getLogger } from '../../logger';
import { getBinaryStorage } from '../../storage/loader';
import { readStreamToString } from '../../util/streams';
import { findProjectMembership } from '../projectmembership';
import type { Repository } from '../repo';
import { getGlobalSystemRepo } from '../repo';

export async function deployHandler(req: FhirRequest): Promise<FhirResponse> {
  const ctx = getAuthenticatedContext();
  const { id } = req.params;

  // Deploying replaces the Bot's running code; unconditionally require write access to the Bot itself and admin status
  if (!ctx.repo.isProjectAdmin() && !ctx.repo.isSuperAdmin()) {
    return [forbidden];
  }

  // Read the bot through the user's repo, in full to load extended metadata
  const bot = await ctx.repo.readCompleteResource<Bot>('Bot', id, AccessPolicyInteraction.UPDATE);

  // Validate that the request body has a code property
  // Or that the Bot already has executable code attached
  const code = req.body.code as string | undefined;
  const filename = req.body.filename ?? 'index.js';

  try {
    const { warnings } = await deployBot(ctx.repo, bot, code, filename);
    if (warnings.length > 0) {
      const outcome: OperationOutcome = {
        ...allOk,
        issue: [
          ...allOk.issue,
          ...warnings.map((text) => ({
            severity: 'warning' as const,
            code: 'business-rule' as const,
            details: { text },
          })),
        ],
      };
      return [outcome];
    }
    return [allOk];
  } catch (err) {
    return [normalizeOperationOutcome(err)];
  }
}

const MISSING_PROJECT_WARNING = 'Could not determine Project for Bot';
const MISSING_MEMBERSHIP_WARNING = 'Could not find ProjectMembership for Bot';

/**
 * The result of deploying a bot.
 */
export type DeployResult = {
  /** Warnings surfaced to the caller, if any (e.g. a missing ProjectMembership). */
  warnings: string[];
};

/**
 * Deploys a bot to the cloud.
 * @param repo - The repository to use to read/write the bot.
 * @param bot - The bot to deploy.
 * @param code - The code to deploy. If not provided, the existing code will be used.
 * @param filename - The filename to use for the code. If not provided, 'index.js' will be used.
 * @returns A result containing a warning message if the bot is missing a Project or ProjectMembership.
 */
export async function deployBot(
  repo: Repository,
  bot: WithId<Bot>,
  code?: string,
  filename?: string
): Promise<DeployResult> {
  if (!code && !bot.executableCode?.url) {
    throw new OperationOutcomeError(badRequest('Bot missing executable code'));
  }

  const project = await getGlobalSystemRepo().readResource<Project>('Project', bot.meta?.project as string);
  if (!isBotEnabledForProject(project)) {
    throw new OperationOutcomeError(badRequest('Bots not enabled'));
  }

  if (bot.runtimeVersion === 'awslambdamicrovm' && !(await isMicrovmEnabledForProject(bot.meta?.project))) {
    throw new OperationOutcomeError(badRequest('AWS Lambda MicroVM bots not enabled'));
  }

  const result: DeployResult = { warnings: [] };
  if (!bot.runAsUser) {
    const botProject = bot.meta?.project;
    if (!botProject) {
      result.warnings.push(MISSING_PROJECT_WARNING);
      getLogger().warn(MISSING_PROJECT_WARNING, { botId: bot.id });
    } else {
      const membership = await findProjectMembership(botProject, createReference(bot));
      if (!membership) {
        result.warnings.push(MISSING_MEMBERSHIP_WARNING);
        getLogger().warn(MISSING_MEMBERSHIP_WARNING, { botId: bot.id, botProject });
      }
    }
  }

  let updatedBot: WithId<Bot> | undefined;

  let codeToDeploy = code;
  let binaryToDeploy: WithId<Binary> | undefined;
  if (code) {
    const contentType = ContentType.JAVASCRIPT;

    // Create a Binary for the executable code
    const binary = await repo.createResource<Binary>({
      resourceType: 'Binary',
      contentType,
    });
    await getBinaryStorage().writeBinary(binary, filename, contentType, Readable.from(code));
    binaryToDeploy = binary;

    // Update the bot
    updatedBot = await repo.updateResource<Bot>({
      ...bot,
      executableCode: {
        contentType,
        url: getReferenceString(binary),
        title: filename,
      },
    });
  } else {
    const attachment = bot.executableCode as Attachment;
    binaryToDeploy = await repo.readReference<Binary>({ reference: attachment.url });
    if (attachment.contentType !== 'application/x-zip-compressed') {
      const stream = await getBinaryStorage().readBinary(binaryToDeploy);
      codeToDeploy = await readStreamToString(stream);
    }
  }

  let latestBot = updatedBot ?? bot;

  // Deploy the bot
  if (latestBot.runtimeVersion === 'awslambda') {
    if (latestBot.timeout === undefined) {
      latestBot = await repo.updateResource<Bot>({
        ...latestBot,
        timeout: await getLambdaTimeoutForBot(latestBot),
      });
    }

    if (latestBot.streamingEnabled) {
      await deployLambdaStreaming(latestBot, codeToDeploy as string);
    } else {
      await deployLambda(latestBot, codeToDeploy as string);
    }
  } else if (latestBot.runtimeVersion === 'awslambdamicrovm') {
    await deployBotMicrovmImage(latestBot, binaryToDeploy);
  } else if (latestBot.runtimeVersion === 'fission') {
    await deployFissionBot(latestBot, codeToDeploy as string);
  }

  return result;
}

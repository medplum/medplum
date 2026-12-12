// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { BotResponseStream, WithId } from '@medplum/core';
import {
  allOk,
  badRequest,
  ContentType,
  createReference,
  getReferenceString,
  getStatus,
  Hl7Message,
  isGone,
  isNotFound,
  isOk,
  isOperationOutcome,
  isResource,
  LRUCache,
  normalizeErrorString,
  normalizeOperationOutcome,
  OperationOutcomeError,
  resolveId,
  serverError,
} from '@medplum/core';
import type { FhirRequest } from '@medplum/fhir-router';
import type {
  Binary,
  Bot,
  Login,
  OperationOutcome,
  Parameters,
  Project,
  ProjectMembership,
  ProjectSetting,
  Reference,
} from '@medplum/fhirtypes';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { LoginPackageCodeUrl } from '../constants';
import type { AuthenticatedRequestContext } from '../context';
import { getAllowedProjects } from '../fhir/accesspolicy';
import {
  getPackageSecretNames,
  getTaggedPackageSecretNames,
  isMarkedImplProject,
  PackageInstallTagSystem,
} from '../fhir/operations/utils/packages';
import { sendOutcome } from '../fhir/outcomes';
import { findProjectMembership } from '../fhir/projectmembership';
import type { SystemRepository } from '../fhir/repo';
import { getGlobalSystemRepo, getPermittedProjectIds, getProjectSystemRepo } from '../fhir/repo';
import { sendFhirResponse } from '../fhir/response';
import { parseSmartScopes } from '../fhir/smart';
import { getLogger } from '../logger';
import { generateAccessToken } from '../oauth/keys';
import { getBinaryStorage } from '../storage/loader';
import { LogThrottle } from '../util/logthrottle';
import type { BotExecutionRequest, BotExecutionResult } from './types';

const callerSmartScopesLogThrottle = new LogThrottle(10 * 60 * 1000);

/**
 * Returns the bot's project membership.
 * If the bot is configured to run as the user, then use the current user's membership.
 * Otherwise, use the bot's project membership in the current project
 * @param ctx - The authenticated request context.
 * @param bot - The bot resource.
 * @returns The project membership for the bot.
 */
export async function getBotProjectMembership(
  ctx: AuthenticatedRequestContext,
  bot: WithId<Bot>
): Promise<WithId<ProjectMembership>> {
  if (bot.runAsUser) {
    // If the bot is configured to run as the user, then use the current user's membership
    return ctx.membership;
  }
  // Otherwise, use the bot's project membership in the current project
  const project = ctx.project.id;
  const membership = await findProjectMembership(project, createReference(bot));
  if (membership) {
    return membership;
  }
  throw new OperationOutcomeError(
    badRequest('Bot does not have a ProjectMembership in this project; create one or set Bot.runAsUser')
  );
}

/**
 * Returns the bot input for a POST request body.
 * If the bot has rawBody set and the original JSON text was captured, then use that text.
 * Otherwise, use the parsed body.
 * @param bot - The bot resource.
 * @param body - The parsed request body.
 * @param rawBody - The unparsed JSON body, captured by the raw-body JSON parser in app.ts.
 * @returns The bot input.
 */
export function getBotBodyInput(bot: Bot, body: unknown, rawBody: Buffer | undefined): unknown {
  return bot.rawBody && rawBody ? rawBody.toString('utf8') : body;
}

/**
 * Diagnostic logging for bots that run as a caller whose login has SMART resource scopes or a SMART App Launch
 * context. The bot's access token does not carry them, so they do not limit the bot.
 * @param request - The bot execution request.
 */
export function logBotCallerSmartScopes(request: BotExecutionRequest): void {
  const { bot, runAs, callerLogin, entryPoint } = request;
  if (!callerLogin || (parseSmartScopes(callerLogin.scope).length === 0 && !callerLogin.launch)) {
    return;
  }
  const runAsProject = resolveId(runAs.project);
  const key = [runAsProject, bot.id, runAs.id, entryPoint, callerLogin.scope].join('|');
  callerSmartScopesLogThrottle.maybeLog(key, (suppressed) => {
    getLogger().warn('Bot ran as a caller with SMART scopes', {
      botId: bot.id,
      runAsProject,
      callerMembership: getReferenceString(runAs),
      callerProfile: runAs.profile?.reference,
      scope: callerLogin.scope,
      launch: callerLogin.launch?.reference,
      entryPoint,
      suppressed,
    });
  });
}

/**
 * Returns the HTTP request headers to pass to the bot as `event.headers`, without the server's own login cookies.
 * The caller's Authorization header is removed unless `opts.keepAuthorization` is set, since the bot acts with the
 * access token that `executeBot` creates for the `runAs` membership.
 * @param req - The HTTP request.
 * @param opts - Optional settings.
 * @param opts.keepAuthorization - True to keep the Authorization header.
 * @returns The HTTP request headers to pass to the bot.
 */
export function getBotRequestHeaders(
  req: Request | FhirRequest,
  opts?: { keepAuthorization?: boolean }
): BotExecutionRequest['headers'] {
  const { authorization, cookie: _cookie, ...headers } = req.headers ?? {};
  if (opts?.keepAuthorization && authorization) {
    headers.authorization = authorization;
  }
  const otherCookies = removeLoginCookies(req.headers?.cookie);
  if (otherCookies) {
    headers.cookie = otherCookies;
  }
  return headers;
}

/**
 * Returns the default headers to add to the MedplumClient.
 * If the bot is configured to run as the user, then include the HTTP cookies from the request,
 * without the server's own login cookies.
 * Otherwise, no default headers are added.
 * @param req - The HTTP request.
 * @param bot - The bot resource.
 * @returns The default headers to add to the MedplumClient.
 */
export function getBotDefaultHeaders(req: Request | FhirRequest, bot: WithId<Bot>): Record<string, string> | undefined {
  let defaultHeaders: Record<string, string> | undefined;
  if (bot.runAsUser) {
    const cookie = removeLoginCookies(req.headers?.cookie);
    defaultHeaders = cookie ? { Cookie: cookie } : {};
  }
  return defaultHeaders;
}

/**
 * Removes the server's own login cookies, named `medplum-<client id>` by `sendLoginCookie`, from a Cookie header.
 * They are only used by the OAuth authorize endpoint, not by bot code.
 * @param cookie - The Cookie header value.
 * @returns The remaining cookies, if any.
 */
function removeLoginCookies(cookie: string | undefined): string | undefined {
  if (!cookie?.includes('medplum-')) {
    return cookie;
  }
  const kept = cookie
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith('medplum-'));
  return kept.length ? kept.join('; ') : undefined;
}

/**
 * Returns the response body to send to the client based on the bot execution result.
 * If the bot execution result does not include a return value, then an OperationOutcome is returned with the log result.
 * If the bot execution result includes a return value, then that is returned directly.
 * @param result - The bot execution result.
 * @returns The response body to send to the client.
 */
function getResponseBodyFromResult(result: BotExecutionResult): string | { [key: string]: any } | any[] | boolean {
  let responseBody = result.returnValue;
  if (responseBody === undefined) {
    // If the bot did not return a value, then return an OperationOutcome
    responseBody = result.success ? allOk : badRequest(result.logResult);
  } else if (typeof responseBody === 'number') {
    // If the bot returned a number, then we must convert it to a string
    // Otherwise, express will interpret it as an HTTP status code
    responseBody = responseBody.toString();
  }

  return responseBody;
}

export function getOutParametersFromResult(result: OperationOutcome | BotExecutionResult): Parameters {
  const responseBody = isOperationOutcome(result) ? result : getResponseBodyFromResult(result);
  switch (typeof responseBody) {
    case 'string':
      return {
        resourceType: 'Parameters',
        parameter: [{ name: 'responseBody', valueString: responseBody }],
      };
    case 'object':
      if (isOperationOutcome(responseBody)) {
        return {
          resourceType: 'Parameters',
          parameter: [{ name: 'outcome', resource: responseBody }],
        };
      }
      return {
        resourceType: 'Parameters',
        parameter: [{ name: 'responseBody', valueString: JSON.stringify(responseBody) }],
      };
    case 'boolean':
      return {
        resourceType: 'Parameters',
        parameter: [{ name: 'responseBody', valueBoolean: responseBody }],
      };
    default:
      throw new OperationOutcomeError(serverError(new Error('Bot returned response.returnVal with an invalid type')));
  }
}

/**
 * Normalizes the BotExecutionResult success flag based on structured FHIR outcomes.
 * Runtime adapters should call this before returning so all bot execution surfaces
 * agree on the meaning of a returned non-OK OperationOutcome.
 * @param result - The bot execution result.
 * @returns The normalized bot execution result.
 */
export function normalizeBotExecutionResult(result: BotExecutionResult): BotExecutionResult {
  if (isOperationOutcome(result.returnValue) && !isOk(result.returnValue)) {
    return { ...result, success: false };
  }
  return result;
}

/**
 * Resolves the Project for a bot's runAs membership, reusing a preloaded candidate if it matches.
 * @param runAs - The project membership the bot runs as.
 * @param candidate - Optional already-loaded project to reuse if its ID matches `runAs.project`.
 * @returns The resolved Project resource.
 */
export async function getRunAsProject(runAs: ProjectMembership, candidate?: WithId<Project>): Promise<WithId<Project>> {
  if (candidate && candidate.id === resolveId(runAs.project)) {
    return candidate;
  }
  return getGlobalSystemRepo().readReference<Project>(runAs.project);
}

/**
 * Returns whether bots are enabled for a project.
 *
 * Takes the project rather than the bot, because the two differ: a bot shared from a linked project
 * runs in the caller's project, and it is the caller who has to be entitled to run bots. Deploying
 * that same bot is a write to the project that owns it, so callers name the project they mean.
 * @param project - The project to check.
 * @returns True if the project has the `bots` feature.
 */
export function isBotEnabledForProject(project: Project): boolean {
  return !!project.features?.includes('bots');
}

/**
 * Returns whether a project may run the given bot.
 *
 * A bot is code, not authority, so the bot may live in a linked project. The link is what makes
 * that safe, and it must be checked wherever a bot is resolved on an unscoped system repo from a
 * user-controlled id or reference string (Subscription endpoints, Cron targets, webhook
 * memberships), which would otherwise reach a bot in any project at all.
 * @param project - The project that names the bot.
 * @param bot - The bot to run.
 * @returns True if the bot's project is the given project or a link that exports Bot.
 */
export async function canProjectReadBot(project: WithId<Project>, bot: Bot): Promise<boolean> {
  const botProjectId = bot.meta?.project;
  if (!botProjectId) {
    return false;
  }
  if (botProjectId === project.id) {
    return true;
  }

  const permitted = getPermittedProjectIds(await getAllowedProjects(project), 'Bot');
  return !permitted || permitted.includes(botProjectId);
}

/**
 * Writes the bot input to storage.
 * This is used both by AWS Lambda bots and VM context bots.
 *
 * There are 3 main reasons we do this:
 * 1. To ensure that the bot input is available for debugging.
 * 2. In the future, to support replaying bot executions.
 * 3. To support analytics on bot input.
 *
 * For the analytics use case, we align with Amazon guidelines for AWS Athena:
 * 1. Creating tables in Athena: https://docs.aws.amazon.com/athena/latest/ug/creating-tables.html
 * 2. Partitioning data in Athena: https://docs.aws.amazon.com/athena/latest/ug/partitions.html
 *
 * @param request - The bot request.
 */
export async function writeBotInputToStorage(request: BotExecutionRequest): Promise<void> {
  const { bot, contentType, input, runAs } = request;
  const now = new Date();
  const today = now.toISOString().substring(0, 10).replaceAll('-', '/');
  // Partition by the project the run executed in, not the one that owns the bot: the input is the
  // caller's data, so a bot shared from a linked project must not deposit it in the publisher's
  // partition. Its account compartments stay behind for the same reason -- they name another project.
  const projectId = resolveId(runAs.project) as string;
  const sameProject = bot.meta?.project === projectId;
  // The `bot/` prefix is also the scope of the storageBotInputExpirationDays lifecycle rules in packages/cdk/src/storage.ts
  // If the prefix changes, the corresponding lifecycle rules in packages/cdk/src/storage.ts must be updated accordingly.
  const key = `bot/${projectId}/${today}/${now.getTime()}-${randomUUID()}.json`;
  const row: Record<string, unknown> = {
    contentType,
    input,
    botId: bot.id,
    projectId,
    botProjectId: sameProject ? undefined : bot.meta?.project,
    accountId: sameProject ? bot.meta?.account : undefined,
    subscriptionId: request.subscription?.id,
    agentId: request.agent?.id,
    deviceId: request.device?.id,
    remoteAddress: request.remoteAddress,
    forwardedFor: request.forwardedFor,
  };

  if (contentType === ContentType.HL7_V2) {
    let hl7Message: Hl7Message | undefined = undefined;

    if (input instanceof Hl7Message) {
      hl7Message = request.input;
    } else if (typeof input === 'string') {
      try {
        hl7Message = Hl7Message.parse(request.input);
      } catch (err) {
        getLogger().debug(`Failed to parse HL7 message: ${normalizeErrorString(err)}`);
      }
    }

    if (hl7Message) {
      const msh = hl7Message.header;
      row.input = hl7Message.toString();
      row.hl7SendingApplication = msh.getComponent(3, 1);
      row.hl7SendingFacility = msh.getComponent(4, 1);
      row.hl7ReceivingApplication = msh.getComponent(5, 1);
      row.hl7ReceivingFacility = msh.getComponent(6, 1);
      row.hl7MessageType = msh.getComponent(9, 1);
      row.hl7Version = msh.getComponent(12, 1);

      const pid = hl7Message.getSegment('PID');
      row.hl7PidId = pid?.getComponent(2, 1);
      row.hl7PidMrn = pid?.getComponent(3, 1);

      const obx = hl7Message.getSegment('OBX');
      row.hl7ObxId = obx?.getComponent(3, 1);
      row.hl7ObxAccession = obx?.getComponent(18, 1);
    }
  }

  await getBinaryStorage().writeFile(key, ContentType.JSON, JSON.stringify(row));
}

// Bot access tokens are valid for 1 hour; reusing each for only 30 minutes guarantees
// every bot execution receives a token with at least 30 minutes of remaining lifetime
const BOT_ACCESS_TOKEN_CACHE_MS = 30 * 60 * 1000;

const botAccessTokenCache = new LRUCache<{ accessToken: string; loginId: string; expiresAt: number }>(1000);

// Cache for concurrent requests for the same Bot and ProjectMembership
const botAccessTokenInFlight = new Map<string, Promise<string>>();

export function clearBotAccessTokenCache(): void {
  botAccessTokenCache.clear();
  botAccessTokenInFlight.clear();
}

/**
 * Returns an access token for a bot execution, running as `runAs`.
 * @param bot - The bot being executed.
 * @param runAs - The membership the bot runs as.
 * @param asPackageCode - When true, the token's login is marked as package code: it never carries project-admin
 *   rights, even if `runAs` is an admin's, and cannot reach other clients' credentials or other bots' code.
 * @returns The access token.
 */
export function getBotAccessToken(
  bot: WithId<Bot>,
  runAs: WithId<ProjectMembership>,
  asPackageCode = false
): Promise<string> {
  const versionId = runAs.meta?.versionId;
  if (!versionId) {
    // Without a versionId, changes to the membership can't be detected, so the token is never cached
    return ensureBotAccessToken(runAs, asPackageCode, undefined);
  }

  const cacheKey = `${bot.id}:${runAs.id}:${versionId}:${asPackageCode}`;
  let pending = botAccessTokenInFlight.get(cacheKey);
  if (!pending) {
    pending = ensureBotAccessToken(runAs, asPackageCode, cacheKey).finally(() =>
      botAccessTokenInFlight.delete(cacheKey)
    );
    botAccessTokenInFlight.set(cacheKey, pending);
  }
  return pending;
}

/**
 * Returns whether a bot runs marketplace package code: a bot `$install` wrote, which carries the package's
 * install tag, or one deployed in a package's impl project.
 * @param bot - The bot.
 * @param runAsProject - The project the bot runs in, already read.
 * @returns True if the bot is package code.
 */
export async function isPackageBot(bot: WithId<Bot>, runAsProject: WithId<Project>): Promise<boolean> {
  if (bot.meta?.tag?.some((tag) => tag.system === PackageInstallTagSystem)) {
    return true;
  }
  const botProjectId = bot.meta?.project;
  if (!botProjectId) {
    return false;
  }
  const botProject =
    botProjectId === runAsProject.id
      ? runAsProject
      : await getGlobalSystemRepo().readResource<Project>('Project', botProjectId);
  return isMarkedImplProject(botProject);
}

async function ensureBotAccessToken(
  runAs: WithId<ProjectMembership>,
  asPackageCode: boolean,
  cacheKey: string | undefined
): Promise<string> {
  const systemRepo = getGlobalSystemRepo();
  if (cacheKey) {
    const cached = botAccessTokenCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt && (await isLoginValid(systemRepo, cached.loginId))) {
      return cached.accessToken;
    } else {
      botAccessTokenCache.delete(cacheKey);
    }
  }

  // Create the Login resource
  const login = await systemRepo.createResource<Login>({
    resourceType: 'Login',
    authMethod: 'execute',
    user: runAs.user,
    project: runAs.project,
    membership: createReference(runAs),
    authTime: new Date().toISOString(),
    scope: 'openid',
    granted: true,
    extension: asPackageCode ? [{ url: LoginPackageCodeUrl, valueBoolean: true }] : undefined,
  });

  // Create the access token
  const accessToken = await generateAccessToken({
    login_id: login.id,
    sub: resolveId(runAs.user?.reference as Reference),
    username: resolveId(runAs.user?.reference as Reference) as string,
    profile: runAs.profile?.reference as string,
    scope: 'openid',
  });

  if (cacheKey) {
    botAccessTokenCache.set(cacheKey, {
      accessToken,
      loginId: login.id,
      expiresAt: Date.now() + BOT_ACCESS_TOKEN_CACHE_MS,
    });
  }
  return accessToken;
}

async function isLoginValid(systemRepo: SystemRepository, loginId: string): Promise<boolean> {
  try {
    const login = await systemRepo.readResource<Login>('Login', loginId, { checkCacheOnly: true });
    return !login.revoked;
  } catch (err) {
    const outcome = normalizeOperationOutcome(err);
    if (!isNotFound(outcome) && !isGone(outcome)) {
      getLogger().warn('Failed to read cached bot Login', { loginId, err: normalizeErrorString(err) });
    }
    return false;
  }
}

/**
 * Returns a collection of secrets for the bot.
 *
 * Secrets can come from 1-4 different sources. Order is important. The operating principles are:
 *
 *   1. Most specific beats more general - the runAs project secrets override the bot project secrets
 *   2. Defer to local control" - project admin secrets override system secrets
 *
 * From lowest to highest priority:
 *
 *   1. Bot project system secrets (if bot.system is true)
 *   2. Bot project secrets
 *   3. RunAs project system secrets (if bot.system is true and running in a different linked project)
 *   4. RunAs project secrets (if running in a different linked project)
 *
 * Package code sees only the secrets `$install` wrote for its package (see `assertSecretsUnclaimed`), not the
 * project's others, which belong to other packages, the customer and the platform. That covers a bot from a
 * marketplace impl project (see {@link isMarkedImplProject}) running in another project, and a bot `$install` wrote,
 * which carries its package's install tag.
 *
 * @param bot - The bot to get secrets for.
 * @param runAs - The project membership to get secrets for.
 * @returns The collection of secrets.
 */
export async function getBotSecrets(bot: Bot, runAs: ProjectMembership): Promise<Record<string, ProjectSetting>> {
  const botProjectId = bot.meta?.project as string;
  const runAsProjectId = resolveId(runAs.project) as string;
  const system = !!bot.system;
  const secrets: ProjectSetting[] = [];
  const systemRepo = getGlobalSystemRepo();
  const packageIds = (bot.meta?.tag ?? [])
    .filter((tag) => tag.system === PackageInstallTagSystem && !!tag.code)
    .map((tag) => tag.code as string);
  let implProject: WithId<Project> | undefined;
  if (botProjectId !== runAsProjectId) {
    const botProject = await systemRepo.readResource<Project>('Project', botProjectId);
    addBotSecrets(botProject, system, secrets, await getPackageCodeSecretNames(botProjectId, packageIds));
    implProject = isMarkedImplProject(botProject) ? botProject : undefined;
  }
  const runAsProject = await systemRepo.readResource<Project>('Project', runAsProjectId);
  addBotSecrets(
    runAsProject,
    system,
    secrets,
    await getPackageCodeSecretNames(runAsProjectId, packageIds, implProject)
  );
  return Object.fromEntries(secrets.map((s) => [s.name, s]));
}

/**
 * Returns the secret names package code may see in a project, or undefined when the bot is not package code there.
 * @param projectId - The project whose secrets are being read.
 * @param packageIds - The packages whose install tags the bot carries.
 * @param implProject - The impl project the bot runs from, if it is an impl bot running in another project.
 * @returns The names `$install` wrote for its packages in the project.
 */
async function getPackageCodeSecretNames(
  projectId: string,
  packageIds: string[],
  implProject?: WithId<Project>
): Promise<Set<string> | undefined> {
  if (packageIds.length === 0 && !implProject) {
    return undefined;
  }
  // Installations live on the project's shard, which the global repository cannot search.
  const projectRepo = await getProjectSystemRepo(projectId);
  const names = packageIds.length
    ? await getTaggedPackageSecretNames(projectRepo, projectId, packageIds)
    : new Set<string>();
  if (implProject) {
    (await getPackageSecretNames(projectRepo, projectId, implProject)).forEach((name) => names.add(name));
  }
  return names;
}

function addBotSecrets(project: Project, system: boolean, out: ProjectSetting[], names?: Set<string>): void {
  const settings = [...(system ? (project.systemSecret ?? []) : []), ...(project.secret ?? [])];
  out.push(...settings.filter((setting) => !names || names.has(setting.name)));
}

const MIRRORED_CONTENT_TYPES: string[] = [ContentType.TEXT, ContentType.HL7_V2];

function getResponseContentType(req: Request): string {
  const requestContentType = req.get('Content-Type');
  if (requestContentType && MIRRORED_CONTENT_TYPES.includes(requestContentType)) {
    return requestContentType;
  }

  // Default to JSON
  return ContentType.JSON;
}

/**
 * Determines the recommended JavaScript file extension for the bot code.
 * @param bot - The bot.
 * @param code - The bot code.
 * @returns The recommended file extension.
 */
export function getJsFileExtension(bot: Bot, code: string): string {
  // Need to determine if the bot code is CJS or ESM
  // 1. If the code filename uses .cjs or .mjs, then that determines the module type
  const allowedExtensions = ['.cjs', '.mjs'];
  const fileExtension = bot.executableCode?.title ? extname(bot.executableCode?.title) : undefined;
  if (fileExtension && allowedExtensions.includes(fileExtension)) {
    return fileExtension;
  }

  // 2. If the code exclusively uses `export` or `module.exports`, then that determines the module type
  const codeContainsExport = /\bexport\b/.test(code);
  const codeContainsModuleExports = /\bmodule\.exports\b/.test(code);
  if (codeContainsExport && !codeContainsModuleExports) {
    return '.mjs';
  }

  // 3. Default to CJS
  return '.cjs';
}

/**
 * Response headers that describe the connection or where the message ends.
 * These belong to the server: a streaming bot only supplies a body of unknown length.
 * If a bot could declare the end of its own response (i.e., "Content-Length: 0") and keep writing,
 * those bytes would be read as the response to the next request on a connection reused by a reverse proxy.
 */
const SERVER_CONTROLLED_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Wraps an Express response as a {@link BotResponseStream}.
 *
 * Building the wrapper is free of side effects — nothing reaches the client until
 * the bot calls `startStreaming` — so a caller that does not yet know whether the
 * bot it is about to dispatch to streams can build one unconditionally and let
 * the dispatch decide.
 * @param res - The HTTP response to stream through.
 * @returns The response stream to hand to a streaming bot.
 */
export function createBotResponseStream(res: Response): BotResponseStream {
  return Object.assign(res, {
    startStreaming: (statusCode: number, headers: Record<string, string>): void => {
      if (!res.headersSent) {
        // Only final status codes: a 1xx response is not the end of the HTTP exchange
        if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
          throw new OperationOutcomeError(badRequest(`Invalid streaming status code: ${statusCode}`));
        }
        res.status(statusCode);
        for (const [key, value] of Object.entries(headers)) {
          if (!SERVER_CONTROLLED_HEADERS.has(key.toLowerCase())) {
            res.setHeader(key, value);
          }
        }
        res.flushHeaders();
      }
    },
  }) as BotResponseStream;
}

/**
 * Returns true if the caller asked for a Server-Sent Events response.
 * @param headers - The request headers.
 * @returns True if the `Accept` header names the SSE content type.
 */
export function acceptsEventStream(headers: FhirRequest['headers']): boolean {
  const accept = headers?.accept;
  const value = Array.isArray(accept) ? accept.join(',') : accept;
  return !!value?.includes(ContentType.EVENT_STREAM);
}

/**
 * Returns true if the value is a Binary without inline data.
 * Bots must return Binary content inline, because a Binary without data would be read from storage by its ID.
 * @param value - The bot return value.
 * @returns True if the value is a Binary without inline data.
 */
export function isBinaryWithoutData(value: unknown): boolean {
  return isResource<Binary>(value, 'Binary') && !value.data;
}

/**
 * Sends the bot execution result to the client.
 * If the bot execution result is an OperationOutcome, then it is sent as an OperationOutcome response.
 * Otherwise, the return value is sent as the response body. If the return value is undefined, then the log result is sent as an OperationOutcome.
 *
 * @param req - The HTTP request.
 * @param res - The HTTP response.
 * @param result - The bot execution result.
 * @returns A promise that resolves when the response is sent.
 */
export async function sendBotResponse(
  req: Request,
  res: Response,
  result: OperationOutcome | BotExecutionResult
): Promise<void> {
  if (isOperationOutcome(result)) {
    sendOutcome(res, result);
    return;
  }

  const responseBody = getResponseBodyFromResult(result);

  // If the bot returned an error OperationOutcome, send it with proper HTTP status
  if (isOperationOutcome(responseBody) && !isOk(responseBody)) {
    sendOutcome(res, responseBody);
    return;
  }

  const outcome = result.success ? allOk : badRequest(result.logResult);

  if (isBinaryWithoutData(responseBody)) {
    sendOutcome(res, badRequest('Bot returned a Binary without data'));
    return;
  }

  if (isResource(responseBody)) {
    await sendFhirResponse(req, res, outcome, responseBody, { forceRawBinaryResponse: true });
    return;
  }

  // Send the response
  // The body parameter can be a Buffer object, a String, an object, Boolean, or an Array.
  res.status(getStatus(outcome)).type(getResponseContentType(req)).send(responseBody);
}

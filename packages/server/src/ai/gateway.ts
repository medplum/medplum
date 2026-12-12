// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { getStatus, normalizeErrorString } from '@medplum/core';
import type { OperationOutcome } from '@medplum/fhirtypes';
import type { NextFunction, Request, Response } from 'express';
import { json, Router } from 'express';
import { once } from 'node:events';
import { closeRequestContext, getAuthenticatedContext } from '../context';
import { getLogger } from '../logger';
import { authenticateRequest } from '../oauth/middleware';
import {
  AuditEventOutcome,
  createAuditEvent,
  logAuditEvent,
  OperationInteraction,
  RestfulOperationType,
} from '../util/auditevent';
import { isSupportedAiCaller } from './access';
import { getAiProvider } from './provider';
import type { SseEvent } from './sse';
import { formatSseEvent, readSseEvents } from './sse';
import type { AiFormat, AnthropicMessagesApi, OpenAiTransport } from './types';
import { AiUpstreamError, anthropicErrorType } from './types';

export const AI_GATEWAY_PATHS = ['/ai', '/api/ai', '/projects/:projectId/ai', '/api/projects/:projectId/ai'];

const NOT_ANTHROPIC_MESSAGES = 'The model does not support the Anthropic Messages API';

/** The status recorded when the client closes the connection before the response completes. */
const CLIENT_CLOSED_REQUEST = 499;

/** Token usage reported by the model. */
interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

/**
 * Lets clients that send their Medplum access token as `x-api-key`, the Anthropic SDK default,
 * authenticate like a Bearer token. Must run before the request context is attached.
 * @param req - The incoming request.
 * @param _res - The response.
 * @param next - The next handler.
 */
export function apiKeyAsBearer(req: Request, _res: Response, next: NextFunction): void {
  const apiKey = req.headers['x-api-key'];
  if (!req.headers.authorization && typeof apiKey === 'string' && apiKey) {
    req.headers.authorization = `Bearer ${apiKey}`;
  }
  next();
}

/**
 * Creates the AI gateway router, which serves the Anthropic Messages and OpenAI Chat Completions APIs
 * with the project's AI provider.
 * @returns The router.
 */
export function createAiGatewayRouter(): Router {
  const router = Router().use(authenticateRequest);
  router.use(requireAiAccess);
  router.use(json({ limit: '20mb' }));
  router.post('/anthropic/v1/messages', (req, res) => handleRequest('anthropic', req, res));
  router.post('/openai/v1/chat/completions', (req, res) => handleRequest('openai', req, res));
  router.use((req, res) => sendError(res, getFormat(req), 404, 'Not found'));
  router.use(gatewayErrorHandler);
  return router;
}

/**
 * Returns the API format of a gateway request, from its path.
 * @param req - The request.
 * @returns The API format.
 */
function getFormat(req: Request): AiFormat {
  return req.path.startsWith('/openai') ? 'openai' : 'anthropic';
}

/**
 * Returns authentication and body parsing errors in the error shape of the request's API format.
 * Other errors are left to the global error handler.
 * @param err - The error.
 * @param req - The request.
 * @param res - The response.
 * @param next - The next handler.
 */
function gatewayErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const e = err as { outcome?: OperationOutcome; type?: string };
  let status: number | undefined;
  let message = '';
  if (e.outcome) {
    status = getStatus(e.outcome);
    message = normalizeErrorString(e.outcome);
  } else if (e.type === 'entity.parse.failed') {
    status = 400;
    message = 'Content could not be parsed';
  } else if (e.type === 'entity.too.large') {
    status = 413;
    message = 'Request body too large';
  }
  if (status === undefined || status >= 500 || res.headersSent) {
    next(err);
    return;
  }
  closeRequestContext();
  sendError(res, getFormat(req), status, message);
}

/**
 * Rejects callers that may not use AI.
 * Runs before the body parser, so a rejected request body is never read.
 * @param req - The request.
 * @param res - The response.
 * @param next - The next handler.
 */
function requireAiAccess(req: Request, res: Response, next: NextFunction): void {
  const ctx = getAuthenticatedContext();
  if (!ctx.project.features?.includes('ai') || !isSupportedAiCaller(ctx.profile.reference, ctx.login)) {
    sendError(res, getFormat(req), 403, 'AI is not enabled for this account');
    return;
  }
  next();
}

async function handleRequest(format: AiFormat, req: Request, res: Response): Promise<void> {
  const ctx = getAuthenticatedContext();
  const provider = getAiProvider(ctx.project);
  if (!provider) {
    sendError(res, format, 400, 'No AI provider is configured for this project');
    return;
  }
  const body = req.body as Record<string, unknown> | undefined;
  const model = body?.model;
  if (!body || typeof model !== 'string') {
    sendError(res, format, 400, 'model is required');
    return;
  }
  const api = provider[format];
  if (!api) {
    sendError(res, format, 400, `The project's AI provider does not support the ${FORMAT_NAMES[format]} API`);
    return;
  }

  const startTime = Date.now();
  const stream = body.stream === true;
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      abortController.abort();
    }
  });

  let status = 200;
  const usage: Usage = {};
  try {
    if (format === 'anthropic') {
      await sendAnthropic(api as AnthropicMessagesApi, model, body, req, res, usage, abortController.signal);
    } else {
      await sendOpenAi(api as OpenAiTransport, body, res, usage, abortController.signal);
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      status = CLIENT_CLOSED_REQUEST;
    } else {
      const error = provider.toError(err);
      status = error.status;
      if (error.misconfigured) {
        getLogger().error('AI gateway misconfigured', { model, status, error: err });
      } else {
        getLogger().warn('AI gateway request failed', { model, status, error: err });
      }
      if (res.headersSent) {
        writeEvent(res, {
          event: format === 'anthropic' ? 'error' : undefined,
          data: JSON.stringify(errorBody(format, status, error.message)),
        });
        res.end();
      } else {
        sendError(res, format, status, error.message);
      }
    }
  }

  const durationMs = Date.now() - startTime;
  getLogger().info('AI gateway request', { format, model, stream, status, durationMs, ...usage });
  logAuditEvent(
    createAuditEvent(
      RestfulOperationType,
      OperationInteraction,
      ctx.project,
      ctx.profile,
      req.ip,
      status === 200 ? AuditEventOutcome.Success : AuditEventOutcome.MinorFailure,
      { description: `AI gateway ${format} ${model}`, durationMs }
    )
  );
}

const FORMAT_NAMES: Record<AiFormat, string> = { anthropic: 'Anthropic Messages', openai: 'OpenAI Chat Completions' };

async function sendAnthropic(
  api: AnthropicMessagesApi,
  model: string,
  body: Record<string, unknown>,
  req: Request,
  res: Response,
  usage: Usage,
  signal: AbortSignal
): Promise<void> {
  const { model: _model, stream, ...params } = body;
  const betas = (req.get('anthropic-beta') ?? '')
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean);

  // A provider may serve models that answer in another format, so check the response is an Anthropic message
  if (stream !== true) {
    const text = await api.createMessage(model, params, betas, signal);
    const message = JSON.parse(text) as { type?: string };
    if (message.type !== 'message') {
      throw new AiUpstreamError(400, NOT_ANTHROPIC_MESSAGES);
    }
    recordAnthropicUsage(usage, message);
    res.status(200).type('application/json').send(text);
    return;
  }

  const events = (await api.streamMessage(model, params, betas, signal))[Symbol.asyncIterator]();
  try {
    const first = await events.next();
    if (first.done || (JSON.parse(first.value) as { type?: string }).type !== 'message_start') {
      throw new AiUpstreamError(400, NOT_ANTHROPIC_MESSAGES);
    }
    startEventStream(res);
    await writeEvents(
      res,
      (async function* () {
        for (let next: IteratorResult<string> = first; !next.done; next = await events.next()) {
          const data = next.value;
          const parsed = JSON.parse(data) as { type: string; message?: unknown };
          if (parsed.type === 'message_start') {
            recordAnthropicUsage(usage, parsed.message);
          } else if (parsed.type === 'message_delta') {
            recordAnthropicUsage(usage, parsed);
          }
          yield { event: parsed.type, data };
        }
      })(),
      signal
    );
  } finally {
    // Closes the upstream stream when this stops early, so Bedrock stops generating
    await events.return?.();
  }
}

async function sendOpenAi(
  transport: OpenAiTransport,
  body: Record<string, unknown>,
  res: Response,
  usage: Usage,
  signal: AbortSignal
): Promise<void> {
  const upstream = await transport.post('/chat/completions', JSON.stringify(body), signal);
  if (!upstream.ok) {
    const error = (await upstream.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
    throw new AiUpstreamError(upstream.status, error?.error?.message ?? upstream.statusText);
  }

  const upstreamBody = upstream.body;
  if (!upstream.headers.get('content-type')?.includes('text/event-stream') || !upstreamBody) {
    const text = await upstream.text();
    recordOpenAiUsage(usage, text);
    res.status(200).type('application/json').send(text);
    return;
  }

  startEventStream(res);
  await writeEvents(
    res,
    (async function* () {
      for await (const event of readSseEvents(upstreamBody)) {
        recordOpenAiUsage(usage, event.data);
        yield event;
      }
    })(),
    signal
  );
}

function startEventStream(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
}

/**
 * Writes server-sent events, waiting for the client to drain the response when it reads slower than the model writes.
 * @param res - The response to write to.
 * @param events - The events.
 * @param signal - Aborted when the client disconnects.
 */
async function writeEvents(res: Response, events: AsyncIterable<SseEvent>, signal: AbortSignal): Promise<void> {
  for await (const event of events) {
    if (!writeEvent(res, event)) {
      await once(res, 'drain', { signal });
    }
  }
  res.end();
}

/**
 * Writes one server-sent event.
 * @param res - The response to write to.
 * @param event - The event.
 * @returns False when the response buffer is full and the caller should wait for `drain`.
 */
function writeEvent(res: Response, event: SseEvent): boolean {
  const writable = res.write(formatSseEvent(event));
  res.flush();
  return writable;
}

/** The `usage` object of an Anthropic message or `message_delta` event. */
interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/**
 * Copies the token counts reported by an Anthropic message or stream event into `usage`.
 * Counts the source does not report are left as they were.
 * @param usage - The usage to update.
 * @param source - The message or stream event carrying a `usage` object.
 */
function recordAnthropicUsage(usage: Usage, source: unknown): void {
  const reported = (source as { usage?: AnthropicUsage } | undefined)?.usage;
  usage.inputTokens = reported?.input_tokens ?? usage.inputTokens;
  usage.outputTokens = reported?.output_tokens ?? usage.outputTokens;
  usage.cacheCreationInputTokens = reported?.cache_creation_input_tokens ?? usage.cacheCreationInputTokens;
  usage.cacheReadInputTokens = reported?.cache_read_input_tokens ?? usage.cacheReadInputTokens;
}

/** The `usage` object of an OpenAI chat completion or its final stream chunk. */
interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

/**
 * Copies the token counts reported by an OpenAI chat completion or stream chunk into `usage`.
 * Streams report usage only when the client asks for it with `stream_options.include_usage`.
 * @param usage - The usage to update.
 * @param data - The completion or stream chunk as JSON text.
 */
function recordOpenAiUsage(usage: Usage, data: string): void {
  let reported: OpenAiUsage | undefined;
  try {
    reported = (JSON.parse(data) as { usage?: OpenAiUsage } | undefined)?.usage;
  } catch {
    return; // The `[DONE]` sentinel, or a chunk that is not JSON
  }
  usage.inputTokens = reported?.prompt_tokens ?? usage.inputTokens;
  usage.outputTokens = reported?.completion_tokens ?? usage.outputTokens;
  usage.cacheReadInputTokens = reported?.prompt_tokens_details?.cached_tokens ?? usage.cacheReadInputTokens;
}

function errorBody(format: AiFormat, status: number, message: string): Record<string, unknown> {
  if (format === 'anthropic') {
    return { type: 'error', error: { type: anthropicErrorType(status), message } };
  }
  return { error: { message, type: status < 500 ? 'invalid_request_error' : 'server_error', param: null, code: null } };
}

function sendError(res: Response, format: AiFormat, status: number, message: string): void {
  res.status(status).json(errorBody(format, status, message));
}

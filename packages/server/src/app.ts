// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import {
  badRequest,
  contentTooLarge,
  ContentType,
  parseLogLevel,
  unsupportedMediaType,
  warnIfNewerVersionAvailable,
} from '@medplum/core';
import type { OperationOutcome } from '@medplum/fhirtypes';
import compression from 'compression';
import cors from 'cors';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { json, Router, text, urlencoded } from 'express';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adminRouter } from './admin/routes';
import { ANTHROPIC_GATEWAY_PATHS, apiKeyAsBearer, createAnthropicGatewayRouter } from './ai/anthropic/gateway';
import { asyncBatchHandler } from './async-batch';
import { authRouter } from './auth/routes';
import { cdsRouter } from './cds/routes';
import { getConfig } from './config/loader';
import type { ServerConfig } from './config/utils';
import { attachRequestContext, AuthenticatedRequestContext, closeRequestContext } from './context';
import { corsOptions } from './cors';
import { closeDatabase, initDatabase } from './database';
import { dicomRouter } from './dicom/routes';
import { emailRouter } from './email/routes';
import { binaryRouter } from './fhir/binary';
import { smartHealthLinkRouter } from './fhir/operations/smarthealthlinks';
import { closeAgentCallbackSubscriber } from './fhir/operations/utils/agentcallback';
import { sendOutcome } from './fhir/outcomes';
import { fhirRouter } from './fhir/routes';
import { loadStructureDefinitions } from './fhir/structure';
import { fhircastSTU2Router, fhircastSTU3Router } from './fhircast/routes';
import { initGeoIp } from './geoip';
import { cleanupReservedDatabaseConnections, healthcheckHandler } from './healthcheck';
import { cleanupHeartbeat, initHeartbeat } from './heartbeat';
import { hl7BodyParser } from './hl7/parser';
import { keyValueRouter } from './keyvalue/routes';
import { drainStdout, getLogger, globalLogger } from './logger';
import { mcpRouter } from './mcp/routes';
import { maybeAutoRunPendingPostDeployMigrationOnAllShards } from './migrations/migration-utils';
import { initKeys } from './oauth/keys';
import { authenticateRequest } from './oauth/middleware';
import { oauthRouter } from './oauth/routes';
import { openApiHandler } from './openapi';
import { cleanupOtelHeartbeat, initOtelHeartbeat } from './otel/otel';
import { closeRateLimiter, rateLimitHandler } from './ratelimit';
import { closeRedis, initRedis } from './redis';
import { getResponseRequestContext, setRawBody } from './response-locals';
import { scimRouter } from './scim/routes';
import { seedDatabase } from './seed';
import { initServerRegistryHeartbeatListener } from './server-registry';
import { initBinaryStorage } from './storage/loader';
import { storageRouter } from './storage/routes';
import { webhookRouter } from './webhook/routes';
import { wellKnownRouter } from './wellknown';
import { closeWorkers, initWorkers, runWorkers } from './workers';
import { closeWebSockets, initWebSockets } from './ws/routes';

let server: http.Server | undefined = undefined;

export const JSON_TYPE = [ContentType.JSON, 'application/*+json'];

// Routes that can invoke a Bot, under each mount point.
// FHIR operation paths cover both Bot $execute and Bot-backed custom operations.
const BOT_EXECUTION_PATHS = ['', '/api', '/projects/:projectId', '/api/projects/:projectId'].flatMap((prefix) => [
  prefix + '/webhook/:id',
  prefix + '/fhir/R4{/*splat}/$:operation',
  prefix + '/fhir/R4{/*splat}/%24:operation',
]);

/**
 * Sets standard headers for all requests.
 * @param _req - The request.
 * @param res - The response.
 * @param next - The next handler.
 */
function standardHeaders(_req: Request, res: Response, next: NextFunction): void {
  // Disables all caching
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');

  if (getConfig().baseUrl.startsWith('https://')) {
    // Only connect to this site and subdomains via HTTPS for the next two years
    // and also include in the preload list
    res.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }

  // Set Content Security Policy
  // As an API server, block everything
  // See: https://stackoverflow.com/a/45631261/2051724
  res.set(
    'Content-Security-Policy',
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';"
  );

  // Disable browser features
  res.set(
    'Permissions-Policy',
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()'
  );

  // Never send the Referer header
  res.set('Referrer-Policy', 'no-referrer');

  // Prevent browsers from incorrectly detecting non-scripts as scripts
  res.set('X-Content-Type-Options', 'nosniff');

  // Disallow attempts to iframe site
  res.set('X-Frame-Options', 'DENY');

  // Block pages from loading when they detect reflected XSS attacks
  res.set('X-XSS-Protection', '1; mode=block');
  next();
}

/**
 * Global error handler.
 * See: https://expressjs.com/en/guide/error-handling.html
 * @param err - Unhandled error.
 * @param req - The request.
 * @param res - The response.
 * @param next - The next handler.
 */
function errorHandler(err: any, req: Request, res: Response, next: NextFunction): void {
  closeRequestContext();
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err.outcome) {
    sendOutcome(res, err.outcome as OperationOutcome);
    return;
  }
  if (err.resourceType === 'OperationOutcome') {
    sendOutcome(res, err as OperationOutcome);
    return;
  }
  if (err.type === 'request.aborted') {
    return;
  }
  if (err.code === 'ECONNRESET' && err.message?.includes('aborted')) {
    // this could be handled/suppressed in an http server 'error' event handler
    // Error: aborted
    //   at abortIncoming (node:_http_server:848:17)
    //   at socketOnClose (node:_http_server:842:3)
    //   at Socket.emit (node:events:521:24)
    //   at TCP.<anonymous> (node:net:350:12)
    return;
  }
  if (err.type === 'entity.parse.failed') {
    sendOutcome(res, badRequest('Content could not be parsed'));
    return;
  }
  if (err.type === 'entity.too.large' || err.type === 'parameters.too.many') {
    sendOutcome(res, contentTooLarge('Request body too large'));
    return;
  }
  if (err.type === 'stream.not.readable') {
    // This is a common error when the client disconnects
    // See: https://expressjs.com/en/resources/middleware/body-parser.html
    // It is commonly associated with an AWS ALB disconnect status code 460
    // See: https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-troubleshooting.html#http-460-issues
    getLogger().warn('Stream not readable', err);
    sendOutcome(res, badRequest('Stream not readable'));
    return;
  }
  if (err.name === 'UnsupportedMediaTypeError') {
    sendOutcome(res, unsupportedMediaType);
    return;
  }
  if (err instanceof URIError && 'status' in err && err.status === 400) {
    // the router package sets err.status to 400 when decodeURIComponent throws a URIError
    sendOutcome(res, badRequest(err.message));
    return;
  }
  if (err.expose && err.status === 400) {
    // http-errors marks client errors as safe to expose, e.g. body-parser decompression failures
    sendOutcome(res, badRequest(err.message));
    return;
  }
  getLogger().error('Unhandled error', err);
  res.status(500).json({ msg: 'Internal Server Error' });
}

export async function initApp(app: Express, config: ServerConfig): Promise<http.Server> {
  if (process.env.NODE_ENV !== 'test') {
    await warnIfNewerVersionAvailable('server', { base: config.baseUrl });
  }

  if (config.logLevel) {
    globalLogger.level = parseLogLevel(config.logLevel);
  }

  await initAppServices(config);
  server = http.createServer(app);
  server.on('connect', (req, socket) => {
    socket.write('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.end();
  });
  initWebSockets(server);

  app.set('etag', false);
  app.set('trust proxy', 1);
  app.set('x-powered-by', false);
  app.use(standardHeaders);
  app.use(cors(corsOptions));
  app.use(compression());

  if (config.logRequests) {
    app.use(loggingMiddleware);
  }
  if (config.aiGatewayEnabled) {
    app.use(ANTHROPIC_GATEWAY_PATHS, apiKeyAsBearer);
  }
  app.use(attachRequestContext);

  app.use(rateLimitHandler(config));
  app.use(
    ['/dicomweb', '/api/dicomweb', '/projects/:projectId/dicomweb', '/api/projects/:projectId/dicomweb'],
    dicomRouter
  );
  app.use(
    [
      '/fhir/R4/Binary',
      '/api/fhir/R4/Binary',
      '/projects/:projectId/fhir/R4/Binary',
      '/api/projects/:projectId/fhir/R4/Binary',
    ],
    binaryRouter
  );
  // Presigned uploads stream the raw body, so like binaryRouter this must precede the body parsers
  app.use(
    ['/storage', '/api/storage', '/projects/:projectId/storage', '/api/projects/:projectId/storage'],
    storageRouter
  );
  // The AI gateway parses its own bodies, which are often larger than maxJsonSize
  if (config.aiGatewayEnabled) {
    app.use(ANTHROPIC_GATEWAY_PATHS, createAnthropicGatewayRouter(config.awsRegion));
  }

  // Handle async batch by enqueueing job
  app.post(
    ['/fhir/R4', '/api/fhir/R4', '/projects/:projectId/fhir/R4', '/api/projects/:projectId/fhir/R4'],
    authenticateRequest,
    asyncBatchHandler(config)
  );

  // Keep the unparsed JSON, which a Bot with Bot.rawBody set gets as its input
  app.use(
    BOT_EXECUTION_PATHS,
    json({
      type: JSON_TYPE,
      limit: config.maxJsonSize,
      verify: (_req, res, buf) => {
        setRawBody(res as Response, buf);
      },
    })
  );

  app.use(urlencoded({ extended: false }));
  app.use(text({ type: [ContentType.TEXT, ContentType.HL7_V2] }));
  app.use(json({ type: JSON_TYPE, limit: config.maxJsonSize }));
  app.use(
    hl7BodyParser({
      type: [ContentType.HL7_V2],
    })
  );
  app.use(defaultBodyParser());

  const apiRouter = Router();
  apiRouter.get('/', (_req, res) => res.sendStatus(200));
  apiRouter.get('/robots.txt', (_req, res) => res.type(ContentType.TEXT).send('User-agent: *\nDisallow: /'));
  apiRouter.get('/healthcheck', healthcheckHandler);
  apiRouter.get('/openapi.json', openApiHandler);
  apiRouter.use('/.well-known/', wellKnownRouter);
  apiRouter.use('/admin/', adminRouter);
  apiRouter.use('/auth/', authRouter);
  apiRouter.use('/cds-services/', cdsRouter);
  apiRouter.use('/email/v1/', emailRouter);
  apiRouter.use('/fhir/R4/', fhirRouter);
  apiRouter.use('/fhircast/STU2/', fhircastSTU2Router);
  apiRouter.use('/fhircast/STU3/', fhircastSTU3Router);
  // Some subscribers (e.g. the OHIF DICOM viewer) hardcode `hub.url` to `/api/hub`.
  // Alias it to the latest FHIRcast version we support.
  apiRouter.use('/hub/', fhircastSTU3Router);
  apiRouter.use('/keyvalue/v1/', keyValueRouter);
  apiRouter.use('/oauth2/', oauthRouter);
  apiRouter.use('/scim/v2/', scimRouter);
  apiRouter.use('/shl/', smartHealthLinkRouter);
  apiRouter.use('/webhook/', webhookRouter);

  if (config.mcpEnabled) {
    apiRouter.use('/mcp', mcpRouter);
  }

  app.use('/api/projects/:projectId/', apiRouter);
  app.use('/projects/:projectId/', apiRouter);
  app.use('/api/', apiRouter);
  app.use('/', apiRouter);
  app.use(errorHandler);
  return server;
}

export async function initAppServices(config: ServerConfig): Promise<void> {
  loadStructureDefinitions(config);
  initRedis(config);
  await initDatabase(config);
  await initWorkers(config);
  await seedDatabase(config);
  await initKeys(config);
  initBinaryStorage(config.binaryStorage);
  await initGeoIp(config);
  runWorkers();
  initHeartbeat(config);
  initOtelHeartbeat();
  initServerRegistryHeartbeatListener();
  await maybeAutoRunPendingPostDeployMigrationOnAllShards();
}

export async function shutdownApp(): Promise<void> {
  cleanupOtelHeartbeat();
  cleanupHeartbeat();
  cleanupReservedDatabaseConnections();
  await closeWebSockets();
  if (server) {
    await new Promise((resolve) => {
      (server as http.Server).close(resolve);
    });
    server = undefined;
  }

  await closeWorkers();
  await closeDatabase();
  closeAgentCallbackSubscriber();
  await closeRedis();
  closeRateLimiter();

  // If binary storage is a temporary directory, delete it
  const binaryStorage = getConfig().binaryStorage;
  if (binaryStorage?.startsWith('file:' + join(tmpdir(), 'medplum-temp-storage'))) {
    rmSync(binaryStorage.replace('file:', ''), { recursive: true, force: true });
  }

  await drainStdout();
}

const loggingMiddleware = (req: Request, res: Response, next: NextFunction): void => {
  const start = new Date();

  res.on('close', () => {
    const ctx = getResponseRequestContext(res);
    const duration = Date.now() - start.valueOf();
    // Not getLogger(): on client disconnect, 'close' fires outside the request's async context
    (ctx?.logger ?? globalLogger).info('Request served', {
      durationMs: duration,
      ip: req.ip,
      method: req.method,
      path: req.originalUrl,
      receivedAt: start,
      // If the response did not emit the 'finish' event, the client timed out and disconnected before it could be sent
      status: res.writableFinished ? res.statusCode : 408,
      ua: req.get('User-Agent'),
      mode: ctx instanceof AuthenticatedRequestContext ? ctx.repo.mode : undefined,
      fhirQuota: ctx?.fhirRateLimiter?.unitsConsumed,
    });
  });

  next();
};

export async function runMiddleware(
  req: Request,
  res: Response,
  handler: (req: Request, res: Response, next: (err?: any) => void) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    handler(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Returns an Express middleware handler for ensuring req.body is not undefined. For backwards
 * compatibility with Express v4. See ${@link https://github.com/expressjs/body-parser/commit/6cbc279dc875ba1801e9ee5849f3f64e5b42f6e1}
 * @returns Express middleware request handler.
 */
function defaultBodyParser(): RequestHandler {
  return function defaultParser(req: Request, _res: Response, next: NextFunction) {
    req.body ??= {};
    next();
  };
}

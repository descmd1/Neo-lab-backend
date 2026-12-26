import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { IncomingMessage } from 'node:http';
import { LogController } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import type { Logger } from 'pino';
import { AppModule } from './app.module.js';
import type { PushPort } from './modules/alerts/push/push.port.js';
import { systemClock, type Clock } from './platform/clock.js';
import type { AppConfig } from './platform/config/config.js';
import { AllExceptionsFilter } from './platform/http/all-exceptions.filter.js';
import { REQUEST_ID_HEADER, resolveRequestId } from './platform/http/request-id.js';
import { mountApiDocs } from './platform/http/openapi.js';
import { trustProxyOption } from './platform/http/trust-proxy.js';
import { createValidationPipe } from './platform/http/validation.js';
import { createRootLogger, NestPinoLogger } from './platform/logging/logger.js';
import { requestContext } from './platform/logging/request-context.js';
import { MAX_DISCARD_BODY_BYTES } from './modules/tenancy/device-record.schema.js';

/** Paths that hold nothing private and are not forced to no-store: health probes and the public API documentation. */
export function isPublicUncachedPath(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  return (
    path === '/health' ||
    path === '/ready' ||
    path === '/openapi.json' ||
    path === '/docs' ||
    path.startsWith('/docs/')
  );
}

export interface CreateAppOptions {
  /** inject a logger (tests capture output); defaults to a pino logger at config.logLevel */
  logger?: Logger;
  /** inject a clock (tests move time to exercise expiry); defaults to the system clock */
  clock?: Clock;
  /** inject a web push provider (tests); defaults to none configured */
  push?: PushPort;
}

/** Builds the fully configured, initialised (not listening) application. */
export async function createApp(
  config: AppConfig,
  options: CreateAppOptions = {},
): Promise<NestFastifyApplication> {
  const logger = options.logger ?? createRootLogger(config.logLevel);

  const adapter = new FastifyAdapter({
    loggerInstance: logger,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (req: IncomingMessage) => resolveRequestId(req.headers[REQUEST_ID_HEADER]),
    bodyLimit: config.bodyLimitBytes,
    trustProxy: trustProxyOption(config.trustProxy),
  });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(config, options.clock ?? systemClock, options.push),
    adapter,
    {
      bufferLogs: true,
    },
  );
  app.useLogger(new NestPinoLogger(logger));
  app.enableShutdownHooks();

  await app.register(helmet, { contentSecurityPolicy: config.apiDocsEnabled ? false : undefined });
  await app.register(cors, {
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    exposedHeaders: [REQUEST_ID_HEADER],
  });

  const fastify = adapter.getInstance();
  // the record of discarded changes is small by design (D-079): refuse a large one before reading it
  fastify.addHook('onRoute', (route) => {
    if (route.url === '/audit/device-records') route.bodyLimit = MAX_DISCARD_BODY_BYTES;
  });
  // product photos arrive as the raw image; their own size limit (MEDIA_MAX_BYTES) applies
  fastify.addContentTypeParser(
    ['image/jpeg', 'image/png', 'image/webp'],
    { parseAs: 'buffer', bodyLimit: config.media.maxBytes },
    (_req, body, done) => {
      done(null, body);
    },
  );
  fastify.addHook('onRequest', (req, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, req.id);
    // every log line written while this request is in flight carries its correlation id
    requestContext.run({ requestId: req.id }, done);
  });
  // Responses are never stored by a browser or a shared cache unless a route says otherwise (D-076). The API returns
  // tokens, one-time codes, personal data and one business's stock and money, and that includes error responses
  // produced before a handler runs (a 401 from the guard, a 429). A route that sets its own Cache-Control keeps it
  // (the private product photo, the CSV export, the operator interceptor). The health probes and the API documentation
  // carry no business or personal data and are left as they were.
  fastify.addHook('onSend', (req, reply, payload, done) => {
    if (!reply.hasHeader('cache-control') && !isPublicUncachedPath(req.url)) {
      void reply.header('Cache-Control', 'no-store');
    }
    done(null, payload);
  });
  fastify.addHook('onResponse', (req, reply, done) => {
    req.log.info(
      {
        method: req.method,
        // path only: query strings can carry sensitive values
        path: req.url.split('?')[0],
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
    done();
  });

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalPipes(createValidationPipe());

  if (config.apiDocsEnabled) mountApiDocs(app);

  await app.init();
  await fastify.ready();
  return app;
}

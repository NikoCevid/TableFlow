import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { AppModule, type AppDependencies } from './app.module.ts';
import { API_PREFIX, apiPath } from './common/http/api-paths.ts';
import { corsMiddleware } from './common/http/cors.middleware.ts';
import { jsonBodyMiddleware } from './common/http/json-body.middleware.ts';
import { requestIdMiddleware } from './common/http/request-id.middleware.ts';
import { requestMetaMiddleware } from './common/http/request-meta.middleware.ts';
import { listRoutes } from './common/security/route-catalog.ts';
import { LOGGER, METRICS } from './common/tokens.ts';
import type { ApiMetrics } from './infra/metrics/metrics.ts';
import type { AppLogger } from './infra/logging/logger.ts';
import { requestLoggerMiddleware } from './infra/logging/request-logger.middleware.ts';
import { RealtimeService } from './modules/realtime/realtime.service.ts';
import { OPENAPI_UI_PATH, mountOpenApi } from './openapi/document.ts';

export { API_PREFIX };

/** The routes that answer `If-None-Match` with 304. */
const CONDITIONAL_GET_PATHS: ReadonlySet<string> = new Set([apiPath('/guest/menu')]);

/**
 * Builds the fully configured application. `main.ts` and the tests both use
 * this function, so tests exercise exactly the production middleware, guards,
 * filters and headers.
 */
/** HTTP server timeouts (milliseconds); see createApp. */
export const HTTP_TIMEOUTS = {
  headersMs: 20_000,
  requestMs: 300_000,
  keepAliveMs: 65_000,
} as const;

export async function createApp(deps: AppDependencies): Promise<INestApplication> {
  const { env } = deps;
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(deps), {
    logger: false, // application logs go through pino only
    bodyParser: false, // replaced by jsonBodyMiddleware (JSON only, enveloped errors)
  });
  const logger = app.get<AppLogger>(LOGGER);
  const metrics = app.get<ApiMetrics>(METRICS);

  app.disable('x-powered-by');
  // Client IP behind reverse proxies. MUST equal the real number of proxies:
  // too high lets a client forge X-Forwarded-For and dodge rate limits.
  app.set('trust proxy', env.trustProxyHops === 0 ? false : env.trustProxyHops);

  // Order matters: the request id first (every later error body carries it),
  // CORS before anything that can answer, the body parser after the headers.
  app.use(requestIdMiddleware);
  app.use(requestLoggerMiddleware(logger, metrics));
  app.use(requestMetaMiddleware(env));
  app.use(corsMiddleware(env));

  // The API serves JSON only: nothing may be framed, embedded or executed.
  const strictHeaders = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: 'same-site' },
    xFrameOptions: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    // HSTS only where HTTPS is guaranteed (staging and production).
    strictTransportSecurity: env.secureCookies
      ? { maxAge: 31_536_000, includeSubDomains: true }
      : false,
  });
  // Swagger UI (never mounted in production) needs inline scripts and styles.
  const docsHeaders = helmet({ contentSecurityPolicy: false, strictTransportSecurity: false });
  app.use((req: Request, res: Response, next: NextFunction) => {
    (req.path.startsWith(OPENAPI_UI_PATH) ? docsHeaders : strictHeaders)(req, res, next);
  });
  // Responses carry session and tenant data: never cache them.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // ETags are set by the routes that mean one (a version for If-Match, the
  // menu's content tag); nothing is tagged automatically. And a conditional GET
  // is honoured only where a route supports it: elsewhere the ETag is a version
  // for optimistic concurrency, not a promise that the answer is unchanged
  // (Express would otherwise answer 304 on its own whenever the two match).
  app.set('etag', false);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (!CONDITIONAL_GET_PATHS.has(req.path)) delete req.headers['if-none-match'];
    next();
  });

  app.use(jsonBodyMiddleware());
  app.use(cookieParser());

  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();

  if (env.appEnv !== 'production') mountOpenApi(app);

  await app.init();

  // Slow clients must not hold connections forever (slowloris): headers within
  // HTTP_TIMEOUTS.headersMs (the real protection), a whole request within
  // requestMs: generous, so that a 10 MB image sent through the API over a weak
  // mobile connection (about 270 kbit/s) still arrives. Idle keep-alive connections are kept a little
  // longer than a load balancer's usual idle timeout (60 s), so the balancer,
  // not the API, closes them.
  const server = app.getHttpServer();
  server.headersTimeout = HTTP_TIMEOUTS.headersMs;
  server.requestTimeout = HTTP_TIMEOUTS.requestMs;
  server.keepAliveTimeout = HTTP_TIMEOUTS.keepAliveMs;

  // Realtime (Socket.IO) shares the HTTP server, under REALTIME.path.
  app.get(RealtimeService).attach(app.getHttpServer());

  // Deny by default is enforced per request; this makes a missing policy loud at start-up too.
  for (const route of listRoutes(app)) {
    if (route.policy === undefined) {
      logger.error(
        { route: `${route.method} ${route.path}`, handler: `${route.controller}.${route.handler}` },
        'route has no access policy and will answer 403',
      );
    }
  }
  return app;
}

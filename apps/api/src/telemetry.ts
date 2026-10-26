/**
 * OpenTelemetry tracing of the API (phase 13, A-174), vendor-neutral: spans
 * go over OTLP/HTTP to any collector (an EU backend of the operator's choice).
 *
 * Loaded BEFORE the application (`node --import ./dist/telemetry.mjs ...`), so
 * the instrumentations can wrap express, pg, ioredis and node:http as they are
 * imported. Without OTEL_EXPORTER_OTLP_ENDPOINT it does nothing at all.
 *
 * Privacy (GDPR, EXTERNAL VALIDATION REQUIRED for the backend's DPA):
 *  - HTTP spans carry the method, the route pattern and the status; no
 *    headers (no cookies), no query string, no body, no client address.
 *  - SQL spans carry the statement text with placeholders, never the values.
 *  - Redis spans carry the command name only (keys are hashes anyway).
 */
import { register } from 'node:module';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';

/** Attributes an HTTP span must never carry (see above). */
export const SCRUBBED_HTTP_ATTRIBUTES = [
  'http.url',
  'url.full',
  'url.query',
  'http.target',
  'url.path',
  'http.client_ip',
  'client.address',
  'net.peer.ip',
  'network.peer.address',
  'net.sock.peer.addr',
  'http.user_agent',
  'user_agent.original',
] as const;

/** Removes the attributes above from every span before it is exported. */
export const scrubbing: SpanProcessor = {
  onStart: () => undefined,
  onEnd: (span: ReadableSpan) => {
    const attributes = span.attributes as Record<string, unknown>;
    for (const attribute of SCRUBBED_HTTP_ATTRIBUTES) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- a fixed list of names
      delete attributes[attribute];
    }
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

export function startTelemetry(env: Readonly<Record<string, string | undefined>>): boolean {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint === undefined || endpoint === '') return false;
  if (!endpoint.startsWith('https://') && env.APP_ENV !== 'development' && env.APP_ENV !== 'test') {
    // Traces describe traffic: never in clear text outside development.
    process.stderr.write('telemetry: OTEL_EXPORTER_OTLP_ENDPOINT must be https; tracing is off\n');
    return false;
  }

  // ESM: wrap the modules the instrumentations need as they are imported.
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, {
    data: { include: ['express', 'pg', 'ioredis', 'http', 'node:http', 'https', 'node:https'] },
  });

  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': env.OTEL_SERVICE_NAME ?? 'tableflow-api',
      'deployment.environment.name': env.APP_ENV ?? 'development',
    }),
    // Scrubbing first: the batch processor exports the same (scrubbed) span later.
    spanProcessors: [scrubbing, new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);

  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({
        // Health checks and scrapes are noise.
        ignoreIncomingRequestHook: (request) =>
          request.url === '/api/v1/health' || request.url === '/api/v1/ready',
      }),
      new ExpressInstrumentation(),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation({ dbStatementSerializer: (command) => command }),
    ],
  });

  const stop = () => {
    void provider.shutdown();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return true;
}

startTelemetry(process.env);

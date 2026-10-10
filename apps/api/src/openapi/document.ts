import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { SESSION_COOKIE_NAME } from '@tableflow/shared';

export const OPENAPI_JSON_PATH = '/api/openapi.json';
export const OPENAPI_UI_PATH = '/api/docs';

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('TableFlow API')
    .setDescription(
      [
        'QR ordering for hospitality venues (Lite).',
        '',
        'An order is NOT a receipt and NOT a fiscal document.',
        '',
        'Errors always have the shape `{ "error": { "code", "message", "details", "request_id" } }`.',
        'Translate `code`; `message` is English text for developers.',
      ].join('\n'),
    )
    .setVersion('0.1.0')
    .addCookieAuth(SESSION_COOKIE_NAME)
    .build();
  return withPathParameters(SwaggerModule.createDocument(app, config));
}

type Operation = { parameters?: { name: string; in: string }[] } & Record<string, unknown>;

/**
 * Declares every `{name}` of a path as a required path parameter (all of them
 * are UUIDs in this API). Without decorator metadata Nest cannot infer them,
 * and a generated client needs them.
 */
function withPathParameters(document: OpenAPIObject): OpenAPIObject {
  for (const [path, item] of Object.entries(document.paths)) {
    const names = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map((match) => match[1] ?? '');
    if (names.length === 0) continue;
    for (const method of ['get', 'put', 'post', 'delete', 'patch'] as const) {
      const operation = (item as Record<string, Operation | undefined>)[method];
      if (operation === undefined) continue;
      const declared = new Set(
        (operation.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name),
      );
      const missing = names
        .filter((name) => !declared.has(name))
        .map((name) => ({
          name,
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }));
      operation.parameters = [...missing, ...(operation.parameters ?? [])];
    }
  }
  return document;
}

/** Serves the document and Swagger UI. Never called in production. */
export function mountOpenApi(app: INestApplication): OpenAPIObject {
  const document = buildOpenApiDocument(app);
  SwaggerModule.setup(OPENAPI_UI_PATH, app, document, { jsonDocumentUrl: OPENAPI_JSON_PATH });
  return document;
}

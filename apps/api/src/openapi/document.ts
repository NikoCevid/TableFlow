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
  return SwaggerModule.createDocument(app, config);
}

/** Serves the document and Swagger UI. Never called in production. */
export function mountOpenApi(app: INestApplication): OpenAPIObject {
  const document = buildOpenApiDocument(app);
  SwaggerModule.setup(OPENAPI_UI_PATH, app, document, { jsonDocumentUrl: OPENAPI_JSON_PATH });
  return document;
}

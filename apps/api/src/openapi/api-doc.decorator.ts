import { applyDecorators } from '@nestjs/common';
import {
  ApiBody,
  ApiCookieAuth,
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  type ApiResponseSchemaHost,
  ApiTags,
} from '@nestjs/swagger';
import { ERROR_HTTP_STATUS, type ErrorCode } from '@tableflow/types';
import { type ZodType, z } from 'zod';

export interface ApiDocOptions {
  readonly tag: string;
  readonly summary: string;
  /** Request body schema: the SAME Zod schema the ZodPipe validates with. */
  readonly body?: ZodType;
  /** Query parameters schema (a Zod object). */
  readonly query?: ZodType;
  /** Success status. Default 200. */
  readonly status?: number;
  /** Error codes this route can answer with, besides the universal ones. */
  readonly errors?: readonly ErrorCode[];
  /**
   * Success body schema (from @tableflow/validation's responses). Checked
   * against real responses by the contract test; the web app's client types
   * are generated from it.
   */
  readonly response?: ZodType;
  /** The route requires `If-Match: "<version>"` (optimistic concurrency). */
  readonly ifMatch?: boolean;
  /** The route requires an `Idempotency-Key` (UUID) header. */
  readonly idempotencyKey?: boolean;
}

type OpenApiSchema = Record<string, unknown>;

/**
 * OpenAPI 3.0 schema of a Zod schema, from Zod's own converter. Requests are
 * described by what the client sends (`input`), responses by what the server
 * returns (`output`); a part JSON Schema cannot express (a custom check)
 * becomes "any", the server still enforces it.
 */
export function toOpenApi(schema: ZodType, io: 'input' | 'output'): OpenApiSchema {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io,
    unrepresentable: 'any',
  }) as OpenApiSchema;
  return rest;
}

export const ERROR_ENVELOPE_SCHEMA: ApiResponseSchemaHost['schema'] = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'details', 'request_id'],
      properties: {
        code: {
          type: 'string',
          description: 'Stable machine-readable code. Translate this, not the message.',
        },
        message: { type: 'string', description: 'English text for developers and logs.' },
        details: { type: 'object', additionalProperties: true },
        request_id: { type: 'string' },
      },
    },
  },
};

/**
 * OpenAPI metadata for one route. Decorator metadata is not emitted in this
 * codebase, so nothing is inferred from TypeScript types: the request schema is
 * derived from the Zod schema that actually validates the request.
 */
export function ApiDoc(options: ApiDocOptions): MethodDecorator {
  const decorators: MethodDecorator[] = [
    ApiTags(options.tag),
    ApiOperation({ summary: options.summary }),
    ApiCookieAuth(),
  ];

  decorators.push(
    ApiResponse({
      status: options.status ?? 200,
      description: 'Success',
      ...(options.response === undefined ? {} : { schema: toOpenApi(options.response, 'output') }),
    }),
  );
  if (options.ifMatch === true) {
    decorators.push(
      ApiHeader({
        name: 'If-Match',
        required: true,
        description: 'The ETag (version) of the resource as last read, e.g. "3".',
      }),
    );
  }
  if (options.idempotencyKey === true) {
    decorators.push(
      ApiHeader({
        name: 'Idempotency-Key',
        required: true,
        description: 'A UUID per checkout, reused for retries of the same request.',
      }),
    );
  }
  if (options.body !== undefined) {
    decorators.push(ApiBody({ schema: toOpenApi(options.body, 'input') }));
  }
  if (options.query !== undefined) {
    const schema = toOpenApi(options.query, 'input') as {
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    for (const [name, property] of Object.entries(schema.properties ?? {})) {
      decorators.push(
        ApiQuery({ name, required: schema.required?.includes(name) ?? false, schema: property }),
      );
    }
  }

  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of options.errors ?? []) {
    const status = ERROR_HTTP_STATUS[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  for (const [status, codes] of byStatus) {
    decorators.push(
      ApiResponse({ status, description: codes.join(' | '), schema: ERROR_ENVELOPE_SCHEMA }),
    );
  }

  return applyDecorators(...decorators);
}

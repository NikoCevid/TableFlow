import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
} from '@nestjs/common';
import { sqlStateOf } from '@tableflow/database';
import type { ErrorReporter } from '@tableflow/shared/error-reporting';
import type { ApiErrorBody, ErrorCode } from '@tableflow/types';
import type { Request, Response } from 'express';
import { ZodError } from 'zod';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { requestState } from '../http/request-context.ts';
import { ERROR_REPORTER, LOGGER } from '../tokens.ts';
import { AppError, defaultMessage } from './app-error.ts';

/** Framework HTTP errors (unknown route, malformed JSON, payload too large) mapped to catalogue codes. */
const HTTP_STATUS_TO_CODE: Readonly<Record<number, ErrorCode>> = {
  400: 'VALIDATION_FAILED',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'VALIDATION_FAILED',
  415: 'VALIDATION_FAILED',
  422: 'VALIDATION_FAILED',
  429: 'RATE_LIMITED',
};

/**
 * Conditions that say "busy, try again", not "broken": a deadlock that the
 * database resolved by aborting us, a lock we waited for too long, a
 * serialisation conflict, a statement or transaction that timed out.
 */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '55P03', '40001', '57014']);
/** Prisma: transaction timed out or already closed (P2028), write conflict or deadlock (P2034). */
const TRANSIENT_PRISMA_CODES: ReadonlySet<string> = new Set(['P2028', 'P2034']);

export function isTransientDatabaseError(error: unknown): boolean {
  const state = sqlStateOf(error);
  if (state !== undefined && TRANSIENT_SQLSTATES.has(state)) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_PRISMA_CODES.has(code);
}

interface Resolved {
  readonly status: number;
  readonly code: ErrorCode;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Turns EVERY error into the standard envelope:
 *
 *   { "error": { "code", "message", "details", "request_id" } }
 *
 * Never a stack trace, never an internal message, never an input value.
 * Anything that is not an AppError, a framework HTTP error or a Zod error is
 * logged with full detail and answered as a bare INTERNAL_ERROR.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(ERROR_REPORTER) private readonly errors: ErrorReporter,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const requestId = requestState(req).requestId;

    const resolved = this.resolve(exception, requestId, req);
    const body: ApiErrorBody = {
      error: {
        code: resolved.code,
        message: resolved.message,
        details: resolved.details,
        request_id: requestId,
      },
    };

    if (res.headersSent) return;
    for (const [name, value] of Object.entries(resolved.headers)) res.setHeader(name, value);
    res.status(resolved.status).json(body);
  }

  private resolve(exception: unknown, requestId: string, req: Request): Resolved {
    if (exception instanceof AppError) {
      return {
        status: exception.status,
        code: exception.code,
        message: exception.message,
        details: exception.details,
        headers: exception.headers,
      };
    }

    if (exception instanceof ZodError) {
      return {
        status: 422,
        code: 'VALIDATION_FAILED',
        message: defaultMessage('VALIDATION_FAILED'),
        // Paths and stable message keys only. Zod's own messages can quote the
        // received value, so only the keys authored in @tableflow/validation
        // (snake_case) are passed through.
        details: {
          issues: exception.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: /^[a-z][a-z0-9_]*$/.test(issue.message) ? issue.message : 'invalid',
          })),
        },
        headers: {},
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = HTTP_STATUS_TO_CODE[status];
      if (code !== undefined) {
        return { status, code, message: defaultMessage(code), details: {}, headers: {} };
      }
      if (status < 500) {
        return {
          status,
          code: 'VALIDATION_FAILED',
          message: defaultMessage('VALIDATION_FAILED'),
          details: {},
          headers: {},
        };
      }
    }

    if (isTransientDatabaseError(exception)) {
      // Nothing was committed. The client may simply repeat the request (an
      // order with the same Idempotency-Key cannot be placed twice).
      this.logger.warn({ request_id: requestId, err: exception }, 'transient database condition');
      return {
        status: 409,
        code: 'CONFLICT',
        message: defaultMessage('CONFLICT'),
        details: { reason: 'busy_try_again' },
        headers: { 'Retry-After': '1' },
      };
    }

    // Unexpected: full detail goes to the log (redaction applies), nothing to the client.
    this.logger.error({ request_id: requestId, err: exception }, 'unhandled error');
    const route = req.route as { path?: unknown } | undefined;
    this.errors.report(exception, {
      kind: 'unhandled_error',
      requestId,
      route: typeof route?.path === 'string' ? `${req.baseUrl}${route.path}` : '(unmatched)',
    });
    return {
      status: 500,
      code: 'INTERNAL_ERROR',
      message: defaultMessage('INTERNAL_ERROR'),
      details: {},
      headers: {},
    };
  }
}

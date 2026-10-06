import type { ApiErrorBody } from '@tableflow/types';
import express, { type NextFunction, type Request, type Response } from 'express';
import { defaultMessage } from '../errors/app-error.ts';
import { requestState } from './request-context.ts';

export const JSON_BODY_LIMIT = '100kb';

/**
 * Parses JSON bodies and nothing else: no urlencoded forms, no text, no
 * multipart. A cross-site HTML form therefore cannot produce a body the API
 * understands.
 *
 * A parser failure (malformed JSON, body too large, bad charset) never reaches
 * a controller; it is answered here with the standard error envelope and the
 * parser's own status (400, 413, 415), without any parser message.
 */
export function jsonBodyMiddleware() {
  const parse = express.json({ limit: JSON_BODY_LIMIT, strict: true, type: 'application/json' });
  return (req: Request, res: Response, next: NextFunction): void => {
    parse(req, res, (error?: unknown) => {
      if (error === undefined || error === null) {
        next();
        return;
      }
      const candidate = (error as { status?: unknown }).status;
      const status =
        typeof candidate === 'number' && candidate >= 400 && candidate < 500 ? candidate : 400;
      const body: ApiErrorBody = {
        error: {
          code: 'VALIDATION_FAILED',
          message: defaultMessage('VALIDATION_FAILED'),
          details: { reason: status === 413 ? 'body_too_large' : 'malformed_body' },
          request_id: requestState(req).requestId,
        },
      };
      res.status(status).json(body);
    });
  };
}

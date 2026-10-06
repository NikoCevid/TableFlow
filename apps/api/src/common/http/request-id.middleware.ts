import { uuidv7 } from '@tableflow/shared';
import type { NextFunction, Request, Response } from 'express';
import { requestState } from './request-context.ts';

export const REQUEST_ID_HEADER = 'x-request-id';

/** An inbound id is accepted only if it is short and harmless; it ends up in logs and headers. */
const ACCEPTABLE_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Gives every request a correlation id: a valid inbound `x-request-id` is kept,
 * otherwise one is generated. It is echoed in the response header and in every
 * error body.
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.headers[REQUEST_ID_HEADER];
  const requestId =
    typeof inbound === 'string' && ACCEPTABLE_REQUEST_ID.test(inbound) ? inbound : uuidv7();
  requestState(req).requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  next();
}

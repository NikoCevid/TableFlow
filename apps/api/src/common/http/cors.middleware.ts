import type { Env } from '@tableflow/config';
import { QR_EXPORT_OMITTED_HEADER } from '@tableflow/shared';
import type { NextFunction, Request, Response } from 'express';

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE';
const ALLOWED_HEADERS = 'content-type, idempotency-key, if-match, if-none-match, x-request-id';
const EXPOSED_HEADERS = `x-request-id, etag, retry-after, idempotent-replayed, ${QR_EXPORT_OMITTED_HEADER}`;

/**
 * CORS for exactly ONE origin (WEB_ORIGIN), with credentials.
 *
 * Written out instead of configured, so that it runs before the body parser
 * (error responses must be readable by the web app too) and so that the rule is
 * visible: the allowed origin is compared for equality, never reflected, never
 * a wildcard, never a pattern. Any other origin simply gets no CORS headers and
 * the browser blocks the response.
 */
export function corsMiddleware(env: Env) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.vary('Origin');
    const allowed = req.headers.origin === env.webOrigin;
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', env.webOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    }

    const isPreflight =
      req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined;
    if (!isPreflight) {
      next();
      return;
    }
    if (allowed) {
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.status(204).end();
  };
}

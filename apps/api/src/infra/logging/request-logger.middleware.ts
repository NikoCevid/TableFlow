import type { NextFunction, Request, Response } from 'express';
import { requestState } from '../../common/http/request-context.ts';
import type { ApiMetrics } from '../metrics/metrics.ts';
import type { AppLogger } from './logger.ts';

/**
 * One structured line per request: method, ROUTE PATTERN, status, duration,
 * user and venue. Deliberately not the raw URL (it may carry a token), no
 * query string, no headers, no body.
 */
export function requestLoggerMiddleware(logger: AppLogger, metrics?: ApiMetrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const state = requestState(req);
      const route = req.route as { path?: unknown } | undefined;
      const pattern =
        typeof route?.path === 'string' ? `${req.baseUrl}${route.path}` : '(unmatched)';
      const seconds = Number(process.hrtime.bigint() - startedAt) / 1e9;
      metrics?.httpDuration.observe(
        { method: req.method, route: pattern, status: String(res.statusCode) },
        seconds,
      );
      const entry = {
        request_id: state.requestId,
        method: req.method,
        route: pattern,
        status: res.statusCode,
        duration_ms: Number((process.hrtime.bigint() - startedAt) / 1_000_000n),
        user_id: state.session?.userId ?? null,
        venue_id: state.principal?.venueId ?? null,
      };
      if (res.statusCode >= 500) logger.error(entry, 'request failed');
      else logger.info(entry, 'request');
    });
    next();
  };
}

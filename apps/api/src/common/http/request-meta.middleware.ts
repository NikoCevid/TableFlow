import type { Env } from '@tableflow/config';
import type { NextFunction, Request, Response } from 'express';
import { clientAddressKey } from '../security/client-address.ts';
import { hashIp } from '../security/tokens.ts';
import { requestState } from './request-context.ts';

/**
 * Captures what audit rows and session records need about the request. The IP
 * is hashed here, immediately, and the raw value goes no further.
 *
 * `req.ip` honours TRUST_PROXY_HOPS: with the wrong value a client can forge
 * X-Forwarded-For and evade per-IP rate limits.
 *
 * An IPv6 address is reduced to its /64 before hashing (clientAddressKey), so
 * that one subscriber cannot present a new "IP" for every request.
 */
export function requestMetaMiddleware(env: Env) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const state = requestState(req);
    const userAgent = req.headers['user-agent'];
    state.meta = {
      requestId: state.requestId,
      ipHash: hashIp(clientAddressKey(req.ip), env.ipHashSecret),
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 512) : null,
    };
    next();
  };
}

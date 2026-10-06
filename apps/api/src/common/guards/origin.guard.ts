import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Env } from '@tableflow/config';
import type { Request } from 'express';
import { AppError } from '../errors/app-error.ts';
import { SKIP_ORIGIN_CHECK_KEY } from '../security/policies.ts';
import { ENV } from '../tokens.ts';

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF defence for cookie-authenticated requests (first guard in the chain).
 *
 * For POST / PUT / PATCH / DELETE:
 *  - if `Origin` is present it must equal WEB_ORIGIN exactly;
 *  - if it is absent, the request is refused when the browser says it is
 *    cross-site (`Sec-Fetch-Site: cross-site`).
 *
 * Together with SameSite=Lax cookies and a CORS policy limited to WEB_ORIGIN.
 * Non-browser clients send neither header and are not affected; they also
 * cannot ride a victim's cookies.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ENV) private readonly env: Env,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (!STATE_CHANGING.has(req.method)) return true;
    if (
      this.reflector.getAllAndOverride<boolean>(SKIP_ORIGIN_CHECK_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      if (origin !== this.env.webOrigin) throw new AppError('ORIGIN_REJECTED');
      return true;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new AppError('ORIGIN_REJECTED');
    return true;
  }
}

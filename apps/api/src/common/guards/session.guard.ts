import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { SESSION_COOKIE_NAME } from '@tableflow/shared';
import type { Request } from 'express';
import { SessionService } from '../../modules/auth/session.service.ts';
import { requestState } from '../http/request-context.ts';

/**
 * Resolves the session cookie, if any, and attaches the session to the
 * request. It never rejects: whether a session is REQUIRED is the route's
 * policy, enforced by PolicyGuard. A missing or bad cookie on a public route is
 * simply ignored.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(SessionService) private readonly sessions: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const state = requestState(req);
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cookie = cookies?.[SESSION_COOKIE_NAME];
    if (cookie === undefined) return true;

    const resolution = await this.sessions.resolve(cookie);
    if (resolution.ok) state.session = resolution.session;
    else state.sessionProblem = resolution.problem;
    return true;
  }
}

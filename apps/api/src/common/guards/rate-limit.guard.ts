import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { AppLogger } from '../../infra/logging/logger.ts';
import type {
  RateLimitResult,
  RateLimiter,
  RateLimits,
} from '../../infra/rate-limit/rate-limiter.ts';
import { AppError } from '../errors/app-error.ts';
import { type RequestState, requestState } from '../http/request-context.ts';
import {
  RATE_LIMIT_KEY,
  type RateLimitSpec,
  type RateLimitSubject,
} from '../security/rate-limit.decorator.ts';
import { isOpaqueToken, sha256Hex } from '../security/tokens.ts';
import { LOGGER, METRICS, RATE_LIMITER, RATE_LIMITS } from '../tokens.ts';
import type { ApiMetrics } from '../../infra/metrics/metrics.ts';

/**
 * Applies the @RateLimit rules of the route (third guard, after the session is
 * known).
 *
 * Rules are evaluated IN THE ORDER THEY ARE DECLARED and evaluation stops at
 * the first rule that refuses. A request that is refused by an earlier rule
 * therefore does not count against the later ones. This matters where a later
 * rule is shared with other people: someone who has already used up their own
 * per-IP budget cannot keep spending the per-table or per-e-mail budget and
 * lock everyone else out. Declare the narrowest "who is asking" rule first.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(RATE_LIMITS) private readonly limits: RateLimits,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: ApiMetrics,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const specs = this.reflector.get<RateLimitSpec[] | undefined>(
      RATE_LIMIT_KEY,
      context.getHandler(),
    );
    if (specs === undefined || specs.length === 0) return true;

    const req = context.switchToHttp().getRequest<Request>();
    const state = requestState(req);
    for (const spec of specs) {
      const subject = this.subject(spec.by, req, state);
      if (subject === undefined) continue;
      const rule = this.limits[spec.rule];
      // The subject is hashed: no e-mail address, token or session id ends up as a Redis key.
      const key = `${spec.rule}:${sha256Hex(subject)}`;
      let result: RateLimitResult;
      try {
        result = await this.limiter.hit(key, rule.limit, rule.windowSeconds);
      } catch (error) {
        this.logger.error(
          { rule: spec.rule, err: error, request_id: state.requestId },
          'rate limiter unavailable',
        );
        this.metrics.rateLimiterErrors.inc({ mode: spec.onLimiterFailure });
        if (spec.onLimiterFailure === 'closed') {
          throw new AppError('RATE_LIMITED', { headers: { 'Retry-After': '30' } });
        }
        continue;
      }
      if (!result.allowed) {
        throw new AppError('RATE_LIMITED', {
          details: { retry_after_seconds: result.retryAfterSeconds },
          headers: { 'Retry-After': String(result.retryAfterSeconds) },
        });
      }
    }
    return true;
  }

  private subject(by: RateLimitSubject, req: Request, state: RequestState): string | undefined {
    switch (by) {
      case 'ip':
        return state.meta?.ipHash;
      case 'session':
        return state.session?.sessionId;
      case 'user':
        return state.session?.userId;
      case 'guest':
        return state.guest?.guestSessionId;
      case 'device':
        return state.device?.deviceId;
      case 'qrToken':
        return this.qrToken(req);
      case 'qrTokenAndIp': {
        const token = this.qrToken(req);
        const ip = state.meta?.ipHash;
        return token === undefined || ip === undefined ? undefined : `${token}|${ip}`;
      }
      case 'email': {
        // Normalised exactly like the validation schema does (trim, lower case)
        // BEFORE anything else, so padding or letter case cannot produce a
        // different counter for the same address. A value that is not an
        // address at all is rejected by validation and never reaches a handler.
        const body = req.body as { email?: unknown } | undefined;
        if (typeof body?.email !== 'string') return undefined;
        const email = body.email.trim().toLowerCase();
        return email.length > 0 && email.length <= 254 ? email : undefined;
      }
    }
  }

  /**
   * Only a well-formed token gets a counter of its own; anything else is
   * rejected by validation and is covered by the per-IP rule.
   */
  private qrToken(req: Request): string | undefined {
    const body = req.body as { token?: unknown } | undefined;
    return isOpaqueToken(body?.token) ? body.token : undefined;
  }
}

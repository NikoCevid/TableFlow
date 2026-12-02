import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Env } from '@tableflow/config';
import type { Request } from 'express';
import { SessionService } from '../../modules/auth/session.service.ts';
import { DeviceSessionService } from '../../modules/devices/device-session.service.ts';
import { GuestSessionService } from '../../modules/guest/guest-session.service.ts';
import { requestState } from '../http/request-context.ts';
import { deviceCookieName, guestCookieName, sessionCookieName } from '../http/session-cookie.ts';
import {
  ALLOW_DEVICE_KEY,
  OPTIONAL_GUEST_KEY,
  POLICY_KEY,
  type Policy,
} from '../security/policies.ts';
import { ENV } from '../tokens.ts';

/**
 * Resolves the session cookies, if any, and attaches the principals to the
 * request. It never rejects: whether a session is REQUIRED is the route's
 * policy, enforced by PolicyGuard. A missing or bad cookie on a public route is
 * simply ignored.
 *
 * The staff cookie and the guest cookie are two separate things and are never
 * mixed: the guest cookie is looked at only on guest routes, and it never
 * produces a staff session (nor the other way round). The kitchen device's
 * cookie (A-205 phase 2e) is looked at only on routes a device may use
 * (@DeviceOnly, @AllowDevice); everywhere else it is not even read.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(GuestSessionService) private readonly guests: GuestSessionService,
    @Inject(DeviceSessionService) private readonly devices: DeviceSessionService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const state = requestState(req);
    const cookies = req.cookies as Record<string, unknown> | undefined;

    const handler = context.getHandler();
    const policy = this.reflector.get<Policy | undefined>(POLICY_KEY, handler);
    const wantsGuest =
      policy?.kind === 'guest' ||
      this.reflector.get<boolean | undefined>(OPTIONAL_GUEST_KEY, handler) === true;

    if (wantsGuest) {
      const guestCookie = cookies?.[guestCookieName(this.env)];
      if (guestCookie !== undefined) {
        const resolution = await this.guests.resolve(guestCookie);
        if (resolution.ok) state.guest = resolution.guest;
        else state.guestProblem = resolution.problem;
      }
      // A guest route has nothing to do with a staff session.
      if (policy?.kind === 'guest') return true;
    }

    const wantsDevice =
      policy?.kind === 'device' ||
      this.reflector.get<boolean | undefined>(ALLOW_DEVICE_KEY, handler) === true;
    if (wantsDevice) {
      const deviceCookie = cookies?.[deviceCookieName(this.env)];
      if (deviceCookie !== undefined) {
        const resolution = await this.devices.resolve(deviceCookie);
        if (resolution.ok) state.device = resolution.device;
        else state.deviceProblem = resolution.problem;
      }
      // The device's own routes have nothing to do with a staff session.
      if (policy?.kind === 'device') return true;
    }

    const cookie = cookies?.[sessionCookieName(this.env)];
    if (cookie === undefined) return true;
    state.sessionToken = cookie;

    const resolution = await this.sessions.resolve(cookie);
    if (resolution.ok) state.session = resolution.session;
    else state.sessionProblem = resolution.problem;
    return true;
  }
}

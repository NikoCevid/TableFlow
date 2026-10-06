import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/common/errors/app-error.ts';
import { PolicyGuard } from '../../src/common/guards/policy.guard.ts';
import { requestState } from '../../src/common/http/request-context.ts';
import { Authenticated, Public } from '../../src/common/security/policies.ts';
import type { Db } from '../../src/infra/db/db.service.ts';
import type { AppLogger } from '../../src/infra/logging/logger.ts';

class Probe {
  noPolicy(): void {
    /* a route someone forgot to protect */
  }

  @Public()
  open(): void {
    /* public */
  }

  @Authenticated()
  signedIn(): void {
    /* authenticated */
  }
}

function contextFor(handler: (...args: never[]) => unknown, req: object = {}): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => Probe,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ clearCookie: vi.fn() }) }),
  } as unknown as ExecutionContext;
}

function guard() {
  const error = vi.fn();
  const db = { run: vi.fn() } as unknown as Db;
  const instance = new PolicyGuard(
    new Reflector(),
    db,
    { secureCookies: false } as never,
    { error } as unknown as AppLogger,
  );
  return { instance, error, db };
}

describe('PolicyGuard: deny by default', () => {
  it('refuses a route that has no policy, even for a signed-in user, and reports it', async () => {
    const { instance, error } = guard();
    const req = {};
    requestState(req as never).session = {
      userId: 'u',
      mfaState: 'VERIFIED',
      isPlatformAdmin: true,
    } as never;

    const outcome = instance.canActivate(contextFor(Probe.prototype.noPolicy, req));
    await expect(outcome).rejects.toBeInstanceOf(AppError);
    await expect(outcome).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatchObject({ handler: 'Probe.noPolicy' });
    expect(error.mock.calls[0]?.[1]).toContain('no access policy');
  });

  it('lets a public route through without a session', async () => {
    const { instance, error } = guard();
    await expect(instance.canActivate(contextFor(Probe.prototype.open))).resolves.toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  it('an authenticated route needs a session', async () => {
    const { instance } = guard();
    await expect(instance.canActivate(contextFor(Probe.prototype.signedIn))).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const req = {};
    requestState(req as never).session = { userId: 'u', mfaState: 'NOT_REQUIRED' } as never;
    await expect(instance.canActivate(contextFor(Probe.prototype.signedIn, req))).resolves.toBe(
      true,
    );
  });

  it('distinguishes an expired session from a missing one', async () => {
    const { instance } = guard();
    const req = {};
    requestState(req as never).sessionProblem = 'expired';
    await expect(
      instance.canActivate(contextFor(Probe.prototype.signedIn, req)),
    ).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
  });

  it('a pending second factor blocks an authenticated route', async () => {
    const { instance } = guard();
    for (const mfaState of ['ENROLLMENT_REQUIRED', 'VERIFICATION_REQUIRED']) {
      const req = {};
      requestState(req as never).session = { userId: 'u', mfaState } as never;
      await expect(
        instance.canActivate(contextFor(Probe.prototype.signedIn, req)),
      ).rejects.toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: mfaState },
      });
    }
  });
});

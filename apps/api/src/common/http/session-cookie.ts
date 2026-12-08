import type { Env } from '@tableflow/config';
import { GUEST_COOKIE_NAME, HOST_COOKIE_PREFIX, SESSION_COOKIE_NAME } from '@tableflow/shared';
import type { CookieOptions, Response } from 'express';

function baseOptions(env: Env): CookieOptions {
  return {
    httpOnly: true, // not readable by scripts
    secure: env.secureCookies, // HTTPS only in staging and production
    sameSite: 'lax', // not sent on cross-site POST/XHR; the origin check covers the rest
    path: '/',
    ...(env.cookieDomain === undefined ? {} : { domain: env.cookieDomain }),
  };
}

/**
 * Name of the staff session cookie in this deployment (Q-09): like the guest
 * cookie, `__Host-tf_session` wherever the browser can enforce the prefix
 * (Secure cookies and no cookie domain), plain `tf_session` otherwise. The
 * prefix makes the browser refuse a cookie of that name set without Secure,
 * with a Domain or for another path, so a sibling subdomain cannot plant or
 * shadow it. Only this one name is read.
 */
export function sessionCookieName(env: Env): string {
  return env.secureCookies && env.cookieDomain === undefined
    ? `${HOST_COOKIE_PREFIX}${SESSION_COOKIE_NAME}`
    : SESSION_COOKIE_NAME;
}

/**
 * Sets the session cookie. It expires with the session's absolute limit, or,
 * with `expires` null (a platform administrator, A-214 8), it has no expiry:
 * a cookie of the browser's session, forgotten when the browser closes.
 */
export function setSessionCookie(
  res: Response,
  env: Env,
  token: string,
  expires: Date | null,
): void {
  res.cookie(sessionCookieName(env), token, {
    ...baseOptions(env),
    ...(expires === null ? {} : { expires }),
  });
}

export function clearSessionCookie(res: Response, env: Env): void {
  res.clearCookie(sessionCookieName(env), baseOptions(env));
}

/**
 * Name of the guest cookie in this deployment: `__Host-tf_guest` wherever the
 * browser can enforce the prefix (Secure cookies and no cookie domain), plain
 * `tf_guest` otherwise (local development over http, or a deployment that
 * deliberately shares cookies across subdomains). Only this one name is read.
 */
export function guestCookieName(env: Env): string {
  return env.secureCookies && env.cookieDomain === undefined
    ? `${HOST_COOKIE_PREFIX}${GUEST_COOKIE_NAME}`
    : GUEST_COOKIE_NAME;
}

/**
 * Sets the guest session cookie. It expires with the session; the session
 * cannot be extended, so neither can the cookie.
 */
export function setGuestCookie(res: Response, env: Env, token: string, expiresAt: Date): void {
  res.cookie(guestCookieName(env), token, { ...baseOptions(env), expires: expiresAt });
}

export function clearGuestCookie(res: Response, env: Env): void {
  res.clearCookie(guestCookieName(env), baseOptions(env));
}

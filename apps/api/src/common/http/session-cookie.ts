import type { Env } from '@tableflow/config';
import { SESSION_COOKIE_NAME } from '@tableflow/shared';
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

/** Sets the session cookie. It expires with the session's absolute limit. */
export function setSessionCookie(
  res: Response,
  env: Env,
  token: string,
  absoluteExpiresAt: Date,
): void {
  res.cookie(SESSION_COOKIE_NAME, token, { ...baseOptions(env), expires: absoluteExpiresAt });
}

export function clearSessionCookie(res: Response, env: Env): void {
  res.clearCookie(SESSION_COOKIE_NAME, baseOptions(env));
}

import type { Instrumentation } from 'next';

/**
 * Once, before the server answers anything: staging and production do not
 * start without the operator's data for the legal pages (A-219).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { requireSettings } = await import('./lib/startup.ts');
    requireSettings();
  }
}

/**
 * Errors of the web app's own server (rendering a page) go to the error
 * tracker (A-217). Off without SENTRY_DSN, which is read when the server
 * starts and never reaches the browser. Of the request only the route's
 * PATTERN is used: its address, headers and cookies are not looked at.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, _request, context) => {
  const dsn = process.env.SENTRY_DSN;
  if (process.env.NEXT_RUNTIME !== 'nodejs' || dsn === undefined || dsn === '') return;
  const { reportServerError } = await import('./lib/server-errors.ts');
  await reportServerError(dsn, error, context.routePath);
};

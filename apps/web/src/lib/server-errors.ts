import { SentryErrorReporter } from '@tableflow/shared/error-reporting';

let reporter: SentryErrorReporter | undefined;

/** One reporter per server process, so that its limit per minute holds. */
export async function reportServerError(dsn: string, error: unknown, route: string): Promise<void> {
  reporter ??= new SentryErrorReporter({
    dsn,
    service: 'tableflow-web',
    environment: process.env.APP_ENV ?? 'production',
  });
  reporter.report(error, { kind: 'render_error', route });
  await reporter.flush();
}

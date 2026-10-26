import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EnvValidationError, loadEnv } from '@tableflow/config';
import { createApp } from './app.factory.ts';
import { METRICS } from './common/tokens.ts';
import { type ApiMetrics, startMetricsServer } from './infra/metrics/metrics.ts';

async function main(): Promise<void> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

  const env = loadEnv();
  const app = await createApp({ env });
  await app.listen(env.apiPort);
  // Prometheus endpoint on its own port, for the internal network only (A-173).
  if (env.metricsPort > 0) {
    const metrics = await startMetricsServer(
      app.get<ApiMetrics>(METRICS).registry,
      env.metricsPort,
    );
    process.once('SIGTERM', () => metrics.close());
  }
}

main().catch((error: unknown) => {
  // Configuration errors list variable names and reasons, never values.
  // Anything else: the message only, no stack with interpolated settings.
  const message =
    error instanceof EnvValidationError || error instanceof Error
      ? error.message
      : 'API failed to start';
  process.stderr.write(`${message}\n`);
  process.exit(1);
});

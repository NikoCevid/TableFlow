import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EnvValidationError, loadWorkerEnv } from '@tableflow/config';
import { createWorkerLogger } from './logger.ts';
import { createWorkerProcess } from './worker.ts';

async function main(): Promise<void> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

  const env = loadWorkerEnv();
  const logger = createWorkerLogger(env.logLevel);
  const worker = createWorkerProcess(env, logger);
  await worker.start();

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    worker.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error({ err: error }, 'shutdown failed');
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

main().catch((error: unknown) => {
  // Configuration errors list variable names and reasons, never values.
  const message =
    error instanceof EnvValidationError || error instanceof Error
      ? error.message
      : 'worker failed to start';
  process.stderr.write(`${message}\n`);
  process.exit(1);
});

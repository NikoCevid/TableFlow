import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EnvValidationError, loadEnv } from '@tableflow/config';
import { createApp } from './app.factory.ts';

async function main(): Promise<void> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

  const env = loadEnv();
  const app = await createApp({ env });
  await app.listen(env.apiPort);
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

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadToolingEnv } from '@tableflow/config';
import pg from 'pg';
import { convertRetiredRoles, describeRetiredRoles } from '../src/ops/retired-roles.ts';

/**
 * `pnpm db:migrate`: `prisma migrate deploy`, after A-213's one preparation.
 * Members and invitations that still have MANAGER or KITCHEN become WAITER in
 * development, test and the demo (and the count is printed); anywhere else they
 * are left alone and the migration 20261207120000_two_roles refuses.
 */
async function main(): Promise<number> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
  const env = loadToolingEnv();

  const client = new pg.Client({ connectionString: env.databaseMigrationUrl });
  await client.connect();
  try {
    const line = describeRetiredRoles(await convertRetiredRoles(client, env.appEnv), env.appEnv);
    if (line !== null) console.log(line);
  } finally {
    await client.end();
  }

  const cli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'migrate', 'deploy'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Migration failed');
    process.exitCode = 1;
  },
);

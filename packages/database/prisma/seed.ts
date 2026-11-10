import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadToolingEnv } from '@tableflow/config';
import { createPrismaClient } from '../src/client.ts';
import {
  SEED_DEV_PASSWORD,
  SEED_EMAILS,
  assertSeedAllowed,
  isDevelopmentDataSeeded,
  seedDevelopmentData,
} from '../src/seed/dev-seed.ts';

/**
 * `pnpm db:seed` - seeds the demo venue for local development.
 * `--if-empty`: only when it does not exist yet (the demo stack's start).
 * Runs as the OWNER role (DATABASE_MIGRATION_URL). Refuses to run unless
 * APP_ENV is development or test.
 */
async function main(): Promise<void> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

  const env = loadToolingEnv();
  assertSeedAllowed(env.appEnv); // before opening any connection

  const prisma = createPrismaClient({
    connectionString: env.databaseMigrationUrl,
    maxConnections: 2,
  });
  try {
    if (process.argv.includes('--if-empty') && (await isDevelopmentDataSeeded(prisma))) {
      console.log('Already seeded: nothing changed (--if-empty). A full re-seed: pnpm db:seed');
      return;
    }
    const result = await seedDevelopmentData(prisma, env.appEnv);
    const origin = env.webOrigin ?? 'http://localhost:3000';

    console.log(`Seeded venue "Kafić Demo" (${result.venueId})`);
    console.log('\nUsers (DEV ONLY - this password is public and must never reach staging):');
    for (const [role, email] of Object.entries(SEED_EMAILS))
      console.log(`  ${role.padEnd(14)} ${email}`);
    console.log(`  password       ${SEED_DEV_PASSWORD}`);
    console.log(
      '  MFA            the platform admin must enrol TOTP on first sign-in unless\n' +
        '                 MFA_ENFORCEMENT=false (development/test only); for everyone\n' +
        '                 else it is optional ("Moj račun", A-192).',
    );
    console.log('\nDevelopment QR URLs (DEV ONLY - these tokens are public):');
    for (const { tableNumber, token } of result.qrTokens) {
      console.log(`  Stol ${tableNumber}: ${origin}/t/${token}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  // Print the message only: never a connection string or a stack with parameters.
  console.error(error instanceof Error ? error.message : 'Seed failed');
  process.exitCode = 1;
});

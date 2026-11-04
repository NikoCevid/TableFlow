import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  type BundleFile,
  findSecretPatterns,
  findSecretValues,
  secretsOf,
} from '../src/lib/bundle-check.ts';

/**
 * After `next build`: the browser bundle must not contain a server-side
 * secret (A-152). Only NEXT_PUBLIC_* variables may reach the browser; this
 * catches a secret that was inlined by mistake (a wrong prefix, an import of
 * server code into a client module).
 *
 *   check-bundle.ts           the VALUES of the build environment's secrets
 *                             (CI: from the root .env, else .env.example);
 *                             fails when there are none to look for
 *   check-bundle.ts --image   container build, which has no secrets (A-177):
 *                             what secrets look like (connection URLs,
 *                             private keys, assigned server variables)
 *
 * Prints variable or pattern NAMES only, never values. Exit code 1 on a finding.
 */
const imageMode = process.argv.includes('--image') || process.env.CHECK_BUNDLE_MODE === 'image';

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const root = new URL('../.next/static', import.meta.url).pathname;
const read = (): BundleFile[] =>
  files(root).map((path) => ({ path: relative(root, path), content: readFileSync(path, 'utf8') }));

let findings: string[];
let looked: string;
let scanned: number;
if (imageMode) {
  const bundle = read();
  findings = findSecretPatterns(bundle);
  looked = 'secret patterns looked for';
  scanned = bundle.length;
} else {
  // The same environment the e2e build had (e2e/env.ts: the root .env, else .env.example).
  for (const file of ['.env', '.env.example']) {
    const path = new URL(`../../../${file}`, import.meta.url).pathname;
    if (existsSync(path)) process.loadEnvFile(path);
  }
  const secrets = secretsOf(process.env);
  if (secrets.length === 0) {
    process.stderr.write('check-bundle: no secret values in the environment to look for\n');
    process.exit(1);
  }
  const bundle = read();
  findings = findSecretValues(bundle, secrets);
  looked = `${String(secrets.length)} secrets looked for`;
  scanned = bundle.length;
}

if (findings.length > 0) {
  process.stderr.write(
    `check-bundle: server secrets in the browser bundle:\n${findings.join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`check-bundle: ${String(scanned)} files, ${looked}, none found\n`);

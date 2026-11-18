import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Exceptions of the dependency audit (A-200): every advisory that
 * `pnpm audit` is told to ignore (`pnpm.auditConfig.ignoreGhsas` in the root
 * package.json, which cannot hold comments) is registered here, with the link,
 * the reason, the expiry and the decision. Run by `pnpm check` and by CI.
 *
 *   pnpm deps:exceptions
 *
 * It fails when:
 *   - package.json ignores anything not registered here, or registers anything
 *     broader than single GHSA ids (other `auditConfig` keys);
 *   - an exception registered here is not in package.json (stale entry);
 *   - an exception is past its expiry (UTC date): check again whether the
 *     package has a fixed version. Extending one needs a new entry in A-200.
 *
 * When a fixed version is out: remove the exception here and in package.json,
 * and add an override (or raise the floor in check-dependency-floors.ts).
 */
export interface AuditException {
  readonly ghsa: string;
  readonly advisory: string;
  readonly reason: string;
  /** The last day (UTC, inclusive) the exception holds. */
  readonly expires: string;
  readonly decision: string;
}

export const EXCEPTIONS: readonly AuditException[] = [
  {
    ghsa: 'GHSA-fc5q-39xc-vjpf',
    advisory: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf',
    reason:
      'picomatch <=4.0.7 ReDoS with attacker-supplied glob patterns; no fixed version exists. ' +
      'Reached only from dev and build tools (typescript-eslint, vite, vitest) and, in production ' +
      'dependencies, from next-intl > @parcel/watcher, which next-intl starts only for its message ' +
      'extractor in `next dev` (not configured here), with its own constant patterns. No pattern ' +
      'from a user or the database ever reaches picomatch.',
    expires: '2026-12-02',
    decision: 'A-200',
  },
];

const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Problems of the exceptions against package.json on `today` (YYYY-MM-DD, UTC). */
export function auditExceptionProblems(
  manifest: unknown,
  exceptions: readonly AuditException[],
  today: string,
): string[] {
  const problems: string[] = [];
  const pnpm = (manifest as { pnpm?: { auditConfig?: Record<string, unknown> } }).pnpm;
  const config = pnpm?.auditConfig ?? {};
  for (const key of Object.keys(config)) {
    if (key !== 'ignoreGhsas') problems.push(`pnpm.auditConfig.${key} is not allowed (A-200)`);
  }
  const ignored = config.ignoreGhsas ?? [];
  if (!Array.isArray(ignored) || ignored.some((id) => typeof id !== 'string')) {
    problems.push('pnpm.auditConfig.ignoreGhsas must be a list of GHSA ids');
    return problems;
  }
  const registered = new Map(exceptions.map((entry) => [entry.ghsa, entry]));
  for (const id of ignored as string[]) {
    if (!registered.has(id)) problems.push(`${id} is ignored in package.json but not registered`);
  }
  for (const entry of exceptions) {
    if (!GHSA.test(entry.ghsa)) problems.push(`${entry.ghsa} is not a single GHSA id`);
    if (!DATE.test(entry.expires)) problems.push(`${entry.ghsa}: expiry ${entry.expires}`);
    if (!(ignored as string[]).includes(entry.ghsa)) {
      problems.push(`${entry.ghsa} is registered but not ignored in package.json: remove it`);
    }
    if (entry.expires < today) {
      problems.push(
        `${entry.ghsa} expired on ${entry.expires} (${entry.decision}): check again whether a ` +
          `fixed version exists (${entry.advisory}). If it does, remove the exception and add ` +
          `an override; extend it only with a new entry in ${entry.decision}.`,
      );
    }
  }
  return problems;
}

function main(): number {
  const root = new URL('../', import.meta.url);
  const manifest: unknown = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const flag = process.argv.find((arg) => arg.startsWith('--today='));
  const today = flag?.slice('--today='.length) ?? new Date().toISOString().slice(0, 10);
  if (!DATE.test(today)) throw new Error(`--today=${today} is not YYYY-MM-DD`);
  const problems = auditExceptionProblems(manifest, EXCEPTIONS, today);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length > 0) return 1;
  for (const entry of EXCEPTIONS) {
    console.log(`ok   ${entry.ghsa} ignored until ${entry.expires} (${entry.decision})`);
  }
  return 0;
}

/** Run as a script, not when a test imports it. */
const invoked = process.argv[1] === undefined ? '' : resolve(process.argv[1]).toLowerCase();
if (invoked === fileURLToPath(import.meta.url).toLowerCase()) process.exitCode = main();

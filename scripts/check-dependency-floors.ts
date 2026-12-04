import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Security floors of dependencies (A-196): the lowest version of each package
 * that has every known advisory fixed. Run by `pnpm check`, by CI and in the
 * container build right after `pnpm install`, so a vulnerable version fails
 * every one of them, every time.
 *
 *   pnpm deps:floors
 *
 * Deterministic on purpose: it reads the version of EVERY installed copy of
 * each package (direct or transitive: each directory of pnpm's virtual store,
 * `node_modules/.pnpm/<name>@<version>…/node_modules/<name>/package.json`)
 * and compares it with this list. No network, no advisory database, no cache.
 * Next.js's own check (`experimental.agentUpgrade`) is none of these: it runs
 * only for AI agents in a terminal, needs the npm registry, and lets the same
 * build through on a retry within five minutes, so it never fails CI or a
 * container build (A-196).
 *
 * Raise a floor when an advisory is fixed in a newer version; never lower one.
 */
const FLOORS: readonly { name: string; floor: string; why: string }[] = [
  {
    name: 'next',
    floor: '16.4.5',
    why: 'GHSA-mfr8-8qww-v76h, -vc7v-qv4w-wrv8, -vvgp-ww4w-46vf, -rhh4-g77r-r9qj, -pc58-hwjq-p385, -7qx7-33qx-rqx2, -f3mh-rxg3-f5g2',
  },
  { name: 'sharp', floor: '0.35.5', why: 'GHSA-wq5f-xc86-pv6w (librsvg)' },
  {
    name: 'effect',
    floor: '3.22.1',
    why: 'GHSA-7589-6fvf-x4pw (via prisma > @prisma/config, A-202)',
  },
  {
    name: 'engine.io',
    floor: '6.6.12',
    why: 'CVE-2026-137200, DoS via an unhandled upgrade error (via socket.io, A-207)',
  },
  {
    name: 'cross-spawn',
    floor: '7.1.0',
    why: 'CVE-2026-137199 / GHSA-ghv9-86vm-4v8m, command injection (via eslint, prisma, A-207)',
  },
  {
    name: 'ws',
    floor: '8.23.0',
    why: 'CVE-2026-140009 / GHSA-37g9-w4hg-h9qr (via socket.io and socket.io-client, A-209)',
  },
];

const root = fileURLToPath(new URL('../', import.meta.url));
const store = join(root, 'node_modules', '.pnpm');

type Version = readonly [number, number, number];

/** A plain release `x.y.z`; anything else (a prerelease, a range) is refused. */
export function parseRelease(version: string): Version | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function atLeast(version: Version, floor: Version): boolean {
  for (let index = 0; index < 3; index += 1) {
    const a = version[index] ?? 0;
    const b = floor[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The version of every installed copy of `name` in pnpm's virtual store. */
function installedVersions(name: string): string[] {
  const prefix = `${name.replace('/', '+')}@`;
  return readdirSync(store)
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => join(store, entry, 'node_modules', name, 'package.json'))
    .filter((manifest) => existsSync(manifest))
    .map((manifest) => {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown };
      if (typeof parsed.version !== 'string') throw new Error(`no version in ${manifest}`);
      return parsed.version;
    });
}

function main(): number {
  if (!existsSync(store)) {
    console.error(`FAIL no ${store}: run pnpm install first`);
    return 1;
  }
  let failures = 0;
  for (const { name, floor, why } of FLOORS) {
    const minimum = parseRelease(floor);
    if (minimum === null) throw new Error(`${name}: the floor ${floor} is not a release`);
    const versions = [...new Set(installedVersions(name))].sort();
    if (versions.length === 0) {
      failures += 1;
      console.error(`FAIL ${name} is not installed (floor ${floor})`);
      continue;
    }
    for (const installed of versions) {
      const version = parseRelease(installed);
      if (version === null || !atLeast(version, minimum)) {
        failures += 1;
        console.error(`FAIL ${name} ${installed} is below ${floor}: ${why}`);
      } else {
        console.log(`ok   ${name} ${installed} >= ${floor}`);
      }
    }
  }
  return failures === 0 ? 0 : 1;
}

process.exitCode = main();

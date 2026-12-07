import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEB_ORIGIN } from './env.ts';

/**
 * Global setup of the `next dev` run (E2E_NEXT_DEV=1) only: `next dev`
 * compiles a page the first time it is requested, and in the tests that time
 * fell on whichever test opened the page first (about 1.8x the production
 * run). Here every page of the app is requested once, a few at a time, before
 * the first test: the compiling happens up front and in parallel.
 *
 * Playwright starts the web servers before global setup, so `next dev` is
 * already listening. Nothing is asserted: a page that answers 404 or 500 to
 * a made-up id has still been compiled, and a request that fails only means
 * that test compiles the page itself, as before. No test is skipped or
 * changed by this.
 */

const APP = fileURLToPath(new URL('../src/app/', import.meta.url));
/** Stands in for every dynamic segment ([venueId], [orderId], [token]). */
const PLACEHOLDER = '00000000-0000-7000-8000-000000000000';
const CONCURRENCY = 4;
const PER_PAGE_TIMEOUT_MS = 180_000;

/** Every page route of the app, as a path a browser would request. */
export function pageRoutes(appDir = APP): string[] {
  const routes: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name === 'page.tsx') {
        const segments = relative(appDir, dir)
          .split(sep)
          .filter((segment) => segment !== '' && !/^\(.*\)$/.test(segment))
          .map((segment) => (/^\[.*\]$/.test(segment) ? PLACEHOLDER : segment));
        routes.push(`/${segments.join('/')}`);
      }
    }
  };
  walk(appDir);
  return routes.sort();
}

async function request(path: string): Promise<string> {
  const started = Date.now();
  try {
    const response = await fetch(`${WEB_ORIGIN}${path}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(PER_PAGE_TIMEOUT_MS),
    });
    await response.arrayBuffer();
    return `${path} ${String(response.status)} ${String(Date.now() - started)} ms`;
  } catch (error) {
    return `${path} not warmed (${error instanceof Error ? error.name : 'error'})`;
  }
}

export default async function warmUp(): Promise<void> {
  if (process.env.E2E_NEXT_DEV !== '1') return;
  const routes = pageRoutes();
  const started = Date.now();
  const queue = [...routes];
  const lines: string[] = [];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
        lines.push(await request(path));
      }
    }),
  );
  process.stdout.write(
    `next dev warm-up: ${String(routes.length)} pages in ${String(
      Math.round((Date.now() - started) / 1000),
    )} s\n  ${lines.join('\n  ')}\n`,
  );
}

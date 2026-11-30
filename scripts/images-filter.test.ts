import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A-206: the Images workflow skips a push that changes only paths in its
 * `paths-ignore`. That is safe only while nothing under those paths can reach
 * an image. The Dockerfile copies the whole build context (`COPY . .`, minus
 * .dockerignore), so the rule is: every `paths-ignore` pattern is also in
 * .dockerignore, and no file the Dockerfile copies is skipped by the filter.
 * Narrowing the filter (or widening .dockerignore's gaps) fails here, not in a
 * deployment that is missing a change.
 */
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/** A glob as GitHub (`paths-ignore`) and Docker (.dockerignore) read it, for the forms used here. */
function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      const slashAfter = glob[i + 2] === '/';
      out += slashAfter ? '(?:.*/)?' : '.*';
      i += slashAfter ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** The `paths-ignore` list under `on.<event>` of a workflow (a small, indentation-based reader). */
function pathsIgnore(workflow: string, event: string): string[] | undefined {
  const lines = workflow.split('\n');
  const onAt = lines.findIndex((l) => l === 'on:');
  const eventAt = lines.findIndex((l, i) => i > onAt && l === `  ${event}:`);
  if (onAt < 0 || eventAt < 0) return undefined;
  const out: string[] = [];
  let inList = false;
  for (const line of lines.slice(eventAt + 1)) {
    if (!line.startsWith('    ') && line.trim() !== '') break; // the next event or key
    if (line === '    paths-ignore:') inList = true;
    else if (inList && /^ {6}- /.test(line))
      out.push(
        line
          .slice(8)
          .trim()
          .replace(/^'(.*)'$/, '$1'),
      );
    else if (inList) inList = false;
  }
  return inList || out.length > 0 ? out : undefined;
}

const workflow = read('.github/workflows/images.yml');
const dockerignore = read('.dockerignore')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l !== '' && !l.startsWith('#'));
const ignoredByDocker = dockerignore.map(globToRegExp);
/** Docker leaves a file out when a pattern matches it or any directory above it. */
const outOfContext = (file: string) => {
  const parts = file.split('/');
  return parts.some((_, i) => {
    const prefix = parts.slice(0, i + 1).join('/');
    return ignoredByDocker.some((re) => re.test(prefix));
  });
};
const trackedFiles = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

describe('the Images path filter (A-206)', () => {
  const push = pathsIgnore(workflow, 'push');
  const pullRequest = pathsIgnore(workflow, 'pull_request');

  it('uses paths-ignore on push and pull_request alike, never a positive `paths` list', () => {
    expect(push, 'on.push.paths-ignore').toBeDefined();
    expect(pullRequest).toEqual(push);
    // A positive list would skip every NEW directory; paths-ignore builds it.
    expect(workflow).not.toMatch(/^\s+paths:/m);
  });

  it('.dockerignore has no exception (`!`) that could bring an ignored path back', () => {
    expect(dockerignore.filter((l) => l.startsWith('!'))).toEqual([]);
  });

  it('every paths-ignore pattern is also in .dockerignore', () => {
    expect((push ?? []).filter((p) => !dockerignore.includes(p))).toEqual([]);
  });

  it('no file that enters the image build is skipped by the filter', () => {
    const filter = (push ?? []).map(globToRegExp);
    const skippedButCopied = trackedFiles.filter(
      (f) => filter.some((re) => re.test(f)) && !outOfContext(f),
    );
    expect(skippedButCopied).toEqual([]);
  });

  it('every file the Dockerfile copies by name is in the build context and not skipped', () => {
    const named = read('Dockerfile')
      .split('\n')
      .filter((l) => /^COPY\s/.test(l) && !l.includes('--from='))
      .flatMap((l) => l.trim().split(/\s+/).slice(1, -1))
      .filter((src) => src !== '.');
    expect(named.length).toBeGreaterThan(0);
    const filter = (push ?? []).map(globToRegExp);
    for (const src of named) {
      expect(trackedFiles, src).toContain(src);
      expect(outOfContext(src), `${src} is in .dockerignore`).toBe(false);
      expect(
        filter.some((re) => re.test(src)),
        `${src} is skipped by the filter`,
      ).toBe(false);
    }
  });

  it('the matcher reads the patterns as GitHub and Docker do', () => {
    expect(globToRegExp('**/*.md').test('README.md')).toBe(true);
    expect(globToRegExp('**/*.md').test('apps/web/AGENTS.md')).toBe(true);
    expect(globToRegExp('docs/**').test('docs/design/screens/a.png')).toBe(true);
    expect(globToRegExp('packages/*/test/**').test('packages/database/test/x.test.ts')).toBe(true);
    expect(globToRegExp('packages/*/test/**').test('packages/database/src/x.ts')).toBe(false);
    expect(globToRegExp('apps/api/test/**').test('apps/api/src/test.ts')).toBe(false);
  });
});

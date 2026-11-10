import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Colours live in @tableflow/ui (A-191): the web app uses its tokens and
 * classes, never a colour of its own, so a redesign or a venue's brand changes
 * one place.
 */
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const COLOUR = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?\b(?!-)|\b(?:rgba?|hsla?)\(/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(css|tsx?)$/.test(entry.name) && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('colours', () => {
  it('the web app has no colour of its own', () => {
    const found = sources(ROOT).flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          (line.match(COLOUR) ?? []).map(
            (match) => `${relative(ROOT, path)}:${String(index + 1)} ${match}`,
          ),
        ),
    );
    expect(found).toEqual([]);
  });
});

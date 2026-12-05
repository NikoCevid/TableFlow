import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import hr from '../../../messages/hr.json' with { type: 'json' };
import { actionParts } from './analytics.ts';

/**
 * Every action the API writes to the audit log reads in Croatian: in the
 * owner's log and in the platform's "Zadnja promjena platforme", never a code
 * such as `login_link_issued`.
 */
const API = fileURLToPath(new URL('../../../../api/src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('audit actions', () => {
  // A scan of files: no time limit (docs/TESTING.md, "Checks that read files").
  it('each one the API records has a family and a verb in hr.json', { timeout: 0 }, () => {
    const actions = new Set(
      files(API).flatMap((path) =>
        [...readFileSync(path, 'utf8').matchAll(/action: '([a-z_]+\.[a-z_]+)'/g)].map(
          (match) => match[1] ?? '',
        ),
      ),
    );
    expect(actions.size).toBeGreaterThan(30);
    const { families, verbs } = hr.admin.audit as {
      families: Record<string, string>;
      verbs: Record<string, string>;
    };
    const missing = [...actions].filter((action) => {
      const { family, verb } = actionParts(action);
      return families[family] === undefined || verbs[verb] === undefined;
    });
    expect(missing).toEqual([]);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type AuditException,
  EXCEPTIONS,
  auditExceptionProblems,
} from './check-audit-exceptions.ts';

const ONE: AuditException = {
  ghsa: 'GHSA-fc5q-39xc-vjpf',
  advisory: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf',
  reason: 'test',
  expires: '2026-12-02',
  decision: 'A-200',
};
const ignoring = (ids: unknown, extra: Record<string, unknown> = {}) => ({
  pnpm: { auditConfig: { ignoreGhsas: ids, ...extra } },
});

describe('audit exceptions (A-200)', () => {
  it('hold up to and including the expiry day', () => {
    expect(auditExceptionProblems(ignoring([ONE.ghsa]), [ONE], '2026-11-18')).toEqual([]);
    expect(auditExceptionProblems(ignoring([ONE.ghsa]), [ONE], '2026-12-02')).toEqual([]);
  });

  it('fail the day after, asking to check for a fix again', () => {
    const problems = auditExceptionProblems(ignoring([ONE.ghsa]), [ONE], '2026-12-03');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('expired on 2026-12-02 (A-200)');
    expect(problems[0]).toContain('check again whether a fixed version exists');
  });

  it('refuse an ignored id that is not registered, and anything broader than GHSA ids', () => {
    expect(
      auditExceptionProblems(ignoring([ONE.ghsa, 'GHSA-2222-3333-4444']), [ONE], '2026-11-18'),
    ).toEqual(['GHSA-2222-3333-4444 is ignored in package.json but not registered']);
    expect(
      auditExceptionProblems(ignoring([ONE.ghsa], { ignoreCves: ['CVE-1'] }), [ONE], '2026-11-18'),
    ).toEqual(['pnpm.auditConfig.ignoreCves is not allowed (A-200)']);
    expect(auditExceptionProblems(ignoring('*'), [ONE], '2026-11-18')).toEqual([
      'pnpm.auditConfig.ignoreGhsas must be a list of GHSA ids',
    ]);
  });

  it('refuse a registered exception that package.json no longer ignores', () => {
    expect(auditExceptionProblems({}, [ONE], '2026-11-18')).toEqual([
      'GHSA-fc5q-39xc-vjpf is registered but not ignored in package.json: remove it',
    ]);
  });

  it('match the repository: exactly the one picomatch advisory', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(EXCEPTIONS.map((entry) => entry.ghsa)).toEqual(['GHSA-fc5q-39xc-vjpf']);
    expect(EXCEPTIONS[0]?.expires).toBe('2026-12-02');
    expect(auditExceptionProblems(manifest, EXCEPTIONS, '2026-12-02')).toEqual([]);
  });
});

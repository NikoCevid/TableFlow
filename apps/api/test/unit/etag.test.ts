import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/common/errors/app-error.ts';
import {
  ifNoneMatchSatisfied,
  requireIfMatchVersion,
  versionEtag,
} from '../../src/common/http/etag.ts';

describe('version ETags', () => {
  it('formats the version as a strong ETag and reads it back', () => {
    for (const version of [0, 1, 7, 2_147_483_647]) {
      expect(versionEtag(version)).toBe(`"${String(version)}"`);
      expect(requireIfMatchVersion(versionEtag(version))).toBe(version);
    }
    expect(requireIfMatchVersion('  "3"  ')).toBe(3);
  });

  it.each([undefined, null, '', '   ', 42, ['"1"']])('If-Match %j is "required"', (header) => {
    expect(() => requireIfMatchVersion(header)).toThrow(AppError);
    try {
      requireIfMatchVersion(header);
    } catch (error) {
      expect((error as AppError).code).toBe('VALIDATION_FAILED');
      expect((error as AppError).details).toEqual({
        issues: [{ path: 'headers.if-match', message: 'required' }],
      });
    }
  });

  it.each([
    '*', // "any version" would allow a blind write
    'W/"1"', // weak validators do not identify one version
    '"1", "2"', // neither do lists
    '1',
    '"01"',
    '"-1"',
    '"1.0"',
    '"1e3"',
    '"99999999999"', // more than 10 digits
    '"abc"',
    '""',
    '"1" ; DROP',
  ])('If-Match %j is "invalid"', (header) => {
    try {
      requireIfMatchVersion(header);
      expect.unreachable('must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).details).toEqual({
        issues: [{ path: 'headers.if-match', message: 'invalid' }],
      });
    }
  });
});

describe('If-None-Match', () => {
  const etag = '"0123456789abcdef"';

  it.each([etag, `W/${etag}`, ` ${etag} `, `"other", ${etag}`, `${etag},"other"`, '*', '"x", *'])(
    'is satisfied by %j',
    (header) => {
      expect(ifNoneMatchSatisfied(header, etag)).toBe(true);
    },
  );

  it.each([
    undefined,
    null,
    42,
    ['"0123456789abcdef"'],
    '',
    '"other"',
    '0123456789abcdef',
    '"0123456789abcde"',
    '"0123456789abcdef0"',
    'w/"0123456789abcdef"',
    etag.slice(0, -1),
  ])('is not satisfied by %j', (header) => {
    expect(ifNoneMatchSatisfied(header, etag)).toBe(false);
  });

  it('ignores an absurdly long header instead of scanning it', () => {
    expect(ifNoneMatchSatisfied(`${'"x",'.repeat(1000)}${etag}`, etag)).toBe(false);
  });
});

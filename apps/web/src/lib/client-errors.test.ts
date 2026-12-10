import { describe, expect, it } from 'vitest';
import { clientErrorSchema } from '@tableflow/validation';
import { clientErrorReport, pagePattern } from './client-errors.ts';

const TOKEN = 'dGFibGUtdG9rZW4tb2YtYS1xci1jb2RlLTEyMzQ1Njc4OTA';
const VENUE = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';

describe('pagePattern()', () => {
  it.each([
    ['/', '/'],
    [`/t/${TOKEN}`, '/t/[token]'],
    ['/t/short', '/t/[token]'],
    [`/venues/${VENUE}/admin/menu`, '/venues/[id]/admin/menu'],
    ['/reset-password', '/reset-password'],
    ['/Ana%20Horvat/x', '/[id]/x'],
  ])('%s is %s', (path, pattern) => {
    expect(pagePattern(path)).toBe(pattern);
    expect(clientErrorSchema.shape.page.safeParse(pattern).success).toBe(true);
  });
});

describe('clientErrorReport()', () => {
  it('has the name, message, stack and the pattern of the page, and passes the API', () => {
    const report = clientErrorReport(new TypeError('x is undefined'), `/t/${TOKEN}`);
    expect(Object.keys(report ?? {}).sort()).toEqual(['message', 'name', 'page', 'stack']);
    expect(report).toMatchObject({ name: 'TypeError', page: '/t/[token]' });
    expect(clientErrorSchema.safeParse(report).success).toBe(true);
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });

  it('is bounded and leaves out what is not an error of ours', () => {
    const long = clientErrorReport(new Error('x'.repeat(5000)), '/');
    expect(clientErrorSchema.safeParse(long).success).toBe(true);
    for (const error of [
      new TypeError('Failed to fetch'),
      new TypeError('Load failed'),
      new DOMException('stopped', 'AbortError'),
      'a thrown text',
      undefined,
    ]) {
      expect(clientErrorReport(error, '/menu')).toBeUndefined();
    }
    const extension = new Error('boom');
    extension.stack = 'Error: boom\n at chrome-extension://abc/x.js:1:1';
    expect(clientErrorReport(extension, '/menu')).toBeUndefined();
  });
});

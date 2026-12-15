import { describe, expect, it } from 'vitest';
import { displayDateTime, displayDay, displayMoney, displayTime } from './format.ts';

/** Intl writes no-break spaces (also the narrow one); the words are what matters here. */
const plain = (text: string) => text.replace(/\s/gu, ' ');
const INSTANT = '2026-12-10T13:05:00.000Z';

describe('amounts, dates and times by language (A-216)', () => {
  it('Croatian', () => {
    expect(plain(displayMoney(123_450, 'EUR', 'hr'))).toMatch(/^1\.234,50 €$/);
    expect(displayTime(INSTANT, 'Europe/Zagreb', 'hr')).toBe('14:05');
    expect(plain(displayDateTime(INSTANT, 'Europe/Zagreb', 'hr'))).toMatch(
      /^10\. 12\. 2026\. 14:05$/,
    );
    expect(plain(displayDay('2026-12-10', 'hr'))).toBe('10. 12. 2026.');
    expect(plain(displayDay('2026-09-10', 'hr'))).toBe('10. 9. 2026.');
    expect(plain(displayDay('2025-05-02', 'hr'))).toBe('2. 5. 2025.');
  });

  it('English: euros stay, the month is in letters', () => {
    expect(displayMoney(123_450, 'EUR', 'en')).toBe('€1,234.50');
    expect(displayTime(INSTANT, 'Europe/Zagreb', 'en')).toBe('14:05');
    expect(plain(displayDateTime(INSTANT, 'Europe/Zagreb', 'en'))).toBe('10 Dec 2026, 14:05');
    expect(plain(displayDay('2026-12-10', 'en'))).toBe('10 Dec 2026');
    expect(plain(displayDay('2026-09-10', 'en'))).toBe('10 Sep 2026');
  });

  it('what is not a date stays as it is, or empty', () => {
    expect(displayDay('?', 'en')).toBe('?');
    expect(displayTime('?', 'Europe/Zagreb', 'en')).toBe('');
  });
});

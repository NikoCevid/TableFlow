import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { browserLocale, chooseLocale, localeCookie, surfaceOf } from './choose-locale.ts';

describe('browserLocale (A-216)', () => {
  it.each([
    ['hr-HR,hr;q=0.9,en-US;q=0.8,en;q=0.7', 'hr'],
    ['hr', 'hr'],
    ['en-GB,en;q=0.9', 'en'],
    ['de-DE,de;q=0.9,en;q=0.8', 'en'],
    // Nothing of ours in the list: English, not Croatian.
    ['de-DE,de;q=0.9', 'en'],
    ['ja', 'en'],
    ['sl,it;q=0.9', 'en'],
    // Someone who reads Croatian before English gets Croatian.
    ['de,hr;q=0.8,en;q=0.5', 'hr'],
    // Weights, not the order written; q=0 is "not this one".
    ['en;q=0.4,hr;q=0.9', 'hr'],
    ['hr;q=0,en;q=0.1', 'en'],
    ['HR-hr', 'hr'],
  ])('%s -> %s', (header, locale) => {
    expect(browserLocale(header)).toBe(locale);
  });

  it('names no language at all (a health check, "*", nonsense): Croatian', () => {
    for (const header of [null, '', '*', ' , ;q=1', '<script>']) {
      expect(browserLocale(header)).toBe('hr');
    }
  });
});

describe('chooseLocale (A-216)', () => {
  const request = (pathname: string, cookies: Record<string, string>, acceptLanguage: string) =>
    chooseLocale({ pathname, cookie: (name) => cookies[name], acceptLanguage });

  it("a guest's own choice goes before the browser's language", () => {
    expect(request('/menu', {}, 'en')).toBe('en');
    expect(request('/menu', { tf_lang: 'hr' }, 'en')).toBe('hr');
    expect(request('/t/abc', { tf_lang: 'en' }, 'hr')).toBe('en');
  });

  it('a cookie with anything else in it counts for nothing', () => {
    for (const value of ['de', '', 'EN', '../../etc/passwd', 'constructor']) {
      expect(request('/menu', { tf_lang: value }, 'hr')).toBe('hr');
      expect(request('/venues', { tf_staff_lang: value }, 'en')).toBe('hr');
    }
  });

  it('staff: Croatian until they choose, whatever the browser says; guests and staff choose apart', () => {
    expect(request('/login', {}, 'en-US')).toBe('hr');
    expect(request('/venues/1/orders', { tf_staff_lang: 'en' }, 'hr')).toBe('en');
    expect(request('/venues/1/orders', { tf_lang: 'en' }, 'en')).toBe('hr');
    expect(request('/menu', { tf_staff_lang: 'en' }, 'hr')).toBe('hr');
  });
});

describe('surfaceOf', () => {
  it('knows every page folder of the app', () => {
    const folders = (group: string) =>
      readdirSync(new URL(`../app/${group}`, import.meta.url), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `/${entry.name}/x`);
    for (const group of ['(staff)', '(waiter)', '(admin)']) {
      for (const path of folders(group)) expect(surfaceOf(path), path).toBe('staff');
    }
    // The legal pages (A-218) are a guest's: the browser's language before anyone chooses.
    for (const group of ['(guest)', '(legal)']) {
      for (const path of folders(group)) expect(surfaceOf(path), path).toBe('guest');
    }
    expect(surfaceOf('/')).toBe('staff');
    expect(surfaceOf('/t/abc')).toBe('guest');
    expect(surfaceOf('/loginx')).toBe('guest');
  });
});

describe('localeCookie', () => {
  it('holds the language only; Secure on https', () => {
    expect(localeCookie('guest', 'en', false)).toBe(
      'tf_lang=en; Path=/; Max-Age=31536000; SameSite=Lax',
    );
    expect(localeCookie('staff', 'hr', true)).toBe(
      'tf_staff_lang=hr; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    );
  });
});

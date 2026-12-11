import { describe, expect, it } from 'vitest';
import {
  THEME_COOKIE_MAX_AGE,
  chooseTheme,
  readCookie,
  themeCookie,
  themeSurfaceOf,
} from './theme.ts';

const from = (cookies: Record<string, string>) => (name: string) => cookies[name];

describe('which page has a night mode (A-222)', () => {
  it.each(['/menu', '/cart', '/orders', '/orders/1', '/t', '/t/abc', '/privatnost', '/uvjeti'])(
    "%s follows the guest's choice",
    (path) => {
      expect(themeSurfaceOf(path)).toBe('guest');
      expect(chooseTheme(path, from({ tf_theme: 'dark', tf_staff_theme: 'light' }))).toBe('dark');
    },
  );

  it.each(['/venues/1/orders', '/venues/1/floor-plan', '/venues/1/admin/live'])(
    "%s follows the device's choice",
    (path) => {
      expect(themeSurfaceOf(path)).toBe('staff');
      expect(chooseTheme(path, from({ tf_theme: 'light', tf_staff_theme: 'dark' }))).toBe('dark');
    },
  );

  it.each([
    '/',
    '/login',
    '/venues',
    '/venues/1/admin',
    '/venues/1/admin/orders',
    '/venues/1/admin/tables/print',
    '/platform',
    '/platform/venues/1/materials/stands',
  ])('%s is always light', (path) => {
    expect(themeSurfaceOf(path)).toBeNull();
    expect(chooseTheme(path, from({ tf_theme: 'dark', tf_staff_theme: 'dark' }))).toBe('light');
  });
});

describe('the choice', () => {
  it('is the device setting until somebody chooses, and for an unknown value', () => {
    expect(chooseTheme('/menu', from({}))).toBe('auto');
    expect(chooseTheme('/menu', from({ tf_theme: 'sepia"><script>' }))).toBe('auto');
  });

  it('is kept for a year in a cookie that holds one word', () => {
    expect(THEME_COOKIE_MAX_AGE).toBe(365 * 24 * 60 * 60);
    expect(themeCookie('guest', 'dark', true)).toBe(
      'tf_theme=dark; Path=/; Max-Age=31536000; SameSite=Lax; Secure',
    );
    expect(themeCookie('staff', 'auto', false)).toBe(
      'tf_staff_theme=auto; Path=/; Max-Age=31536000; SameSite=Lax',
    );
  });

  it('is read back by its whole name', () => {
    expect(readCookie('a=1; tf_staff_theme=dark; tf_theme=light', 'tf_theme')).toBe('light');
    expect(readCookie('', 'tf_theme')).toBeUndefined();
  });
});

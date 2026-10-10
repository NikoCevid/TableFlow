import { describe, expect, it } from 'vitest';
import { parseApiOrigin } from './env.ts';
import { reconnectDelay } from './realtime.ts';

describe('parseApiOrigin', () => {
  it('accepts an https origin, and http only on localhost', () => {
    expect(parseApiOrigin('https://api.example.hr')).toBe('https://api.example.hr');
    expect(parseApiOrigin('https://api.example.hr/')).toBe('https://api.example.hr');
    expect(parseApiOrigin('http://localhost:3001')).toBe('http://localhost:3001');
    expect(parseApiOrigin('http://127.0.0.1:3001')).toBe('http://127.0.0.1:3001');
  });

  it.each([
    undefined,
    '',
    'api.example.hr',
    'http://api.example.hr',
    'https://api.example.hr/api',
    'https://user:pw@api.example.hr',
    'ftp://api.example.hr',
    'https://api.example.hr?x=1',
  ])('refuses %j', (value) => {
    expect(() => parseApiOrigin(value)).toThrow();
  });
});

describe('reconnectDelay', () => {
  it('grows, is jittered and capped at 30 s', () => {
    expect(reconnectDelay(1, () => 0)).toBe(1000);
    expect(reconnectDelay(1, () => 1)).toBe(2000);
    expect(reconnectDelay(10, () => 1)).toBe(30_000);
    expect(reconnectDelay(10, () => 0)).toBe(15_000);
  });
});

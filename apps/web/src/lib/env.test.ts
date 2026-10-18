import { describe, expect, it } from 'vitest';
import { parseApiOrigin, parseStorageUploadOrigin } from './env.ts';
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

describe('parseStorageUploadOrigin', () => {
  it('is optional; when set, an https origin only (http on localhost)', () => {
    expect(parseStorageUploadOrigin(undefined)).toBeUndefined();
    expect(parseStorageUploadOrigin(' ')).toBeUndefined();
    expect(parseStorageUploadOrigin('https://media.s3.eu-central-1.amazonaws.com')).toBe(
      'https://media.s3.eu-central-1.amazonaws.com',
    );
    expect(parseStorageUploadOrigin('http://localhost:9000')).toBe('http://localhost:9000');
    expect(() => parseStorageUploadOrigin('http://media.example.hr')).toThrow(
      /NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN/,
    );
    expect(() => parseStorageUploadOrigin('https://media.example.hr/bucket')).toThrow();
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

import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, newNonce } from './csp.ts';

const directives = (policy: string) =>
  Object.fromEntries(
    policy.split('; ').map((part) => {
      const [name = '', ...values] = part.split(' ');
      return [name, values];
    }),
  );

describe('contentSecurityPolicy', () => {
  it('production: scripts only with the nonce, never inline or eval', () => {
    const csp = directives(
      contentSecurityPolicy({
        nonce: 'abc123==',
        apiOrigin: 'https://api.example.hr',
        development: false,
      }),
    );
    expect(csp['script-src']).toEqual(["'self'", "'nonce-abc123=='", "'strict-dynamic'"]);
    expect(csp['style-src-elem']).toEqual(["'self'", "'nonce-abc123=='"]);
    expect(csp['style-src-attr']).toEqual(["'unsafe-inline'"]);
    expect(csp['connect-src']).toEqual([
      "'self'",
      'https://api.example.hr',
      'wss://api.example.hr',
    ]);
    expect(csp['frame-ancestors']).toEqual(["'none'"]);
    expect(csp['object-src']).toEqual(["'none'"]);
    expect(csp['base-uri']).toEqual(["'none'"]);
    expect(csp).toHaveProperty('upgrade-insecure-requests');
    for (const [name, values] of Object.entries(csp)) {
      if (name === 'style-src-attr') continue;
      expect(values, name).not.toContain("'unsafe-inline'");
      expect(values, name).not.toContain("'unsafe-eval'");
      expect(values, name).not.toContain('*');
    }
  });

  it('development: eval for React debugging, no upgrade on http', () => {
    const csp = directives(
      contentSecurityPolicy({ nonce: 'n', apiOrigin: 'http://localhost:3001', development: true }),
    );
    expect(csp['script-src']).toContain("'unsafe-eval'");
    expect(csp).not.toHaveProperty('upgrade-insecure-requests');
    expect(csp['connect-src']).toContain('ws://localhost:3001');
  });

  it('allows the storage host for pre-signed uploads, and nothing else', () => {
    const csp = directives(
      contentSecurityPolicy({
        nonce: 'n',
        apiOrigin: 'https://api.example.hr',
        storageUploadOrigin: 'https://tableflow-media.s3.eu-central-1.amazonaws.com',
        development: false,
      }),
    );
    expect(csp['connect-src']).toEqual([
      "'self'",
      'https://api.example.hr',
      'wss://api.example.hr',
      'https://tableflow-media.s3.eu-central-1.amazonaws.com',
    ]);
    expect(csp['img-src']).not.toContain('https://tableflow-media.s3.eu-central-1.amazonaws.com');
  });
});

describe('newNonce', () => {
  it('128 random bits, different every time', () => {
    const nonces = new Set(Array.from({ length: 1000 }, () => newNonce()));
    expect(nonces.size).toBe(1000);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});

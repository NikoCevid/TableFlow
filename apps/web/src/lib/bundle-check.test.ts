import { describe, expect, it } from 'vitest';
import { findSecretPatterns, findSecretValues, secretsOf } from './bundle-check.ts';

const clean = [
  { path: 'chunks/app.js', content: 'fetch("http://localhost:3001/api/v1/health");' },
  { path: 'css/app.css', content: 'body{margin:0}' },
];
const leaked = [
  ...clean,
  { path: 'chunks/leak.js', content: 'const u="postgresql://user:pass@db.example.hr:5432/tf";' },
];

describe('findSecretValues (default mode)', () => {
  const secrets = secretsOf({
    DATABASE_URL: 'postgresql://user:pass@db.example.hr:5432/tf',
    REDIS_URL: 'short',
    NEXT_PUBLIC_API_ORIGIN: 'http://localhost:3001',
  });

  it('looks only for server secrets that are long enough', () => {
    expect(secrets.map((secret) => secret.name)).toEqual(['DATABASE_URL']);
  });

  it('a clean bundle passes', () => {
    expect(findSecretValues(clean, secrets)).toEqual([]);
  });

  it('a bundle with a secret value fails, naming the variable and the file only', () => {
    const findings = findSecretValues(leaked, secrets);
    expect(findings).toEqual(['DATABASE_URL in chunks/leak.js']);
    expect(findings.join('\n')).not.toContain('pass');
  });
});

describe('findSecretPatterns (image mode)', () => {
  it('a clean bundle passes', () => {
    expect(findSecretPatterns(clean)).toEqual([]);
  });

  it('a bundle with a database URL fails, naming the pattern and the file only', () => {
    const findings = findSecretPatterns(leaked);
    expect(findings).toEqual(['postgresql:// in chunks/leak.js']);
    expect(findings.join('\n')).not.toContain('pass');
  });

  it('finds Redis URLs, private keys and assigned server variables', () => {
    const findings = findSecretPatterns([
      { path: 'a.js', content: 'x="rediss://:pw@cache:6380"' },
      { path: 'b.js', content: '"-----BEGIN PRIVATE KEY-----"' },
      { path: 'c.js', content: 'IP_HASH_SECRET=abc;WORKER_DATABASE_URL = "x"' },
    ]);
    expect(findings).toEqual([
      'rediss:// in a.js',
      '-----BEGIN (private key) in b.js',
      'WORKER_DATABASE_URL= in c.js',
      'IP_HASH_SECRET= in c.js',
    ]);
  });
});

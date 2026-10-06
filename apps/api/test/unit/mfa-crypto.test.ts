import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeMfaKey,
  decryptMfaSecret,
  encryptMfaSecret,
} from '../../src/modules/auth/mfa-crypto.ts';

const key = randomBytes(32);
const USER = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const OTHER_USER = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';

describe('MFA secret envelope (AES-256-GCM, AAD = user id)', () => {
  it('round-trips a secret', () => {
    const secret = randomBytes(20);
    const envelope = encryptMfaSecret(secret, key, USER);
    expect(decryptMfaSecret(envelope, key, USER).equals(secret)).toBe(true);
  });

  it('has the shape the database CHECK expects and does not contain the secret', () => {
    const secret = Buffer.from('JBSWY3DPEHPK3PXPJBSW');
    const envelope = encryptMfaSecret(secret, key, USER);
    expect(envelope).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{22}$/);
    expect(envelope).not.toContain(secret.toString());
    expect(envelope).not.toContain(secret.toString('base64url'));
  });

  it('uses a fresh IV every time: the same secret encrypts differently', () => {
    const secret = randomBytes(20);
    const envelopes = new Set(
      Array.from({ length: 50 }, () => encryptMfaSecret(secret, key, USER)),
    );
    expect(envelopes.size).toBe(50);
    expect(new Set([...envelopes].map((envelope) => envelope.split('.')[0])).size).toBe(50);
  });

  it('does not decrypt for another user (the envelope cannot be moved between rows)', () => {
    const envelope = encryptMfaSecret(randomBytes(20), key, USER);
    expect(() => decryptMfaSecret(envelope, key, OTHER_USER)).toThrow();
  });

  it('does not decrypt with another key', () => {
    const envelope = encryptMfaSecret(randomBytes(20), key, USER);
    expect(() => decryptMfaSecret(envelope, randomBytes(32), USER)).toThrow();
  });

  it('detects tampering with any part', () => {
    const envelope = encryptMfaSecret(randomBytes(20), key, USER);
    const [iv = '', ciphertext = '', tag = ''] = envelope.split('.');
    const flip = (part: string) =>
      part.startsWith('A') ? `B${part.slice(1)}` : `A${part.slice(1)}`;
    for (const forged of [
      `${flip(iv)}.${ciphertext}.${tag}`,
      `${iv}.${flip(ciphertext)}.${tag}`,
      `${iv}.${ciphertext}.${flip(tag)}`,
    ]) {
      expect(() => decryptMfaSecret(forged, key, USER)).toThrow();
    }
  });

  it.each(['', 'only-one-part', 'two.parts', 'a.b.c.d', 'AAAA.BBBB.CCCC'])(
    'rejects the malformed envelope %j',
    (envelope) => {
      expect(() => decryptMfaSecret(envelope, key, USER)).toThrow();
    },
  );

  it('refuses a truncated authentication tag', () => {
    const envelope = encryptMfaSecret(randomBytes(20), key, USER);
    const [iv = '', ciphertext = '', tag = ''] = envelope.split('.');
    expect(() => decryptMfaSecret(`${iv}.${ciphertext}.${tag.slice(0, 6)}`, key, USER)).toThrow(
      'Malformed',
    );
  });

  it('decodeMfaKey accepts exactly 32 bytes', () => {
    expect(decodeMfaKey(Buffer.alloc(32, 1).toString('base64'))).toHaveLength(32);
    expect(() => decodeMfaKey(Buffer.alloc(16, 1).toString('base64'))).toThrow();
    expect(() => decodeMfaKey('')).toThrow();
  });
});

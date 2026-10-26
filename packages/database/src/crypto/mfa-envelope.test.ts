import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeMfaKey,
  decryptMfaSecret,
  encryptMfaSecret,
  mfaKeyId,
  mfaKeyring,
  needsReencryption,
} from './mfa-envelope.ts';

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
    expect(envelope).toMatch(
      /^v2\.[0-9a-f]{16}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{22}$/,
    );
    expect(envelope.split('.')[1]).toBe(mfaKeyId(key));
    expect(envelope).not.toContain(secret.toString());
    expect(envelope).not.toContain(secret.toString('base64url'));
  });

  it('uses a fresh IV every time: the same secret encrypts differently', () => {
    const secret = randomBytes(20);
    const envelopes = new Set(
      Array.from({ length: 50 }, () => encryptMfaSecret(secret, key, USER)),
    );
    expect(envelopes.size).toBe(50);
    expect(new Set([...envelopes].map((envelope) => envelope.split('.')[2])).size).toBe(50);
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
    const [version = '', id = '', iv = '', ciphertext = '', tag = ''] = envelope.split('.');
    const v2 = `${version}.${id}`;
    const flip = (part: string) =>
      part.startsWith('A') ? `B${part.slice(1)}` : `A${part.slice(1)}`;
    for (const forged of [
      `${v2}.${flip(iv)}.${ciphertext}.${tag}`,
      `${v2}.${iv}.${flip(ciphertext)}.${tag}`,
      `${v2}.${iv}.${ciphertext}.${flip(tag)}`,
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
    const [, , iv = '', ciphertext = '', tag = ''] = envelope.split('.');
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

/** A v1 envelope exactly as written before phase 13 (no version, no key id). */
function legacyEnvelope(secret: Buffer, legacyKey: Buffer, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', legacyKey, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(userId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [iv, ciphertext, cipher.getAuthTag()].map((part) => part.toString('base64url')).join('.');
}

describe('MFA key rotation (A-171)', () => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const ring = mfaKeyring(newKey.toString('base64'), [oldKey.toString('base64')]);

  it('a v1 envelope still decrypts, with the current or a previous key', () => {
    const secret = randomBytes(20);
    expect(decryptMfaSecret(legacyEnvelope(secret, oldKey, USER), ring, USER).equals(secret)).toBe(
      true,
    );
    expect(decryptMfaSecret(legacyEnvelope(secret, newKey, USER), ring, USER).equals(secret)).toBe(
      true,
    );
    expect(() =>
      decryptMfaSecret(legacyEnvelope(secret, randomBytes(32), USER), ring, USER),
    ).toThrow('any configured key');
  });

  it('encrypts only with the current key; a previous key still decrypts what it wrote', () => {
    const secret = randomBytes(20);
    const written = encryptMfaSecret(secret, oldKey, USER);
    expect(decryptMfaSecret(written, ring, USER).equals(secret)).toBe(true);
    expect(encryptMfaSecret(secret, ring, USER).split('.')[1]).toBe(mfaKeyId(newKey));
    expect(() => decryptMfaSecret(written, newKey, USER)).toThrow('unknown key');
  });

  it('tells which envelopes must be rewritten', () => {
    const secret = randomBytes(20);
    expect(needsReencryption(legacyEnvelope(secret, newKey, USER), ring)).toBe(true);
    expect(needsReencryption(encryptMfaSecret(secret, oldKey, USER), ring)).toBe(true);
    expect(needsReencryption(encryptMfaSecret(secret, ring, USER), ring)).toBe(false);
  });

  it('the key id names the key without revealing it', () => {
    expect(mfaKeyId(newKey)).toMatch(/^[0-9a-f]{16}$/);
    expect(mfaKeyId(newKey)).not.toBe(mfaKeyId(oldKey));
    expect(newKey.toString('hex')).not.toContain(mfaKeyId(newKey));
  });
});

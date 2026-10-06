import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for TOTP secrets.
 *
 *   <iv>.<ciphertext>.<tag>     each part base64url
 *
 * The user id is bound as additional authenticated data, so a ciphertext
 * copied onto another user's row does not decrypt. A fresh 96-bit IV is drawn
 * for every encryption.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function decodeMfaKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('MFA encryption key must be 32 bytes');
  return key;
}

export function encryptMfaSecret(secret: Buffer, key: Buffer, userId: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(userId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [iv, ciphertext, cipher.getAuthTag()].map((part) => part.toString('base64url')).join('.');
}

/** Throws when the envelope is malformed, was tampered with, or belongs to another user or key. */
export function decryptMfaSecret(envelope: string, key: Buffer, userId: string): Buffer {
  const parts = envelope.split('.');
  if (parts.length !== 3) throw new Error('Malformed MFA secret envelope');
  const [iv, ciphertext, tag] = parts.map((part) => Buffer.from(part, 'base64url')) as [
    Buffer,
    Buffer,
    Buffer,
  ];
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES)
    throw new Error('Malformed MFA secret envelope');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(userId, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

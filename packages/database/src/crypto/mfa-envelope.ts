import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for TOTP secrets, with key rotation (A-171).
 *
 *   v2.<key id>.<iv>.<ciphertext>.<tag>    written since phase 13
 *   <iv>.<ciphertext>.<tag>                 v1, written before (no key id)
 *
 * Parts are base64url; the key id is the first 16 hex characters of the key's
 * SHA-256 (it names the key, it reveals nothing usable about it). The user id
 * is bound as additional authenticated data, so a ciphertext copied onto
 * another user's row does not decrypt. A fresh 96-bit IV for every encryption.
 *
 * A keyring has the CURRENT key (the only one that encrypts) and PREVIOUS keys
 * (decrypt only) while a rotation is in progress: `ops reencrypt-mfa` rewrites
 * every stored secret with the current key, after which the previous keys are
 * removed from the configuration.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v2';

export interface MfaKeyring {
  readonly current: Buffer;
  readonly previous: readonly Buffer[];
}

export function decodeMfaKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('MFA encryption key must be 32 bytes');
  return key;
}

export function mfaKeyring(current: string, previous: readonly string[] = []): MfaKeyring {
  return { current: decodeMfaKey(current), previous: previous.map(decodeMfaKey) };
}

export function mfaKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

const asKeyring = (keys: MfaKeyring | Buffer): MfaKeyring =>
  Buffer.isBuffer(keys) ? { current: keys, previous: [] } : keys;

export function encryptMfaSecret(
  secret: Buffer,
  keys: MfaKeyring | Buffer,
  userId: string,
): string {
  const key = asKeyring(keys).current;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(userId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return [
    VERSION,
    mfaKeyId(key),
    ...[iv, ciphertext, cipher.getAuthTag()].map((part) => part.toString('base64url')),
  ].join('.');
}

interface Parsed {
  readonly keyId: string | undefined;
  readonly iv: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

function parse(envelope: string): Parsed {
  const parts = envelope.split('.');
  let keyId: string | undefined;
  let body = parts;
  if (parts.length === 5 && parts[0] === VERSION && /^[0-9a-f]{16}$/.test(parts[1] ?? '')) {
    keyId = parts[1];
    body = parts.slice(2);
  } else if (parts.length !== 3) {
    throw new Error('Malformed MFA secret envelope');
  }
  const [iv, ciphertext, tag] = body.map((part) => Buffer.from(part, 'base64url')) as [
    Buffer,
    Buffer,
    Buffer,
  ];
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error('Malformed MFA secret envelope');
  }
  return { keyId, iv, ciphertext, tag };
}

function open(parsed: Parsed, key: Buffer, userId: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(userId, 'utf8'));
  decipher.setAuthTag(parsed.tag);
  return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
}

/** Throws when the envelope is malformed, was tampered with, or belongs to another user or to no key of the ring. */
export function decryptMfaSecret(
  envelope: string,
  keys: MfaKeyring | Buffer,
  userId: string,
): Buffer {
  const ring = asKeyring(keys);
  const parsed = parse(envelope);
  const candidates = [ring.current, ...ring.previous];
  if (parsed.keyId !== undefined) {
    const key = candidates.find((candidate) => mfaKeyId(candidate) === parsed.keyId);
    if (key === undefined) throw new Error('MFA secret envelope of an unknown key');
    return open(parsed, key, userId);
  }
  // v1: no key id, so every key of the ring is tried (the tag tells which is right).
  for (const key of candidates) {
    try {
      return open(parsed, key, userId);
    } catch {
      // not this key
    }
  }
  throw new Error('MFA secret envelope does not decrypt with any configured key');
}

/** True when the envelope should be rewritten with the current key (v1, or another key). */
export function needsReencryption(envelope: string, keys: MfaKeyring | Buffer): boolean {
  const { keyId } = parse(envelope);
  return keyId !== mfaKeyId(asKeyring(keys).current);
}

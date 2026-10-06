import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ARGON2ID_PARAMS,
  RECOVERY_CODE_ALPHABET,
  checkPasswordPolicy,
  normaliseRecoveryCode,
  recoveryCodeFromBytes,
} from './auth.ts';

describe('ARGON2ID_PARAMS', () => {
  it('is exactly the OWASP minimum the specification fixes', () => {
    expect(ARGON2ID_PARAMS).toEqual({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
      outputLen: 32,
    });
  });
});

describe('checkPasswordPolicy()', () => {
  it('accepts a 12-character password with enough variety', () => {
    expect(checkPasswordPolicy('correct-horse')).toEqual([]);
    expect(checkPasswordPolicy('abcde1234567')).toEqual([]);
    expect(checkPasswordPolicy('š'.repeat(8) + 'abcd')).toEqual([]); // 12 code points, 5 distinct
  });

  it.each([
    ['', ['too_short', 'too_few_distinct_characters']],
    ['short1234', ['too_short']],
    ['a'.repeat(11) + 'b', ['too_few_distinct_characters']],
    ['aaaabbbbcccc', ['too_few_distinct_characters']],
    ['abababababab', ['too_few_distinct_characters']],
    ['abcde'.repeat(26), ['too_long']],
  ])('rejects %j with %j', (password, expected) => {
    expect(checkPasswordPolicy(password)).toEqual(expected);
  });

  it('accepts exactly 128 characters and rejects 129', () => {
    expect(checkPasswordPolicy('abcdefgh'.repeat(16))).toEqual([]);
    expect(checkPasswordPolicy(`${'abcdefgh'.repeat(16)}x`)).toEqual(['too_long']);
  });

  it('counts code points, not UTF-16 units', () => {
    // 11 emoji are 22 UTF-16 units but only 11 characters.
    expect(checkPasswordPolicy('😀😁😂🤣😃😄😅😆😉😊😋')).toEqual(['too_short']);
  });

  it('rejects a password equal to the e-mail, ignoring case and surrounding spaces', () => {
    expect(checkPasswordPolicy('ana.horvat@example.com', 'ana.horvat@example.com')).toEqual([
      'equals_email',
    ]);
    expect(checkPasswordPolicy(' Ana.Horvat@Example.com ', 'ana.horvat@example.com')).toEqual([
      'equals_email',
    ]);
    expect(checkPasswordPolicy('ana.horvat@example.com!', 'ana.horvat@example.com')).toEqual([]);
  });
});

describe('recovery codes', () => {
  it('the alphabet has no ambiguous characters', () => {
    expect(RECOVERY_CODE_ALPHABET).toHaveLength(31);
    expect(new Set(RECOVERY_CODE_ALPHABET).size).toBe(31);
    for (const ambiguous of ['0', 'O', '1', 'I', 'L'])
      expect(RECOVERY_CODE_ALPHABET).not.toContain(ambiguous);
  });

  it('formats ten bytes as XXXXX-XXXXX', () => {
    expect(recoveryCodeFromBytes(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))).toBe(
      'ABCDE-FGHJK',
    );
    expect(recoveryCodeFromBytes(new Uint8Array(10).fill(30))).toBe('99999-99999');
    expect(recoveryCodeFromBytes(new Uint8Array(10).fill(31))).toBe('AAAAA-AAAAA');
  });

  it('rejects biased bytes instead of wrapping them', () => {
    // 248 = 8 * 31 is the first value that would over-represent the start of the alphabet.
    expect(recoveryCodeFromBytes(new Uint8Array(10).fill(247))).toBe('99999-99999');
    expect(recoveryCodeFromBytes(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 248]))).toBeUndefined();
    expect(recoveryCodeFromBytes(new Uint8Array(10).fill(255))).toBeUndefined();
    expect(() => recoveryCodeFromBytes(new Uint8Array(9))).toThrow(RangeError);
  });

  it('normalises what a person types', () => {
    expect(normaliseRecoveryCode('abcde-fghjk')).toBe('ABCDE-FGHJK');
    expect(normaliseRecoveryCode(' ABCDE FGHJK ')).toBe('ABCDE-FGHJK');
    expect(normaliseRecoveryCode('ABCDEFGHJK')).toBe('ABCDE-FGHJK');
    expect(normaliseRecoveryCode('abc-de-fgh-jk')).toBe('ABCDE-FGHJK');
  });

  it.each([
    '',
    'ABCDE-FGHJ',
    'ABCDE-FGHJKM',
    'ABCDE-FGHJ0',
    'ABCDE-FGHJI',
    'ABCDE_FGHJK',
    '123456',
  ])('rejects %j', (input) => {
    expect(normaliseRecoveryCode(input)).toBeUndefined();
  });

  it('property: every generated code survives normalisation unchanged', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 10, maxLength: 10, max: 247 }), (bytes) => {
        const code = recoveryCodeFromBytes(bytes);
        expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
        expect(normaliseRecoveryCode(code ?? '')).toBe(code);
        expect(normaliseRecoveryCode((code ?? '').toLowerCase().replace('-', ' '))).toBe(code);
      }),
    );
  });
});

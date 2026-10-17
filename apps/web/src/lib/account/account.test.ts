import { describe, expect, it } from 'vitest';
import { newPasswordErrors } from './password.ts';
import { parseTokenFragment } from './fragment-token.ts';

const TOKEN = 'A'.repeat(21) + '_-' + 'z9'.repeat(10);

describe('parseTokenFragment()', () => {
  it('reads a well-formed token from the fragment', () => {
    expect(TOKEN).toHaveLength(43);
    expect(parseTokenFragment(`#token=${TOKEN}`)).toBe(TOKEN);
    expect(parseTokenFragment(`token=${TOKEN}`)).toBe(TOKEN);
    expect(parseTokenFragment(`#other=1&token=${TOKEN}`)).toBe(TOKEN);
  });

  it('ignores anything else', () => {
    for (const hash of [
      '',
      '#',
      '#token=',
      `#token=${TOKEN}x`,
      `#token=${TOKEN.slice(1)}`,
      `#token=${TOKEN.slice(0, 42)}=`,
      '#token=<script>',
      `#tok=${TOKEN}`,
    ]) {
      expect(parseTokenFragment(hash), hash).toBeNull();
    }
  });
});

describe('newPasswordErrors()', () => {
  it('accepts a policy-compliant password typed twice', () => {
    expect(newPasswordErrors('correct-horse', 'correct-horse')).toEqual({});
  });

  it('reports the first broken rule of the shared policy', () => {
    expect(newPasswordErrors('short', 'short')).toEqual({ newPassword: 'too_short' });
    expect(newPasswordErrors('aaaaaaaaaaaa', 'aaaaaaaaaaaa')).toEqual({
      newPassword: 'too_few_distinct_characters',
    });
    expect(newPasswordErrors('ana@kafic.hr', 'ana@kafic.hr', 'ana@kafic.hr')).toEqual({
      newPassword: 'equals_email',
    });
  });

  it('reports a mismatch only for an otherwise valid password, on the named field', () => {
    expect(newPasswordErrors('correct-horse', 'correct-horsE')).toEqual({ confirm: 'mismatch' });
    expect(newPasswordErrors('short', 'x', undefined, 'password')).toEqual({
      password: 'too_short',
    });
  });
});

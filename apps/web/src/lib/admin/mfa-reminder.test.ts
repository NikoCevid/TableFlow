import { ROLES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import hr from '../../../messages/hr.json' with { type: 'json' };
import { showsMfaReminder } from './mfa-reminder.ts';

describe('the reminder to turn on a second factor (A-204)', () => {
  it('only an OWNER without a factor sees it', () => {
    const off = { enrolled: false, required: false };
    expect(ROLES.filter((role) => showsMfaReminder([role], off))).toEqual(['OWNER']);
    // An owner who also waits tables is still an owner (A-213 B16).
    expect(showsMfaReminder(['OWNER', 'WAITER'], off)).toBe(true);
    expect(showsMfaReminder(['OWNER'], { enrolled: true, required: false })).toBe(false);
    // A platform administrator (no role here) must have one anyway.
    expect(showsMfaReminder(null, off)).toBe(false);
    expect(showsMfaReminder(['OWNER'], { enrolled: false, required: true })).toBe(false);
  });

  it('says it in Croatian and points to "Moj račun"', () => {
    expect(hr.admin.mfaReminder.text).toMatch(/^Zaštitite račun drugim faktorom/);
    expect(hr.admin.mfaReminder.link).toContain('Moj račun');
  });
});

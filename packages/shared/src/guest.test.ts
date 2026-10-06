import { describe, expect, it } from 'vitest';
import { GUEST_COOKIE_NAME, MAX_QR_GRACE_MINUTES, isQrCodeUsable, qrUrl } from './guest.ts';
import { SESSION_COOKIE_NAME } from './auth.ts';

describe('guest access', () => {
  it('guests and staff never share a cookie', () => {
    expect(GUEST_COOKIE_NAME).not.toBe(SESSION_COOKIE_NAME);
  });

  it('builds the QR URL with the token in the path and nothing else', () => {
    expect(qrUrl('https://app.example.com', 'T'.repeat(43))).toBe(
      `https://app.example.com/t/${'T'.repeat(43)}`,
    );
  });

  it('the grace period is at most 24 hours', () => {
    expect(MAX_QR_GRACE_MINUTES).toBe(1440);
  });

  describe('isQrCodeUsable', () => {
    const now = new Date('2026-10-06T12:00:00.000Z');
    const earlier = new Date(now.getTime() - 1);
    const later = new Date(now.getTime() + 1);

    it('ACTIVE is usable whatever the grace column says', () => {
      expect(isQrCodeUsable('ACTIVE', null, now)).toBe(true);
      expect(isQrCodeUsable('ACTIVE', earlier, now)).toBe(true);
    });

    it('ROTATED is usable only strictly inside its grace period', () => {
      expect(isQrCodeUsable('ROTATED', null, now)).toBe(false);
      expect(isQrCodeUsable('ROTATED', earlier, now)).toBe(false);
      expect(isQrCodeUsable('ROTATED', now, now)).toBe(false);
      expect(isQrCodeUsable('ROTATED', later, now)).toBe(true);
    });

    it('REVOKED is never usable', () => {
      expect(isQrCodeUsable('REVOKED', null, now)).toBe(false);
      expect(isQrCodeUsable('REVOKED', later, now)).toBe(false);
    });
  });
});

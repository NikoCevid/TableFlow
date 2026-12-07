import { describe, expect, it } from 'vitest';
import {
  acceptInvitationSchema,
  changePasswordSchema,
  createInvitationSchema,
  loginSchema,
  mfaEnrollConfirmSchema,
  mfaDisableSchema,
  mfaVerifySchema,
  resetPasswordSchema,
  updateMemberSchema,
} from './auth.ts';
import { createVenueSchema, platformVenuesQuerySchema, updateVenueSchema } from './venue.ts';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;
const TOKEN = 'A'.repeat(43);

describe('loginSchema', () => {
  it('normalises the e-mail and accepts any non-empty password', () => {
    expect(loginSchema.parse({ email: ' Ana@Example.com ', password: 'x' })).toEqual({
      email: 'ana@example.com',
      password: 'x',
    });
  });

  it.each([
    {},
    { email: 'ana@example.com' },
    { email: 'ana@example.com', password: '' },
    { email: 'not-an-email', password: 'x' },
    { email: 'ana@example.com', password: 'x'.repeat(1025) },
    { email: 'ana@example.com', password: 'x', remember: true },
    { email: 'ana@example.com', password: 123 },
    { email: ['ana@example.com'], password: 'x' },
  ])('rejects %j', (value) => {
    expect(ok(loginSchema, value)).toBe(false);
  });
});

describe('password schemas do not apply the policy (the service answers WEAK_PASSWORD)', () => {
  it('accept a weak new password at the schema level', () => {
    expect(ok(changePasswordSchema, { currentPassword: 'old', newPassword: 'weak' })).toBe(true);
    expect(ok(resetPasswordSchema, { token: TOKEN, newPassword: 'weak' })).toBe(true);
  });

  it('still require a well-formed token and bounded input', () => {
    expect(ok(resetPasswordSchema, { token: 'short', newPassword: 'whatever-long' })).toBe(false);
    expect(ok(resetPasswordSchema, { token: TOKEN, newPassword: 'x'.repeat(1025) })).toBe(false);
    expect(ok(changePasswordSchema, { newPassword: 'only-new-password' })).toBe(false);
  });
});

describe('MFA schemas', () => {
  it('a TOTP code is exactly six digits', () => {
    expect(ok(mfaEnrollConfirmSchema, { code: '012345' })).toBe(true);
    for (const code of ['12345', '1234567', '12345a', ' 123456', 123456, '']) {
      expect(ok(mfaEnrollConfirmSchema, { code })).toBe(false);
    }
  });

  it('turning the second factor off takes the password and a current code', () => {
    expect(ok(mfaDisableSchema, { password: 'x', code: '123456' })).toBe(true);
    expect(ok(mfaDisableSchema, { password: '', code: '123456' })).toBe(false);
    expect(ok(mfaDisableSchema, { password: 'x' })).toBe(false);
    expect(ok(mfaDisableSchema, { password: 'x', recoveryCode: 'ABCDE-FGHJK' })).toBe(false);
  });

  it('verify takes exactly one of code or recoveryCode', () => {
    expect(ok(mfaVerifySchema, { code: '123456' })).toBe(true);
    expect(ok(mfaVerifySchema, { recoveryCode: 'ABCDE-FGHJK' })).toBe(true);
    expect(ok(mfaVerifySchema, { recoveryCode: 'abcde fghjk' })).toBe(true); // normalised by the service
    expect(ok(mfaVerifySchema, { code: '123456', recoveryCode: 'ABCDE-FGHJK' })).toBe(false);
    expect(ok(mfaVerifySchema, {})).toBe(false);
    expect(ok(mfaVerifySchema, { recoveryCode: 'x' })).toBe(false);
    expect(ok(mfaVerifySchema, { recoveryCode: 'x'.repeat(33) })).toBe(false);
  });
});

describe('invitation and member schemas', () => {
  it('createInvitationSchema accepts the two staff roles and nothing else (A-213)', () => {
    for (const role of ['OWNER', 'WAITER']) {
      expect(ok(createInvitationSchema, { email: 'new@example.com', roles: [role] })).toBe(true);
    }
    for (const role of ['MANAGER', 'KITCHEN', 'GUEST', 'PLATFORM_ADMIN', 'owner', '', undefined]) {
      expect(ok(createInvitationSchema, { email: 'new@example.com', roles: [role] })).toBe(false);
    }
    expect(ok(createInvitationSchema, { email: 'new@example.com' })).toBe(false);
    expect(
      ok(createInvitationSchema, { email: 'new@example.com', roles: ['WAITER'], venueId: 'x' }),
    ).toBe(false);
  });

  it('several roles (A-213 B16): one or more, each once; the old single `role` is gone', () => {
    const email = 'new@example.com';
    expect(ok(createInvitationSchema, { email, roles: ['OWNER', 'WAITER'] })).toBe(true);
    expect(ok(createInvitationSchema, { email, roles: ['WAITER'] })).toBe(true);
    for (const roles of [
      [],
      ['WAITER', 'WAITER'],
      ['MANAGER'],
      'WAITER',
      ['OWNER', 'WAITER', 'X'],
    ]) {
      expect(ok(createInvitationSchema, { email, roles }), JSON.stringify(roles)).toBe(false);
    }
    expect(ok(createInvitationSchema, { email, roles: ['WAITER'], role: 'WAITER' })).toBe(false);
    expect(ok(createInvitationSchema, { email, role: 'WAITER' })).toBe(false);
    expect(ok(updateMemberSchema, { roles: ['OWNER', 'WAITER'] })).toBe(true);
    expect(ok(updateMemberSchema, { roles: [] })).toBe(false);
    expect(ok(updateMemberSchema, { roles: ['OWNER'], role: 'OWNER' })).toBe(false);
    expect(ok(updateMemberSchema, { roles: ['WAITER'], status: 'ACTIVE' })).toBe(true);
    expect(ok(updateMemberSchema, { role: 'OWNER' })).toBe(false);
  });

  it('acceptInvitationSchema needs token, name and password', () => {
    expect(ok(acceptInvitationSchema, { token: TOKEN, name: 'Ana', password: 'x' })).toBe(true);
    expect(ok(acceptInvitationSchema, { token: TOKEN, name: '  ', password: 'x' })).toBe(false);
    expect(
      ok(acceptInvitationSchema, { token: TOKEN, name: 'Ana', password: 'x', role: 'OWNER' }),
    ).toBe(false);
    expect(
      ok(acceptInvitationSchema, { token: TOKEN, name: 'Ana', password: 'x', email: 'a@b.co' }),
    ).toBe(false);
  });

  it('updateMemberSchema needs at least one of roles or status and refuses anything else', () => {
    expect(ok(updateMemberSchema, { roles: ['OWNER'] })).toBe(true);
    expect(ok(updateMemberSchema, { roles: ['MANAGER'] })).toBe(false);
    expect(ok(updateMemberSchema, { status: 'DISABLED' })).toBe(true);
    expect(ok(updateMemberSchema, { roles: ['WAITER'], status: 'ACTIVE' })).toBe(true);
    expect(ok(updateMemberSchema, {})).toBe(false);
    expect(ok(updateMemberSchema, { status: 'DELETED' })).toBe(false);
    expect(ok(updateMemberSchema, { roles: ['OWNER'], userId: 'x' })).toBe(false);
    expect(ok(updateMemberSchema, { roles: ['OWNER'], venueId: 'x' })).toBe(false);
  });
});

describe('venue request schemas', () => {
  it('updateVenueSchema accepts any non-empty subset', () => {
    expect(ok(updateVenueSchema, { name: 'Novi naziv' })).toBe(true);
    expect(ok(updateVenueSchema, { acceptanceMode: 'AUTO', guestSessionTtlMinutes: 120 })).toBe(
      true,
    );
    expect(ok(updateVenueSchema, { legalName: 'Demo d.o.o.', oib: '18683136487' })).toBe(true);
    expect(ok(updateVenueSchema, { oib: null })).toBe(true);
  });

  it.each([
    {},
    { status: 'ARCHIVED' },
    { currency: 'USD' },
    { country: 'DE' },
    { id: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' },
    { version: 5 },
    { oib: '12345678901' },
    { guestSessionTtlMinutes: 5 },
    { name: '' },
  ])('updateVenueSchema rejects %j', (value) => {
    expect(ok(updateVenueSchema, value)).toBe(false);
  });

  it('createVenueSchema needs a name and an owner e-mail', () => {
    expect(createVenueSchema.parse({ name: ' Kafić ', ownerEmail: 'Owner@Example.com' })).toEqual({
      name: 'Kafić',
      ownerEmail: 'owner@example.com',
    });
    expect(ok(createVenueSchema, { name: 'Kafić' })).toBe(false);
    expect(ok(createVenueSchema, { name: 'Kafić', ownerEmail: 'o@example.com', oib: '123' })).toBe(
      false,
    );
    expect(
      ok(createVenueSchema, { name: 'Kafić', ownerEmail: 'o@example.com', status: 'ACTIVE' }),
    ).toBe(false);
  });

  it('platformVenuesQuerySchema coerces and bounds paging', () => {
    expect(platformVenuesQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(platformVenuesQuerySchema.parse({ limit: '10', offset: '20' })).toEqual({
      limit: 10,
      offset: 20,
    });
    for (const value of [
      { limit: '0' },
      { limit: '101' },
      { offset: '-1' },
      { limit: 'x' },
      { page: '1' },
    ]) {
      expect(ok(platformVenuesQuerySchema, value)).toBe(false);
    }
  });
});

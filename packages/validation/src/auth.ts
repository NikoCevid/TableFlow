import { ROLES, type Role } from '@tableflow/types';
import { z } from 'zod';
import { emailSchema, opaqueTokenSchema, singleLineText } from './primitives.ts';

/**
 * Request bodies of the authentication endpoints.
 *
 * Passwords are deliberately NOT validated against the password policy here.
 * The policy is applied by the service, which answers WEAK_PASSWORD with the
 * list of broken rules; a login must accept whatever was once a valid password.
 * The only limit here is a size cap, so nobody can make the server hash megabytes.
 */
const passwordInput = z.string().min(1, 'required').max(1024, 'too_long');

export const loginSchema = z.object({ email: emailSchema, password: passwordInput }).strict();

export const changePasswordSchema = z
  .object({ currentPassword: passwordInput, newPassword: passwordInput })
  .strict();

export const forgotPasswordSchema = z.object({ email: emailSchema }).strict();

export const resetPasswordSchema = z
  .object({ token: opaqueTokenSchema, newPassword: passwordInput })
  .strict();

const totpCode = z.string().regex(/^[0-9]{6}$/, 'invalid_code');

export const mfaEnrollConfirmSchema = z.object({ code: totpCode }).strict();

/** Turning one's own optional second factor off (A-192): the password and a current code. */
export const mfaDisableSchema = z.object({ password: passwordInput, code: totpCode }).strict();

/** Exactly one of `code` (TOTP) or `recoveryCode`. */
export const mfaVerifySchema = z.union([
  z.object({ code: totpCode }).strict(),
  z.object({ recoveryCode: z.string().min(10, 'invalid_code').max(32, 'invalid_code') }).strict(),
]);

/** Accepting an invitation as a new user: creates the account. */
export const acceptInvitationSchema = z
  .object({ token: opaqueTokenSchema, name: singleLineText(1, 200), password: passwordInput })
  .strict();

/** What an invitation is for, before accepting it (the token in the body, never the URL). */
export const invitationPreviewRequestSchema = z.object({ token: opaqueTokenSchema }).strict();
export type InvitationPreviewRequest = z.infer<typeof invitationPreviewRequestSchema>;

/** Accepting an invitation as an already signed-in user. */
export const acceptInvitationExistingSchema = z.object({ token: opaqueTokenSchema }).strict();

/**
 * A membership's roles (A-213 B16): one or more, each once. The order does not
 * matter; the server stores them in catalogue order.
 */
export const rolesSchema = z
  .array(z.enum(ROLES))
  .min(1)
  .max(ROLES.length)
  .refine((roles) => new Set(roles).size === roles.length, 'duplicate_role');

export const createInvitationSchema = z
  .object({
    email: emailSchema,
    /** The roles the person gets (A-213 B16). */
    roles: rolesSchema.optional(),
    /** One role, as before B16; give `roles` or `role`, not both. */
    role: z.enum(ROLES).optional(),
    /**
     * A platform administrator's invitation (A-189) is shown as a link and a QR
     * code; this also mails it, when the platform's e-mail is set up. Staff
     * invitations are always mailed.
     */
    sendEmail: z.boolean().optional(),
  })
  .strict()
  .refine((value) => (value.roles === undefined) !== (value.role === undefined), {
    message: 'roles_or_role',
    path: ['roles'],
  });

/** The roles an invitation or a change asks for: `roles`, or the one `role`. */
export function requestedRoles(input: {
  readonly roles?: readonly Role[] | undefined;
  readonly role?: Role | undefined;
}): readonly Role[] | undefined {
  if (input.roles !== undefined) return input.roles;
  return input.role === undefined ? undefined : [input.role];
}

/** A new login link for a person (A-189). */
export const loginLinkSchema = z.object({ sendEmail: z.boolean().optional() }).strict();
export type LoginLinkInput = z.infer<typeof loginLinkSchema>;

export const updateMemberSchema = z
  .object({
    /** The member's roles from now on (A-213 B16): giving and taking away roles. */
    roles: rolesSchema.optional(),
    /** One role, as before B16; not together with `roles`. */
    role: z.enum(ROLES).optional(),
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
  })
  .strict()
  .refine((value) => value.role === undefined || value.roles === undefined, {
    message: 'roles_or_role',
    path: ['roles'],
  })
  .refine(
    (value) => value.role !== undefined || value.roles !== undefined || value.status !== undefined,
    'nothing_to_update',
  );

export type LoginInput = z.infer<typeof loginSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type MfaEnrollConfirmInput = z.infer<typeof mfaEnrollConfirmSchema>;
export type MfaVerifyInput = z.infer<typeof mfaVerifySchema>;
export type MfaDisableInput = z.infer<typeof mfaDisableSchema>;
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
export type AcceptInvitationExistingInput = z.infer<typeof acceptInvitationExistingSchema>;
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;
export type UpdateMemberInput = z.infer<typeof updateMemberSchema>;

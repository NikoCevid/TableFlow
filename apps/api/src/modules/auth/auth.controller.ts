import { Body, Controller, Get, HttpCode, Inject, Post, Put, Res } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  type AcceptInvitationExistingInput,
  acceptInvitationExistingSchema,
  type AcceptInvitationInput,
  acceptInvitationSchema,
  type InvitationPreviewRequest,
  invitationPreviewRequestSchema,
  invitationPreviewSchema,
  type ChangePasswordInput,
  changePasswordSchema,
  type ForgotPasswordInput,
  forgotPasswordSchema,
  type LoginInput,
  loginSchema,
  meViewSchema,
  type MfaEnrollConfirmInput,
  mfaEnrollConfirmSchema,
  mfaEnrollmentSchema,
  type MfaDisableInput,
  mfaDisableSchema,
  type MfaVerifyInput,
  mfaVerifySchema,
  recoveryCodesSchema,
  type ResetPasswordInput,
  resetPasswordSchema,
  type SetLocaleInput,
  setLocaleSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { clearSessionCookie, setSessionCookie } from '../../common/http/session-cookie.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  AllowPendingMfa,
  Authenticated,
  CurrentSession,
  Meta,
  Public,
  SessionToken,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ENV } from '../../common/tokens.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type MeView, AuthService } from './auth.service.ts';
import { type MfaEnrollment, MfaService } from './mfa.service.ts';

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Public()
  @RateLimit(
    { rule: 'loginPerIp', by: 'ip', onLimiterFailure: 'open' },
    { rule: 'loginPerEmail', by: 'email', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    tag: 'auth',
    summary: 'Sign in with e-mail and password',
    body: loginSchema,
    response: meViewSchema,
    errors: ['INVALID_CREDENTIALS', 'RATE_LIMITED'],
  })
  async login(
    @Body(new ZodPipe(loginSchema)) body: LoginInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeView> {
    const result = await this.auth.login(body, meta);
    setSessionCookie(
      res,
      this.env,
      result.session.token,
      result.session.persistent ? result.session.absoluteExpiresAt : null,
    );
    return result.me;
  }

  @Post('logout')
  @HttpCode(204)
  @Authenticated()
  @AllowPendingMfa()
  @ApiDoc({ tag: 'auth', summary: 'Sign out and revoke the session', status: 204 })
  async logout(
    @CurrentSession() session: SessionContext,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(session, meta);
    clearSessionCookie(res, this.env);
  }

  @Get('me')
  @Authenticated()
  @AllowPendingMfa()
  @ApiDoc({
    tag: 'auth',
    summary: 'Current user, MFA state and memberships',
    response: meViewSchema,
  })
  me(@CurrentSession() session: SessionContext): Promise<MeView> {
    return this.auth.me(session);
  }

  @Put('locale')
  @HttpCode(204)
  @Authenticated()
  @AllowPendingMfa()
  @RateLimit({ rule: 'setLocalePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary: "The language of one's own interface and e-mails (A-216)",
    body: setLocaleSchema,
    status: 204,
  })
  async setLocale(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(setLocaleSchema)) body: SetLocaleInput,
  ): Promise<void> {
    await this.auth.setLocale(session, body.locale);
  }

  @Post('password/change')
  @HttpCode(204)
  @Authenticated()
  @RateLimit({ rule: 'changePasswordPerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary: 'Change the password; signs out all other sessions',
    body: changePasswordSchema,
    status: 204,
    errors: ['INVALID_CREDENTIALS', 'WEAK_PASSWORD'],
  })
  async changePassword(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(changePasswordSchema)) body: ChangePasswordInput,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.auth.changePassword(session, body, meta);
  }

  @Post('password/forgot')
  @HttpCode(202)
  @Public()
  @RateLimit(
    { rule: 'forgotPasswordPerIp', by: 'ip', onLimiterFailure: 'open' },
    { rule: 'forgotPasswordPerEmail', by: 'email', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    tag: 'auth',
    summary: 'Request a password reset link. Always 202.',
    body: forgotPasswordSchema,
    status: 202,
  })
  forgotPassword(
    @Body(new ZodPipe(forgotPasswordSchema)) body: ForgotPasswordInput,
    @Meta() meta: RequestMeta,
  ): void {
    // Queued, not awaited: the response is identical and equally fast whether or not the account exists.
    this.auth.requestPasswordReset(body.email, meta);
  }

  @Post('password/reset')
  @HttpCode(204)
  @Public()
  @RateLimit({ rule: 'resetPasswordPerIp', by: 'ip', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary: 'Set a new password with a reset token; signs out every session',
    body: resetPasswordSchema,
    status: 204,
    errors: ['TOKEN_INVALID', 'WEAK_PASSWORD'],
  })
  async resetPassword(
    @Body(new ZodPipe(resetPasswordSchema)) body: ResetPasswordInput,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.auth.resetPassword(body, meta);
  }

  @Post('mfa/enroll/start')
  @HttpCode(200)
  @Authenticated()
  @AllowPendingMfa()
  @ApiDoc({
    tag: 'auth',
    summary: 'Start TOTP enrolment. The secret is shown once.',
    response: mfaEnrollmentSchema,
    errors: ['CONFLICT'],
  })
  startMfaEnrollment(@CurrentSession() session: SessionContext): Promise<MfaEnrollment> {
    return this.mfa.startEnrollment(session);
  }

  @Post('mfa/enroll/confirm')
  @HttpCode(200)
  @Authenticated()
  @AllowPendingMfa()
  @RateLimit(
    { rule: 'mfaVerifyPerSession', by: 'session', onLimiterFailure: 'open' },
    { rule: 'mfaVerifyPerUser', by: 'user', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    tag: 'auth',
    summary: 'Confirm TOTP enrolment. Returns the recovery codes once.',
    response: recoveryCodesSchema,
    body: mfaEnrollConfirmSchema,
    errors: ['MFA_INVALID_CODE', 'CONFLICT'],
  })
  async confirmMfaEnrollment(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(mfaEnrollConfirmSchema)) body: MfaEnrollConfirmInput,
    @Meta() meta: RequestMeta,
  ): Promise<{ recoveryCodes: string[] }> {
    return { recoveryCodes: await this.mfa.confirmEnrollment(session, body.code, meta) };
  }

  @Post('mfa/verify')
  @HttpCode(204)
  @Authenticated()
  @AllowPendingMfa()
  @RateLimit(
    { rule: 'mfaVerifyPerSession', by: 'session', onLimiterFailure: 'open' },
    { rule: 'mfaVerifyPerUser', by: 'user', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    tag: 'auth',
    summary: 'Verify the second factor with a TOTP code or a recovery code',
    body: mfaVerifySchema,
    status: 204,
    errors: ['MFA_INVALID_CODE', 'RATE_LIMITED'],
  })
  async verifyMfa(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(mfaVerifySchema)) body: MfaVerifyInput,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.mfa.verify(session, body, meta);
  }

  @Post('mfa/disable')
  @HttpCode(204)
  @Authenticated()
  @RateLimit(
    { rule: 'mfaVerifyPerSession', by: 'session', onLimiterFailure: 'open' },
    { rule: 'mfaVerifyPerUser', by: 'user', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    tag: 'auth',
    summary:
      'Turn the optional second factor off with the password and a current code; signs out all other sessions (A-192). Not for a platform administrator.',
    body: mfaDisableSchema,
    status: 204,
    errors: ['INVALID_CREDENTIALS', 'MFA_INVALID_CODE', 'CONFLICT', 'RATE_LIMITED'],
  })
  async disableMfa(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(mfaDisableSchema)) body: MfaDisableInput,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.auth.disableMfa(session, body, meta);
  }

  @Post('invitations/preview')
  @HttpCode(200)
  @Public()
  @RateLimit({ rule: 'acceptInvitationPerIp', by: 'ip', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary:
      'What an invitation offers (venue name, roles, until when), before accepting it; nothing else',
    response: invitationPreviewSchema,
    body: invitationPreviewRequestSchema,
    errors: ['INVITATION_INVALID'],
  })
  previewInvitation(
    @Body(new ZodPipe(invitationPreviewRequestSchema)) body: InvitationPreviewRequest,
  ) {
    return this.auth.previewInvitation(body.token);
  }

  @Post('invitations/accept')
  @HttpCode(200)
  @Public()
  @RateLimit({ rule: 'acceptInvitationPerIp', by: 'ip', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary: 'Accept an invitation as a new user (creates the account and signs in)',
    response: meViewSchema,
    body: acceptInvitationSchema,
    errors: ['INVITATION_INVALID', 'USER_EXISTS', 'WEAK_PASSWORD'],
  })
  async acceptInvitation(
    @Body(new ZodPipe(acceptInvitationSchema)) body: AcceptInvitationInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeView> {
    const result = await this.auth.acceptInvitation(body, meta);
    setSessionCookie(
      res,
      this.env,
      result.session.token,
      result.session.persistent ? result.session.absoluteExpiresAt : null,
    );
    return result.me;
  }

  @Post('invitations/accept-existing')
  @HttpCode(200)
  @Authenticated()
  @RateLimit({ rule: 'acceptInvitationPerIp', by: 'ip', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'auth',
    summary: 'Accept an invitation as the signed-in user',
    body: acceptInvitationExistingSchema,
    response: meViewSchema,
    errors: ['INVITATION_INVALID', 'ALREADY_MEMBER'],
  })
  acceptInvitationAsExistingUser(
    @CurrentSession() session: SessionContext,
    @SessionToken() sessionToken: unknown,
    @Body(new ZodPipe(acceptInvitationExistingSchema)) body: AcceptInvitationExistingInput,
    @Meta() meta: RequestMeta,
  ): Promise<MeView> {
    return this.auth.acceptInvitationAsExistingUser(session, sessionToken, body.token, meta);
  }
}

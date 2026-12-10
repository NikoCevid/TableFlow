import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import { EMAIL_PROVIDER, ENV } from '../../common/tokens.ts';
import { Db } from '../db/db.service.ts';
import type { EmailMessage, EmailProvider } from './email-provider.ts';
import { MAIL_TEXTS, type MailText, type MailTexts, type SecurityMailKind } from './mail-texts.ts';

/**
 * Renders transactional mail and hands it to the provider. Every mail is in
 * the language the RECIPIENT chose for their account (A-216), whoever caused
 * it; an address without an account (an invitation) gets Croatian.
 *
 * Tokens travel in the URL FRAGMENT (`#token=`): a fragment is never sent to a
 * server, so the token does not land in access logs, proxies or Referer headers.
 */
@Injectable()
export class Mailer {
  constructor(
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    @Inject(ENV) private readonly env: Env,
    @Inject(Db) private readonly db: Db,
  ) {}

  /**
   * Whether mail really leaves (A-189). `console` only prints it: a link the
   * platform shows as a QR code is then the way, and it says it mailed nothing.
   */
  get delivers(): boolean {
    return this.env.emailProvider !== 'console';
  }

  passwordResetLink(token: string): string {
    return `${this.env.webOrigin}/reset-password#token=${token}`;
  }

  invitationLink(token: string): string {
    return `${this.env.webOrigin}/invitation#token=${token}`;
  }

  sendPasswordReset(to: string, token: string): Promise<void> {
    return this.send(to, 'password_reset', (texts) =>
      texts.passwordReset(this.passwordResetLink(token)),
    );
  }

  sendInvitation(
    to: string,
    token: string,
    venueName: string,
    validity: 'days' | 'platform' = 'days',
  ): Promise<void> {
    return this.send(to, 'invitation', (texts) =>
      texts.invitation(this.invitationLink(token), venueName, validity),
    );
  }

  /** Where "Nisam to bio ja" leads: asking for a new password (A-204). */
  notMeLink(): string {
    return `${this.env.webOrigin}/forgot-password`;
  }

  /**
   * A security notification (A-204): what happened, when, and the general kind
   * of device. Never an IP address, a token or the user agent.
   */
  sendSecurityNotice(
    to: string,
    kind: SecurityMailKind,
    device: string,
    occurredAt: Date,
  ): Promise<void> {
    return this.send(to, 'security_notice', (texts) =>
      texts.securityNotice(kind, device, occurredAt, this.notMeLink()),
    );
  }

  /** A new login link the platform issued (A-189). */
  sendLoginLink(to: string, token: string, venueName: string): Promise<void> {
    return this.send(to, 'password_reset', (texts) =>
      texts.loginLink(this.passwordResetLink(token), venueName),
    );
  }

  private async send(
    to: string,
    kind: EmailMessage['kind'],
    render: (texts: MailTexts) => MailText,
  ): Promise<void> {
    const recipient = await this.db.findUserByEmail(to);
    const locale = recipient === undefined ? 'hr' : await this.db.localeOfUser(recipient.user_id);
    await this.provider.send({ to, kind, ...render(MAIL_TEXTS[locale]) });
  }
}

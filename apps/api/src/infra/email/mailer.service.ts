import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import { INVITATION_TTL_DAYS, PASSWORD_RESET_TTL_MINUTES } from '@tableflow/shared';
import { EMAIL_PROVIDER, ENV } from '../../common/tokens.ts';
import type { EmailProvider } from './email-provider.ts';

/**
 * Renders transactional mail (Croatian, the product's primary language) and
 * hands it to the provider.
 *
 * Tokens travel in the URL FRAGMENT (`#token=`): a fragment is never sent to a
 * server, so the token does not land in access logs, proxies or Referer headers.
 */
@Injectable()
export class Mailer {
  constructor(
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    @Inject(ENV) private readonly env: Env,
  ) {}

  passwordResetLink(token: string): string {
    return `${this.env.webOrigin}/reset-password#token=${token}`;
  }

  invitationLink(token: string): string {
    return `${this.env.webOrigin}/invitation#token=${token}`;
  }

  sendPasswordReset(to: string, token: string): Promise<void> {
    return this.provider.send({
      to,
      kind: 'password_reset',
      subject: 'TableFlow: promjena lozinke',
      text: [
        'Zatražena je promjena lozinke za vaš TableFlow račun.',
        '',
        `Otvorite poveznicu (vrijedi ${PASSWORD_RESET_TTL_MINUTES} minuta, može se iskoristiti jednom):`,
        this.passwordResetLink(token),
        '',
        'Ako niste vi zatražili promjenu, zanemarite ovu poruku. Vaša lozinka ostaje ista.',
      ].join('\n'),
    });
  }

  sendInvitation(to: string, token: string, venueName: string): Promise<void> {
    return this.provider.send({
      to,
      kind: 'invitation',
      subject: `TableFlow: pozivnica za ${venueName}`,
      text: [
        `Pozvani ste da se pridružite lokalu "${venueName}" u TableFlowu.`,
        '',
        `Prihvatite pozivnicu (vrijedi ${INVITATION_TTL_DAYS} dana):`,
        this.invitationLink(token),
        '',
        'Ako ne očekujete ovu pozivnicu, zanemarite poruku.',
      ].join('\n'),
    });
  }
}

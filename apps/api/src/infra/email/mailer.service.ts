import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  INVITATION_TTL_DAYS,
  PASSWORD_RESET_TTL_MINUTES,
  PLATFORM_LINK_TTL_HOURS,
} from '@tableflow/shared';
import { EMAIL_PROVIDER, ENV } from '../../common/tokens.ts';
import { deviceLabel } from '../../modules/auth/device.ts';
import type { EmailProvider } from './email-provider.ts';

const SECURITY_SUBJECT = {
  NEW_DEVICE: 'TableFlow: prijava s novog uređaja',
  PASSWORD_CHANGED: 'TableFlow: lozinka je promijenjena',
  MFA_ENABLED: 'TableFlow: drugi faktor je uključen',
  MFA_DISABLED: 'TableFlow: drugi faktor je isključen',
  DEVICE_PAIRED: 'TableFlow: uparen je kuhinjski uređaj',
  DEVICE_REVOKED: 'TableFlow: kuhinjski uređaj je opozvan',
} as const;

const SECURITY_EVENT = {
  NEW_DEVICE: 'prijava s uređaja s kojeg se dosad niste prijavljivali',
  PASSWORD_CHANGED: 'lozinka je promijenjena',
  MFA_ENABLED: 'uključen je drugi faktor prijave',
  MFA_DISABLED: 'isključen je drugi faktor prijave',
  DEVICE_PAIRED: 'uparen je kuhinjski uređaj u lokalu kojim upravljate',
  DEVICE_REVOKED: 'opozvan je kuhinjski uređaj u lokalu kojim upravljate',
} as const;

/** "24. 11. 2026. 14:05", in the venues' time zone. */
const ZAGREB_TIME = new Intl.DateTimeFormat('hr-HR', {
  timeZone: 'Europe/Zagreb',
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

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

  sendInvitation(
    to: string,
    token: string,
    venueName: string,
    validity: 'days' | 'platform' = 'days',
  ): Promise<void> {
    return this.provider.send({
      to,
      kind: 'invitation',
      subject: `TableFlow: pozivnica za ${venueName}`,
      text: [
        `Pozvani ste da se pridružite lokalu "${venueName}" u TableFlowu.`,
        '',
        validity === 'platform'
          ? `Prihvatite pozivnicu (vrijedi ${PLATFORM_LINK_TTL_HOURS} sata, može se iskoristiti jednom):`
          : `Prihvatite pozivnicu (vrijedi ${INVITATION_TTL_DAYS} dana):`,
        this.invitationLink(token),
        '',
        'Ako ne očekujete ovu pozivnicu, zanemarite poruku.',
      ].join('\n'),
    });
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
    kind: keyof typeof SECURITY_SUBJECT,
    device: string,
    occurredAt: Date,
  ): Promise<void> {
    return this.provider.send({
      to,
      kind: 'security_notice',
      subject: SECURITY_SUBJECT[kind],
      text: [
        `Na vašem TableFlow računu: ${SECURITY_EVENT[kind]}.`,
        '',
        `Vrijeme: ${ZAGREB_TIME.format(occurredAt)} (po hrvatskom vremenu)`,
        `Uređaj: ${deviceLabel(device)}`,
        '',
        ...(kind === 'DEVICE_PAIRED' || kind === 'DEVICE_REVOKED'
          ? [
              'Ako ste to bili vi ili vaš tim, ne trebate ništa učiniti.',
              '',
              'Niste znali za to: u administraciji lokala, pod "Kuhinjski uređaji", opozovite',
              'uređaj koji ne prepoznajete. Opoziv odmah prekida njegov pristup.',
            ]
          : [
              'Ako ste to bili vi, ne trebate ništa učiniti.',
              '',
              'Nisam to bio ja: zatražite novu lozinku ovdje, odmah:',
              this.notMeLink(),
              'Nova lozinka odjavljuje sve dosadašnje prijave. Javite se i vlasniku lokala.',
            ]),
      ].join('\n'),
    });
  }

  /** A new login link the platform issued (A-189). */
  sendLoginLink(to: string, token: string, venueName: string): Promise<void> {
    return this.provider.send({
      to,
      kind: 'password_reset',
      subject: `TableFlow: nova prijava za ${venueName}`,
      text: [
        `Za vaš TableFlow račun u lokalu "${venueName}" izdana je nova prijava.`,
        '',
        `Postavite lozinku (poveznica vrijedi ${PLATFORM_LINK_TTL_HOURS} sata, može se iskoristiti jednom):`,
        this.passwordResetLink(token),
        '',
        'Sve dosadašnje prijave na tom računu su odjavljene.',
      ].join('\n'),
    });
  }
}

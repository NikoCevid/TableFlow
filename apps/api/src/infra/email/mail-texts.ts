import {
  INVITATION_TTL_DAYS,
  PASSWORD_RESET_TTL_MINUTES,
  PLATFORM_LINK_TTL_DAYS,
} from '@tableflow/shared';
import type { UiLocale } from '@tableflow/types';
import { deviceLabel } from '../../modules/auth/device.ts';

/**
 * The texts of every e-mail, in each language of the interface (A-216). Pure:
 * the Mailer decides the language (the recipient's own) and sends.
 */
export type SecurityMailKind = 'NEW_DEVICE' | 'PASSWORD_CHANGED' | 'MFA_ENABLED' | 'MFA_DISABLED';

export interface MailText {
  readonly subject: string;
  readonly text: string;
}

export interface MailTexts {
  passwordReset(link: string): MailText;
  invitation(link: string, venueName: string, validity: 'days' | 'platform'): MailText;
  securityNotice(
    kind: SecurityMailKind,
    device: string,
    occurredAt: Date,
    notMeLink: string,
  ): MailText;
  loginLink(link: string, venueName: string): MailText;
}

const mail = (subject: string, lines: readonly string[]): MailText => ({
  subject,
  text: lines.join('\n'),
});

/** "24. 11. 2026. 14:05", in the venues' time zone. */
const TIME_HR = new Intl.DateTimeFormat('hr-HR', {
  timeZone: 'Europe/Zagreb',
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
/** "24 Nov 2026, 14:05": the month in letters, so day and month cannot be mixed up. */
const TIME_EN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Zagreb',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const EVENT_HR: Readonly<Record<SecurityMailKind, { subject: string; event: string }>> = {
  NEW_DEVICE: {
    subject: 'TableFlow: prijava s novog uređaja',
    event: 'prijava s uređaja s kojeg se dosad niste prijavljivali',
  },
  PASSWORD_CHANGED: {
    subject: 'TableFlow: lozinka je promijenjena',
    event: 'lozinka je promijenjena',
  },
  MFA_ENABLED: {
    subject: 'TableFlow: drugi faktor je uključen',
    event: 'uključen je drugi faktor prijave',
  },
  MFA_DISABLED: {
    subject: 'TableFlow: drugi faktor je isključen',
    event: 'isključen je drugi faktor prijave',
  },
};

const EVENT_EN: typeof EVENT_HR = {
  NEW_DEVICE: {
    subject: 'TableFlow: sign-in from a new device',
    event: 'a sign-in from a device you have not used before',
  },
  PASSWORD_CHANGED: {
    subject: 'TableFlow: your password was changed',
    event: 'the password was changed',
  },
  MFA_ENABLED: {
    subject: 'TableFlow: two-step sign-in is on',
    event: 'two-step sign-in was turned on',
  },
  MFA_DISABLED: {
    subject: 'TableFlow: two-step sign-in is off',
    event: 'two-step sign-in was turned off',
  },
};

const HR: MailTexts = {
  passwordReset: (link) =>
    mail('TableFlow: promjena lozinke', [
      'Zatražena je promjena lozinke za vaš TableFlow račun.',
      '',
      `Otvorite poveznicu (vrijedi ${PASSWORD_RESET_TTL_MINUTES} minuta, može se iskoristiti jednom):`,
      link,
      '',
      'Ako niste vi zatražili promjenu, zanemarite ovu poruku. Vaša lozinka ostaje ista.',
    ]),
  invitation: (link, venueName, validity) =>
    mail(`TableFlow: pozivnica za ${venueName}`, [
      `Pozvani ste da se pridružite lokalu "${venueName}" u TableFlowu.`,
      '',
      validity === 'platform'
        ? `Prihvatite pozivnicu (vrijedi ${PLATFORM_LINK_TTL_DAYS} dana, može se iskoristiti jednom):`
        : `Prihvatite pozivnicu (vrijedi ${INVITATION_TTL_DAYS} dana):`,
      link,
      '',
      'Ako ne očekujete ovu pozivnicu, zanemarite poruku.',
    ]),
  securityNotice: (kind, device, occurredAt, notMeLink) =>
    mail(EVENT_HR[kind].subject, [
      `Na vašem TableFlow računu: ${EVENT_HR[kind].event}.`,
      '',
      `Vrijeme: ${TIME_HR.format(occurredAt)} (po hrvatskom vremenu)`,
      `Uređaj: ${deviceLabel(device, 'hr')}`,
      '',
      'Ako ste to bili vi, ne trebate ništa učiniti.',
      '',
      'Nisam to bio ja: zatražite novu lozinku ovdje, odmah:',
      notMeLink,
      'Nova lozinka odjavljuje sve dosadašnje prijave. Javite se i vlasniku lokala.',
    ]),
  loginLink: (link, venueName) =>
    mail(`TableFlow: nova prijava za ${venueName}`, [
      `Za vaš TableFlow račun u lokalu "${venueName}" izdana je nova prijava.`,
      '',
      `Postavite lozinku (poveznica vrijedi ${PLATFORM_LINK_TTL_DAYS} dana, može se iskoristiti jednom):`,
      link,
      '',
      'Sve dosadašnje prijave na tom računu su odjavljene.',
    ]),
};

const EN: MailTexts = {
  passwordReset: (link) =>
    mail('TableFlow: reset your password', [
      'Someone asked to reset the password of your TableFlow account.',
      '',
      `Open this link (valid for ${PASSWORD_RESET_TTL_MINUTES} minutes, works once):`,
      link,
      '',
      'If it was not you, ignore this message. Your password stays the same.',
    ]),
  invitation: (link, venueName, validity) =>
    mail(`TableFlow: invitation to ${venueName}`, [
      `You have been invited to join "${venueName}" on TableFlow.`,
      '',
      validity === 'platform'
        ? `Accept the invitation (valid for ${PLATFORM_LINK_TTL_DAYS} days, works once):`
        : `Accept the invitation (valid for ${INVITATION_TTL_DAYS} days):`,
      link,
      '',
      'If you were not expecting this invitation, ignore this message.',
    ]),
  securityNotice: (kind, device, occurredAt, notMeLink) =>
    mail(EVENT_EN[kind].subject, [
      `On your TableFlow account: ${EVENT_EN[kind].event}.`,
      '',
      `Time: ${TIME_EN.format(occurredAt)} (Croatian time)`,
      `Device: ${deviceLabel(device, 'en')}`,
      '',
      'If this was you, there is nothing to do.',
      '',
      'If it was not you, ask for a new password here, right away:',
      notMeLink,
      'A new password signs out every earlier session. Tell the owner of the venue as well.',
    ]),
  loginLink: (link, venueName) =>
    mail(`TableFlow: new sign-in for ${venueName}`, [
      `A new sign-in link was issued for your TableFlow account at "${venueName}".`,
      '',
      `Set a password (the link is valid for ${PLATFORM_LINK_TTL_DAYS} days and works once):`,
      link,
      '',
      'Every earlier session of that account has been signed out.',
    ]),
};

export const MAIL_TEXTS: Readonly<Record<UiLocale, MailTexts>> = { hr: HR, en: EN };

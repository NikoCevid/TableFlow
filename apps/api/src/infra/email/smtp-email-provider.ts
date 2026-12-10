import type { SmtpSettings } from '@tableflow/config';
import nodemailer, { type Transporter } from 'nodemailer';
import type { AppLogger } from '../logging/logger.ts';
import type { EmailMessage, EmailProvider } from './email-provider.ts';

/**
 * Delivers mail through an SMTP relay (any provider: A-170).
 *
 * - Always encrypted and verified: STARTTLS is REQUIRED on a plain port
 *   (a server that does not offer it is refused, no fallback to clear text),
 *   or TLS from the first byte (`implicit`, usually port 465). TLS 1.2 or
 *   newer, certificate and host name checked. Only `SMTP_TLS=none` (a mail
 *   catcher on the developer's machine, refused in staging and production by
 *   packages/config) sends in clear text and without an account.
 * - Authenticated (the relay's user and password; never logged).
 * - A message is plain text. The token links in it are never logged: the
 *   logger records the kind of mail and the outcome only.
 * - Temporary failures (no connection, 4xx replies) are retried a few times
 *   with a pause; a permanent rejection (5xx) is not.
 */
export interface SmtpOptions {
  /** Extra trusted CA certificates (PEM). Tests use it; production relies on public CAs or NODE_EXTRA_CA_CERTS. */
  readonly ca?: string;
  /** Pauses between attempts. Default 1 s and 5 s (three attempts). */
  readonly retryDelaysMs?: readonly number[];
}

const DEFAULT_RETRY_DELAYS_MS = [1000, 5000] as const;

interface SmtpError {
  readonly code?: string;
  readonly responseCode?: number;
}

function isPermanent(error: unknown): boolean {
  const responseCode = (error as SmtpError | null)?.responseCode;
  return typeof responseCode === 'number' && responseCode >= 500;
}

/** What may be logged about a failure: never the message, the address or a credential. */
function describe(error: unknown): { smtpError?: string; smtpReply?: number } {
  const { code, responseCode } = (error ?? {}) as SmtpError;
  return {
    ...(typeof code === 'string' ? { smtpError: code } : {}),
    ...(typeof responseCode === 'number' ? { smtpReply: responseCode } : {}),
  };
}

export class SmtpEmailProvider implements EmailProvider {
  private readonly transport: Transporter;
  private readonly retryDelaysMs: readonly number[];

  constructor(
    private readonly settings: SmtpSettings,
    private readonly logger: AppLogger,
    options: SmtpOptions = {},
  ) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.transport = nodemailer.createTransport({
      host: settings.host,
      port: settings.port,
      secure: settings.tls === 'implicit',
      requireTLS: settings.tls === 'starttls',
      ignoreTLS: settings.tls === 'none',
      ...(settings.user === '' ? {} : { auth: { user: settings.user, pass: settings.password } }),
      tls: {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        servername: settings.host,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      // Never let nodemailer log (it would log addresses and content).
      logger: false,
      debug: false,
    });
  }

  async send(message: EmailMessage): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.transport.sendMail({
          from: this.settings.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          headers: { 'X-TableFlow-Kind': message.kind },
        });
        if (attempt > 0)
          this.logger.info({ kind: message.kind, attempt }, 'email delivered after retry');
        return;
      } catch (error) {
        const delay = this.retryDelaysMs[attempt];
        if (isPermanent(error) || delay === undefined) {
          this.logger.error(
            { kind: message.kind, attempt, ...describe(error) },
            'email not delivered',
          );
          // A new error without the original as its cause: the server's reply can
          // quote the recipient's address, and errors end up in logs.
          // eslint-disable-next-line preserve-caught-error -- deliberately dropped, see above
          throw new Error(`email (${message.kind}) not delivered`);
        }
        this.logger.warn(
          { kind: message.kind, attempt, ...describe(error) },
          'email delivery failed, retrying',
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  close(): void {
    this.transport.close();
  }
}

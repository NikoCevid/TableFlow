import type { AppLogger } from '../logging/logger.ts';
import type { EmailMessage, EmailProvider } from './email-provider.ts';

/**
 * DEVELOPMENT ONLY. Writes the mail, including its secret link, to standard
 * output so a developer can click it. Because it prints secrets it is forbidden
 * when APP_ENV=production (packages/config). It writes directly to stdout on
 * purpose: the structured logger would redact the token.
 */
export class ConsoleEmailProvider implements EmailProvider {
  constructor(private readonly logger: AppLogger) {}

  send(message: EmailMessage): Promise<void> {
    this.logger.info({ kind: message.kind }, 'email (console provider, development only)');
    process.stdout.write(
      `\n----- EMAIL (${message.kind}) -----\nTo: ${message.to}\nSubject: ${message.subject}\n\n${message.text}\n----------------------------------\n\n`,
    );
    return Promise.resolve();
  }
}

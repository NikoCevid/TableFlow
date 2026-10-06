import type { EmailMessage, EmailProvider } from './email-provider.ts';

/** TEST ONLY. Keeps sent mail in memory so tests can read tokens out of it. */
export class InMemoryEmailProvider implements EmailProvider {
  readonly sent: EmailMessage[] = [];
  /** When set, the next send() rejects (to test that mail failures never break a request). */
  failNext = false;

  send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('simulated email failure'));
    }
    this.sent.push(message);
    return Promise.resolve();
  }

  lastTo(address: string): EmailMessage | undefined {
    return this.sent.findLast((message) => message.to === address);
  }

  clear(): void {
    this.sent.length = 0;
  }
}

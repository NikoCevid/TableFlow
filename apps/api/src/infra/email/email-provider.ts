/**
 * Email port. Vendor code lives only in adapters behind this interface.
 * A message is already rendered: adapters transport, they do not template.
 */
export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** What kind of mail this is; useful for provider-side categorisation and for tests. */
  readonly kind: 'password_reset' | 'invitation' | 'security_notice';
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
}

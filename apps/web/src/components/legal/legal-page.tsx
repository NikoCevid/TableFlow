import { getLocale } from 'next-intl/server';
import { toLocale } from '../../i18n/locales.ts';
import { LEGAL_DRAFT_DATE, type LegalText } from '../../lib/legal/document.ts';
import { legalFacts } from '../../lib/legal/facts.ts';
import type { LEGAL_ROUTES } from '../../lib/navigation.ts';
import { LegalView } from './legal-view.tsx';

/**
 * A legal page (A-218): open to anyone, in both languages. The server reads
 * the configuration and sends the text of this page in one language only.
 * Always under the notice that it is a draft: EXTERNAL VALIDATION REQUIRED
 * before anyone relies on it.
 */
export async function LegalPage({
  text,
  current,
}: {
  readonly text: LegalText;
  readonly current: keyof typeof LEGAL_ROUTES;
}) {
  const locale = toLocale(await getLocale());
  const facts = legalFacts(process.env);
  const date = new Intl.DateTimeFormat(locale === 'hr' ? 'hr-HR' : 'en-GB', {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(LEGAL_DRAFT_DATE));
  return (
    <LegalView
      content={text(facts)[locale]}
      operator={facts.operator}
      date={date}
      current={current}
    />
  );
}
